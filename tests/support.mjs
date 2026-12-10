import { analyzeCapture } from '../src/analyze.mjs';
import { encodeCapture } from '../src/capture/format.mjs';
import { sha256 } from '../src/contracts.mjs';

export const image = {
  id: 1,
  buildId: 'a'.repeat(64),
  name: 'player-a',
  symbols: [
    { offset: '10', size: '20', name: 'decode' },
    { offset: '30', size: '20', name: 'compose' }
  ]
};

export const alternateImage = {
  id: 2,
  buildId: 'b'.repeat(64),
  name: 'player-b',
  symbols: [{ offset: '10', size: '20', name: 'blend' }]
};

export function makeManifest(bytes, run = 1n, changes = {}) {
  return Buffer.from(JSON.stringify({
    format: 'venue-manifest/1',
    run: String(run),
    scenario: 'gallery',
    profile: 'standard',
    captureSha256: sha256(bytes),
    images: [image, alternateImage],
    ...changes
  }));
}

export function input(records, run = 1n, { declared, changes } = {}) {
  const capture = encodeCapture(run, records, declared);
  const manifest = makeManifest(capture, run, changes);
  return { capture, manifest };
}

export function report(records, run = 1n, options) {
  const { capture, manifest } = input(records, run, options);
  return analyzeCapture(capture, manifest);
}

export const map = (tick, base = 0x1000, options = {}) =>
  ({ kind: 'map', tick, a: 1, b: base, c: 0x100, ...options });
export const unmap = (tick, base = 0x1000, options = {}) =>
  ({ kind: 'unmap', tick, a: 1, b: base, ...options });
export const begin = (tick, a = 1, b = 10, options = {}) =>
  ({ kind: 'begin', tick, thread: 1, a, b, ...options });
export const end = (tick, a = 1, options = {}) =>
  ({ kind: 'end', tick, thread: 1, a, ...options });
export const enter = (tick, a = 0x1010, options = {}) =>
  ({ kind: 'enter', tick, thread: 1, a, ...options });
export const leave = (tick, a = 0x1010, options = {}) =>
  ({ kind: 'leave', tick, thread: 1, a, ...options });
export const reset = (tick, options = {}) => ({ kind: 'reset', tick, thread: 1, ...options });
export const sample = (tick, a = 0x1010, options = {}) =>
  ({ kind: 'sample', tick, thread: 1, a, b: 0n, c: 0n, ...options });

export function simpleFrame(duration = 13, { id = 1, base = 0x1000, budget = 10 } = {}) {
  return [
    map(0, base),
    begin(1, id, budget),
    enter(2, base + 0x10),
    leave(duration, base + 0x10),
    end(duration + 1, id)
  ];
}
