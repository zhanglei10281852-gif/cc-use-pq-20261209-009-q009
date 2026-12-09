import { randomUUID } from 'node:crypto';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  canonicalJson, digest, expect, fields, MAX_REPORT_BYTES, parseJson, readBounded, sha256
} from '../contracts.mjs';
import { verifyReport } from './schema.mjs';

function reportHash(report) {
  return sha256(canonicalJson(report));
}

export function packReport(report) {
  verifyReport(report);
  return {
    format: 'venue-bundle/1',
    reportSha256: reportHash(report),
    report
  };
}

export function unpackReport(bytes) {
  const bundle = parseJson(bytes, 'evidence bundle');
  fields(bundle, ['format', 'reportSha256', 'report'], 'evidence bundle');
  expect(bundle.format === 'venue-bundle/1', 'INVALID_SCHEMA', 'unsupported bundle format');
  digest(bundle.reportSha256, 'report hash');
  verifyReport(bundle.report);
  expect(reportHash(bundle.report) === bundle.reportSha256, 'REPORT_HASH', 'bundle report hash differs');
  return bundle;
}

export async function readBundle(path) {
  return unpackReport(await readBounded(path, MAX_REPORT_BYTES));
}

async function writeSynced(path, data, ownership) {
  const file = await open(path, 'wx', 0o600);
  ownership.created = true;
  try {
    await file.writeFile(data);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function syncParent(directory) {
  if (process.platform === 'win32') return;
  const file = await open(directory, 'r');
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function publishBundle(path, report) {
  const bundle = packReport(report);
  const data = Buffer.from(JSON.stringify(bundle) + '\n');
  expect(data.length <= MAX_REPORT_BYTES, 'FILE_LIMIT', 'encoded report exceeds byte limit');
  const parent = dirname(path);
  const staged = join(parent, '.' + basename(path) + '.' + randomUUID() + '.tmp');
  const ownership = { created: false };
  try {
    await writeSynced(staged, data, ownership);
    try {
      await link(staged, path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = await readBundle(path);
      expect(previous.reportSha256 === bundle.reportSha256,
        'BUNDLE_EXISTS', 'destination already contains different evidence');
      await syncParent(parent);
      return { path, state: 'unchanged', reportSha256: bundle.reportSha256 };
    }
    await syncParent(parent);
    return { path, state: 'saved', reportSha256: bundle.reportSha256 };
  } finally {
    if (ownership.created) await unlink(staged);
  }
}
