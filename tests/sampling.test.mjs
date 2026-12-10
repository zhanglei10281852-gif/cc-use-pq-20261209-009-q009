import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { analyzeCapture } from '../src/analyze.mjs';
import { encodeCapture, openCapture } from '../src/capture/format.mjs';
import { canonicalJson, sha256 } from '../src/contracts.mjs';
import { packReport, unpackReport } from '../src/evidence/bundle.mjs';
import { compareReports, selectFrames } from '../src/evidence/inspect.mjs';
import { pageTimeline } from '../src/evidence/timeline.mjs';
import { explainFrame } from '../src/evidence/explain.mjs';
import {
  begin, end, enter, input, leave, map, report, sample, unmap
} from './support.mjs';

const GOLDEN_SIMPLE_REPORT_SHA = '758444d3b1fe29e729f8b1e7e8750c8fefedc3fb6b44362d927e1bf3f0c7c9c7';

function cli(...args) {
  return JSON.parse(execFileSync(process.execPath, ['bin/venue-trace.mjs', ...args], { encoding: 'utf8' }));
}

test('sample records use event type 8 in the unchanged 48-byte framing', () => {
  const bytes = encodeCapture(1n, [map(0), begin(1), sample(2, 0x1030), end(9)]);
  assert.equal(bytes[32], 1); // map
  assert.equal(bytes[32 + 2 * 48], 8); // sample is the third record
  const decoded = [...openCapture(bytes).records()].filter(row => row.kind === 'sample');
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0].a, 0x1030n);
  assert.equal(decoded[0].thread, 1);
  assert.throws(() => encodeCapture(1n, [{ kind: 'sample', tick: 1, thread: 1, a: 0n }]),
    { code: 'TRACE_EVENT' });
});

test('precise-only traces keep the exact sealed report contract and hash', () => {
  const result = report([
    map(0),
    begin(1, 1, 10),
    enter(2, 0x1010),
    leave(13, 0x1010),
    end(14, 1)
  ]);
  assert.equal(packReport(result).reportSha256, GOLDEN_SIMPLE_REPORT_SHA);
  assert.equal(sha256(canonicalJson(result)), GOLDEN_SIMPLE_REPORT_SHA);
  const frame = result.frames[0];
  assert.equal(Object.hasOwn(frame, 'sample'), false);
  assert.deepEqual(Object.keys(frame), [
    'pid', 'thread', 'id', 'startSequence', 'endSequence', 'startNs', 'endNs',
    'durationNs', 'budgetNs', 'idleNs', 'unknownNs', 'unknownByReason', 'symbols',
    'leadingSymbol', 'status', 'verdict'
  ]);
  // The sealed bundle round-trips through the strict schema unchanged.
  const bundle = packReport(result);
  assert.deepEqual(unpackReport(Buffer.from(JSON.stringify(bundle))).report, result);
});

