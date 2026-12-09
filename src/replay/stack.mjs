const MAX_STACK = 2048;

export class ThreadStack {
  #entries = [];
  #confidence;

  constructor(confidence) {
    this.#confidence = confidence;
  }

  get current() {
    if (!this.#confidence) {
      return { kind: 'unknown', reason: 'stack-untrusted' };
    }
    return this.#entries.at(-1)?.resolution ?? { kind: 'idle' };
  }

  enter(address, resolution) {
    if (!this.#confidence) return null;
    if (this.#entries.length === MAX_STACK) {
      this.invalidate();
      return 'stack-limit';
    }
    this.#entries.push({ address, resolution });
    return null;
  }

  leave(address) {
    if (!this.#confidence) return null;
    if (this.#entries.at(-1)?.address !== address) {
      this.invalidate();
      return 'unmatched-return';
    }
    this.#entries.pop();
    return null;
  }

  invalidate() {
    this.#entries.length = 0;
    this.#confidence = false;
  }

  reset() {
    this.#entries.length = 0;
    this.#confidence = true;
  }
}
