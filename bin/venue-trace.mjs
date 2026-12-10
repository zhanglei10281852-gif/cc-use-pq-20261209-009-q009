#!/usr/bin/env node
import { analyzeFiles, verifyInputs } from '../src/analyze.mjs';
import { expect } from '../src/contracts.mjs';
import { packReport, publishBundle, readBundle } from '../src/evidence/bundle.mjs';
import { compareReports, selectFrames } from '../src/evidence/inspect.mjs';
import { timelineFiles } from '../src/evidence/timeline.mjs';
import { explainFiles } from '../src/evidence/explain.mjs';

const commands = new Map([
  ['analyze', { arguments: 2, flags: ['out'] }],
  ['show', { arguments: 1, flags: ['from', 'to', 'pid', 'thread', 'verdict', 'basis'] }],
  ['timeline', { arguments: 2, flags: ['from', 'to', 'pid', 'thread', 'after', 'limit'] }],
  ['compare', { arguments: 2, flags: [] }],
  ['verify', { arguments: 3, flags: [] }],
  ['explain', { arguments: 3, flags: ['pid', 'thread', 'frame'] }]
]);

const help = [
  'Venue Trace',
  '  analyze CAPTURE MANIFEST [--out FILE]',
  '  show BUNDLE [--from NS] [--to NS] [--pid PID] [--thread TID] [--verdict VERDICT] [--basis precise-call|sampled|mixed]',
  '  timeline CAPTURE MANIFEST [--from NS] [--to NS] [--pid PID] [--thread TID] [--after SEQ] [--limit N]',
  '  compare BASELINE CANDIDATE',
  '  verify BUNDLE CAPTURE MANIFEST',
  '  explain BUNDLE CAPTURE MANIFEST --pid PID --thread TID --frame ID'
].join('\n');

function parse(argv) {
  const [command, ...tokens] = argv;
  const usage = commands.get(command);
  expect(usage !== undefined, 'USAGE', 'unknown command; see --help');
  const paths = [];
  const options = new Map();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.startsWith('--')) {
      paths.push(token);
      continue;
    }
    const name = token.slice(2);
    const value = tokens[++index];
    expect(usage.flags.includes(name) && !options.has(name), 'USAGE', 'invalid option ' + token);
    expect(value !== undefined && value.length > 0 && !value.startsWith('--'),
      'USAGE', token + ' needs a value');
    options.set(name, value);
  }
  expect(paths.length === usage.arguments, 'USAGE', 'incorrect number of paths; see --help');
  return { command, paths, options };
}

function numericOption(options, name) {
  const value = options.get(name);
  if (value === undefined) return undefined;
  expect(/^[1-9][0-9]{0,9}$/.test(value), 'USAGE', '--' + name + ' must be a positive integer');
  return Number(value);
}

async function run({ command, paths, options }) {
  switch (command) {
    case 'analyze': {
      const report = await analyzeFiles(paths[0], paths[1]);
      const destination = options.get('out');
      return destination === undefined ? packReport(report) : await publishBundle(destination, report);
    }
    case 'show': {
      const { report } = await readBundle(paths[0]);
      return selectFrames(report, {
        from: options.get('from'),
        to: options.get('to'),
        pid: numericOption(options, 'pid'),
        thread: numericOption(options, 'thread'),
        verdict: options.get('verdict'),
        basis: options.get('basis')
      });
    }
    case 'timeline':
      return timelineFiles(paths[0], paths[1], {
        from: options.get('from'),
        to: options.get('to'),
        pid: numericOption(options, 'pid'),
        thread: numericOption(options, 'thread'),
        after: numericOption(options, 'after'),
        limit: numericOption(options, 'limit')
      });
    case 'compare': {
      const [first, second] = await Promise.all(paths.map(readBundle));
      return compareReports(first.report, second.report);
    }
    case 'explain':
      return explainFiles(paths[0], paths[1], paths[2], {
        pid: numericOption(options, 'pid'),
        thread: numericOption(options, 'thread'),
        frame: options.get('frame')
      });
    case 'verify': {
      const bundle = await readBundle(paths[0]);
      const actual = await verifyInputs(bundle.report, paths[1], paths[2]);
      expect(packReport(actual).reportSha256 === bundle.reportSha256,
        'REPLAY_MISMATCH', 'the bundled report differs from recomputed evidence');
      return { run: actual.run, reportSha256: bundle.reportSha256, status: 'verified' };
    }
  }
}

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === '--help') {
  process.stdout.write(help + '\n');
} else {
  try {
    const result = await run(parse(argv));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error.code ?? 'FAILURE', detail: error.message }) + '\n');
    process.exitCode = error.code === 'USAGE' ? 2 : 1;
  }
}
