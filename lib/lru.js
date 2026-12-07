"use strict";

// LRU caches transpiled scripts in memory, bounded by total bytes (keys +
// values): the least recently used scripts are evicted first. Entries larger
// than the whole budget are not cached.
class LRU {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.bytes = 0;
    this.m = new Map(); // insertion order = recency, oldest first
  }

  get(key) {
    if (!this.m.has(key)) return undefined;
    const e = this.m.get(key);
    this.m.delete(key);
    this.m.set(key, e);
    return e.val;
  }

  // add reports whether the entry is cached.
  add(key, val) {
    if (this.m.has(key)) {
      this.get(key);
      return true;
    }
    const size = Buffer.byteLength(key) + Buffer.byteLength(val);
    if (size > this.maxBytes) return false;
    this.m.set(key, { val, size });
    this.bytes += size;
    for (const [k, e] of this.m) {
      if (this.bytes <= this.maxBytes) break;
      this.m.delete(k);
      this.bytes -= e.size;
    }
    return true;
  }

  stats() { return { entries: this.m.size, bytes: this.bytes }; }
}

module.exports = { LRU };
