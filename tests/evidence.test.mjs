import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { analyzeCapture } from '../src/analyze.mjs';
import { canonicalJson, sha256 } from '../src/contracts.mjs';
import { compareReports, selectFrames } from '../src/evidence/inspect.mjs';
import { packReport, publishBundle, readBundle, unpackReport } from '../src/evidence/bundle.mjs';
import { pageTimeline } from '../src/evidence/timeline.mjs';
import { explainFrame } from '../src/evidence/explain.mjs';
import { begin, end, enter, input, leave, map, report, reset, simpleFrame, unmap } from './support.mjs';

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'venue-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

function cli(...args) {
  return JSON.parse(execFileSync(process.execPath, ['bin/venue-trace.mjs', ...args], { encoding: 'utf8' }));
}

test('atomic publication handles concurrent retries and rejects distinct evidence at the same path', async t => {
  const directory = await temporary(t);
  const path = join(directory, 'sealed.json');
  const first = report(simpleFrame());
  const second = report(simpleFrame(20), 2n);
  const retries = await Promise.all([
    publishBundle(path, first),
    publishBundle(path, first),
    publishBundle(path, first)
  ]);
  assert.deepEqual(retries.map(row => row.state).sort(), ['saved', 'unchanged', 'unchanged']);
  assert.equal(new Set(retries.map(row => row.reportSha256)).size, 1);
  assert.deepEqual((await readBundle(path)).report, first);
  const original = await readFile(path);
  await assert.rejects(publishBundle(path, second), { code: 'BUNDLE_EXISTS' });
  assert.deepEqual(await readFile(path), original);
  assert.deepEqual(await readdir(directory), ['sealed.json']);
});

test('invalid preexisting files and modified evidence fail without committing another bundle', async t => {
  const directory = await temporary(t);
  const path = join(directory, 'sealed.json');
  const original = report(simpleFrame());
  await writeFile(path, 'something unrelated');
  await assert.rejects(publishBundle(path, original), { code: 'BAD_JSON' });
  assert.equal(await readFile(path, 'utf8'), 'something unrelated');
  assert.deepEqual(await readdir(directory), ['sealed.json']);
  const modified = packReport(original);
  modified.report.profile = 'different-profile';
  assert.throws(() => unpackReport(Buffer.from(JSON.stringify(modified))), { code: 'REPORT_HASH' });
});

test('report schema verifies sums, symbol evidence, frame verdict and counters even after rehashing', () => {
  const cases = [
    [report => { report.frames[0].idleNs = '99'; }, 'REPORT_DURATION'],
    [report => { report.frames[0].symbols[0].mappings = []; }, 'REPORT_SYMBOL'],
    [report => { report.frames[0].symbols[0].key = 'other'; }, 'REPORT_SYMBOL'],
    [report => { report.frames[0].leadingSymbol = null; }, 'REPORT_VERDICT'],
    [report => { report.counts.closed = 0; }, 'REPORT_COUNTS'],
    [report => { report.frames[0].startSequence = 0; }, 'INVALID_SCHEMA']
  ];
  for (const [change, code] of cases) {
    const value = packReport(report(simpleFrame()));
    change(value.report);
    value.reportSha256 = sha256(canonicalJson(value.report));
    assert.throws(() => unpackReport(Buffer.from(JSON.stringify(value))), { code });
  }
});

test('window selection keeps whole frames and treats point events consistently', () => {
  const result = report([
    ...simpleFrame(),
    begin(18, 2, 4),
    end(18, 2),
    begin(18, 1, 4, { thread: 2 }),
    end(22, 1, { thread: 2 }),
    begin(30, 3),
    end(34, 3)
  ]);
  const window = selectFrames(result, { from: '14', to: '30' });
  assert.deepEqual(window.frames.map(frame => [frame.id, frame.thread]), [['2', 1], ['1', 2]]);
  assert.equal(window.frames[1].endNs, '22');
  assert.deepEqual(selectFrames(result, { from: '18', thread: 2 }).frames.map(x => x.id), ['1']);
  assert.deepEqual(selectFrames(result, { from: '13', to: '14', verdict: 'attributed' })
    .frames.map(x => x.durationNs), ['13']);
  assert.equal(selectFrames(result, { pid: 2 }).frames.length, 0);
  assert.throws(() => selectFrames(result, { from: '30', to: '30' }), { code: 'INVALID_WINDOW' });
  assert.throws(() => selectFrames(result, { verdict: 'matched' }), { code: 'INVALID_FILTER' });
});

test('comparison separates incomplete, missing, new and changed-budget frames', () => {
  const first = report([
    ...simpleFrame(),
    begin(16, 2),
    end(20, 2),
    begin(22, 3),
    end(25, 3),
    begin(27, 4)
  ]);
  const second = report([
    ...simpleFrame(25, { base: 0x2000 }),
    begin(27, 2, 12),
    end(34, 2),
    begin(37, 4),
    end(39, 4),
    begin(41, 5),
    end(42, 5)
  ], 2n);
  const comparison = compareReports(first, second);
  assert.deepEqual(comparison.frames.map(row => row.disposition),
    ['comparable', 'budget-changed', 'missing', 'incomplete', 'added']);
  assert.equal(comparison.frames[0].durationDeltaNs, '12');
  assert.equal(comparison.frames[0].symbols[0].deltaNs, '12');
  assert.equal(comparison.frames[0].symbols[0].key, first.frames[0].symbols[0].key);
  assert.equal(comparison.counts.comparable, 1);
  assert.equal(comparison.counts['partial-evidence'], 0);
});

