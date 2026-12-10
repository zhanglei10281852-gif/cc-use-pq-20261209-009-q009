import { compareBig, compareText, expect } from '../contracts.mjs';
import { buildSampleEvidence } from './sampling.mjs';

export function decideFrame(duration, budget, idle, unknown, symbols, status) {
  if (status !== 'closed') return 'incomplete';
  if (duration <= budget) return 'within-budget';
  const first = symbols[0]?.ns ?? 0n;
  const second = symbols[1]?.ns ?? 0n;
  const alternative = second > idle ? second : idle;
  return first > alternative + unknown ? 'attributed' : 'uncertain';
}

function orderSymbols(left, right) {
  return compareBig(right.ns, left.ns) || compareText(left.key, right.key);
}

/**
 * Verdict for a finished frame. Precise-only frames use the original exact
 * inequality. Frames carrying sampling evidence use per-routine [lower, upper]
 * ranges and apply the same conservative dominance rule with the leader's lower
 * bound against the strongest rival upper bound plus exact idle and unknown time.
 */
export function decideFrameEvidence(frame) {
  const status = frame.status;
  if (status !== 'closed') return { verdict: 'incomplete', leadingSymbol: null };
  const duration = BigInt(frame.durationNs);
  const budget = BigInt(frame.budgetNs);
  if (duration <= budget) return { verdict: 'within-budget', leadingSymbol: null };

  if (frame.sample === undefined || frame.sample === null) {
    const symbols = frame.symbols.map(symbol => ({ key: symbol.key, ns: BigInt(symbol.ns) }));
    const verdict = decideFrame(
      duration, budget, BigInt(frame.idleNs), BigInt(frame.unknownNs), symbols, status
    );
    return {
      verdict,
      leadingSymbol: verdict === 'attributed' ? frame.symbols[0]?.key ?? null : null
    };
  }

  const rows = new Map();
  for (const symbol of frame.symbols) {
    rows.set(symbol.key, {
      key: symbol.key,
      point: BigInt(symbol.ns),
      lower: BigInt(symbol.ns),
      upper: BigInt(symbol.ns)
    });
  }
  for (const bound of frame.sample.bounds ?? []) {
    const row = rows.get(bound.key) ?? { key: bound.key, point: 0n, lower: 0n, upper: 0n };
    row.lower += BigInt(bound.lowerNs);
    row.upper += BigInt(bound.upperNs);
    row.point += BigInt(bound.pointNs);
    rows.set(bound.key, row);
  }
  const ordered = [...rows.values()]
    .sort((left, right) => compareBig(right.point, left.point) || compareText(left.key, right.key));
  if (ordered.length === 0) return { verdict: 'uncertain', leadingSymbol: null };

  const leader = ordered[0];
  const rivalUpper = ordered.slice(1).reduce((maximum, row) => (row.upper > maximum ? row.upper : maximum), 0n);
  const idle = BigInt(frame.idleNs);
  const alternative = rivalUpper > idle ? rivalUpper : idle;
  const unknown = BigInt(frame.unknownNs);
  const attributed = leader.lower > alternative + unknown;
  return { verdict: attributed ? 'attributed' : 'uncertain', leadingSymbol: attributed ? leader.key : null };
}

export class Frame {
  #tick;
  #idle = 0n;
  #unknown = new Map();
  #symbols = new Map();
  #locations = new Map();
  // Sampling ledger. #sampled is the exact total length of intervals whose
  // evidence touches a sample anchor; it is a coverage bucket, never an
  // attribution. #samples holds point observations with their chain anchors.
  #sampled = 0n;
  #samples = [];
  #openSample = null;
  #lastAnchor;

  constructor(event) {
    this.pid = event.pid;
    this.thread = event.thread;
    this.id = event.a.toString();
    this.start = event.tick;
    this.budget = event.b;
    this.sequence = event.sequence;
    this.#tick = event.tick;
    this.#lastAnchor = { kind: 'begin', sequence: event.sequence, tick: event.tick };
  }

