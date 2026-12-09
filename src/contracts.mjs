import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { TextDecoder } from 'node:util';

export const MAX_TRACE_BYTES = 32 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
export const MAX_REPORT_BYTES = 64 * 1024 * 1024;
export const U64_MAX = (1n << 64n) - 1n;
export const ID_MAX = 0xffffffff;

export class EvidenceError extends Error {
  constructor(code, detail) {
    super(detail);
    this.name = 'EvidenceError';
    this.code = code;
  }
}

export function expect(condition, code, detail) {
  if (!condition) {
    throw new EvidenceError(code, detail);
  }
}

export function object(value, label) {
  expect(value !== null && typeof value === 'object' && !Array.isArray(value),
    'INVALID_SCHEMA', label + ' must be an object');
  return value;
}

export function fields(value, required, label) {
  object(value, label);
  for (const key of required) {
    expect(Object.hasOwn(value, key), 'INVALID_SCHEMA', label + ' lacks ' + key);
  }
  for (const key of Object.keys(value)) {
    expect(required.includes(key), 'INVALID_SCHEMA', label + ' has unexpected field ' + key);
  }
}

export function text(value, label, max = 128) {
  expect(typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value) && value === value.trim(),
  'INVALID_SCHEMA', label + ' must be a printable nonempty string');
  return value;
}

export function array(value, label, max) {
  expect(Array.isArray(value) && value.length <= max,
    'INVALID_SCHEMA', label + ' exceeds its entry limit or is malformed');
  return value;
}

export function integer(value, label, min = 0, max = ID_MAX) {
  expect(Number.isSafeInteger(value) && value >= min && value <= max,
    'INVALID_SCHEMA', label + ' is outside its supported range');
  return value;
}

export function decimal(value, label, lower = 0n) {
  expect(typeof value === 'string' && /^(0|[1-9]\d{0,19})$/.test(value),
    'INVALID_SCHEMA', label + ' must be a canonical unsigned decimal');
  const number = BigInt(value);
  expect(number >= lower && number <= U64_MAX, 'INVALID_SCHEMA', label + ' exceeds uint64');
  return number;
}

export function hex(value, label, width = 16) {
  expect(typeof value === 'string' && new RegExp('^(0|[1-9a-f][0-9a-f]{0,' + (width - 1) + '})$').test(value),
    'INVALID_SCHEMA', label + ' must be canonical lowercase hex');
  return BigInt('0x' + value);
}

export function digest(value, label) {
  expect(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value),
    'INVALID_SCHEMA', label + ' must be a SHA-256 digest');
  return value;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function parseJson(bytes, label) {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new EvidenceError('BAD_JSON', label + ' is invalid UTF-8 JSON: ' + error.message);
  }
}

export async function readBounded(path, limit) {
  const stream = createReadStream(path);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    expect(size <= limit, 'FILE_LIMIT', 'input exceeds ' + limit + ' bytes');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key])
    ).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function compareText(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function compareBig(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}