test('mixed frame preserves precise attribution and gives bounded sample ranges', () => {
  const { capture, manifest } = input([
    map(0),
    begin(1, 1, 100),
    enter(2, 0x1010),
    leave(4, 0x1010),
    sample(6, 0x1030),
    sample(20, 0x1030),
    sample(34, 0x1030),
    end(40, 1)
  ], 12n);
  const result = analyzeCapture(capture, manifest);
  const frame = result.frames[0];

  // Precise-covered interval keeps its exact identity and duration.
  assert.deepEqual(frame.symbols.map(symbol => [symbol.name, symbol.ns, symbol.mappings]),
    [['decode', '2', [1]]]);
  assert.equal(frame.idleNs, '1');
  assert.equal(frame.unknownNs, '0');

  // Sample-only intervals are a coverage bucket, not booked symbol time.
  assert.equal(frame.sample.records, 3);
  assert.equal(frame.sample.coverageNs, '36');
  assert.equal(frame.symbols.reduce((sum, s) => sum + BigInt(s.ns), 0n) +
    BigInt(frame.idleNs) + BigInt(frame.unknownNs) + BigInt(frame.sample.coverageNs),
  BigInt(frame.durationNs));

  const bound = frame.sample.bounds[0];
  assert.equal(bound.name, 'compose');
  assert.equal(bound.key, 'a'.repeat(64) + ':30');
  assert.equal(bound.lowerNs, '28'); // last sample (34) - first sample (6)
  assert.equal(bound.upperNs, '36'); // right anchor end(40) - left anchor leave(4)
  assert.equal(bound.pointNs, '32'); // bound midpoint
  assert.equal(bound.samples, 3);
  assert.equal(bound.calls, 1);
  assert.equal(bound.evidence[0].split, null);
  assert.ok(BigInt(bound.lowerNs) <= BigInt(bound.pointNs) &&
    BigInt(bound.pointNs) <= BigInt(bound.upperNs));

  // The report survives sealing and strict verification.
  const bundle = packReport(result);
  assert.equal(unpackReport(Buffer.from(JSON.stringify(bundle))).reportSha256, bundle.reportSha256);

  const page = pageTimeline(capture, manifest, { thread: 1, limit: 20 });
  const sampleRow = page.records.find(row => row.kind === 'sample');
  assert.equal(sampleRow.addressSymbol.name, 'compose');
  assert.equal(sampleRow.mappingSequence, 1);
  assert.equal(sampleRow.boundary, 'sample');
});

test('a single sample hit has a zero lower bound and an honest bracket upper bound', () => {
  const result = report([
    map(0),
    begin(1, 1, 100),
    sample(5, 0x1030),
    end(9, 1)
  ]);
  const frame = result.frames[0];
  assert.equal(frame.sample.coverageNs, '8');
  const bound = frame.sample.bounds[0];
  assert.equal(bound.lowerNs, '0');
  assert.equal(bound.upperNs, '8'); // [begin@1, end@9]
  assert.equal(bound.pointNs, '4');
  assert.equal(bound.calls, 1);
  assert.equal(frame.verdict, 'within-budget');
});

test('unload and address reuse inside a sampling gap split same-address samples', () => {
  const records = [
    map(0, 0x1000, { sequence: 1 }),
    begin(1, 1, 100, { sequence: 2 }),
    sample(5, 0x1030, { sequence: 3 }),
    unmap(10, 0x1000, { sequence: 4 }),
    map(12, 0x1000, { a: 1, sequence: 5 }),
    sample(18, 0x1030, { sequence: 6 }),
    end(25, 1, { sequence: 7 })
  ];
  const { capture, manifest } = input(records, 13n);
  const result = analyzeCapture(capture, manifest);
  const frame = result.frames[0];
  assert.equal(frame.sample.records, 2);
  assert.equal(frame.sample.groups.length, 2);
  assert.deepEqual(frame.sample.groups.map(group => [group.mappingSequence, group.split]),
    [[1, null], [5, 'mapping-reuse']]);

  const bound = frame.sample.bounds.find(row => row.key === 'a'.repeat(64) + ':30');
  assert.equal(bound.calls, 2);
  assert.equal(bound.samples, 2);
  // Two single-hit instances each contribute lower 0; uppers 17 and 20.
  assert.equal(bound.lowerNs, '0');
  assert.equal(bound.upperNs, '37');
  assert.deepEqual(bound.evidence.map(row => [row.firstSequence, row.lastSequence, row.lowerNs, row.upperNs]),
    [[3, 3, '0', '17'], [6, 6, '0', '20']]);

  const bundle = packReport(result);
  const proof = explainFrame(bundle, capture, manifest, { pid: 1, thread: 1, frame: '1' });
  assert.equal(proof.sampling.reuseBreaks.length, 1);
  const reuse = proof.sampling.reuseBreaks[0];
  assert.equal(reuse.mergedAsOneCall, false);
  assert.equal(reuse.virtualAddress, '1030');
  assert.equal(reuse.before.mappingSequence, 1);
  assert.equal(reuse.after.mappingSequence, 5);
  assert.equal(reuse.unmap.sequence, 4);
  assert.equal(reuse.map.sequence, 5);
});

