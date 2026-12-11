// How many customers have to move when we add a 5th shard?  npm run shard:rebalance
import { HashRing, moduloShard } from '../src/sharding/hash-ring.js';

const KEYS = 100_000;
const owners = Array.from({ length: KEYS }, (_, i) => `usr_${i}`);
const before = ['shard_0', 'shard_1', 'shard_2', 'shard_3'];
const after = [...before, 'shard_4'];

const ringBefore = new HashRing(before);
const ringAfter = new HashRing(after);

const moved = (a: (k: string) => string, b: (k: string) => string) => owners.filter((k) => a(k) !== b(k)).length;
const pct = (n: number) => `${((n / KEYS) * 100).toFixed(1)}%`;

const moduloMoved = moved((k) => moduloShard(k, before), (k) => moduloShard(k, after));
const ringMoved = moved((k) => ringBefore.get(k), (k) => ringAfter.get(k));

const distribution = new Map<string, number>();
for (const k of owners) distribution.set(ringAfter.get(k), (distribution.get(ringAfter.get(k)) ?? 0) + 1);

console.log(`Adding a 5th shard to 4, with ${KEYS.toLocaleString('en-US')} customers:\n`);
console.log('| Strategy | Customers that must move |');
console.log('|---|---:|');
console.log(`| hash(key) % N | ${moduloMoved.toLocaleString('en-US')} (${pct(moduloMoved)}) |`);
console.log(`| Consistent hashing, 160 virtual nodes | ${ringMoved.toLocaleString('en-US')} (${pct(ringMoved)}) |`);
console.log(`| Theoretical minimum (1/5) | ${(KEYS / 5).toLocaleString('en-US')} (20.0%) |\n`);
console.log('Distribution after adding shard_4:');
for (const [shard, count] of [...distribution].sort()) console.log(`  ${shard}: ${count.toLocaleString('en-US')} (${pct(count)})`);
