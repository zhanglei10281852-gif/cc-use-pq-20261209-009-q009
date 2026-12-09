import {
  array, compareText, decimal, digest, expect, fields, hex, integer, object, text,
  canonicalJson
} from '../contracts.mjs';
import { EVENT_BYTES, MAX_EVENTS } from '../capture/format.mjs';
import { decideFrame, countFrames } from '../replay/frame.mjs';
import { MAX_DIAGNOSTICS, MAX_FRAMES } from '../replay/session.mjs';

const frameFields = [
  'pid', 'thread', 'id', 'startSequence', 'endSequence', 'startNs', 'endNs',
  'durationNs', 'budgetNs', 'idleNs', 'unknownNs', 'unknownByReason', 'symbols',
  'leadingSymbol', 'status', 'verdict'
];
const symbolFields = ['key', 'buildId', 'image', 'name', 'offset', 'ns', 'mappings'];
const qualityFields = ['declaredRecords', 'availableRecords', 'missingSequences', 'partialBytes', 'diagnosticsOmitted'];
const countsFields = ['closed', 'incomplete', 'withinBudget', 'attributed', 'uncertain'];
const unknownReasons = new Set(['unmapped', 'no-symbol', 'stack-untrusted', 'capture-gap']);

function verifyQuality(quality) {
  fields(quality, qualityFields, 'capture quality');
  integer(quality.declaredRecords, 'declared records', 0, MAX_EVENTS);
  integer(quality.availableRecords, 'available records', 0, quality.declaredRecords);
  integer(quality.missingSequences, 'lost sequences');
  integer(quality.partialBytes, 'bytes of partial record', 0, EVENT_BYTES - 1);
  integer(quality.diagnosticsOmitted, 'omitted diagnostics', 0, MAX_EVENTS * 2);
  expect(quality.availableRecords < quality.declaredRecords || quality.partialBytes === 0,
    'REPORT_QUALITY', 'complete capture cannot have a partial record');
}

function verifySymbol(symbol, closingSequence) {
  fields(symbol, symbolFields, 'frame symbol');
  digest(symbol.buildId, 'symbol build identifier');
  text(symbol.image, 'symbol image name');
  text(symbol.name, 'symbol name', 240);
  hex(symbol.offset, 'symbol offset');
  expect(symbol.key === symbol.buildId + ':' + symbol.offset,
    'REPORT_SYMBOL', 'symbol key disagrees with its image identity');
  const ns = decimal(symbol.ns, 'symbol duration', 1n);
  let previous = 0;
  for (const mapping of array(symbol.mappings, 'symbol mapping records', MAX_EVENTS)) {
    integer(mapping, 'mapping sequence', previous + 1, closingSequence);
    previous = mapping;
  }
  expect(previous > 0, 'REPORT_SYMBOL', 'symbol has no mapping evidence');
  return { key: symbol.key, ns };
}

function verifyTimeBreakdown(frame) {
  const symbols = [];
  const keys = new Set();
  const closingSequence = frame.endSequence ?? 0xffffffff;
  for (const entry of array(frame.symbols, 'frame symbols', MAX_EVENTS)) {
    const symbol = verifySymbol(entry, closingSequence);
    const previous = symbols.at(-1);
    expect(!keys.has(symbol.key), 'REPORT_SYMBOL', 'duplicate symbol identity');
    expect(previous === undefined || previous.ns > symbol.ns ||
      (previous.ns === symbol.ns && compareText(previous.key, symbol.key) < 0),
    'REPORT_SYMBOL', 'symbols are outside the attribution order');
    keys.add(symbol.key);
    symbols.push(symbol);
  }
  const known = symbols.reduce((sum, symbol) => sum + symbol.ns, 0n);
  let unknownTotal = 0n;
  let priorReason = '';
  for (const entry of array(frame.unknownByReason, 'unknown time reasons', unknownReasons.size)) {
    fields(entry, ['reason', 'ns'], 'unknown bucket');
    expect(unknownReasons.has(entry.reason) && compareText(priorReason, entry.reason) < 0,
      'REPORT_DURATION', 'invalid or repeated unknown time reason');
    priorReason = entry.reason;
    unknownTotal += decimal(entry.ns, 'unknown reason duration', 1n);
  }
  const unknown = decimal(frame.unknownNs, 'unknown duration');
  const idle = decimal(frame.idleNs, 'idle duration');
  const duration = decimal(frame.durationNs, 'frame duration');
  expect(unknown === unknownTotal && known + unknown + idle === duration,
    'REPORT_DURATION', 'frame time buckets do not account for the observed duration');
  return { symbols, unknown, idle, duration };
}

function verifyFrame(frame, previousOpening) {
  fields(frame, frameFields, 'frame');
  integer(frame.pid, 'frame process', 1);
  integer(frame.thread, 'frame thread', 1);
  decimal(frame.id, 'frame identifier', 1n);
  integer(frame.startSequence, 'frame opening sequence', previousOpening + 1);
  expect(['closed', 'superseded', 'truncated', 'open-at-eof'].includes(frame.status),
    'REPORT_FRAME', 'unsupported frame status');
  if (frame.status === 'closed' || frame.status === 'superseded') {
    integer(frame.endSequence, 'frame ending sequence', frame.startSequence + 1);
  } else {
    expect(frame.endSequence === null, 'REPORT_FRAME', 'open frame cannot have an ending record');
  }
  const start = decimal(frame.startNs, 'frame start');
  const end = decimal(frame.endNs, 'frame end');
  const budget = decimal(frame.budgetNs, 'frame budget', 1n);
  const { symbols, unknown, idle, duration } = verifyTimeBreakdown(frame);
  expect(end - start === duration, 'REPORT_DURATION', 'frame endpoints disagree with duration');
  const verdict = decideFrame(duration, budget, idle, unknown, symbols, frame.status);
  expect(frame.verdict === verdict &&
    frame.leadingSymbol === (verdict === 'attributed' ? symbols[0].key : null),
  'REPORT_VERDICT', 'frame verdict disagrees with the evidence');
}