test('missing sample periods become capture gaps and break sample groups', () => {
  const result = report([
    map(0, 0x1000, { sequence: 1 }),
    begin(1, 1, 5, { sequence: 2 }),
    sample(2, 0x1030, { sequence: 3 }),
    sample(30, 0x1030, { sequence: 7 }), // sequences 4..6 missing
    end(40, 1, { sequence: 8 })
  ], 14n);
  const frame = result.frames[0];
  assert.equal(result.quality.missingSequences, 3);
  assert.deepEqual(frame.unknownByReason, [{ reason: 'capture-gap', ns: '28' }]);
  assert.equal(frame.unknownNs, '28');
  assert.equal(frame.sample.groups[1].split, 'capture-gap');
  assert.equal(frame.sample.coverageNs, '11'); // [1,2) + [30,40)
  assert.equal(frame.verdict, 'uncertain');
});

test('compare confirms a slowdown only when uncertainty ranges are disjoint', () => {
  const early = report([
    map(0),
    begin(1, 1, 5),
    enter(2, 0x1030),
    leave(12, 0x1030),
    end(13, 1)
  ], 21n);
  // Candidate range [12,29]: its lower bound already exceeds the exact baseline 10.
  const confirmedLate = report([
    map(0),
    begin(1, 1, 5),
    sample(14, 0x1030),
    sample(26, 0x1030),
    end(30, 1)
  ], 22n);
  const confirmed = compareReports(early, confirmedLate);
  const row = confirmed.frames[0];
  assert.equal(row.disposition, 'sampled-comparison');
  assert.equal(row.finding.status, 'confirmed-slowdown');
  const routine = row.routines.find(r => r.key === 'a'.repeat(64) + ':30');
  assert.equal(routine.classification, 'confirmed-increase');
  assert.equal(routine.before.basis, 'precise-call');
  assert.equal(routine.after.basis, 'sampled');
  assert.equal(routine.after.lowerNs, '12');
  assert.equal(routine.after.upperNs, '29');
  assert.equal(confirmed.findings['confirmed-slowdown'], 1);

  // Indeterminate case: sampled range [10,20] touches the precise exact 10, so
  // equality remains possible even though the midpoint point estimate is 15.
  const apparentLate = report([
    map(0),
    begin(0, 1, 5),
    sample(2, 0x1030),
    sample(12, 0x1030),
    end(20, 1)
  ], 23n);
  const apparent = compareReports(early, apparentLate);
  const apparentRow = apparent.frames[0];
  assert.equal(apparentRow.finding.status, 'indeterminate-slowdown');
  const apparentRoutine = apparentRow.routines.find(r => r.key === 'a'.repeat(64) + ':30');
  assert.equal(apparentRoutine.classification, 'overlap-indeterminate');
  assert.equal(apparentRoutine.before.lowerNs, '10');
  assert.equal(apparentRoutine.before.upperNs, '10');
  assert.equal(apparentRoutine.after.lowerNs, '10');
  assert.equal(apparentRoutine.after.upperNs, '20');
  assert.equal(apparentRoutine.pointDeltaNs, '5');
  assert.equal(apparentRow.finding.unconfirmed[0].apparentSlower, true);
  assert.equal(apparent.findings['indeterminate-slowdown'], 1);
});

test('compare of two precise reports keeps the legacy comparable contract', () => {
  const first = report(simpleFrameLike(), 31n);
  const second = report([
    map(0, 0x2000),
    begin(1, 1, 10),
    enter(2, 0x2010),
    leave(25, 0x2010),
    end(26, 1)
  ], 32n, { changes: { images: [
    { id: 1, buildId: 'a'.repeat(64), name: 'player-a', symbols: [
      { offset: '10', size: '20', name: 'decode' },
      { offset: '30', size: '20', name: 'compose' }
    ] }
  ] } });
  const comparison = compareReports(first, second);
  const row = comparison.frames[0];
  assert.equal(row.disposition, 'comparable');
  assert.equal(row.symbols[0].name, 'decode');
  assert.equal(row.symbols[0].deltaNs, '12');
  assert.equal(row.finding, undefined);
  assert.equal(comparison.counts['sampled-comparison'], 0);
});

