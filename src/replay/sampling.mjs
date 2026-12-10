import { compareBig, compareText } from '../contracts.mjs';

/**
 *
 * A sampling record (event kind `sample`, type 8) is a single point observation of
 * the instruction pointer at one monotonic tick. Unlike enter/leave records it has
 * no boundary semantics: a hit must never be booked as a definite call duration.
 *
 * Consecutive sample observations that resolve to the same routine identity under
 * the SAME mapping generation are grouped into one sampled call instance. The
 * grouping is broken by:
 *   - a different routine or a different mapping record (image unload + address
 *     reuse gives a new mappingSequence even when the virtual address and the
 *     symbol offset are identical);
 *   - a precise call/frame boundary between the samples;
 *   - a capture gap (missing sequences) between the samples.
 *
 * For one sampled call group with samples at t0..tk and outer anchor ticks L
 * (tick of the anchor immediately before the first sample) and R (tick of the
 * anchor immediately after the last sample), the true call duration is only
 * interval-censored:
 *   lower = tk - t0   (positive observations span; zero for a single hit)
 *   upper = R - L     (the whole bracket in which entry and exit can fall)
 * The midpoint `point` is only a transparent central estimate used to present
 * the naive "point samples look slower" impression; every deterministic conclusion
 * uses the [lower, upper] range.
 */

export function sampleIdentity(observation) {
  const resolution = observation.resolution;
  if (resolution?.kind === 'symbol') {
    return 'symbol:' + resolution.symbol.key + ':' + resolution.mappingSequence;
  }
  return 'unknown:' + (resolution?.reason ?? 'unresolved') + ':' + (resolution?.mappingSequence ?? 0);
}

function splitReason(previousGroup, sample) {
  const previous = previousGroup.samples.at(-1);
  if (sample.leftKind === 'capture-gap') return 'capture-gap';
  if (sample.leftKind !== 'sample') return 'precise-boundary';
  const previousResolution = previous.resolution;
  const currentResolution = sample.resolution;
  if (previousResolution?.kind === 'symbol' && currentResolution?.kind === 'symbol') {
    if (previousResolution.symbol.key === currentResolution.symbol.key &&
      previousResolution.mappingSequence !== currentResolution.mappingSequence) {
      // Same virtual address / routine identity observed across an unload and a
      // later mapping at the reused address: these are different call instances.
      return 'mapping-reuse';
    }
    if (previousResolution.symbol.key !== currentResolution.symbol.key) {
      return 'routine-change';
    }
    if (previousResolution.mappingSequence !== currentResolution.mappingSequence) {
      return 'mapping-generation';
    }
  }
  return 'observation-change';
}

/**
 * Build per-routine duration ranges and per-group evidence rows from an ordered
 * list of sample observations. Observation fields are documented on Frame; the
 * function only relies on plain data so the explain path can reuse it.
 */
export function buildSampleEvidence(samples) {
  const groups = [];
  for (const sample of samples) {
    const identity = sampleIdentity(sample);
    const previousGroup = groups.at(-1);
    const continues = previousGroup !== undefined &&
      previousGroup.identity === identity &&
      sample.leftKind === 'sample';
    if (continues) {
      sample.groupSplit = null;
      previousGroup.samples.push(sample);
    } else {
      const split = previousGroup === undefined ? null : splitReason(previousGroup, sample);
      sample.groupSplit = split;
      groups.push({ identity, resolution: sample.resolution, split, samples: [sample] });
    }
  }

  const boundsMap = new Map();
  const evidence = [];

  for (const group of groups) {
    const first = group.samples[0];
    const last = group.samples.at(-1);
    const leftTick = first.leftTick ?? first.tick;
    const rightTick = last.rightTick ?? last.tick;
    const lower = last.tick - first.tick;
    const upper = rightTick - leftTick;
    const point = lower + ((upper - lower) / 2n);
    const row = {
      kind: 'sample-call',
      split: group.split,
      mappingSequence: group.resolution?.mappingSequence ?? null,
      address: last.address.toString(16),
      firstSequence: first.sequence,
      lastSequence: last.sequence,
      sampleCount: group.samples.length,
      firstNs: first.tick.toString(),
      lastNs: last.tick.toString(),
      leftNs: leftTick.toString(),
      rightNs: rightTick.toString(),
      lowerNs: lower.toString(),
      upperNs: upper.toString(),
      pointNs: point.toString()
    };
    evidence.push(row);

    if (group.resolution?.kind === 'symbol') {
      const symbol = group.resolution.symbol;
      let bucket = boundsMap.get(symbol.key);
      if (bucket === undefined) {
        bucket = {
          key: symbol.key,
          buildId: symbol.buildId,
          image: symbol.image,
          name: symbol.name,
          offset: symbol.offset,
          lower: 0n,
          upper: 0n,
          point: 0n,
          sampleCount: 0,
          calls: 0
        };
        boundsMap.set(symbol.key, bucket);
      }
      bucket.lower += lower;
      bucket.upper += upper;
      bucket.point += point;
      bucket.sampleCount += group.samples.length;
      bucket.calls += 1;
    }
  }

  const bounds = [...boundsMap.values()]
    .sort((a, b) => compareBig(b.lower, a.lower) || compareText(a.key, b.key))
    .map(bucket => ({
      key: bucket.key,
      buildId: bucket.buildId,
      image: bucket.image,
      name: bucket.name,
      offset: bucket.offset,
      lowerNs: bucket.lower.toString(),
      upperNs: bucket.upper.toString(),
      pointNs: bucket.point.toString(),
      samples: bucket.sampleCount,
      calls: bucket.calls,
      evidence: []
    }));

  // Attach the exact group rows belonging to each routine key. Group identity for
  // symbol groups encodes the symbol key; rebuild the association from groups.
  const rowsByKey = new Map();
  for (const [index, group] of groups.entries()) {
    if (group.resolution?.kind !== 'symbol') continue;
    const key = group.resolution.symbol.key;
    if (!rowsByKey.has(key)) rowsByKey.set(key, []);
    rowsByKey.get(key).push(evidence[index]);
  }
  for (const row of bounds) {
    row.evidence = (rowsByKey.get(row.key) ?? [])
      .sort((a, b) => a.firstSequence - b.firstSequence);
  }

  return {
    records: samples.length,
    groups: evidence,
    bounds
  };
}

/**
 * Classify how two routine time intervals compare. Intervals are inclusive and
 * expressed as [lower, upper] bigint nanoseconds. Touching endpoints still count
 * as overlapping: equality remains possible, so no confirmed change is claimed.
 */
export function classifyIntervalChange(beforeLower, beforeUpper, afterLower, afterUpper) {
  if (afterLower > beforeUpper) return 'confirmed-increase';
  if (afterUpper < beforeLower) return 'confirmed-decrease';
  if (beforeLower === afterLower && beforeUpper === afterUpper) return 'equal';
  return 'overlap-indeterminate';
}

export function frameEvidenceBasis(frame) {
  if (frame?.sample === undefined || frame.sample === null) return 'precise-call';
  const hasPrecise = Array.isArray(frame.symbols) && frame.symbols.length > 0;
  const hasSampledRoutine = Array.isArray(frame.sample.bounds) && frame.sample.bounds.length > 0;
  if (hasPrecise && hasSampledRoutine) return 'mixed';
  if (hasPrecise) return 'precise-call';
  return 'sampled';
}
