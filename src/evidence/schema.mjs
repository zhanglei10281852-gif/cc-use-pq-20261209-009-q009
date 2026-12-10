import {
  array, compareText, decimal, digest, expect, fields, hex, integer, object, text,
  canonicalJson
} from '../contracts.mjs';
import { EVENT_BYTES, MAX_EVENTS } from '../capture/format.mjs';
import { decideFrameEvidence, countFrames } from '../replay/frame.mjs';
import { MAX_DIAGNOSTICS, MAX_FRAMES } from '../replay/session.mjs';

const frameFields = [
  'pid', 'thread', 'id', 'startSequence', 'endSequence', 'startNs', 'endNs',
  'durationNs', 'budgetNs', 'idleNs', 'unknownNs', 'unknownByReason', 'symbols',
  'leadingSymbol', 'status', 'verdict'
];
const symbolFields = ['key', 'buildId', 'image', 'name', 'offset', 'ns', 'mappings'];
const sampleFields = ['records', 'coverageNs', 'groups', 'bounds'];
const sampleGroupFields = [
  'kind', 'split', 'mappingSequence', 'address', 'firstSequence', 'lastSequence',
  'sampleCount', 'firstNs', 'lastNs', 'leftNs', 'rightNs', 'lowerNs', 'upperNs', 'pointNs'
];
const sampleBoundFields = [
  'key', 'buildId', 'image', 'name', 'offset', 'lowerNs', 'upperNs', 'pointNs',
  'samples', 'calls', 'evidence'
];
const sampleSplits = new Set([
  'mapping-reuse', 'routine-change', 'mapping-generation', 'observation-change',
  'precise-boundary', 'capture-gap'
]);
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
  const coverage = frame.sample === undefined ? 0n : decimal(frame.sample.coverageNs, 'sampled coverage');
  expect(unknown === unknownTotal && known + unknown + idle + coverage === duration,
    'REPORT_DURATION', 'frame time buckets do not account for the observed duration');
  return { symbols, unknown, idle, duration, known, coverage };
}

function verifySampleGroup(group, closingSequence) {
  fields(group, sampleGroupFields, 'sample group');
  expect(group.kind === 'sample-call', 'REPORT_SAMPLE', 'unsupported sample group kind');
  expect(group.split === null || sampleSplits.has(group.split),
    'REPORT_SAMPLE', 'invalid sample group split reason');
  if (group.mappingSequence === null) {
    expect(group.mappingSequence === null, 'REPORT_SAMPLE', 'mapping sequence must be null or an integer');
  } else {
    integer(group.mappingSequence, 'sample mapping sequence', 1, closingSequence);
  }
  hex(group.address, 'sample address');
  integer(group.firstSequence, 'sample first sequence', 1, closingSequence);
  integer(group.lastSequence, 'sample last sequence', group.firstSequence, closingSequence);
  integer(group.sampleCount, 'sample group hits', 1, MAX_EVENTS);
  const first = decimal(group.firstNs, 'sample first time');
  const last = decimal(group.lastNs, 'sample last time');
  const left = decimal(group.leftNs, 'sample bracket left');
  const right = decimal(group.rightNs, 'sample bracket right');
  expect(first <= last && left <= first && last <= right,
    'REPORT_SAMPLE', 'sample bracket endpoints are out of order');
  const lower = decimal(group.lowerNs, 'sample lower bound');
  const upper = decimal(group.upperNs, 'sample upper bound');
  expect(lower <= upper, 'REPORT_SAMPLE', 'sample lower bound exceeds upper bound');
  const point = decimal(group.pointNs, 'sample point estimate');
  expect(lower === last - first, 'REPORT_SAMPLE', 'sample lower bound disagrees with its observations');
  expect(upper === right - left, 'REPORT_SAMPLE', 'sample upper bound disagrees with its bracket');
  expect(point === lower + (upper - lower) / 2n,
    'REPORT_SAMPLE', 'sample point estimate must be the bound midpoint');
  return group;
}