function simpleFrameLike() {
  return [
    map(0),
    begin(1, 1, 10),
    enter(2, 0x1010),
    leave(13, 0x1010),
    end(14, 1)
  ];
}

test('show can filter frames by evidence basis', () => {
  const mixed = report([
    map(0),
    begin(1, 1, 100),
    enter(2, 0x1010),
    leave(4, 0x1010),
    sample(6, 0x1030),
    sample(20, 0x1030),
    end(40, 1)
  ], 41n);
  const precise = report(simpleFrameLike(), 42n);
  const merged = { ...mixed, frames: [...mixed.frames, ...precise.frames] };
  assert.equal(selectFrames(merged, { basis: 'mixed' }).frames.length, 1);
  assert.equal(selectFrames(merged, { basis: 'sampled' }).frames.length, 0);
  assert.equal(selectFrames(merged, { basis: 'precise-call' }).frames.length, 1);
  assert.throws(() => selectFrames(merged, { basis: 'guessed' }), { code: 'INVALID_FILTER' });
});

test('schema rejects tampered sample bounds and evidence sums', () => {
  const trace = () => report([
    map(0),
    begin(1, 1, 100),
    sample(6, 0x1030),
    sample(20, 0x1030),
    end(40, 1)
  ], 51n);
  const tamper = (mutate, code = 'REPORT_SAMPLE') => {
    const value = packReport(trace());
    mutate(value.report.frames[0].sample);
    value.reportSha256 = sha256(canonicalJson(value.report));
    assert.throws(() => unpackReport(Buffer.from(JSON.stringify(value))), { code });
  };
  tamper(sample => { sample.bounds[0].upperNs = '1'; });
  tamper(sample => { sample.bounds[0].evidence[0].lowerNs = '999'; });
  tamper(sample => { sample.coverageNs = '9999'; }, 'REPORT_DURATION');
  tamper(sample => { sample.bounds[0].key = 'other'; });
  tamper(sample => { sample.groups[0].pointNs = '123'; });
});

test('CLI analyzes, seals, verifies, compares and explains a mixed performance', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'venue-sampling-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const early = input([
    map(0), begin(1, 1, 5), enter(2, 0x1030), leave(12, 0x1030), end(13, 1)
  ], 61n);
  const late = input([
    map(0), begin(1, 1, 5), sample(14, 0x1030), sample(26, 0x1030), end(30, 1)
  ], 62n);
  const earlyRaw = join(directory, 'early.vtr');
  const earlyManifest = join(directory, 'early.json');
  const lateRaw = join(directory, 'late.vtr');
  const lateManifest = join(directory, 'late.json');
  const earlyBundle = join(directory, 'early.evidence.json');
  const lateBundle = join(directory, 'late.evidence.json');
  await Promise.all([
    writeFile(earlyRaw, early.capture), writeFile(earlyManifest, early.manifest),
    writeFile(lateRaw, late.capture), writeFile(lateManifest, late.manifest)
  ]);
  assert.equal(cli('analyze', earlyRaw, earlyManifest, '--out', earlyBundle).state, 'saved');
  const savedLate = cli('analyze', lateRaw, lateManifest, '--out', lateBundle);
  assert.equal(savedLate.state, 'saved');
  assert.equal(cli('verify', lateBundle, lateRaw, lateManifest).status, 'verified');
  const comparison = cli('compare', earlyBundle, lateBundle);
  assert.equal(comparison.frames[0].disposition, 'sampled-comparison');
  assert.equal(comparison.frames[0].finding.status, 'confirmed-slowdown');
  const shown = cli('show', lateBundle, '--basis', 'sampled');
  assert.equal(shown.frames.length, 1);
  const timeline = cli('timeline', lateRaw, lateManifest, '--limit', '10');
  assert.ok(timeline.records.some(row => row.kind === 'sample' && row.addressSymbol.name === 'compose'));
  const proof = cli('explain', lateBundle, lateRaw, lateManifest, '--pid', '1', '--thread', '1', '--frame', '1');
  assert.equal(proof.frame.sample.bounds[0].name, 'compose');
  assert.equal(proof.sampling.samples.length, 2);
  assert.equal(proof.opening.kind, 'begin');
  assert.equal(proof.closure.kind, 'end');
});

