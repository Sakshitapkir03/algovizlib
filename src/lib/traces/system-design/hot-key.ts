import { z } from "zod";

import { formatMs } from "@/lib/sim/capacity";
import {
  balanced,
  busiest,
  HOT_KEY,
  keyHash,
  ordinaryServed,
  ordinaryShare,
  shardId,
  shardScenarioSchema,
  simulateShards,
  type ShardEvent,
  type ShardRun,
  type ShardScenario,
  type ShardScenarioInput,
  type ShardWindow,
} from "@/lib/sim/sharding";

import type {
  Trace,
  TraceDefinition,
  TraceLoadWindow,
  TraceSim,
  TraceSimRow,
  TraceStep,
  TraceSystem,
} from "../types";

/**
 * "One celebrity melts a shard" as a trace: a growth story with an incident inside it. Each scenario is a replay: a
 * ramp of measured windows on one database, then on shards (marked to grow only after the database was measured
 * saturated), then the same shards with a hot key (followed reads: one for the hot key, one for an ordinary key on
 * its shard), then the hot-key fixes (a cache in front, or copies of the key across shards), which may appear only
 * after a scene measured one shard saturated while the others weren't. When a fix follows a replay without one, a
 * step compares every fix on the same traffic with its cost. The last step checks both rules over the range.
 */
export const shardRangeSchema = z.object({
  seeds: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  shards: z
    .array(z.union([z.literal(2), z.literal(4), z.literal(8)]))
    .min(1)
    .max(3),
  shares: z.array(z.number().min(0).max(0.9)).min(1).max(4),
  /** Traffic as a share of total capacity (shards × workers ÷ service time). */
  load: z.number().min(0.1).max(1),
});
export type ShardRange = z.infer<typeof shardRangeSchema>;

const args = z.tuple([z.array(shardScenarioSchema).min(1).max(5), shardRangeSchema]);

type RowInput = TraceSimRow extends infer R ? (R extends TraceSimRow ? Omit<R, "id"> : never) : never;

/** Reads a second one shard (or the single database) finishes. */
export const perShardOf = (s: Pick<ShardScenario, "workers" | "serviceMs">) =>
  Math.round((s.workers * 1000) / s.serviceMs);
const hasFix = (s: ShardScenario) => s.cache !== null || s.copies > 1;
const shardLabel = (shard: number, shards: number) => (shards === 1 ? "the database" : `shard ${shard}`);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const seconds = (ms: number) => `${ms % 1000 === 0 ? ms / 1000 : (ms / 1000).toFixed(1)} s`;

export function shardTopology(shards: number, cache: boolean): TraceSystem {
  return shards === 1
    ? {
        nodes: [
          { id: "app", label: "App", kind: "server", x: 0, y: 0 },
          { id: "db", label: "Database", kind: "store", x: 2, y: 0 },
        ],
        edges: [{ from: "app", to: "db" }],
      }
    : {
        nodes: [
          { id: "app", label: "App", kind: "server", x: 0, y: 0 },
          ...(cache ? [{ id: "cache", label: "Cache", kind: "store" as const, x: 1, y: 0 }] : []),
          { id: "shards", label: `${shards} shards`, kind: "store", x: 2, y: 0 },
        ],
        // The cache sits in front of the shards: a miss goes on to the key's shard.
        edges: cache
          ? [
              { from: "app", to: "cache" },
              { from: "cache", to: "shards" },
            ]
          : [{ from: "app", to: "shards" }],
      };
}

const memo = new Map<string, unknown>();
/** Deterministic and pure, so a repeated range (a learner's scenario, the tests) is computed once. */
function memoized<T>(key: unknown, make: () => T): T {
  const k = JSON.stringify(key);
  if (!memo.has(k)) memo.set(k, make());
  return memo.get(k) as T;
}

