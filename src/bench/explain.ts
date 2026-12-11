import type pg from 'pg';

export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Heap Fetches'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Subplans Removed'?: number;
  Plans?: PlanNode[];
}

export interface PlanSummary {
  executionMs: number;
  planningMs: number;
  /** Distinct node types, e.g. ["Limit", "Index Only Scan"]. */
  nodeTypes: string[];
  indexes: string[];
  /** Partitions actually scanned (leaf scans on transactions_*). */
  partitionsScanned: number;
  sharedBuffers: number;
  heapFetches: number;
}

const SCAN_NODES = new Set(['Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan', 'Bitmap Index Scan']);

function walk(node: PlanNode, visit: (n: PlanNode) => void) {
  visit(node);
  for (const child of node.Plans ?? []) walk(child, visit);
}

export function summarize(explain: { Plan: PlanNode; 'Execution Time': number; 'Planning Time': number }): PlanSummary {
  const nodeTypes = new Set<string>();
  const indexes = new Set<string>();
  const partitions = new Set<string>();
  let heapFetches = 0;
  walk(explain.Plan, (n) => {
    nodeTypes.add(n['Node Type']);
    if (n['Index Name']) indexes.add(n['Index Name']);
    if (SCAN_NODES.has(n['Node Type']) && n['Relation Name']?.startsWith('transactions')) partitions.add(n['Relation Name']);
    heapFetches += n['Heap Fetches'] ?? 0;
  });
  return {
    executionMs: explain['Execution Time'],
    planningMs: explain['Planning Time'],
    nodeTypes: [...nodeTypes],
    indexes: [...indexes],
    partitionsScanned: partitions.size,
    sharedBuffers: (explain.Plan['Shared Hit Blocks'] ?? 0) + (explain.Plan['Shared Read Blocks'] ?? 0),
    heapFetches,
  };
}

/** EXPLAIN (ANALYZE, BUFFERS): the query really runs, so timings and buffer counts are real. */
export async function explainAnalyze(client: pg.Pool | pg.PoolClient, sql: string, params: unknown[] = []): Promise<PlanSummary> {
  const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  return summarize(rows[0]['QUERY PLAN'][0]);
}

/** EXPLAIN without running the query: only the plan the optimizer picked. */
export async function explainPlan(client: pg.Pool | pg.PoolClient, sql: string, params: unknown[] = []): Promise<PlanSummary> {
  const { rows } = await client.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  return summarize({ ...rows[0]['QUERY PLAN'][0], 'Execution Time': 0, 'Planning Time': 0 });
}

/** Runs the query `runs` times after a warm-up and keeps the median, to smooth out noise. */
export async function measure(pool: pg.Pool, sql: string, params: unknown[] = [], runs = 5): Promise<PlanSummary> {
  await explainAnalyze(pool, sql, params); // warm-up: load pages into shared buffers
  const results: PlanSummary[] = [];
  for (let i = 0; i < runs; i++) results.push(await explainAnalyze(pool, sql, params));
  results.sort((a, b) => a.executionMs - b.executionMs);
  return results[Math.floor(results.length / 2)]!;
}
