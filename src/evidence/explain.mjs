import { loadManifest } from '../address/catalog.mjs';
import { analyzeCapture } from '../analyze.mjs';
import { openCapture } from '../capture/format.mjs';
import { ProcessMappings } from '../address/mappings.mjs';
import {
  MAX_MANIFEST_BYTES, MAX_TRACE_BYTES, decimal, expect, integer, readBounded
} from '../contracts.mjs';
import { packReport, readBundle } from './bundle.mjs';

function frameIdentity(options) {
  return {
    pid: integer(options.pid, 'frame process', 1),
    thread: integer(options.thread, 'frame thread', 1),
    id: decimal(options.frame, 'frame id', 1n).toString()
  };
}

function questionFrame(report, options) {
  const identity = frameIdentity(options);
  const frame = report.frames.find(row =>
    row.pid === identity.pid && row.thread === identity.thread && row.id === identity.id);
  expect(frame !== undefined, 'FRAME_NOT_FOUND', 'selected frame is absent from the evidence');
  return frame;
}

function boundary(event) {
  return {
    record: event.sequence,
    kind: event.kind,
    timeNs: event.tick.toString(),
    frame: event.a.toString()
  };
}

function summarizeMapping(event, catalog, symbols) {
  const image = catalog.get(Number(event.a));
  expect(image !== undefined, 'PROVENANCE_IMAGE', 'observed mapping lacks an image');
  const base = event.b;
  const extent = event.c;
  const eligible = symbols.filter(symbol => symbol.mappings.includes(event.sequence));
  for (const symbol of eligible) {
    expect(symbol.buildId === image.buildId, 'PROVENANCE_IMAGE', 'symbol and mapping builds differ');
    const definition = image.symbols.find(item => item.start === BigInt('0x' + symbol.offset));
    expect(definition !== undefined && definition.start < extent,
      'PROVENANCE_SYMBOL', 'symbol start cannot be reached through its mapping');
  }
  return {
    record: event.sequence,
    timeNs: event.tick.toString(),
    pid: event.pid,
    image: image.name,
    buildId: image.buildId,
    base: base.toString(16),
    extent: extent.toString(16),
    symbols: eligible.map(({ key, name, offset }) => ({ key, name, offset }))
  };
}

function relevantGap(event, frame) {
  return event.last > frame.startSequence &&
    (frame.endSequence === null || event.first < frame.endSequence);
}

function frameSequenceRange(frame) {
  return {
    start: frame.startSequence,
    end: frame.endSequence ?? Number.MAX_SAFE_INTEGER
  };
}

function collectPreciseCalls(events, images, frame) {
  const addresses = new ProcessMappings(images);
  const range = frameSequenceRange(frame);
  const stack = [];
  const calls = [];
  const startNs = BigInt(frame.startNs);
  const endNs = BigInt(frame.endNs);
  for (const event of events) {
    if (event.kind === 'loss') {
      addresses.invalidate();
      stack.length = 0;
      continue;
    }
    if (event.kind === 'map') {
      addresses.load(event);
      continue;
    }
    if (event.kind === 'unmap') {
      addresses.unload(event);
      continue;
    }
    if (event.pid !== frame.pid || event.thread !== frame.thread) continue;
    if (event.kind === 'reset') {
      stack.length = 0;
      continue;
    }
    if (event.kind === 'enter') {
      const resolution = addresses.resolve(event.pid, event.a);
      stack.push({ sequence: event.sequence, tick: event.tick, address: event.a, resolution });
      continue;
    }
    if (event.kind !== 'leave') continue;
    const top = stack.at(-1);
    if (top === undefined || top.address !== event.a) {
      // Mirrors ThreadStack: a mismatched return invalidates the observed stack
      // until an explicit reset; the replay report carries the diagnostic.
      stack.length = 0;
      continue;
    }
    stack.pop();
    const resolution = top.resolution;
    const symbol = resolution.kind === 'symbol' ? resolution.symbol : null;
    const overlaps = event.tick > startNs && top.tick < endNs;
    if (overlaps) {
      calls.push({
        basis: 'precise-call',
        key: symbol?.key ?? null,
        name: symbol?.name ?? null,
        image: symbol?.image ?? null,
        offset: symbol?.offset ?? null,
        mappingSequence: resolution.mappingSequence ?? null,
        address: top.address.toString(16),
        enterSequence: top.sequence,
        enterNs: top.tick.toString(),
        leaveSequence: event.sequence,
        leaveNs: event.tick.toString(),
        ns: (event.tick - top.tick).toString(),
        insideFrame: top.sequence > range.start && top.sequence < range.end
      });
    }
  }
  for (const open of stack) {
    const resolution = open.resolution;
    const symbol = resolution.kind === 'symbol' ? resolution.symbol : null;
    if (open.tick < endNs) {
      calls.push({
        basis: 'precise-call',
        key: symbol?.key ?? null,
        name: symbol?.name ?? null,
        image: symbol?.image ?? null,
        offset: symbol?.offset ?? null,
        mappingSequence: resolution.mappingSequence ?? null,
        address: open.address.toString(16),
        enterSequence: open.sequence,
        enterNs: open.tick.toString(),
        leaveSequence: null,
        leaveNs: null,
        ns: null,
        insideFrame: open.sequence > range.start && open.sequence < range.end
      });
    }
  }
  return calls.sort((a, b) => a.enterSequence - b.enterSequence);
}