type Setup = { cache: { ttlMs: number } | null; copies: "one" | "per-shard" | number };
const runAt = (
  base: ShardScenario,
  setup: Setup,
  at: { seed: number; shards: 2 | 4 | 8; share: number; load: number },
) =>
  simulateShards({
    ...base,
    seed: at.seed,
    shards: at.shards,
    steps: base.steps.map(() => Math.round(at.load * perShardOf(base) * at.shards)),
    hot: { ...base.hot, share: at.share },
    cache: setup.cache,
    copies:
      setup.copies === "one"
        ? 1
        : setup.copies === "per-shard"
          ? at.shards
          : Math.min(setup.copies, at.shards),
    follow: [],
    record: false,
  });

/** Both rules over the range for one setup. */
export function shardRuns(base: ShardScenario, setup: Setup, range: ShardRange) {
  return memoized({ runs: base, setup, range }, () => {
    let runs = 0;
    let rule1 = 0;
    let rule2 = 0;
    let broken = 0;
    for (let seed = range.seeds[0]; seed <= range.seeds[1]; seed++)
      for (const shards of range.shards)
        for (const share of range.shares) {
          runs++;
          const r = runAt(base, setup, { seed, shards, share, load: range.load });
          const one = !balanced(r);
          const two = !ordinaryServed(r);
          if (one) rule1++;
          if (two) rule2++;
          if (one || two) broken++;
        }
    return { runs, rule1, rule2, broken };
  });
}

const fixRun = (base: ShardScenario, cache: ShardScenario["cache"], copies: number) =>
  memoized({ fix: base, cache, copies }, () =>
    simulateShards({ ...base, cache, copies, follow: [], record: false }),
  );

