import { describe, expect, it } from 'vitest';
import { HashRing, moduloShard } from '../src/sharding/hash-ring.js';

const keys = Array.from({ length: 20_000 }, (_, i) => `usr_${i}`);

describe('consistent hashing', () => {
  it('always maps the same key to the same node', () => {
    const a = new HashRing(['s0', 's1', 's2']);
    const b = new HashRing(['s2', 's0', 's1']); // insertion order does not matter
    for (const key of keys.slice(0, 500)) expect(a.get(key)).toBe(b.get(key));
  });

  it('spreads keys evenly thanks to virtual nodes', () => {
    const ring = new HashRing(['s0', 's1', 's2', 's3']);
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(ring.get(key), (counts.get(ring.get(key)) ?? 0) + 1);
    for (const count of counts.values()) {
      expect(count / keys.length).toBeGreaterThan(0.2);
      expect(count / keys.length).toBeLessThan(0.3);
    }
  });

  it('moves only ~1/N of the keys when a node is added (modulo moves ~80%)', () => {
    const before = ['s0', 's1', 's2', 's3'];
    const after = [...before, 's4'];
    const r1 = new HashRing(before);
    const r2 = new HashRing(after);
    const ringMoved = keys.filter((k) => r1.get(k) !== r2.get(k)).length / keys.length;
    const moduloMoved = keys.filter((k) => moduloShard(k, before) !== moduloShard(k, after)).length / keys.length;
    expect(ringMoved).toBeGreaterThan(0.15);
    expect(ringMoved).toBeLessThan(0.26);
    expect(moduloMoved).toBeGreaterThan(0.7);
    // Every key that moved went to the new node, none were shuffled between old nodes.
    expect(keys.filter((k) => r1.get(k) !== r2.get(k)).every((k) => r2.get(k) === 's4')).toBe(true);
  });

  it('only remaps the keys of a removed node', () => {
    const ring = new HashRing(['s0', 's1', 's2']);
    const owners = new Map(keys.map((k) => [k, ring.get(k)]));
    ring.remove('s1');
    for (const [key, node] of owners) if (node !== 's1') expect(ring.get(key)).toBe(node);
  });
});
