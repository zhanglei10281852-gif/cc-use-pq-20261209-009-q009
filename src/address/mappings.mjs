import { expect } from '../contracts.mjs';
import { greatestStart, matchSymbol } from './catalog.mjs';

const MAX_MAPPINGS = 4096;

export class ProcessMappings {
  #processes = new Map();
  #catalog;

  constructor(catalog) {
    this.#catalog = catalog;
  }

  #open(pid) {
    let ranges = this.#processes.get(pid);
    if (ranges === undefined) {
      ranges = [];
      this.#processes.set(pid, ranges);
    }
    return ranges;
  }

  load({ pid, a, b, c, sequence }) {
    const imageId = Number(a);
    const image = this.#catalog.get(imageId);
    expect(image !== undefined, 'UNKNOWN_IMAGE',
      'mapping at record ' + sequence + ' references image ' + imageId);
    const ranges = this.#open(pid);
    expect(ranges.length < MAX_MAPPINGS, 'MAPPING_LIMIT', 'too many active image ranges');
    const end = b + c;
    const index = greatestStart(ranges, b);
    const previous = ranges[index];
    const next = ranges[index + 1];
    expect((previous === undefined || previous.end <= b) && (next === undefined || end <= next.start),
      'MAPPING_OVERLAP', 'active ranges overlap at record ' + sequence);
    ranges.splice(index + 1, 0, { start: b, end, image, sequence });
  }

  unload({ pid, a, b, sequence }) {
    const ranges = this.#processes.get(pid) ?? [];
    const index = greatestStart(ranges, b);
    const selected = ranges[index];
    if (selected === undefined || selected.start !== b || selected.image.id !== Number(a)) {
      return {
        code: 'unmatched-unmap',
        pid,
        sequence,
        detail: 'unload has no matching observed image mapping'
      };
    }
    ranges.splice(index, 1);
    if (ranges.length === 0) {
      this.#processes.delete(pid);
    }
    return null;
  }

  invalidate() {
    this.#processes.clear();
  }

  resolve(pid, pc) {
    const ranges = this.#processes.get(pid) ?? [];
    const index = greatestStart(ranges, pc);
    const mapping = ranges[index];
    if (mapping === undefined || pc >= mapping.end) {
      return { kind: 'unknown', reason: 'unmapped' };
    }
    const relative = pc - mapping.start;
    const symbol = matchSymbol(mapping.image, relative);
    if (symbol === null) {
      return {
        kind: 'unknown',
        reason: 'no-symbol',
        mappingSequence: mapping.sequence
      };
    }
    return { kind: 'symbol', symbol, mappingSequence: mapping.sequence };
  }
}