  addUntil(tick, attribution, anchor = null) {
    const previousTick = this.#tick;
    const elapsed = tick - this.#tick;
    expect(elapsed >= 0n, 'FRAME_CLOCK', 'frame interval regressed');
    this.#tick = tick;

    const openingSample = this.#openSample;
    if (openingSample !== null) {
      // The incoming anchor closes the bracket after the previous sample; this
      // also runs for a zero-length step (equal timestamps / gap boundary).
      openingSample.rightTick = tick;
      openingSample.rightKind = anchor?.kind ?? 'edge';
      openingSample.rightSequence = anchor?.sequence ?? null;
    }

    const sampleArrival = attribution.kind === 'sample';
    const sampleGoverned = sampleArrival || openingSample !== null;

    if (elapsed > 0n && sampleGoverned) {
      // The interval is bracketed by at least one sample point. Its length is
      // observed exactly; its routine attribution is bounded later.
      this.#sampled += elapsed;
    } else if (elapsed > 0n && attribution.kind === 'idle') {
      this.#idle += elapsed;
    } else if (elapsed > 0n && attribution.kind === 'unknown') {
      const reason = attribution.reason;
      this.#unknown.set(reason, (this.#unknown.get(reason) ?? 0n) + elapsed);
    } else if (elapsed > 0n) {
      const symbol = attribution.symbol;
      if (!this.#symbols.has(symbol.key)) {
        this.#symbols.set(symbol.key, { ...symbol, ns: 0n });
        this.#locations.set(symbol.key, new Set());
      }
      this.#symbols.get(symbol.key).ns += elapsed;
      this.#locations.get(symbol.key).add(attribution.mappingSequence);
    }

    if (sampleArrival) {
      const sample = {
        sequence: anchor.sequence,
        tick,
        address: anchor.a,
        resolution: attribution.resolution,
        leftTick: previousTick,
        leftKind: this.#lastAnchor?.kind ?? 'frame-start',
        leftSequence: this.#lastAnchor?.sequence ?? this.sequence,
        rightTick: null,
        rightKind: null,
        rightSequence: null
      };
      this.#samples.push(sample);
      this.#openSample = sample;
    } else {
      this.#openSample = null;
    }
    this.#lastAnchor = anchor === null
      ? { kind: 'edge', sequence: null, tick }
      : { kind: anchor.kind, sequence: anchor.sequence ?? null, tick };
  }

  #sampleSection() {
    if (this.#samples.length === 0) return undefined;
    for (const sample of this.#samples) {
      if (sample.rightTick === null) sample.rightTick = this.#tick;
    }
    const evidence = buildSampleEvidence(this.#samples);
    return {
      records: evidence.records,
      coverageNs: this.#sampled.toString(),
      groups: evidence.groups,
      bounds: evidence.bounds
    };
  }

  finish(status, endSequence) {
    const duration = this.#tick - this.start;
    const symbols = [...this.#symbols.values()].sort(orderSymbols);
    const unknown = [...this.#unknown.values()].reduce((sum, ns) => sum + ns, 0n);
    const sample = this.#sampleSection();
    const frame = {
      pid: this.pid,
      thread: this.thread,
      id: this.id,
      startSequence: this.sequence,
      endSequence,
      startNs: this.start.toString(),
      endNs: this.#tick.toString(),
      durationNs: duration.toString(),
      budgetNs: this.budget.toString(),
      idleNs: this.#idle.toString(),
      unknownNs: unknown.toString(),
      unknownByReason: [...this.#unknown.entries()]
        .sort(([a], [b]) => compareText(a, b))
        .map(([reason, ns]) => ({ reason, ns: ns.toString() })),
      symbols: symbols.map(({ ns, ...symbol }) => ({
        ...symbol,
        ns: ns.toString(),
        mappings: [...this.#locations.get(symbol.key)].sort((a, b) => a - b)
      })),
      ...(sample === undefined ? {} : { sample }),
      leadingSymbol: null,
      status,
      verdict: 'uncertain'
    };
    const decision = decideFrameEvidence(frame);
    frame.verdict = decision.verdict;
    frame.leadingSymbol = decision.leadingSymbol;
    return frame;
  }
}

export function countFrames(frames) {
  const totals = {
    closed: 0,
    incomplete: 0,
    withinBudget: 0,
    attributed: 0,
    uncertain: 0
  };
  for (const frame of frames) {
    if (frame.status !== 'closed') {
      totals.incomplete++;
      continue;
    }
    totals.closed++;
    switch (frame.verdict) {
      case 'within-budget': totals.withinBudget++; break;
      case 'attributed': totals.attributed++; break;
      case 'uncertain': totals.uncertain++; break;
    }
  }
  return totals;
}
