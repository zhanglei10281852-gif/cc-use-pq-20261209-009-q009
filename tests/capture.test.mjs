import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeCapture } from '../src/analyze.mjs';
import {
  openCapture, encodeCapture, HEADER_BYTES, EVENT_BYTES, MAX_EVENTS
} from '../src/capture/format.mjs';
import {
  alternateImage, begin, end, enter, image, input, makeManifest, map, simpleFrame, unmap
} from './support.mjs';

test('capture preserves integer precision through recording, attribution, and report', () => {
  const base = (1n << 64n) - 256n;
  const start = 1n << 61n;
  const bytes = encodeCapture(18446744073709551615n, [
    map(start, base),
    begin(start + 1n),
    enter(start + 2n, base + 16n),
    end(start + 25n)
  ]);
  const decoded = [...openCapture(bytes).records()];
  assert.equal(decoded[0].b, base);
  assert.equal(decoded[2].a, base + 16n);
  const manifest = makeManifest(bytes, 18446744073709551615n);
  const report = analyzeCapture(bytes, manifest);
  assert.equal(report.run, '18446744073709551615');
  assert.equal(report.frames[0].startNs, String(start + 1n));
  assert.equal(report.frames[0].durationNs, '24');
  assert.equal(report.frames[0].symbols[0].ns, '23');
  assert.equal(report.frames[0].verdict, 'attributed');
});

test('header and physical extent protect framing before decoding', () => {
  const inputBytes = encodeCapture(1n, simpleFrame());
  const change = (offset, value) => {
    const copy = Buffer.from(inputBytes);
    copy.writeUInt8(value, offset);
    return copy;
  };
  assert.throws(() => openCapture(inputBytes.subarray(0, 31)), { code: 'TRACE_HEADER' });
  assert.throws(() => openCapture(change(0, 0)), { code: 'TRACE_HEADER' });
  assert.throws(() => openCapture(change(4, 2)), { code: 'TRACE_HEADER' });
  assert.throws(() => openCapture(change(6, 33)), { code: 'TRACE_HEADER' });
  assert.throws(() => openCapture(change(24, 1)), { code: 'TRACE_HEADER' });
  assert.throws(() => openCapture(change(16, 4)), { code: 'TRACE_LENGTH' });
  assert.throws(() => openCapture(Buffer.concat([inputBytes, Buffer.from([0])])),
    { code: 'TRACE_LENGTH' });
  const excessive = Buffer.from(inputBytes);
  excessive.writeUInt32LE(MAX_EVENTS + 1, 16);
  assert.throws(() => openCapture(excessive), { code: 'TRACE_LIMIT' });
});

test('physical truncation retains full prefix and excludes partial trailing record', () => {
  const bytes = encodeCapture(1n, [map(1), begin(3), enter(5), end(30)]);
  const prefix = bytes.subarray(0, HEADER_BYTES + 3 * EVENT_BYTES + 25);
  const capture = openCapture(prefix);
  assert.equal(capture.declared, 4);
  assert.equal(capture.available, 3);
  assert.equal(capture.tail, 25);
  const report = analyzeCapture(prefix, makeManifest(prefix));
  const frame = report.frames[0];
  assert.equal(frame.status, 'truncated');
  assert.equal(frame.endSequence, null);
  assert.equal(frame.durationNs, '2');
  assert.equal(frame.verdict, 'incomplete');
  assert.deepEqual(report.diagnostics, [
    { code: 'capture-truncated', available: 3, declared: 4, partialBytes: 25 }
  ]);
});

test('sequence holes represent unknown even when capture has all declared records', () => {
  const bytes = encodeCapture(1n, [
    map(8, 0x1000, { sequence: 3 }),
    begin(11, 1, 2, { sequence: 4 }),
    enter(20, 0x1010, { sequence: 8 }),
    end(21, 1, { sequence: 9 })
  ]);
  const decoded = openCapture(bytes);
  assert.equal(decoded.truncated, false);
  const losses = [...decoded.records()].filter(row => row.kind === 'loss');
  assert.deepEqual(losses, [
    { kind: 'loss', first: 1, last: 2, from: 8n, until: 8n },
    { kind: 'loss', first: 5, last: 7, from: 11n, until: 20n }
  ]);
  const evidence = analyzeCapture(bytes, makeManifest(bytes));
  assert.equal(evidence.quality.missingSequences, 5);
  assert.equal(evidence.frames[0].unknownNs, '10');
  assert.equal(evidence.frames[0].symbols.length, 0);
});

test('semantic corruption cannot masquerade as missing evidence', () => {
  const good = encodeCapture(1n, [map(1), begin(3), enter(5), end(30)]);
  const record = HEADER_BYTES + 2 * EVENT_BYTES;
  const changes = [
    [record, 201],
    [record + 1, 1],
    [record + 4, 2],
    [record + 8, 0],
    [record + 16, 0],
    [record + 20, 0],
    [record + 32, 1]
  ];
  for (const [offset, value] of changes) {
    const bytes = Buffer.from(good);
    bytes.writeUInt8(value, offset);
    assert.throws(() => [...openCapture(bytes).records()], { code: 'TRACE_EVENT' });
  }
  assert.throws(() => encodeCapture(1n, [unmap(0, 0, { a: 0 })]), { code: 'TRACE_EVENT' });
  assert.throws(() => encodeCapture(1n, [begin(0, 1, 0)]), { code: 'TRACE_EVENT' });
});

test('manifest rejects different byte source, run or image identities', () => {
  const { capture, manifest } = input(simpleFrame());
  assert.equal(analyzeCapture(capture, manifest).counts.attributed, 1);
  const modified = Buffer.from(capture);
  modified[modified.length - 1] = 1;
  assert.throws(() => analyzeCapture(modified, manifest), { code: 'CAPTURE_HASH' });
  assert.throws(() => analyzeCapture(capture, makeManifest(capture, 2n)), { code: 'RUN_MISMATCH' });
  const duplicateBuild = { ...alternateImage, buildId: image.buildId };
  assert.throws(() => analyzeCapture(capture, makeManifest(capture, 1n, {
    images: [image, duplicateBuild]
  })), { code: 'IMAGE_ID' });
  const duplicateId = { ...alternateImage, id: image.id };
  assert.throws(() => analyzeCapture(capture, makeManifest(capture, 1n, {
    images: [image, duplicateId]
  })), { code: 'IMAGE_ID' });
  assert.throws(() => analyzeCapture(capture, Buffer.from([0xc3, 0x28])), { code: 'BAD_JSON' });
});

test('catalog accepts adjacent and unordered ranges, rejects ambiguous ones', () => {
  const { capture } = input(simpleFrame());
  const shuffled = { ...image, symbols: [...image.symbols].reverse() };
  const result = analyzeCapture(capture, makeManifest(capture, 1n, { images: [shuffled] }));
  assert.equal(result.frames[0].symbols[0].name, 'decode');
  const overlapping = { ...image, symbols: [
    ...image.symbols,
    { offset: '17', size: '1', name: 'alias' }
  ] };
  assert.throws(() => analyzeCapture(capture, makeManifest(capture, 1n, {
    images: [overlapping]
  })), { code: 'SYMBOL_OVERLAP' });
  const overflow = { ...image, symbols: [{ offset: 'ffffffffffffffff', size: '2', name: 'edge' }] };
  assert.throws(() => analyzeCapture(capture, makeManifest(capture, 1n, {
    images: [overflow]
  })), { code: 'INVALID_SYMBOL' });
});
