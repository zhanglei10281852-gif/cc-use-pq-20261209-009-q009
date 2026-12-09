import {
  array, compareBig, decimal, digest, expect, fields, hex, integer,
  parseJson, sha256, text, U64_MAX
} from '../contracts.mjs';

const manifestFields = ['format', 'run', 'scenario', 'profile', 'captureSha256', 'images'];
const imageFields = ['id', 'name', 'buildId', 'symbols'];
const symbolFields = ['offset', 'size', 'name'];

function readSymbol(row, label) {
  fields(row, symbolFields, label);
  const start = hex(row.offset, label + ' offset');
  const length = hex(row.size, label + ' size');
  const end = start + length;
  expect(length > 0n && end <= U64_MAX + 1n, 'INVALID_SYMBOL', label + ' exceeds address space');
  return { start, end, name: text(row.name, label + ' name', 240) };
}

function readImage(row, label) {
  fields(row, imageFields, label);
  const symbols = array(row.symbols, label + ' symbols', 32768)
    .map((symbol, index) => readSymbol(symbol, label + ' symbol ' + index))
    .sort((a, b) => compareBig(a.start, b.start));
  for (let index = 1; index < symbols.length; index++) {
    expect(symbols[index - 1].end <= symbols[index].start,
      'SYMBOL_OVERLAP', label + ' has overlapping symbol ranges');
  }
  return {
    id: integer(row.id, label + ' identifier', 1),
    name: text(row.name, label + ' name'),
    buildId: digest(row.buildId, label + ' build identifier'),
    symbols
  };
}

export function loadManifest(bytes, captureBytes, run) {
  const raw = parseJson(bytes, 'manifest');
  fields(raw, manifestFields, 'manifest');
  expect(raw.format === 'venue-manifest/1', 'INVALID_SCHEMA', 'unknown manifest format');
  expect(decimal(raw.run, 'manifest run', 1n) === run,
    'RUN_MISMATCH', 'manifest and capture run identifiers differ');
  const captureSha256 = digest(raw.captureSha256, 'capture hash');
  expect(sha256(captureBytes) === captureSha256,
    'CAPTURE_HASH', 'capture bytes differ from the manifest');
  const images = new Map();
  const builds = new Set();
  for (const [index, row] of array(raw.images, 'images', 512).entries()) {
    const image = readImage(row, 'image ' + index);
    expect(!images.has(image.id), 'IMAGE_ID', 'duplicate image identifier ' + image.id);
    expect(!builds.has(image.buildId), 'IMAGE_ID', 'duplicate build identifier ' + image.buildId);
    images.set(image.id, image);
    builds.add(image.buildId);
  }
  return {
    scenario: text(raw.scenario, 'scenario'),
    profile: text(raw.profile, 'profile'),
    captureSha256,
    manifestSha256: sha256(bytes),
    images
  };
}

export function greatestStart(ranges, address) {
  let left = 0;
  let right = ranges.length;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (ranges[middle].start <= address) {
      left = middle + 1;
    } else {
      right = middle;
    }
  }
  return left - 1;
}

export function matchSymbol(image, relative) {
  const index = greatestStart(image.symbols, relative);
  const symbol = image.symbols[index];
  if (symbol === undefined || relative >= symbol.end) {
    return null;
  }
  return {
    key: image.buildId + ':' + symbol.start.toString(16),
    buildId: image.buildId,
    image: image.name,
    name: symbol.name,
    offset: symbol.start.toString(16)
  };
}
