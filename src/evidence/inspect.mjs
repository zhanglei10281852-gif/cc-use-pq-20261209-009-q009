import { compareBig, compareText, decimal, expect, integer } from '../contracts.mjs';
import { classifyIntervalChange, frameEvidenceBasis } from '../replay/sampling.mjs';

export function selectFrames(report, options = {}) {
  const from = options.from === undefined ? 0n : decimal(options.from, 'window start');
  const to = options.to === undefined ? null : decimal(options.to, 'window end');
  const pid = options.pid === undefined ? null : integer(options.pid, 'process filter', 1);
  const thread = options.thread === undefined ? null : integer(options.thread, 'thread filter', 1);
  const verdict = options.verdict ?? null;
  const basis = options.basis ?? null;
  expect(to === null || to > from, 'INVALID_WINDOW', 'window end must follow window start');
  expect(verdict === null || ['within-budget', 'attributed', 'uncertain', 'incomplete'].includes(verdict),
    'INVALID_FILTER', 'unknown frame verdict');
  expect(basis === null || ['precise-call', 'sampled', 'mixed', 'precise'].includes(basis),
    'INVALID_FILTER', 'unknown evidence basis');
  const basisMatch = frame => {
    if (basis === null) return true;
    const actual = frameEvidenceBasis(frame);
    if (basis === 'precise') return actual === 'precise-call';
    return actual === basis;
  };
  const frames = report.frames.filter(frame => {
    const begin = BigInt(frame.startNs);
    const end = BigInt(frame.endNs);
    const inWindow = end === begin ?
      begin >= from && (to === null || begin < to) :
      end > from && (to === null || begin < to);
    return inWindow && (pid === null || frame.pid === pid) &&
      (thread === null || frame.thread === thread) && (verdict === null || frame.verdict === verdict) &&
      basisMatch(frame);
  });
  return {
    run: report.run,
    scenario: report.scenario,
    profile: report.profile,
    window: { fromNs: from.toString(), toNs: to?.toString() ?? null },
    frames
  };
}

function frameIdentity(frame) {
  return frame.pid + '/' + frame.thread + '/' + frame.id;
}

function uniqueFrames(report) {
  const frames = new Map();
  for (const frame of report.frames) {
    const key = frameIdentity(frame);
    expect(!frames.has(key), 'DUPLICATE_FRAME', 'report has repeated process/thread/frame identity');
    frames.set(key, frame);
  }
  return frames;
}

function delta(before, after) {
  return (BigInt(after) - BigInt(before)).toString();
}

function compareSymbols(before, after) {
  const previous = new Map(before.symbols.map(symbol => [symbol.key, symbol]));
  const current = new Map(after.symbols.map(symbol => [symbol.key, symbol]));
  const keys = new Set([...previous.keys(), ...current.keys()]);
  const rows = [];
  for (const key of keys) {
    const left = previous.get(key);
    const right = current.get(key);
    const difference = delta(left?.ns ?? '0', right?.ns ?? '0');
    if (difference === '0') continue;
    rows.push({
      key,
      name: (right ?? left).name,
      beforeNs: left?.ns ?? '0',
      afterNs: right?.ns ?? '0',
      deltaNs: difference
    });
  }
  rows.sort((a, b) => compareBig(BigInt(b.deltaNs), BigInt(a.deltaNs)) || compareText(a.key, b.key));
  return rows;
}

function pair(key, before, after) {
  const identity = { key, before: before?.verdict ?? null, after: after?.verdict ?? null };
  if (before === undefined || after === undefined) {
    return { ...identity, disposition: before === undefined ? 'added' : 'missing' };
  }
  if (before.status !== 'closed' || after.status !== 'closed') {
    return { ...identity, disposition: 'incomplete' };
  }
  if (before.budgetNs !== after.budgetNs) {
    return { ...identity, disposition: 'budget-changed' };
  }
  if (before.sample !== undefined || after.sample !== undefined) {
    return pairSampled(key, before, after, identity);
  }
  const durationDeltaNs = delta(before.durationNs, after.durationNs);
  const unknownDeltaNs = delta(before.unknownNs, after.unknownNs);
  if (before.unknownNs !== '0' || after.unknownNs !== '0') {
    return { ...identity, disposition: 'partial-evidence', durationDeltaNs, unknownDeltaNs };
  }
  return {
    ...identity,
    disposition: 'comparable',
    durationDeltaNs,
    unknownDeltaNs,
    idleDeltaNs: delta(before.idleNs, after.idleNs),
    symbols: compareSymbols(before, after)
  };
}

function zeroRoutineRow(key, name) {
  return { key, name: name ?? key, preciseNs: 0n, lowerNs: 0n, upperNs: 0n, pointNs: 0n, hasSample: false };
}

function routineRanges(frame) {
  const rows = new Map();
  const ensure = (key, name) => {
    let row = rows.get(key);
    if (row === undefined) {
      row = zeroRoutineRow(key, name);
      rows.set(key, row);
    }
    if (name && (!row.name || row.name === key)) row.name = name;
    return row;
  };
  for (const symbol of frame.symbols ?? []) {
    const row = ensure(symbol.key, symbol.name);
    row.preciseNs += BigInt(symbol.ns);
  }
  for (const bound of frame.sample?.bounds ?? []) {
    const row = ensure(bound.key, bound.name);
    row.lowerNs += BigInt(bound.lowerNs);
    row.upperNs += BigInt(bound.upperNs);
    row.pointNs += BigInt(bound.pointNs);
    row.hasSample = true;
  }
  return rows;
}

