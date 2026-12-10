import {
  EvidenceError, expect, integer, MAX_TRACE_BYTES, U64_MAX
} from '../contracts.mjs';

export const HEADER_BYTES = 32;
export const EVENT_BYTES = 48;
export const MAX_EVENTS = Math.floor((MAX_TRACE_BYTES - HEADER_BYTES) / EVENT_BYTES);

export const EventCode = Object.freeze({
  map: 1,
  unmap: 2,
  enter: 3,
  leave: 4,
  begin: 5,
  end: 6,
  reset: 7,
  sample: 8
});

// Internal record names accepted by the encoder as aliases for the sampling point.
const EventAliases = new Map([
  ['sample-point', 'sample'],
  ['sampling', 'sample'],
  ['samplePoint', 'sample']
]);

const Kind = new Map(Object.entries(EventCode).map(([name, code]) => [code, name]));
const magic = Buffer.from('VTR1');

function invalid(condition, sequence, detail) {
  expect(condition, 'TRACE_EVENT', 'record ' + sequence + ': ' + detail);
}

function decodeHeader(bytes) {
  expect(bytes.length >= HEADER_BYTES, 'TRACE_HEADER', 'trace header is incomplete');
  expect(bytes.subarray(0, 4).equals(magic), 'TRACE_HEADER', 'trace magic differs');
  expect(bytes.readUInt16LE(4) === 1, 'TRACE_HEADER', 'unsupported trace version');
  expect(bytes.readUInt16LE(6) === HEADER_BYTES, 'TRACE_HEADER', 'invalid header size');
  const run = bytes.readBigUInt64LE(8);
  const count = bytes.readUInt32LE(16);
  expect(run > 0n, 'TRACE_HEADER', 'run identifier must be positive');
  expect(count <= MAX_EVENTS, 'TRACE_LIMIT', 'record declaration exceeds capture limit');
  expect(bytes.readUInt32LE(20) === 0 && bytes.readBigUInt64LE(24) === 0n,
    'TRACE_HEADER', 'reserved header bytes must be zero');
  return { run, count };
}

function decodeEvent(bytes, offset) {
  const sequence = bytes.readUInt32LE(offset + 4);
  const kind = Kind.get(bytes[offset]);
  const tick = bytes.readBigUInt64LE(offset + 8);
  const pid = bytes.readUInt32LE(offset + 16);
  const thread = bytes.readUInt32LE(offset + 20);
  const a = bytes.readBigUInt64LE(offset + 24);
  const b = bytes.readBigUInt64LE(offset + 32);
  const c = bytes.readBigUInt64LE(offset + 40);
  invalid(kind !== undefined, sequence, 'unknown record kind');
  invalid(bytes[offset + 1] === 0 && bytes.readUInt16LE(offset + 2) === 0,
    sequence, 'reserved bytes must be zero');
  invalid(sequence > 0, sequence, 'sequence must be positive');
  invalid(pid > 0, sequence, 'process must be positive');
  const processRecord = kind === 'map' || kind === 'unmap';
  invalid(processRecord ? thread === 0 : thread > 0, sequence, 'wrong thread scope');
  switch (kind) {
    case 'map':
      invalid(a > 0n && a <= 0xffffffffn, sequence, 'image identifier out of range');
      invalid(c > 0n && b + c <= U64_MAX + 1n, sequence, 'invalid mapping extent');
      break;
    case 'unmap':
      invalid(a > 0n && a <= 0xffffffffn && c === 0n, sequence, 'invalid unload record');
      break;
    case 'begin':
      invalid(a > 0n && b > 0n && c === 0n, sequence, 'invalid frame opening');
      break;
    case 'end':
      invalid(a > 0n && b === 0n && c === 0n, sequence, 'invalid frame closing');
      break;
    case 'enter':
    case 'leave':
      invalid(a > 0n && b === 0n && c === 0n, sequence, 'invalid instruction address');
      break;
    case 'sample':
      invalid(a > 0n && b === 0n && c === 0n, sequence, 'invalid sampling point address');
      break;
    case 'reset':
      invalid(a === 0n && b === 0n && c === 0n, sequence, 'invalid stack reset payload');
      break;
  }
  return { kind, sequence, tick, pid, thread, a, b, c };
}

export function openCapture(bytes) {
  expect(Buffer.isBuffer(bytes), 'TRACE_HEADER', 'expected a binary capture buffer');
  expect(bytes.length <= MAX_TRACE_BYTES, 'TRACE_LIMIT', 'capture exceeds byte limit');
  const { run, count } = decodeHeader(bytes);
  const physical = bytes.length - HEADER_BYTES;
  const available = Math.floor(physical / EVENT_BYTES);
  const tail = physical % EVENT_BYTES;
  expect(available <= count && (available < count || tail === 0),
    'TRACE_LENGTH', 'capture has bytes beyond its declaration');
  return {
    run,
    declared: count,
    available,
    tail,
    truncated: available < count,
    *records() {
      let previousSequence = 0;
      let previousTick = 0n;
      for (let index = 0; index < available; index++) {
        const event = decodeEvent(bytes, HEADER_BYTES + EVENT_BYTES * index);
        invalid(event.sequence > previousSequence, event.sequence, 'sequence is not increasing');
        invalid(event.tick >= previousTick, event.sequence, 'monotonic clock regressed');
        const missing = event.sequence - previousSequence - 1;
        if (missing > 0) {
          yield {
            kind: 'loss',
            first: previousSequence + 1,
            last: event.sequence - 1,
            from: previousSequence === 0 ? event.tick : previousTick,
            until: event.tick
          };
        }
        yield event;
        previousSequence = event.sequence;
        previousTick = event.tick;
      }
    }
  };
}

export function encodeCapture(run, records, declared = records.length) {
  integer(declared, 'declared record count', records.length, MAX_EVENTS);
  expect(typeof run === 'bigint' && run > 0n && run <= U64_MAX, 'TRACE_HEADER', 'invalid run identifier');
  const bytes = Buffer.alloc(HEADER_BYTES + EVENT_BYTES * records.length);
  magic.copy(bytes);
  bytes.writeUInt16LE(1, 4);
  bytes.writeUInt16LE(HEADER_BYTES, 6);
  bytes.writeBigUInt64LE(run, 8);
  bytes.writeUInt32LE(declared, 16);
  for (const [index, event] of records.entries()) {
    const offset = HEADER_BYTES + EVENT_BYTES * index;
    let code;
    if (typeof event.kind === 'number') {
      code = event.kind;
    } else {
      const kindName = EventAliases.get(event.kind) ?? event.kind;
      code = EventCode[kindName];
    }
    if (!Kind.has(code)) {
      throw new EvidenceError('TRACE_EVENT', 'cannot encode unknown record kind');
    }
    bytes[offset] = code;
    bytes.writeUInt32LE(event.sequence ?? index + 1, offset + 4);
    bytes.writeBigUInt64LE(BigInt(event.tick), offset + 8);
    bytes.writeUInt32LE(event.pid ?? 1, offset + 16);
    bytes.writeUInt32LE(event.thread ?? 0, offset + 20);
    bytes.writeBigUInt64LE(BigInt(event.a ?? 0), offset + 24);
    bytes.writeBigUInt64LE(BigInt(event.b ?? 0), offset + 32);
    bytes.writeBigUInt64LE(BigInt(event.c ?? 0), offset + 40);
  }
  const capture = openCapture(bytes);
  for (const record of capture.records()) {
    if (record.kind === 'loss') continue;
  }
  return bytes;
}
