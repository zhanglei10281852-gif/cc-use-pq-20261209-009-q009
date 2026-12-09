import assert from 'node:assert/strict';
import test from 'node:test';
import {
  begin, end, enter, leave, map, report, reset, unmap
} from './support.mjs';

test('nested calls partition exclusive symbol, idle, and unknown duration', () => {
  const result = report([
    map(0),
    begin(2),
    enter(3),
    enter(8, 0x103f),
    leave(23, 0x103f),
    enter(25, 0x1070),
    leave(26, 0x1070),
    leave(29),
    end(31)
  ]);
  const [frame] = result.frames;
  assert.equal(frame.durationNs, '29');
  assert.equal(frame.idleNs, '3');
  assert.equal(frame.unknownNs, '1');
  assert.deepEqual(frame.unknownByReason, [{ reason: 'no-symbol', ns: '1' }]);
  assert.deepEqual(frame.symbols.map(({ name, ns }) => ({ name, ns })),
    [{ name: 'compose', ns: '15' }, { name: 'decode', ns: '10' }]);
  assert.equal(frame.leadingSymbol, frame.symbols[0].key);
  assert.equal(frame.verdict, 'attributed');
  assert.equal(result.counts.attributed, 1);
});

test('same address resolves separately for interleaved processes and adjacent ranges', () => {
  const result = report([
    map(0, 0x1000, { pid: 1 }),
    map(0, 0x1000, { pid: 2, a: 2 }),
    map(0, 0x1100, { pid: 2 }),
    begin(1, 1, 1, { pid: 1 }),
    begin(1, 1, 1, { pid: 2 }),
    enter(2, 0x1010, { pid: 1 }),
    enter(2, 0x1010, { pid: 2 }),
    end(10, 1, { pid: 1 }),
    leave(12, 0x1010, { pid: 2 }),
    enter(12, 0x1110, { pid: 2 }),
    end(15, 1, { pid: 2 })
  ]);
  const [first, second] = result.frames;
  assert.equal(first.symbols[0].image, 'player-a');
  assert.deepEqual(first.symbols[0].mappings, [1]);
  assert.equal(second.symbols[0].image, 'player-b');
  assert.deepEqual(second.symbols[0].mappings, [2]);
  assert.deepEqual(second.symbols[1].mappings, [3]);
  assert.equal(second.symbols[1].ns, '3');
  assert.equal(second.unknownNs, '0');
});

test('unloading a range preserves entered attribution and allows later reuse', () => {
  const result = report([
    map(0),
    begin(1),
    enter(2),
    unmap(4),
    map(5, 0x1000, { a: 2 }),
    enter(7),
    leave(10),
    leave(14),
    end(16)
  ]);
  const [frame] = result.frames;
  assert.deepEqual(frame.symbols.map(symbol => [symbol.name, symbol.ns, symbol.mappings]), [
    ['decode', '9', [1]],
    ['blend', '3', [5]]
  ]);
  assert.equal(frame.idleNs, '3');
  assert.equal(frame.verdict, 'attributed');
});

test('unknown image and overlap fail; unmatched unload preserves valid mapping', () => {
  assert.throws(() => report([map(0, 0x1000, { a: 9 })]), { code: 'UNKNOWN_IMAGE' });
  assert.throws(() => report([map(0), map(1, 0x10ff, { a: 2 })]),
    { code: 'MAPPING_OVERLAP' });
  const result = report([
    map(0),
    unmap(1, 0x1000, { a: 2 }),
    begin(2),
    enter(3),
    end(20)
  ]);
  assert.deepEqual(result.diagnostics.map(issue => issue.code), ['unmatched-unmap']);
  assert.equal(result.frames[0].symbols[0].name, 'decode');
  assert.equal(result.frames[0].symbols[0].ns, '17');
});

test('record loss affects threads together; mapping plus reset restores future evidence', () => {
  const result = report([
    map(0),
    begin(1),
    enter(2),
    begin(3, 1, 5, { thread: 2 }),
    enter(4, 0x1010, { thread: 2 }),
    leave(15, 0x1010, { sequence: 10 }),
    map(15, 0x1000, { sequence: 11 }),
    reset(16, { sequence: 12 }),
    enter(17, 0x1030, { sequence: 13 }),
    end(25, 1, { sequence: 14 }),
    end(25, 1, { thread: 2, sequence: 15 })
  ]);
  const [first, second] = result.frames;
  assert.equal(result.quality.missingSequences, 4);
  assert.equal(first.unknownNs, '12');
  assert.equal(second.unknownNs, '21');
  assert.equal(first.verdict, 'uncertain');
  assert.equal(first.symbols[0].name, 'compose');
  assert.equal(first.symbols[0].ns, '8');
  assert.deepEqual(first.symbols[0].mappings, [11]);
  assert.deepEqual(first.unknownByReason, [
    { reason: 'capture-gap', ns: '11' },
    { reason: 'stack-untrusted', ns: '1' }
  ]);
  assert.equal(second.symbols.length, 0);
});

test('mismatched returns invalidate the remainder until explicit reset', () => {
  const result = report([
    map(0),
    begin(1),
    enter(2),
    leave(4, 0x1030),
    enter(5),
    reset(12),
    enter(14, 0x1030),
    end(28)
  ]);
  const [frame] = result.frames;
  assert.equal(result.diagnostics[0].code, 'unmatched-return');
  assert.equal(frame.unknownNs, '8');
  assert.equal(frame.symbols[0].ns, '14');
  assert.equal(frame.symbols[1].ns, '2');
  assert.equal(frame.verdict, 'attributed');
});

test('duplicate, foreign and overlapping frame boundaries preserve valid lifecycle', () => {
  const result = report([
    map(0),
    begin(2, 5),
    enter(3),
    end(4, 9),
    begin(10, 6),
    end(15, 6),
    begin(16, 7)
  ]);
  assert.deepEqual(result.frames.map(({ id, status, durationNs }) => [id, status, durationNs]), [
    ['5', 'superseded', '8'],
    ['6', 'closed', '5'],
    ['7', 'open-at-eof', '0']
  ]);
  assert.deepEqual(result.diagnostics.map(value => value.code),
    ['unmatched-frame-close', 'overlapping-frame-open']);
  assert.equal(result.frames[1].symbols[0].ns, '5');
  assert.throws(() => report([begin(0, 2), end(1, 2), begin(2, 2)]), { code: 'FRAME_ORDER' });
});

test('a dominant symbol must survive an alternative attribution of unknown time', () => {
  const result = report([
    map(0),
    begin(0),
    enter(0),
    leave(10),
    enter(10, 0x1030),
    leave(17, 0x1030),
    enter(17, 0x1090),
    leave(20, 0x1090),
    end(20),
    begin(21, 2, 20),
    end(41, 2)
  ]);
  assert.equal(result.frames[0].symbols[0].ns, '10');
  assert.equal(result.frames[0].unknownNs, '3');
  assert.equal(result.frames[0].verdict, 'uncertain');
  assert.equal(result.frames[0].leadingSymbol, null);
  assert.equal(result.frames[1].durationNs, '20');
  assert.equal(result.frames[1].verdict, 'within-budget');
});
