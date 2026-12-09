import { compareBig, compareText, expect } from '../contracts.mjs';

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

export class Frame {
  #tick;
  #idle = 0n;
  #unknown = new Map();
  #symbols = new Map();
  #locations = new Map();

  constructor(event) {
    this.pid = event.pid;
    this.thread = event.thread;
    this.id = event.a.toString();
    this.start = event.tick;
    this.budget = event.b;
    this.sequence = event.sequence;
    this.#tick = event.tick;
  }

  addUntil(tick, attribution) {
    const elapsed = tick - this.#tick;
    expect(elapsed >= 0n, 'FRAME_CLOCK', 'frame interval regressed');
    this.#tick = tick;
    if (elapsed === 0n) return;
    if (attribution.kind === 'idle') {
      this.#idle += elapsed;
      return;
    }
    if (attribution.kind === 'unknown') {
      const reason = attribution.reason;
      this.#unknown.set(reason, (this.#unknown.get(reason) ?? 0n) + elapsed);
      return;
    }
    const symbol = attribution.symbol;
    if (!this.#symbols.has(symbol.key)) {
      this.#symbols.set(symbol.key, { ...symbol, ns: 0n });
      this.#locations.set(symbol.key, new Set());
    }
    this.#symbols.get(symbol.key).ns += elapsed;
    this.#locations.get(symbol.key).add(attribution.mappingSequence);
  }

  finish(status, endSequence) {
    const duration = this.#tick - this.start;
    const symbols = [...this.#symbols.values()].sort(orderSymbols);
    const unknown = [...this.#unknown.values()].reduce((sum, ns) => sum + ns, 0n);
    const verdict = decideFrame(duration, this.budget, this.#idle, unknown, symbols, status);
    return {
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
      leadingSymbol: verdict === 'attributed' ? symbols[0].key : null,
      status,
      verdict
    };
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
