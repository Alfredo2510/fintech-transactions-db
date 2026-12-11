import { createHash } from 'node:crypto';

/** Stable 32-bit hash. MD5 is fine here: we need an even spread, not cryptographic strength. */
export function hash32(key: string): number {
  return createHash('md5').update(key).digest().readUInt32BE(0);
}

/** The naive approach, kept for comparison: changing N remaps almost every key. */
export function moduloShard<T>(key: string, nodes: readonly T[]): T {
  return nodes[hash32(key) % nodes.length]!;
}

/**
 * Consistent hashing with virtual nodes.
 *
 * Each shard is placed on a 32-bit ring many times (virtual nodes). A key belongs to the first
 * virtual node clockwise from its hash. Adding a shard only steals the keys that fall right
 * before its new points, about 1/N of the data, instead of reshuffling everything.
 * More virtual nodes = more even distribution (at the cost of a bigger in-memory ring).
 */
export class HashRing<T extends string = string> {
  private points: { hash: number; node: T }[] = [];

  constructor(
    nodes: readonly T[] = [],
    private readonly virtualNodes = 160,
  ) {
    for (const node of nodes) this.add(node);
  }

  get nodes(): T[] {
    return [...new Set(this.points.map((p) => p.node))];
  }

  add(node: T): void {
    if (this.points.some((p) => p.node === node)) throw new Error(`Node ${node} is already in the ring`);
    for (let i = 0; i < this.virtualNodes; i++) this.points.push({ hash: hash32(`${node}#${i}`), node });
    this.points.sort((a, b) => a.hash - b.hash);
  }

  remove(node: T): void {
    this.points = this.points.filter((p) => p.node !== node);
  }

  get(key: string): T {
    if (this.points.length === 0) throw new Error('The ring has no nodes');
    const h = hash32(key);
    // Binary search for the first point with hash >= h; wrap around to the start.
    let low = 0;
    let high = this.points.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.points[mid]!.hash < h) low = mid + 1;
      else high = mid;
    }
    return this.points[low === this.points.length ? 0 : low]!.node;
  }
}