export function hotKey(input: ShardScenarioInput[], range: ShardRange): Trace {
  const scenarios = input.map((s) => shardScenarioSchema.parse(s));
  const first = scenarios[0];
  const steps: TraceStep[] = [];
  const runs = scenarios.map((s) => simulateShards(s));
  const lone = scenarios.length === 1;

  // The grown system, and what each part grew after.
  const most = Math.max(...scenarios.map((s) => s.shards));
  const anyCache = scenarios.some((s) => s.cache !== null);
  const start = shardTopology(first.shards, first.cache !== null);
  const grown = shardTopology(most, anyCache);
  // The hot key's home shard on the first sharded replay with a hot key and no fix: the shard a fix answers.
  const incident = scenarios.findIndex((s) => s.shards > 1 && s.hot.share > 0 && !hasFix(s));
  const hotGate =
    incident >= 0
      ? {
          saturated: shardId(runs[incident].home, scenarios[incident].shards),
          notSaturated: Array.from({ length: scenarios[incident].shards }, (_, i) =>
            shardId(i, scenarios[incident].shards),
          ).filter((id) => id !== shardId(runs[incident].home, scenarios[incident].shards)),
        }
      : undefined;
  const startIds = new Set(start.nodes.map((n) => n.id));
  const system: TraceSystem = {
    nodes: grown.nodes.map((n) =>
      startIds.has(n.id) || lone
        ? n
        : n.id === "shards" && first.shards === 1
          ? { ...n, addedAfter: "db" }
          : n.id === "cache" && hotGate
            ? { ...n, addedAfter: hotGate.saturated, notSaturated: hotGate.notSaturated }
            : n,
    ),
    edges: grown.edges,
  };

  scenarios.forEach((s, run) => {
    const result = runs[run];
    const topology = shardTopology(s.shards, s.cache !== null);
    const sameTopology = JSON.stringify(topology) === JSON.stringify(system);
    const perShard = perShardOf(s);
    const capacity = perShard * s.shards;
    const copies = Math.min(s.copies, s.shards);
    const hotHash = keyHash(HOT_KEY);
    const ramp = s.steps.some((x) => x !== s.steps[0]);
    const gates = [
      ...(!lone && run > 0 && first.shards === 1 && s.shards > 1
        ? [{ saturated: "db", notSaturated: [] }]
        : []),
      ...(!lone && hotGate && run > incident && hasFix(s) ? [hotGate] : []),
    ];
    const rows: TraceSimRow[] = [];
    let rowSeq = 0;
    const addRow = (row: RowInput) => {
      const id = `r${++rowSeq}`;
      rows.push({ ...row, id } as TraceSimRow);
      return id;
    };
    const chart: TraceLoadWindow[] = [];
    let latest: ShardWindow | undefined;
    const nodes = (w: ShardWindow | undefined, cacheBusy = false): TraceSim["nodes"] => {
      const top = w && busiest(w);
      return topology.nodes.map((n) =>
        n.id === "app"
          ? { id: "app", state: "idle" as const, badge: `${w ? w.offered : s.steps[0]} reads/s` }
          : n.id === "cache"
            ? {
                id: "cache",
                state: cacheBusy ? ("busy" as const) : ("idle" as const),
                badge: `TTL ${seconds(s.cache!.ttlMs)}`,
              }
            : {
                id: n.id,
                state: top && w!.saturated.length > 0 ? ("waiting" as const) : ("idle" as const),
                ...(top && { badge: `busiest ${pct(top.utilization)}` }),
              },
      );
    };
    const shardTable = (w: ShardWindow): TraceSim["tables"][number] => {
      const top = busiest(w);
      const others = w.shards.filter((x) => x.id !== top.id).map((x) => x.utilization);
      const range = others.length
        ? `${pct(Math.min(...others))}–${pct(Math.max(...others))}`.replace(/^(\d+%)–\1$/, "$1")
        : "";
      return {
        id: "shards",
        title: s.shards === 1 ? "Database" : `${s.shards} shards`,
        columns: ["shard", "busy"],
        rows: [
          {
            cells: [s.shards === 1 ? "database" : `shard ${top.shard}`, pct(top.utilization)],
            ...(w.saturated.includes(top.id) ? { mark: "duplicate" as const } : {}),
          },
          ...(others.length
            ? [
                {
                  cells: [`${others.length} others`, range] as [string, string],
                  ...(w.saturated.length > 1 ? { mark: "duplicate" as const } : {}),
                },
              ]
            : []),
        ],
      };
    };
    const windowKey = (k: number) => {
      const firstSat = result.windows.findIndex((x) => x.saturated.length > 0);
      if (s.hot.share === 0 || s.shards === 1)
        // A ramp: where it first saturates (or its last window, if it never does).
        return firstSat === -1 ? k === result.windows.length - 1 : k === firstSat;
      if (hasFix(s) && !lone) return s.follow.length === 0 && k === 0;
      if (s.follow.length > 0 && !lone) return k === (firstSat === -1 ? 0 : firstSat);
      return firstSat === -1 ? k === result.windows.length - 1 : k === firstSat;
    };

    type Item = { t: number; event?: ShardEvent; window?: number };
    const items: Item[] = [
      ...result.events.map((event) => ({ t: event.t, event })),
      ...result.windows.map((w) => ({ t: w.fromMs + s.windowMs, window: w.index })),
    ].sort((a, b) => a.t - b.t);

    for (const item of items) {
      if (item.window !== undefined) {
        const w = result.windows[item.window];
        latest = w;
        const top = busiest(w);
        chart.push({
          label: ramp ? String(w.offered) : String(w.fromMs / 1000),
          group: s.label,
          offered: w.offered,
          served: w.served,
          p95: w.p95,
          p99: w.p99,
          errors: w.shards.reduce((n, x) => n + x.late, 0),
          saturated: w.saturated,
          utilization: w.shards.map((x) => ({ id: x.id, value: x.utilization })),
        });
        const others = w.shards.filter((x) => x.id !== top.id);
        const where = shardLabel(top.shard, s.shards);
        const satWords =
          w.saturated.length === 0
            ? `${s.shards === 1 ? "the database is" : `the busiest shard, ${where}, is`} ${pct(top.utilization)} busy and keeps up`
            : w.saturated.length === 1 && s.shards > 1
              ? `${where} is ${pct(top.utilization)} busy and its queue grows: it's saturated, while the other shards are ${pct(Math.min(...others.map((x) => x.utilization)))}–${pct(Math.max(...others.map((x) => x.utilization)))} busy`
              : s.shards === 1
                ? `the database is ${pct(top.utilization)} busy and its queue grows: it's saturated`
                : `${w.saturated.length === s.shards ? `all ${s.shards} shards are` : `${w.saturated.length} shards are`} at least ${pct(Math.min(...w.shards.map((x) => x.utilization)))} busy: saturated`;
        steps.push({
          kind: w.saturated.length ? "saturated" : "window",
          key: windowKey(item.window),
          pointers: {},
          note: `At ${w.offered} reads a second${s.hot.share > 0 ? `, ${pct(s.hot.share)} of them for ${HOT_KEY}` : ""}${s.cache ? `, through a cache` : ""}${copies > 1 ? `, with ${HOT_KEY} in ${copies} copies` : ""}, against ${s.shards === 1 ? "one database that finishes" : `${s.shards} shards that finish`} about ${capacity} a second: ${satWords}. ${w.served} reads finished a second, p99 ${formatMs(w.p99)}${s.hot.share > 0 ? `; ${pct(ordinaryShare(w))} of ordinary reads answered within ${formatMs(s.timeoutMs)}` : ""}${w.cacheHits ? `; ${w.cacheHits} reads served by the cache` : ""}.`,
          sim: {
            run,
            runLabel: s.label,
            t: item.t,
            nodes: nodes(w),
            tokens: [],
            rows: rows.map((r) => ({ ...r })),
            tables: [shardTable(w)],
            metrics: [
              { id: "offered", label: "offered", value: `${w.offered}/s` },
              { id: "served", label: "served", value: `${w.served}/s` },
              { id: "p99", label: "p99", value: formatMs(w.p99) },
              {
                id: "busiest",
                label: "busiest",
                value: `${s.shards === 1 ? "db" : `shard ${top.shard}`} ${pct(top.utilization)}`,
              },
              { id: "ordinary", label: "ordinary in time", value: pct(ordinaryShare(w)) },
              ...(w.shards.length > 1
                ? [
                    {
                      id: "others",
                      label: "other shards",
                      value: (() => {
                        const o = w.shards.filter((x) => x.id !== top.id).map((x) => x.utilization);
                        return `${pct(Math.min(...o))}–${pct(Math.max(...o))}`.replace(/^(\d+%)–\1$/, "$1");
                      })(),
                    },
                  ]
                : []),
            ],
            violations: [],
            ...(!sameTopology && { topology }),
            ...(gates.length && { grownAfter: gates }),
            load: { windows: chart.map((c) => ({ ...c })), current: chart.length - 1 },
            shardLoad: {
              shards: w.shards.map((x) => ({
                id: x.id,
                utilization: x.utilization,
                saturated: w.saturated.includes(x.id),
              })),
              hot: s.hot.share > 0 ? { key: HOT_KEY, hash: hotHash, share: s.hot.share } : null,
            },
          },
        });
        continue;
      }
      const e = item.event!;
      if (e.kind !== "read") {
        const current = addRow(
          e.kind === "start"
            ? {
                kind: "message",
                from: "app",
                to: topology.nodes.some((n) => n.id === "db") ? "db" : "shards",
                label: `${e.request} starts`,
                at: e.t,
                status: "delivered",
              }
            : {
                kind: "note",
                lane: "app",
                text: e.inTime
                  ? `✓ ${e.person} answered (${formatMs(e.totalMs)})`
                  : `⏱ ${e.person}: too late`,
                at: e.t,
                tone: e.inTime ? "positive" : "negative",
              },
        );
        steps.push({
          kind: e.kind,
          key: false,
          pointers: {},
          note:
            e.kind === "start"
              ? `A worker on ${shardLabel(e.shard, s.shards)} takes ${e.person}'s read, ${e.request}, at ${seconds(e.t)}, after ${formatMs(e.waitedMs)} in its queue.`
              : e.inTime
                ? `${e.person}'s read is answered at ${seconds(e.t)}, ${formatMs(e.totalMs)} after it was sent: in time.`
                : `${e.person}'s read is answered at ${seconds(e.t)}, ${formatMs(e.totalMs)} after it was sent: the page gave up at ${formatMs(s.timeoutMs)}.`,
          sim: {
            run,
            runLabel: s.label,
            t: e.t,
            nodes: nodes(latest),
            tokens: [],
            rows: rows.map((r) => ({ ...r })),
            current,
            tables: latest ? [shardTable(latest)] : [],
            metrics: [],
            violations: [],
            ...(!sameTopology && { topology }),
            ...(gates.length && { grownAfter: gates }),
          },
        });
        continue;
      }
      const hit = e.cache?.hit === true;
      const shard = e.shard ?? e.home;
      const current = addRow({
        kind: "message",
        from: "app",
        to: hit ? "cache" : "shards",
        label: `${e.person}: ${e.key}`,
        at: e.t,
        status: hit ? "delivered" : "in-flight",
      });
      const key = lone || s.follow.some((f) => f.name === e.person && (run === incident || hasFix(s)));
      const placement =
        e.copy > 0 || copies > 1
          ? `${e.hash} mod ${s.shards} = ${e.home}, copy ${e.copy} on shard ${shard}`
          : `${e.hash} mod ${s.shards} = ${e.home}`;
      const cacheWords = e.cache
        ? e.cache.expiresAt === undefined
          ? "No cache entry yet, so it's a miss"
          : hit
            ? `Its cache entry, stored at ${seconds(e.cache.storedAt!)}, lasts until ${seconds(e.cache.expiresAt)}: a hit, with no shard work`
            : `Its cache entry expired at ${seconds(e.cache.expiresAt)}, so it's a miss`
        : "";
      const note = hit
        ? `${e.person} reads ${e.key} at ${seconds(e.t)}. ${cacheWords}.`
        : `${e.person} reads ${e.key} at ${seconds(e.t)}${e.hot ? `, the celebrity's profile` : `, an ordinary profile`}. Its hash is ${e.hash}, and ${placement}${cacheWords ? `. ${cacheWords}` : ""}. It joins ${e.ahead} reads waiting on ${shardLabel(shard, s.shards)}${e.hot ? "" : `, most of them for ${HOT_KEY}, which hashes to the same shard`}, and a shard finishes about ${perShard} a second.`;
      steps.push({
        kind: "read",
        key,
        pointers: {},
        note,
        sim: {
          run,
          runLabel: s.label,
          t: e.t,
          nodes: nodes(latest, hit),
          tokens: [],
          rows: rows.map((r) => ({ ...r })),
          current,
          tables: [
            {
              id: "read",
              title: hit
                ? "Cache"
                : shardLabel(shard, s.shards)
                    .replace(/^s/, "S")
                    .replace(/^the d/, "D"),
              columns: ["what", "now"],
              rows: [
                { cells: ["key", `${e.key} (${e.person})`], mark: "new" },
                {
                  cells: [
                    "hash",
                    copies > 1 && e.hot
                      ? `${e.hash}, copy ${e.copy}`
                      : `${e.hash} mod ${s.shards} = ${e.home}`,
                  ],
                },
                ...(e.cache
                  ? [
                      {
                        cells: [
                          "cache",
                          e.cache.expiresAt === undefined
                            ? "no entry"
                            : `until ${seconds(e.cache.expiresAt)}`,
                        ] as [string, string],
                        ...(hit ? { mark: "read" as const } : {}),
                      },
                    ]
                  : []),
                ...(!hit
                  ? [
                      {
                        cells: ["waiting", `${e.ahead} reads`] as [string, string],
                        ...(e.ahead > 2 * s.workers ? { mark: "waiting" as const } : {}),
                      },
                      { cells: ["workers", `${e.state.busy}/${e.state.workers} busy`] as [string, string] },
                    ]
                  : []),
              ],
            },
          ],
          metrics: [],
          violations: [],
          ...(!sameTopology && { topology }),
          ...(gates.length && { grownAfter: gates }),
          shardRead: {
            request: e.request,
            person: e.person,
            key: e.key,
            hash: e.hash,
            shards: s.shards,
            home: e.home,
            copy: e.copy,
            copies,
            ...(e.shard !== undefined && { shard: e.shard }),
            hot: e.hot,
            cache: e.cache ? { ...e.cache, ttlMs: s.cache!.ttlMs } : null,
            ahead: e.ahead,
            workers: e.state.workers,
            busy: e.state.busy,
            ...(e.waitedMs !== undefined && { waitedMs: e.waitedMs }),
            ...(e.inTime !== undefined && { inTime: e.inTime }),
          },
        },
      });
    }
  });

  // Every fix on the incident's traffic, and what each costs.
  const fixed = scenarios.filter((s, i) => hasFix(s) && i > incident);
  if (incident >= 0 && fixed.length > 0) {
    const base = scenarios[incident];
    const ttl = fixed.find((s) => s.cache)?.cache ?? { ttlMs: 5000 };
    const half = Math.max(2, base.shards / 2);
    const cases = [
      { name: "no fix", cache: null, copies: 1 },
      { name: "cache", cache: ttl, copies: 1 },
      ...(half < base.shards ? [{ name: `${half} copies`, cache: null, copies: half }] : []),
      { name: `${base.shards} copies`, cache: null, copies: base.shards },
    ];
    const measured = cases.map((c) => {
      const r: ShardRun = fixRun(base, c.cache, c.copies);
      const worst = r.windows.map(busiest).reduce((a, b) => (b.utilization > a.utilization ? b : a));
      return { ...c, r, worst, ordinary: Math.min(...r.windows.map(ordinaryShare)) };
    });
    const cacheRun = measured[1].r;
    const copyRun = measured.at(-1)!.r;
    const hits = cacheRun.windows.reduce((n, w) => n + w.cacheHits, 0);
    const prev = steps.at(-1)!.sim!;
    steps.push({
      kind: "fixes",
      key: true,
      pointers: {},
      note: `Each fix on the same traffic, ${base.steps[0]} reads a second with ${pct(base.hot.share)} for ${HOT_KEY}: ${measured
        .map(
          (c) =>
            `${c.name === "no fix" ? "with no fix" : `with ${c.name === "cache" ? "the cache" : c.name}`}, the busiest shard is ${pct(c.worst.utilization)} busy and ${pct(c.ordinary)} of ordinary reads are answered in time`,
        )
        .join(
          "; ",
        )}. The cache's cost: it isn't told about edits, so ${Math.round((cacheRun.staleCacheReads / Math.max(1, hits)) * 100)}% of its hits returned a profile older than one already saved, up to ${seconds(ttl.ttlMs)} old; and each time the entry expired, ${(cacheRun.expiryMisses / Math.max(1, cacheRun.expiries)).toFixed(1)} reads on average went to the shard before the refill landed. The copies' cost: every edit is ${base.shards} shard writes instead of one, taking up to ${formatMs(copyRun.maxUpdateMs)} to reach every copy, and ${copyRun.oldCopyReads} reads saw an old copy meanwhile.`,
      sim: {
        ...prev,
        rows: prev.rows.map((r) => ({ ...r })),
        nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
        tables: [
          {
            id: "fixes",
            title: "Busiest shard",
            columns: ["setup", "busiest"],
            rows: measured.map((c) => ({
              cells: [c.name, `shard ${c.worst.shard} · ${pct(c.worst.utilization)}`] as [string, string],
              mark: c.worst.utilization > 0.85 ? ("duplicate" as const) : ("read" as const),
            })),
          },
        ],
        metrics: [
          {
            id: "stale",
            label: "stale hits",
            value: `${Math.round((cacheRun.staleCacheReads / Math.max(1, hits)) * 100)}%`,
          },
          { id: "writes", label: "writes/edit", value: String(base.shards) },
        ],
        violations: [],
        shardFixes: {
          share: base.hot.share,
          shards: base.shards,
          rps: base.steps[0],
          setups: measured.map((c) => ({
            name: c.name,
            cache: c.cache !== null,
            copies: c.copies,
            busiest: c.worst.id,
            utilization: c.worst.utilization,
            ordinary: Math.round(c.ordinary * 1000) / 1000,
          })),
          cacheCost: {
            staleHits: cacheRun.staleCacheReads,
            hits,
            ttlMs: ttl.ttlMs,
            expiries: cacheRun.expiries,
            expiryMisses: cacheRun.expiryMisses,
          },
          copiesCost: {
            copies: base.shards,
            writesPerEdit: copyRun.shardWrites / Math.max(1, copyRun.updates),
            maxUpdateMs: copyRun.maxUpdateMs,
            oldCopyReads: copyRun.oldCopyReads,
          },
        },
      },
    });
    const f = steps.at(-1)!.sim!;
    delete f.current;
    delete f.load;
    delete f.shardRead;
    delete f.shardLoad;
    delete f.topology;
    delete f.grownAfter;
  }

  // The proof: both rules over the range, for each setup, on the incident's (or the first hot replay's) settings.
  const proofBase =
    scenarios[
      incident >= 0
        ? incident
        : scenarios.findIndex((s) => s.shards > 1) >= 0
          ? scenarios.findIndex((s) => s.shards > 1)
          : 0
    ];
  const ttlMs = scenarios.find((s) => s.cache)?.cache?.ttlMs ?? 5000;
  const setupList: (Setup & { name: string })[] = [
    { name: "no fix", cache: null, copies: "one" },
    { name: "cache", cache: { ttlMs }, copies: "one" },
    { name: "copies", cache: null, copies: "per-shard" },
  ];
  const setups = setupList.map((x) => ({ ...x, ...shardRuns(proofBase, x, range) }));
  const mine = (lone ? scenarios : fixed.length ? fixed : [scenarios.at(-1)!]).map((x) =>
    shardRuns(
      proofBase,
      // Named like the proof's setups, so a replay that is one of them reuses its runs.
      { cache: x.cache, copies: x.copies <= 1 ? "one" : x.copies >= x.shards ? "per-shard" : x.copies },
      range,
    ),
  );
  const fixedRuns = Math.max(...mine.map((m) => m.broken));
  const prev = steps.at(-1)!.sim!;
  const proofRuns = setups[0].runs;
  const perShard = perShardOf(proofBase);
  steps.push({
    kind: "proof",
    key: true,
    pointers: {},
    note: `Over seeds ${range.seeds[0]}–${range.seeds[1]}, ${range.shards.join(", ")} shards, and ${range.shares.map(pct).join(", ")} of reads for one hot key, with traffic at ${pct(range.load)} of total capacity (each shard finishes about ${perShard} reads a second): ${setups.map((x) => `${x.name} broke rule 1 in ${x.rule1} and rule 2 in ${x.rule2} of ${x.runs} runs`).join("; ")}. The cache keeps entries ${seconds(ttlMs)} and is never itself the bottleneck; copies means one per shard; reads count as answered within ${formatMs(proofBase.timeoutMs)}.`,
    sim: {
      ...prev,
      run: scenarios.length,
      runLabel: "every seed, shard count, and hot share",
      nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
      rows: [],
      tables: [],
      metrics: setups.map((x) => ({
        id: x.name.replace(/[^a-z]+/g, "-"),
        label: x.name,
        value: `${x.broken} of ${x.runs}`,
      })),
      violations: [],
      shardProof: {
        runs: proofRuns,
        seeds: range.seeds,
        shards: range.shards,
        shares: range.shares,
        load: range.load,
        perShard,
        timeoutMs: proofBase.timeoutMs,
        ttlMs,
        setups: setups.map(({ name, cache, copies, rule1, rule2 }) => ({
          name,
          cache: cache !== null,
          copies: String(copies),
          rule1,
          rule2,
        })),
        fixed: fixedRuns,
      },
    },
  });
  const proof = steps.at(-1)!.sim!;
  delete proof.load;
  delete proof.current;
  delete proof.shardRead;
  delete proof.shardLoad;
  delete proof.shardFixes;
  delete proof.topology;
  delete proof.grownAfter;

  return {
    problem: "sharding/hot-key",
    row: { values: system.nodes.map((n) => n.label), display: "system" },
    system,
    ...(JSON.stringify(start) !== JSON.stringify(system) && { systemStart: start }),
    pointerNames: [],
    steps,
    answer: { fixed: fixedRuns, runs: proofRuns },
    answerDisplay: `${fixedRuns} of ${proofRuns}`,
  };
}

export const hotKeyTrace: TraceDefinition<z.infer<typeof args>> = {
  problem: "sharding/hot-key",
  exampleIndex: 0,
  exampleSource: "problem-native",
  args,
  run: hotKey,
};
