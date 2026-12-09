import {
  expect, MAX_MANIFEST_BYTES, MAX_TRACE_BYTES, readBounded
} from './contracts.mjs';
import { openCapture } from './capture/format.mjs';
import { loadManifest } from './address/catalog.mjs';
import { replay } from './replay/session.mjs';
import { verifyReport } from './evidence/schema.mjs';

export function analyzeCapture(captureBytes, manifestBytes) {
  const capture = openCapture(captureBytes);
  const manifest = loadManifest(manifestBytes, captureBytes, capture.run);
  const reconstructed = replay(capture, manifest);
  return verifyReport({
    format: 'venue-evidence/1',
    run: capture.run.toString(),
    scenario: manifest.scenario,
    profile: manifest.profile,
    inputs: {
      captureSha256: manifest.captureSha256,
      manifestSha256: manifest.manifestSha256
    },
    ...reconstructed
  });
}

export async function analyzeFiles(capturePath, manifestPath) {
  const [captureBytes, manifestBytes] = await Promise.all([
    readBounded(capturePath, MAX_TRACE_BYTES),
    readBounded(manifestPath, MAX_MANIFEST_BYTES)
  ]);
  return analyzeCapture(captureBytes, manifestBytes);
}

export async function verifyInputs(report, capturePath, manifestPath) {
  const actual = await analyzeFiles(capturePath, manifestPath);
  expect(report.run === actual.run && report.inputs.captureSha256 === actual.inputs.captureSha256 &&
    report.inputs.manifestSha256 === actual.inputs.manifestSha256,
  'INPUT_MISMATCH', 'supplied inputs do not belong to the bundle');
  return actual;
}
