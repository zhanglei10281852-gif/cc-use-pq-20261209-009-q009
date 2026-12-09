import { compareBig, compareText, decimal, expect, integer } from '../contracts.mjs';

export function selectFrames(report, options = {}) {
  const from = options.from === undefined ? 0n : decimal(options.from, 'window start');
  const to = options.to === undefined ? null : decimal(options.to, 'window end');
  const pid = options.pid === undefined ? null : integer(options.pid, 'process filter', 1);
  const thread = options.thread === undefined ? null : integer(options.thread, 'thread filter', 1);
  const verdict = options.verdict ?? null;
  expect(to === null || to > from, 'INVALID_WINDOW', 'window end must follow window start');
  expect(verdict === null || ['within-budget', 'attributed', 'uncertain', 'incomplete'].includes(verdict),
    'INVALID_FILTER', 'unknown frame verdict');
  const frames = report.frames.filter(frame => {
    const begin = BigInt(frame.startNs);
    const end = BigInt(frame.endNs);
    const inWindow = end === begin ?
      begin >= from && (to === null || begin < to) :
      end > from && (to === null || begin < to);
    return inWindow && (pid === null || frame.pid === pid) &&
      (thread === null || frame.thread === thread) && (verdict === null || frame.verdict === verdict);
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
    'partial-evidence': 0
  };
  const frames = [];
  for (const key of keys) {
    const row = pair(key, baseline.get(key), current.get(key));
    counts[row.disposition]++;
    frames.push(row);
  }
  return {
    scenario: before.scenario,
    profile: before.profile,
    baselineRun: before.run,
    candidateRun: after.run,
    counts,
    frames
  };
}