function intervalPayload(row) {
  const lower = row.preciseNs + row.lowerNs;
  const upper = row.preciseNs + row.upperNs;
  const point = row.preciseNs + row.pointNs;
  const basis = row.hasSample ? (row.preciseNs > 0n ? 'mixed' : 'sampled') : 'precise-call';
  return {
    basis,
    preciseNs: row.preciseNs.toString(),
    lowerNs: lower.toString(),
    upperNs: upper.toString(),
    pointNs: point.toString()
  };
}

function signedDelta(before, after) {
  return (after - before).toString();
}

function pairSampled(key, before, after, identity) {
  const beforeRows = routineRanges(before);
  const afterRows = routineRanges(after);
  const keys = new Set([...beforeRows.keys(), ...afterRows.keys()]);
  const routines = [];
  const confirmed = [];
  const unconfirmed = [];
  for (const routineKey of keys) {
    const left = beforeRows.get(routineKey) ?? zeroRoutineRow(routineKey, afterRows.get(routineKey)?.name);
    const right = afterRows.get(routineKey) ?? zeroRoutineRow(routineKey, beforeRows.get(routineKey)?.name);
    const beforeRange = intervalPayload(left);
    const afterRange = intervalPayload(right);
    const beforeLower = BigInt(beforeRange.lowerNs);
    const beforeUpper = BigInt(beforeRange.upperNs);
    const afterLower = BigInt(afterRange.lowerNs);
    const afterUpper = BigInt(afterRange.upperNs);
    const classification = classifyIntervalChange(beforeLower, beforeUpper, afterLower, afterUpper);
    const pointDeltaNs = signedDelta(BigInt(beforeRange.pointNs), BigInt(afterRange.pointNs));
    const row = {
      key: routineKey,
      name: right.name !== routineKey ? right.name : left.name,
      before: beforeRange,
      after: afterRange,
      pointDeltaNs,
      rangeDeltaLowerNs: signedDelta(beforeLower, afterLower),
      rangeDeltaUpperNs: signedDelta(beforeUpper, afterUpper),
      classification
    };
    routines.push(row);
    const summary = {
      key: routineKey, name: row.name, classification,
      beforeRange: { lowerNs: beforeRange.lowerNs, upperNs: beforeRange.upperNs },
      afterRange: { lowerNs: afterRange.lowerNs, upperNs: afterRange.upperNs },
      pointDeltaNs
    };
    if (classification === 'confirmed-increase' || classification === 'confirmed-decrease') {
      confirmed.push(summary);
    } else if (classification === 'overlap-indeterminate') {
      unconfirmed.push({ ...summary, apparentSlower: BigInt(pointDeltaNs) > 0n });
    }
  }
  routines.sort((a, b) => compareText(a.key, b.key));
  const increases = confirmed.filter(row => row.classification === 'confirmed-increase');
  const decreases = confirmed.filter(row => row.classification === 'confirmed-decrease');
  let findingStatus = 'unchanged';
  if (increases.length > 0 && decreases.length === 0) {
    findingStatus = 'confirmed-slowdown';
  } else if (decreases.length > 0 && increases.length === 0) {
    findingStatus = 'confirmed-speedup';
  } else if (confirmed.length > 0) {
    findingStatus = 'mixed-confirmed';
  } else if (unconfirmed.some(row => row.apparentSlower)) {
    findingStatus = 'indeterminate-slowdown';
  } else if (unconfirmed.length > 0) {
    findingStatus = 'indeterminate';
  }
  return {
    ...identity,
    disposition: 'sampled-comparison',
    durationDeltaNs: delta(before.durationNs, after.durationNs),
    unknownDeltaNs: delta(before.unknownNs, after.unknownNs),
    idleDeltaNs: delta(before.idleNs, after.idleNs),
    evidenceBasis: { before: frameEvidenceBasis(before), after: frameEvidenceBasis(after) },
    boundaries: {
      before: { startSequence: before.startSequence, endSequence: before.endSequence,
        startNs: before.startNs, endNs: before.endNs },
      after: { startSequence: after.startSequence, endSequence: after.endSequence,
        startNs: after.startNs, endNs: after.endNs }
    },
    routines,
    finding: {
      status: findingStatus,
      confirmed,
      unconfirmed
    }
  };
}

export function compareReports(before, after) {
  expect(before.scenario === after.scenario && before.profile === after.profile,
    'INCOMPATIBLE_RUNS', 'compare requires the same scenario and profile');
  expect(before.run !== after.run, 'SAME_RUN', 'a run cannot be compared with itself');
  const baseline = uniqueFrames(before);
  const current = uniqueFrames(after);
  const keys = new Set([...baseline.keys(), ...current.keys()]);
  const counts = {
    comparable: 0,
    added: 0,
    missing: 0,
    incomplete: 0,
    'budget-changed': 0,
    'partial-evidence': 0,
    'sampled-comparison': 0
  };
  const findings = {
    'confirmed-slowdown': 0,
    'confirmed-speedup': 0,
    'mixed-confirmed': 0,
    'indeterminate-slowdown': 0,
    indeterminate: 0,
    unchanged: 0
  };
  const frames = [];
  for (const key of keys) {
    const row = pair(key, baseline.get(key), current.get(key));
    counts[row.disposition] = (counts[row.disposition] ?? 0) + 1;
    if (row.disposition === 'sampled-comparison') {
      findings[row.finding.status] += 1;
    }
    frames.push(row);
  }
  return {
    scenario: before.scenario,
    profile: before.profile,
    baselineRun: before.run,
    candidateRun: after.run,
    counts,
    findings,
    frames
  };
}
