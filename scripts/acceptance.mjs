import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/contracts.mjs';

const directory = await mkdtemp(join(tmpdir(), 'venue-acceptance-'));
const binary = join(directory, 'playback');
const options = { timeout: 15000, maxBuffer: 1024 * 1024 };
const cli = (...args) => JSON.parse(execFileSync(process.execPath,
  ['bin/venue-trace.mjs', ...args], options));

function readSymbols() {
  const wanted = new Set(['blend_scene', 'prepare_scene']);
  const output = execFileSync('nm', ['-n', '-S', '--defined-only', binary], {
    ...options,
    encoding: 'utf8'
  });
  const symbols = [];
  for (const line of output.split('\n')) {
    const [address, size, type, name] = line.trim().split(/\s+/);
    if (type !== 'T' || !wanted.has(name)) continue;
    symbols.push({
      offset: BigInt('0x' + address).toString(16),
      size: BigInt('0x' + size).toString(16),
      name
    });
  }
  assert.equal(symbols.length, wanted.size);
  return symbols;
}

async function collect(mode, run, buildId, symbols) {
  const raw = join(directory, mode + '.vtr');
  const manifest = join(directory, mode + '.json');
  const bundle = join(directory, mode + '.evidence.json');
  const capture = execFileSync(binary, [mode, run], options);
  await writeFile(raw, capture);
  await writeFile(manifest, JSON.stringify({
    format: 'venue-manifest/1',
    run,
    scenario: 'immersive-rehearsal',
    profile: 'stage-a',
    captureSha256: sha256(capture),
    images: [{ id: 1, name: 'playback', buildId, symbols }]
  }));
  const saved = cli('analyze', raw, manifest, '--out', bundle);
  assert.equal(saved.state, 'saved');
  assert.equal(cli('verify', bundle, raw, manifest).reportSha256, saved.reportSha256);
  const evidence = cli('explain', bundle, raw, manifest, '--pid', '1', '--thread', '1', '--frame', '1');
  assert.equal(evidence.opening.kind, 'begin');
  assert.equal(evidence.closure.kind, 'end');
  assert.equal(evidence.mappings[0].buildId, buildId);
  const timeline = cli('timeline', raw, manifest, '--thread', '1', '--limit', '3');
  assert.equal(timeline.records[0].kind, 'map');
  assert.equal(timeline.records[2].addressSymbol.name, 'prepare_scene');
  assert.equal(timeline.nextAfter, 3);
  const shown = cli('show', bundle, '--thread', '1');
  assert.equal(shown.frames.length, 2);
  return { bundle, raw, manifest, frames: shown.frames };
}

