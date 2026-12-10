import { openCapture, MAX_EVENTS } from '../capture/format.mjs';
import { loadManifest } from '../address/catalog.mjs';
import { ProcessMappings } from '../address/mappings.mjs';
import {
  MAX_MANIFEST_BYTES, MAX_TRACE_BYTES, decimal, expect, integer, readBounded
} from '../contracts.mjs';

const MAX_PAGE = 500;

function coordinates({ sequence, tick, pid, thread }) {
  return { sequence, timeNs: tick.toString(), pid, thread };
}

function mappingRow(event, images) {
  const image = images.get(Number(event.a));
  return {
    ...coordinates(event),
    kind: event.kind,
    imageId: Number(event.a),
    image: image?.name ?? null,
    buildId: image?.buildId ?? null,
    base: event.b.toString(16),
    extent: event.kind === 'map' ? event.c.toString(16) : null
  };
}

function resolvedAddress(event, addresses) {
  const resolved = addresses.resolve(event.pid, event.a);
  const source = { ...coordinates(event), kind: event.kind, address: event.a.toString(16) };
  if (resolved.kind === 'symbol') {
    return { ...source, mappingSequence: resolved.mappingSequence, addressSymbol: resolved.symbol };
  }
  return {
    ...source,
    mappingSequence: resolved.mappingSequence ?? null,
    addressSymbol: null,
    unavailable: resolved.reason
  };
}

function gapRow(event) {
  return {
    kind: 'loss',
    firstSequence: event.first,
    lastSequence: event.last,
    fromNs: event.from.toString(),
    untilNs: event.until.toString()
  };
}

function recordRow(event, addresses, images) {
  switch (event.kind) {
    case 'map':
    case 'unmap':
      return mappingRow(event, images);
    case 'enter':
    case 'leave':
      return resolvedAddress(event, addresses);
    case 'sample':
      return { ...resolvedAddress(event, addresses), observation: 'sample-point', boundary: 'sample' };
    case 'begin':
      return { ...coordinates(event), kind: event.kind, frame: event.a.toString(), budgetNs: event.b.toString() };
    case 'end':
      return { ...coordinates(event), kind: event.kind, frame: event.a.toString() };
    case 'reset':
      return { ...coordinates(event), kind: event.kind };
    case 'loss':
      return gapRow(event);
  }
}

function pageOptions(options) {
  const pid = options.pid === undefined ? null : integer(options.pid, 'process selector', 1);
  const thread = options.thread === undefined ? null : integer(options.thread, 'thread selector', 1);
  const from = options.from === undefined ? 0n : decimal(options.from, 'starting tick');
  const to = options.to === undefined ? null : decimal(options.to, 'ending tick');
  expect(to === null || to > from, 'INVALID_WINDOW', 'window end must follow window start');
  const after = options.after === undefined ? 0 : integer(options.after, 'sequence cursor', 1);
  const limit = options.limit === undefined ? MAX_PAGE : integer(options.limit, 'page size', 1, MAX_PAGE);
  return { pid, thread, from, to, after, limit };
}

function sequenceOf(event) {
  return event.kind === 'loss' ? event.last : event.sequence;
}

function matches(event, options) {
  if (sequenceOf(event) <= options.after) return false;
  if (event.kind === 'loss') {
    // Loss is global. Keep a zero-duration boundary visible in the matching page.
    return event.until >= options.from && (options.to === null || event.from < options.to);
  }
  if (event.tick < options.from || (options.to !== null && event.tick >= options.to)) return false;
  if (options.pid !== null && event.pid !== options.pid) return false;
  return options.thread === null || event.thread === 0 || event.thread === options.thread;
}

function applyAddressChange(event, addresses) {
  switch (event.kind) {
    case 'map':
      addresses.load(event);
      return null;
    case 'unmap':
      return addresses.unload(event);
    case 'loss':
      addresses.invalidate();
      return null;
    default:
      return null;
  }
}

export function pageTimeline(captureBytes, manifestBytes, options = {}) {
  const capture = openCapture(captureBytes);
  const manifest = loadManifest(manifestBytes, captureBytes, capture.run);
  const selection = pageOptions(options);
  const addresses = new ProcessMappings(manifest.images);
  const records = [];
  let lastSelected = null;
  let hasMore = false;
  for (const event of capture.records()) {
    const issue = applyAddressChange(event, addresses);
    if (!matches(event, selection)) continue;
    if (records.length === selection.limit) {
      hasMore = true;
      // Continue validating the entire input even after the page is full.
      continue;
    }
    const row = recordRow(event, addresses, manifest.images);
    if (issue !== null) row.diagnostic = issue.code;
    records.push(row);
    lastSelected = sequenceOf(event);
  }
  return {
    run: capture.run.toString(),
    captureSha256: manifest.captureSha256,
    availableRecords: capture.available,
    declaredRecords: capture.declared,
    maximumInputRecords: MAX_EVENTS,
    records,
    nextAfter: hasMore ? lastSelected : null
  };
}

export async function timelineFiles(capturePath, manifestPath, options) {
  const [captureBytes, manifestBytes] = await Promise.all([
    readBounded(capturePath, MAX_TRACE_BYTES),
    readBounded(manifestPath, MAX_MANIFEST_BYTES)
  ]);
  return pageTimeline(captureBytes, manifestBytes, options);
}
