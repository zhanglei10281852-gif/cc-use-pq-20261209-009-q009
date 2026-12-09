import { loadManifest } from '../address/catalog.mjs';
import { analyzeCapture } from '../analyze.mjs';
import { openCapture } from '../capture/format.mjs';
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

function frameEvidence(capture, manifest, frame) {
  const needed = new Set(frame.symbols.flatMap(symbol => symbol.mappings));
  const mappings = [];
  const gaps = [];
  let opening = null;
  let closure = null;
  for (const event of capture.records()) {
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
  return { opening, closure, mappings, gaps };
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