function verifyFrames(rows) {
  let previousOpening = 0;
  const last = new Map();
  for (const frame of array(rows, 'frames', MAX_FRAMES)) {
    verifyFrame(frame, previousOpening);
    previousOpening = frame.startSequence;
    const thread = frame.pid + '/' + frame.thread;
    const prior = last.get(thread);
    if (prior !== undefined) {
      expect(BigInt(frame.id) > BigInt(prior.id) && prior.endSequence !== null &&
        prior.endSequence <= frame.startSequence && BigInt(frame.startNs) >= BigInt(prior.endNs),
      'REPORT_FRAME', 'frames on the same thread overlap or have unordered identities');
    }
    last.set(thread, frame);
  }
}

function verifyDiagnostic(entry) {
  object(entry, 'diagnostic');
  switch (entry.code) {
    case 'capture-gap': {
      fields(entry, ['code', 'firstSequence', 'lastSequence', 'fromNs', 'untilNs'], 'gap diagnostic');
      integer(entry.firstSequence, 'gap first sequence', 1);
      integer(entry.lastSequence, 'gap last sequence', entry.firstSequence);
      const from = decimal(entry.fromNs, 'gap start');
      decimal(entry.untilNs, 'gap end', from);
      break;
    }
    case 'capture-truncated':
      fields(entry, ['code', 'declared', 'available', 'partialBytes'], 'truncation diagnostic');
      integer(entry.declared, 'truncation declaration', 1, MAX_EVENTS);
      integer(entry.available, 'truncation available', 0, entry.declared - 1);
      integer(entry.partialBytes, 'truncation remainder', 0, EVENT_BYTES - 1);
      break;
    case 'unmatched-unmap':
      fields(entry, ['code', 'pid', 'sequence', 'detail'], 'unmap diagnostic');
      integer(entry.pid, 'diagnostic process', 1);
      integer(entry.sequence, 'diagnostic sequence', 1);
      text(entry.detail, 'unload detail');
      break;
    case 'unmatched-frame-close':
      fields(entry, ['code', 'pid', 'thread', 'sequence', 'frame'], 'unmatched frame diagnostic');
      decimal(entry.frame, 'diagnostic frame', 1n);
      verifyDiagnosticScope(entry);
      break;
    case 'stack-limit':
    case 'unmatched-return':
    case 'overlapping-frame-open':
      fields(entry, ['code', 'pid', 'thread', 'sequence'], 'thread diagnostic');
      verifyDiagnosticScope(entry);
      break;
    default:
      expect(false, 'REPORT_DIAGNOSTIC', 'unsupported diagnostic code');
  }
}

function verifyDiagnosticScope(entry) {
  integer(entry.pid, 'diagnostic process', 1);
  integer(entry.thread, 'diagnostic thread', 1);
  integer(entry.sequence, 'diagnostic sequence', 1);
}

function verifyCaptureAccounting(entries, quality) {
  let totalLost = 0;
  let previousGapEnd = 0;
  let truncationSeen = false;
  for (const entry of array(entries, 'diagnostics', MAX_DIAGNOSTICS)) {
    verifyDiagnostic(entry);
    if (entry.code === 'capture-gap') {
      expect(!truncationSeen && entry.firstSequence > previousGapEnd,
        'REPORT_DIAGNOSTIC', 'capture gaps must be in sequence order');
      totalLost += entry.lastSequence - entry.firstSequence + 1;
      previousGapEnd = entry.lastSequence;
      continue;
    }
    if (entry.code === 'capture-truncated') {
      expect(!truncationSeen && entry.declared === quality.declaredRecords &&
        entry.available === quality.availableRecords && entry.partialBytes === quality.partialBytes,
      'REPORT_DIAGNOSTIC', 'truncation diagnostic disagrees with capture extent');
      truncationSeen = true;
    }
  }
  expect(totalLost <= quality.missingSequences, 'REPORT_DIAGNOSTIC', 'reported loss exceeds capture quality totals');
  if (quality.diagnosticsOmitted === 0) {
    expect(totalLost === quality.missingSequences &&
      truncationSeen === (quality.availableRecords < quality.declaredRecords),
    'REPORT_DIAGNOSTIC', 'capture quality requires missing diagnostics');
  } else {
    expect(entries.length === MAX_DIAGNOSTICS,
      'REPORT_DIAGNOSTIC', 'diagnostics are omitted before reaching the output limit');
  }
}

export function verifyReport(report) {
  fields(report, ['format', 'run', 'scenario', 'profile', 'inputs', 'quality', 'counts', 'frames', 'diagnostics'],
    'evidence report');
  expect(report.format === 'venue-evidence/1', 'INVALID_SCHEMA', 'unsupported evidence format');
  decimal(report.run, 'run identifier', 1n);
  text(report.scenario, 'scenario');
  text(report.profile, 'profile');
  fields(report.inputs, ['captureSha256', 'manifestSha256'], 'evidence inputs');
  digest(report.inputs.captureSha256, 'capture input hash');
  digest(report.inputs.manifestSha256, 'manifest input hash');
  verifyQuality(report.quality);
  verifyFrames(report.frames);
  fields(report.counts, countsFields, 'frame totals');
  expect(canonicalJson(report.counts) === canonicalJson(countFrames(report.frames)),
    'REPORT_COUNTS', 'frame totals disagree with the report');
  verifyCaptureAccounting(report.diagnostics, report.quality);
  return report;
}
