import { ProcessMappings } from '../address/mappings.mjs';
import { expect } from '../contracts.mjs';
import { countFrames, Frame } from './frame.mjs';
import { ThreadStack } from './stack.mjs';

export const MAX_FRAMES = 24000;
export const MAX_THREADS = 4096;
export const MAX_DIAGNOSTICS = 4096;

class Session {
  #addresses;
  #threads = new Map();
  #active = new Set();
  #frames = [];
  #diagnostics = [];
  #discardedDiagnostics = 0;
  #lastTick = 0n;
  #lossSeen = false;
  #lost = 0;

  constructor(images) {
    this.#addresses = new ProcessMappings(images);
  }

  #diagnostic(entry) {
    if (this.#diagnostics.length < MAX_DIAGNOSTICS) {
      this.#diagnostics.push(entry);
    } else {
      this.#discardedDiagnostics++;
    }
  }

  #thread(event) {
    const key = event.pid + '/' + event.thread;
    let context = this.#threads.get(key);
    if (context === undefined) {
      expect(this.#threads.size < MAX_THREADS, 'THREAD_LIMIT', 'capture exceeds thread limit');
      context = { stack: new ThreadStack(!this.#lossSeen), frame: null, frameId: 0n };
      this.#threads.set(key, context);
    }
    return context;
  }

  #close(context, state, endSequence = null) {
    this.#frames.push(context.frame.finish(state, endSequence));
    context.frame = null;
    this.#active.delete(context);
  }

  #perThread(event) {
    const context = this.#thread(event);
    if (context.frame) {
      if (event.kind === 'sample') {
        const resolution = this.#addresses.resolve(event.pid, event.a);
        context.frame.addUntil(event.tick, { kind: 'sample', resolution }, event);
      } else {
        context.frame.addUntil(event.tick, context.stack.current, event);
      }
    }
    switch (event.kind) {
      case 'enter':
        this.#stackOperation(context.stack.enter(event.a, this.#addresses.resolve(event.pid, event.a)), event);
        break;
      case 'leave':
        this.#stackOperation(context.stack.leave(event.a), event);
        break;
      case 'reset':
        context.stack.reset();
        break;
      case 'begin':
        this.#begin(context, event);
        break;
      case 'end':
        this.#end(context, event);
        break;
      case 'sample':
        // Sampling points carry no stack transition; the frame ledger recorded
        // the bracketed interval and the resolved observation above.
        break;
    }
  }

  #stackOperation(code, { pid, thread, sequence }) {
    if (code !== null) {
      this.#diagnostic({ code, pid, thread, sequence });
    }
  }

  #begin(context, event) {
    expect(event.a > context.frameId, 'FRAME_ORDER', 'frame identifiers must increase within a thread');
    if (context.frame) {
      this.#close(context, 'superseded', event.sequence);
      this.#diagnostic({
        code: 'overlapping-frame-open',
        pid: event.pid,
        thread: event.thread,
        sequence: event.sequence
      });
    }
    expect(this.#frames.length + this.#active.size < MAX_FRAMES, 'FRAME_LIMIT', 'too many frames');
    context.frameId = event.a;
    context.frame = new Frame(event);
    this.#active.add(context);
  }

  #end(context, event) {
    if (context.frame === null || context.frameId !== event.a) {
      this.#diagnostic({
        code: 'unmatched-frame-close',
        pid: event.pid,
        thread: event.thread,
        sequence: event.sequence,
        frame: event.a.toString()
      });
      return;
    }
    this.#close(context, 'closed', event.sequence);
  }

  #loss(event) {
    this.#lost += event.last - event.first + 1;
    this.#lossSeen = true;
    const gapAnchor = { kind: 'capture-gap', sequence: event.first };
    for (const context of this.#active) {
      context.frame.addUntil(event.from, context.stack.current, gapAnchor);
      context.frame.addUntil(event.until, { kind: 'unknown', reason: 'capture-gap' }, gapAnchor);
    }
    for (const context of this.#threads.values()) {
      context.stack.invalidate();
    }
    this.#addresses.invalidate();
    this.#diagnostic({
      code: 'capture-gap',
      firstSequence: event.first,
      lastSequence: event.last,
      fromNs: event.from.toString(),
      untilNs: event.until.toString()
    });
  }

  apply(event) {
    if (event.kind === 'loss') {
      this.#loss(event);
      return;
    }
    this.#lastTick = event.tick;
    switch (event.kind) {
      case 'map':
        this.#addresses.load(event);
        break;
      case 'unmap': {
        const issue = this.#addresses.unload(event);
        if (issue !== null) this.#diagnostic(issue);
        break;
      }
      default:
        this.#perThread(event);
    }
  }

  finalize(capture) {
    if (capture.truncated) {
      this.#diagnostic({
        code: 'capture-truncated',
        declared: capture.declared,
        available: capture.available,
        partialBytes: capture.tail
      });
    }
    for (const context of this.#active) {
      if (!capture.truncated) {
        context.frame.addUntil(this.#lastTick, context.stack.current, { kind: 'eof', sequence: null });
      }
      this.#close(context, capture.truncated ? 'truncated' : 'open-at-eof');
    }
    this.#frames.sort((a, b) => a.startSequence - b.startSequence);
    return {
      quality: {
        declaredRecords: capture.declared,
        availableRecords: capture.available,
        missingSequences: this.#lost,
        partialBytes: capture.tail,
        diagnosticsOmitted: this.#discardedDiagnostics
      },
      counts: countFrames(this.#frames),
      frames: this.#frames,
      diagnostics: this.#diagnostics
    };
  }
}

export function replay(capture, manifest) {
  const session = new Session(manifest.images);
  for (const event of capture.records()) {
    session.apply(event);
  }
  return session.finalize(capture);
}