try {
  execFileSync('gcc', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-O0',
    '-fPIE', '-pie', 'tests/native/playback.c', '-ldl', '-o', binary], options);
  const buildId = sha256(await readFile(binary));
  const symbols = readSymbols();
  const normal = await collect('normal', '11', buildId, symbols);
  const slow = await collect('slow', '12', buildId, symbols);
  const lost = await collect('lost', '13', buildId, symbols);
  const sampled = await collect('sample', '14', buildId, symbols);
  const reused = await collect('reuse', '15', buildId, symbols);
  assert.equal(normal.frames[0].verdict, 'within-budget');
  assert.equal(slow.frames[0].verdict, 'attributed');
  assert.equal(slow.frames[0].symbols[0].name, 'blend_scene');
  assert.equal(lost.frames[0].verdict, 'uncertain');
  assert.ok(BigInt(lost.frames[0].unknownNs) > 40000000n);
  assert.equal(lost.frames[1].unknownNs, '0');
  assert.equal(lost.frames[1].verdict, 'within-budget');

  // Mixed precise + sampled performance: the precise prefix keeps its symbol,
  // while the sampled blend is reported as bounded ranges, never exact time.
  const sampleFrame = sampled.frames[0];
  assert.ok(sampleFrame.sample !== undefined);
  assert.equal(sampleFrame.sample.records, 11);
  const sampleBound = sampleFrame.sample.bounds.find(row => row.name === 'blend_scene');
  assert.ok(sampleBound !== undefined);
  assert.ok(BigInt(sampleBound.lowerNs) > 60000000n, 'sampled lower bound must cover the long pause');
  assert.ok(BigInt(sampleBound.upperNs) >= BigInt(sampleBound.lowerNs));
  assert.equal(sampleBound.calls, 1);
  assert.equal(sampleFrame.verdict, 'attributed');
  assert.equal(sampleFrame.leadingSymbol, sampleBound.key);
  assert.ok(sampleFrame.symbols.some(row => row.name === 'prepare_scene'));

  // Address reuse across an unload/remap splits the two same-PC samples.
  const reuseFrame = reused.frames[0];
  const reuseBound = reuseFrame.sample.bounds.find(row => row.name === 'blend_scene');
  assert.equal(reuseBound.calls, 2);
  assert.deepEqual(reuseBound.evidence.map(row => row.split), [null, 'mapping-reuse']);
  const reuseProof = cli('explain', reused.bundle, reused.raw, reused.manifest,
    '--pid', '1', '--thread', '1', '--frame', '1');
  assert.equal(reuseProof.sampling.reuseBreaks.length, 1);
  assert.equal(reuseProof.sampling.reuseBreaks[0].mergedAsOneCall, false);
  assert.equal(reuseProof.sampling.reuseBreaks[0].unmap.sequence, 6);
  assert.equal(reuseProof.sampling.reuseBreaks[0].map.sequence, 7);

  const comparison = cli('compare', normal.bundle, slow.bundle);
  const partial = cli('compare', normal.bundle, lost.bundle);
  const sampleComparison = cli('compare', normal.bundle, sampled.bundle);
  const reuseComparison = cli('compare', normal.bundle, reused.bundle);
  assert.equal(comparison.counts.comparable, 2);
  assert.equal(comparison.frames[0].symbols[0].name, 'blend_scene');
  assert.ok(BigInt(comparison.frames[0].durationDeltaNs) > 40000000n);
  assert.equal(partial.frames[0].disposition, 'partial-evidence');
  assert.equal(partial.frames[0].symbols, undefined);
  assert.equal(sampleComparison.counts['sampled-comparison'], 1);
  assert.equal(sampleComparison.counts.comparable, 1);
  const sampleRow = sampleComparison.frames.find(row => row.key === '1/1/1');
  assert.equal(sampleRow.disposition, 'sampled-comparison');
  const sampleRoutine = sampleRow.routines.find(row => row.name === 'blend_scene');
  assert.equal(sampleRoutine.classification, 'confirmed-increase');
  assert.equal(sampleRoutine.before.basis, 'precise-call');
  assert.equal(sampleRoutine.after.basis, 'sampled');
  assert.ok(sampleRow.finding.confirmed.some(row =>
    row.key === sampleRoutine.key && row.classification === 'confirmed-increase'));
  // The reuse run uses two single hits around an unmap/remap: the blend range
  // starts at zero and overlaps the precise normal duration, so the apparent
  // slowdown must remain unconfirmed even though the point estimate is larger.
  const reuseRow = reuseComparison.frames.find(row => row.key === '1/1/1');
  assert.equal(reuseRow.disposition, 'sampled-comparison');
  const reuseBlend = reuseRow.routines.find(row => row.name === 'blend_scene');
  assert.equal(reuseBlend.classification, 'overlap-indeterminate');
  assert.ok(BigInt(reuseBlend.pointDeltaNs) > 0n);
  assert.ok(reuseRow.finding.unconfirmed.some(row =>
    row.key === reuseBlend.key && row.apparentSlower === true));
  process.stdout.write(JSON.stringify({
    normal: normal.frames.map(({ id, durationNs, verdict }) => ({ id, durationNs, verdict })),
    slow: slow.frames.map(({ id, durationNs, verdict, leadingSymbol }) =>
      ({ id, durationNs, verdict, leadingSymbol })),
    lost: lost.frames.map(({ id, durationNs, verdict, unknownNs }) =>
      ({ id, durationNs, verdict, unknownNs })),
    sampled: sampled.frames.map(frame => ({
      id: frame.id, durationNs: frame.durationNs, verdict: frame.verdict,
      sampleRecords: frame.sample?.records ?? 0,
      bounds: (frame.sample?.bounds ?? []).map(bound => ({
        name: bound.name, lowerNs: bound.lowerNs, upperNs: bound.upperNs,
        pointNs: bound.pointNs, calls: bound.calls
      }))
    })),
    reuse: reused.frames.map(frame => ({
      id: frame.id, verdict: frame.verdict,
      bounds: (frame.sample?.bounds ?? []).map(bound => ({
        name: bound.name, lowerNs: bound.lowerNs, upperNs: bound.upperNs, calls: bound.calls,
        splits: bound.evidence.map(row => row.split)
      }))
    })),
    slowComparison: comparison.frames[0],
    lostComparison: partial.frames[0],
    sampledComparison: sampleRow,
    reuseComparison: reuseRow
  }, null, 2) + '\n');
} finally {
  await rm(directory, { recursive: true, force: true });
}