test('uncertain evidence supports duration comparisons without symbol deltas', () => {
  const first = report(simpleFrame());
  const second = report([
    map(0),
    begin(1),
    enter(2, 0x1010, { sequence: 6 }),
    end(19, 1, { sequence: 7 })
  ], 2n);
  const [line] = compareReports(first, second).frames;
  assert.equal(line.disposition, 'partial-evidence');
  assert.equal(line.durationDeltaNs, '5');
  assert.equal(line.unknownDeltaNs, '18');
  assert.equal(Object.hasOwn(line, 'symbols'), false);
  assert.throws(() => compareReports(first, first), { code: 'SAME_RUN' });
  assert.throws(() => compareReports(first, { ...second, profile: 'another' }), { code: 'INCOMPATIBLE_RUNS' });
});

test('timeline pages keep earlier mappings, global loss, scope and actual cursor', () => {
  const { capture, manifest } = input([
    map(0),
    begin(1),
    enter(2, 0x1010, { thread: 2 }),
    enter(3),
    leave(5),
    reset(7, { sequence: 9 }),
    enter(8, 0x1010, { sequence: 10 }),
    end(9, 1, { sequence: 11 })
  ]);
  const options = { thread: 1, from: '2', limit: 2 };
  const first = pageTimeline(capture, manifest, options);
  assert.deepEqual(first.records.map(row => row.sequence), [4, 5]);
  assert.equal(first.records[0].mappingSequence, 1);
  assert.equal(first.records[0].addressSymbol.name, 'decode');
  assert.equal(first.nextAfter, 5);
  const second = pageTimeline(capture, manifest, { ...options, after: first.nextAfter });
  assert.deepEqual(second.records.map(row => row.kind), ['loss', 'reset']);
  assert.equal(second.records[0].lastSequence, 8);
  assert.equal(second.nextAfter, 9);
  const final = pageTimeline(capture, manifest, { ...options, after: second.nextAfter });
  assert.deepEqual(final.records.map(row => row.sequence), [10, 11]);
  assert.equal(final.records[0].unavailable, 'unmapped');
  assert.equal(final.nextAfter, null);
  assert.throws(() => pageTimeline(capture, manifest, { limit: 501 }), { code: 'INVALID_SCHEMA' });
});

test('explain joins a frozen frame to historical mapping records before and inside its window', () => {
  const { capture, manifest } = input([
    map(0),
    enter(1),
    begin(3),
    unmap(5),
    map(8, 0x1000, { a: 2 }),
    enter(9),
    leave(14),
    leave(20),
    end(22)
  ]);
  const bundle = packReport(analyzeCapture(capture, manifest));
  const options = { pid: 1, thread: 1, frame: '1' };
  const proof = explainFrame(bundle, capture, manifest, options);
  assert.equal(proof.opening.record, 3);
  assert.equal(proof.closure.record, 9);
  assert.deepEqual(proof.mappings.map(row => [row.record, row.symbols[0].name]), [
    [1, 'decode'],
    [5, 'blend']
  ]);
  assert.deepEqual(proof.gaps, []);
  assert.throws(() => explainFrame(bundle, capture, manifest, { ...options, frame: '2' }),
    { code: 'FRAME_NOT_FOUND' });
  const other = input(simpleFrame());
  assert.throws(() => explainFrame(bundle, other.capture, other.manifest, options),
    { code: 'REPLAY_MISMATCH' });
});

test('CLI accepts paths with spaces, verifies content from disk and rejects colliding options', async t => {
  const directory = await temporary(t);
  const raw = join(directory, 'actual data.vtr');
  const metadata = join(directory, 'image names.json');
  const bundle = join(directory, 'case evidence.json');
  const { capture, manifest } = input(simpleFrame());
  await Promise.all([writeFile(raw, capture), writeFile(metadata, manifest)]);
  assert.equal(cli('analyze', raw, metadata, '--out', bundle).state, 'saved');
  assert.equal(cli('verify', bundle, raw, metadata).status, 'verified');
  assert.equal(cli('show', bundle, '--pid', '1').frames[0].verdict, 'attributed');
  assert.equal(cli('timeline', raw, metadata, '--limit', '1').nextAfter, 1);
  const proof = cli('explain', bundle, raw, metadata, '--pid', '1', '--thread', '1', '--frame', '1');
  assert.equal(proof.mappings[0].image, 'player-a');
  const duplicate = spawnSync(process.execPath,
    ['bin/venue-trace.mjs', 'show', bundle, '--pid', '1', '--pid', '2'], { encoding: 'utf8' });
  assert.equal(duplicate.status, 2);
  assert.equal(JSON.parse(duplicate.stderr).error, 'USAGE');
});