function collectSamplingProof(events, images, frame) {
  const addresses = new ProcessMappings(images);
  const samples = [];
  const lifecycle = [];
  for (const event of events) {
    if (event.kind === 'loss') {
      addresses.invalidate();
      continue;
    }
    if (event.kind === 'map') {
      addresses.load(event);
    } else if (event.kind === 'unmap') {
      addresses.unload(event);
    }
    if (event.pid !== frame.pid) continue;
    if (event.kind === 'map' || event.kind === 'unmap') {
      lifecycle.push({
        kind: event.kind,
        sequence: event.sequence,
        timeNs: event.tick.toString(),
        imageId: Number(event.a),
        base: event.b.toString(16),
        extent: event.kind === 'map' ? event.c.toString(16) : null
      });
      continue;
    }
    if (event.thread !== frame.thread || event.kind !== 'sample') continue;
    if (!(event.sequence > frame.startSequence &&
      (frame.endSequence === null || event.sequence < frame.endSequence))) {
      continue;
    }
    const resolved = addresses.resolve(event.pid, event.a);
    samples.push({
      sequence: event.sequence,
      timeNs: event.tick.toString(),
      address: event.a.toString(16),
      mappingSequence: resolved.mappingSequence ?? null,
      symbol: resolved.kind === 'symbol'
        ? { key: resolved.symbol.key, name: resolved.symbol.name, image: resolved.symbol.image, offset: resolved.symbol.offset }
        : null,
      unavailable: resolved.kind === 'unknown' ? resolved.reason : null
    });
  }

  const reuseBreaks = [];
  const addressWithin = (row, addressHex) => {
    const address = BigInt('0x' + addressHex);
    const base = BigInt('0x' + row.base);
    if (address < base) return false;
    if (row.kind === 'map' && row.extent !== null) {
      return address < base + BigInt('0x' + row.extent);
    }
    // Unload records carry the mapping base; the range length came from its map.
    return true;
  };
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1];
    const after = samples[index];
    if (before.address !== after.address || before.mappingSequence === after.mappingSequence) continue;
    const unmap = lifecycle.find(row => row.kind === 'unmap' &&
      row.sequence > before.sequence && row.sequence < after.sequence && addressWithin(row, before.address));
    const remap = lifecycle.find(row => row.kind === 'map' &&
      row.sequence > before.sequence && row.sequence < after.sequence && addressWithin(row, before.address));
    if (unmap === undefined || remap === undefined) continue;
    reuseBreaks.push({
      kind: 'address-reuse',
      virtualAddress: before.address,
      before: { sequence: before.sequence, timeNs: before.timeNs, mappingSequence: before.mappingSequence, key: before.symbol?.key ?? null },
      after: { sequence: after.sequence, timeNs: after.timeNs, mappingSequence: after.mappingSequence, key: after.symbol?.key ?? null },
      unmap,
      map: remap,
      mergedAsOneCall: false,
      conclusion: 'samples at the reused virtual address belong to separate call instances; the report keeps separate bounds'
    });
  }
  return { samples, lifecycle, reuseBreaks };
}

function frameEvidence(capture, manifest, frame) {
  const needed = new Set(frame.symbols.flatMap(symbol => symbol.mappings));
  const mappings = [];
  const gaps = [];
  let opening = null;
  let closure = null;
  const events = [];
  for (const event of capture.records()) {
    events.push(event);
    if (event.kind === 'loss') {
      if (relevantGap(event, frame)) {
        gaps.push({
          firstSequence: event.first,
          lastSequence: event.last,
          fromNs: event.from.toString(),
          untilNs: event.until.toString()
        });
      }
      continue;
    }
    if (event.sequence === frame.startSequence) {
      expect(event.kind === 'begin' && event.a.toString() === frame.id,
        'PROVENANCE_FRAME', 'frame opening does not match capture');
      opening = boundary(event);
    }
    if (event.sequence === frame.endSequence) {
      expect(event.kind === (frame.status === 'superseded' ? 'begin' : 'end'),
        'PROVENANCE_FRAME', 'frame closing record has the wrong kind');
      closure = boundary(event);
    }
    if (needed.delete(event.sequence)) {
      expect(event.kind === 'map' && event.pid === frame.pid,
        'PROVENANCE_MAPPING', 'symbol mapping record does not match process');
      mappings.push(summarizeMapping(event, manifest.images, frame.symbols));
    }
  }
  expect(opening !== null && needed.size === 0, 'PROVENANCE_MISSING', 'evidence references absent records');
  expect(frame.endSequence === null || closure !== null,
    'PROVENANCE_MISSING', 'closing record is absent');
  const preciseCalls = collectPreciseCalls(events, manifest.images, frame);
  const samplingProof = collectSamplingProof(events, manifest.images, frame);
  return {
    opening,
    closure,
    mappings,
    gaps,
    preciseCalls,
    sampling: samplingProof
  };
}

export function explainFrame(bundle, captureBytes, manifestBytes, options) {
  const reproduced = analyzeCapture(captureBytes, manifestBytes);
  expect(packReport(reproduced).reportSha256 === bundle.reportSha256,
    'REPLAY_MISMATCH', 'evidence does not match supplied capture and manifest');
  const frame = questionFrame(reproduced, options);
  const capture = openCapture(captureBytes);
  const manifest = loadManifest(manifestBytes, captureBytes, capture.run);
  const evidence = frameEvidence(capture, manifest, frame);
  return {
    run: reproduced.run,
    inputs: reproduced.inputs,
    reportSha256: bundle.reportSha256,
    frame,
    ...evidence
  };
}

export async function explainFiles(bundlePath, capturePath, manifestPath, options) {
  const [bundle, captureBytes, manifestBytes] = await Promise.all([
    readBundle(bundlePath),
    readBounded(capturePath, MAX_TRACE_BYTES),
    readBounded(manifestPath, MAX_MANIFEST_BYTES)
  ]);
  return explainFrame(bundle, captureBytes, manifestBytes, options);
}