function verifySampleSection(sample, frame, closingSequence) {
  object(sample, 'frame sample');
  fields(sample, sampleFields, 'frame sample');
  integer(sample.records, 'sample records', 1, MAX_EVENTS);
  const coverage = decimal(sample.coverageNs, 'sampled coverage');
  const duration = decimal(frame.durationNs, 'frame duration');
  expect(coverage <= duration, 'REPORT_SAMPLE', 'sampled coverage exceeds frame duration');
  const groups = array(sample.groups, 'sample groups', MAX_EVENTS)
    .map(group => verifySampleGroup(group, closingSequence));
  expect(sample.records === groups.reduce((sum, group) => sum + group.sampleCount, 0),
    'REPORT_SAMPLE', 'sample groups do not account for every sample record');
  const groupIndex = new Map(groups.map(group => [canonicalJson(group), group]));
  const bounds = array(sample.bounds, 'sample bounds', MAX_EVENTS);
  const keys = new Set();
  for (const bound of bounds) {
    fields(bound, sampleBoundFields, 'sample bound');
    digest(bound.buildId, 'sample symbol build identifier');
    text(bound.image, 'sample symbol image name');
    text(bound.name, 'sample symbol name', 240);
    hex(bound.offset, 'sample symbol offset');
    expect(bound.key === bound.buildId + ':' + bound.offset,
      'REPORT_SAMPLE', 'sample symbol key disagrees with its image identity');
    expect(!keys.has(bound.key), 'REPORT_SAMPLE', 'duplicate sample routine identity');
    keys.add(bound.key);
    const lower = decimal(bound.lowerNs, 'sample bound lower');
    const upper = decimal(bound.upperNs, 'sample bound upper');
    expect(lower <= upper, 'REPORT_SAMPLE', 'sample routine lower bound exceeds upper bound');
    const point = decimal(bound.pointNs, 'sample bound point');
    expect(lower <= point && point <= upper, 'REPORT_SAMPLE', 'sample point estimate lies outside its range');
    integer(bound.samples, 'sample bound hits', 1, MAX_EVENTS);
    integer(bound.calls, 'sample bound calls', 1, MAX_EVENTS);
    const evidence = array(bound.evidence, 'sample bound evidence', MAX_EVENTS);
    expect(evidence.length === bound.calls, 'REPORT_SAMPLE', 'sample call evidence count disagrees');
    let sumLower = 0n;
    let sumUpper = 0n;
    let sumPoint = 0n;
    let sumSamples = 0;
    let previousSequence = 0;
    for (const row of evidence) {
      verifySampleGroup(row, closingSequence);
      expect(groupIndex.has(canonicalJson(row)), 'REPORT_SAMPLE', 'bound evidence is not a reported sample group');
      expect(row.firstSequence > previousSequence, 'REPORT_SAMPLE', 'sample evidence is out of sequence order');
      previousSequence = row.firstSequence;
      sumLower += BigInt(row.lowerNs);
      sumUpper += BigInt(row.upperNs);
      sumPoint += BigInt(row.pointNs);
      sumSamples += row.sampleCount;
    }
    expect(lower === sumLower && upper === sumUpper && BigInt(bound.pointNs) === sumPoint &&
      bound.samples === sumSamples,
    'REPORT_SAMPLE', 'sample routine bounds disagree with their call evidence');
  }
  return sample;
}

function verifyFrame(frame, previousOpening) {
  object(frame, 'frame');
  for (const key of frameFields) {
    expect(Object.hasOwn(frame, key), 'INVALID_SCHEMA', 'frame lacks ' + key);
  }
  for (const key of Object.keys(frame)) {
    expect(frameFields.includes(key) || key === 'sample',
      'INVALID_SCHEMA', 'frame has unexpected field ' + key);
  }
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
  decimal(frame.budgetNs, 'frame budget', 1n);
  const { symbols, duration } = verifyTimeBreakdown(frame);
  expect(end - start === duration, 'REPORT_DURATION', 'frame endpoints disagree with duration');
  const closingSequence = frame.endSequence ?? 0xffffffff;
  if (frame.sample !== undefined) {
    verifySampleSection(frame.sample, frame, closingSequence);
  }
  const decision = decideFrameEvidence(frame);
  expect(frame.verdict === decision.verdict && frame.leadingSymbol === decision.leadingSymbol,
    'REPORT_VERDICT', 'frame verdict disagrees with the evidence');
  if (decision.verdict === 'attributed' && frame.sample === undefined) {
    expect(frame.leadingSymbol === symbols[0].key, 'REPORT_VERDICT', 'leading symbol disagrees with order');
  }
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