test('regime switches back and forth inside one frame keep both ledgers coherent', () => {
  const result = report([
    map(0),
    begin(1, 1, 100),
    enter(2, 0x1010),
    leave(5, 0x1010),
    sample(8, 0x1030),
    sample(12, 0x1030),
    enter(15, 0x1010),
    leave(18, 0x1010),
    sample(21, 0x1030),
    end(24, 1)
  ], 71n);
  const frame = result.frames[0];
  // Precise intervals [2,5) and [15,18) stay exact under decode identity.
  assert.deepEqual(frame.symbols.map(symbol => [symbol.name, symbol.ns]), [['decode', '6']]);
  assert.equal(frame.idleNs, '1'); // [begin@1, first enter@2)
  assert.equal(frame.sample.coverageNs, '16');
  assert.equal(
    frame.symbols.reduce((sum, s) => sum + BigInt(s.ns), 0n) + BigInt(frame.idleNs) +
    BigInt(frame.unknownNs) + BigInt(frame.sample.coverageNs),
    BigInt(frame.durationNs)
  );
  const bound = frame.sample.bounds[0];
  assert.equal(bound.name, 'compose');
  assert.equal(bound.calls, 2);
  assert.equal(bound.lowerNs, '4'); // group1 span 12-8; group2 is a single hit
  assert.equal(bound.upperNs, '16'); // group1 bracket 15-5=10; group2 bracket 24-18=6
  assert.deepEqual(bound.evidence.map(row => [row.split, row.lowerNs, row.upperNs]),
    [[null, '4', '10'], ['precise-boundary', '0', '6']]);
});

test('samples are associated per process and thread like precise records', () => {
  const { capture, manifest } = input([
    map(0),
    begin(1, 1, 100, { thread: 1 }),
    begin(2, 1, 100, { thread: 2 }),
    sample(5, 0x1030, { thread: 1 }),
    sample(6, 0x1030, { thread: 2 }),
    end(10, 1, { thread: 1 }),
    end(11, 1, { thread: 2 })
  ], 72n);
  const result = analyzeCapture(capture, manifest);
  assert.equal(result.frames.length, 2);
  const byThread = new Map(result.frames.map(frame => [frame.thread, frame]));
  assert.equal(byThread.get(1).sample.records, 1);
  assert.equal(byThread.get(2).sample.records, 1);
  assert.equal(byThread.get(2).sample.bounds[0].name, 'compose');
  assert.equal(byThread.get(1).sample.bounds[0].upperNs, '9');
  assert.equal(byThread.get(2).sample.bounds[0].upperNs, '9');
  const page = pageTimeline(capture, manifest, { thread: 2, limit: 20 });
  assert.deepEqual(page.records.filter(row => row.kind === 'sample').map(row => row.sequence), [5]);
});

test('encoder accepts numeric event codes for sampling points', () => {
  const bytes = encodeCapture(1n, [{ kind: 8, tick: 7, pid: 1, thread: 1, a: 0x1030 }]);
  const sample = [...openCapture(bytes).records()].find(row => row.kind === 'sample');
  assert.equal(sample.tick, 7n);
  assert.equal(sample.a, 0x1030n);
});
