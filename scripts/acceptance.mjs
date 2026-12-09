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
  return { bundle, frames: shown.frames };
}

try {
  execFileSync('gcc', ['-std=c17', '-Wall', '-Wextra', '-Werror', '-O0',
    '-fPIE', '-pie', 'tests/native/playback.c', '-ldl', '-o', binary], options);
  const buildId = sha256(await readFile(binary));
  const symbols = readSymbols();
  const normal = await collect('normal', '11', buildId, symbols);
  const slow = await collect('slow', '12', buildId, symbols);
  const lost = await collect('lost', '13', buildId, symbols);
  assert.equal(normal.frames[0].verdict, 'within-budget');
  assert.equal(slow.frames[0].verdict, 'attributed');
  assert.equal(slow.frames[0].symbols[0].name, 'blend_scene');
  assert.equal(lost.frames[0].verdict, 'uncertain');
  assert.ok(BigInt(lost.frames[0].unknownNs) > 40000000n);
  assert.equal(lost.frames[1].unknownNs, '0');
  assert.equal(lost.frames[1].verdict, 'within-budget');
  const comparison = cli('compare', normal.bundle, slow.bundle);
  const partial = cli('compare', normal.bundle, lost.bundle);
  assert.equal(comparison.counts.comparable, 2);
  assert.equal(comparison.frames[0].symbols[0].name, 'blend_scene');
  assert.ok(BigInt(comparison.frames[0].durationDeltaNs) > 40000000n);
  assert.equal(partial.frames[0].disposition, 'partial-evidence');
  assert.equal(partial.frames[0].symbols, undefined);
  process.stdout.write(JSON.stringify({
    normal: normal.frames.map(({ id, durationNs, verdict }) => ({ id, durationNs, verdict })),
    slow: slow.frames.map(({ id, durationNs, verdict, leadingSymbol }) =>
      ({ id, durationNs, verdict, leadingSymbol })),
    lost: lost.frames.map(({ id, durationNs, verdict, unknownNs }) =>
      ({ id, durationNs, verdict, unknownNs })),
    slowComparison: comparison.frames[0],
    lostComparison: partial.frames[0]
  }, null, 2) + '\n');
} finally {
  await rm(directory, { recursive: true, force: true });
}
