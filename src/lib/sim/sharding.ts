import { z } from "zod";

import { percentile, SATURATION_UTILIZATION } from "./capacity";
import { EventLoop } from "./events";
import { streams } from "./random";

/**
 * "One celebrity melts a shard": a social app's profile reads go from the app to one database, or to `shards` shards
 * (1 means the single database). Each has `workers` workers and a first-come, first-served queue with no limit; a read
 * takes 75–125% of `serviceMs`. A read counts as answered in time within `timeoutMs` (the app still finishes it).
 * Traffic steps through `steps` (reads a second), one measured window each, on a continuous clock.
 *
 * Keys are `keys` ordinary profiles (`@u1`…) and one hot key (`@nova`) taking `hot.share` of reads. A key lives on
 * shard `hash(key) mod shards`, where `hash` is FNV-1a reduced to 0–999 (`keyHash`): a number small enough to do the
 * mod by hand. With `copies` > 1 the hot key is split into copies on consecutive shards (copy i on (home + i) mod
 * shards, so always on different shards); a read picks one at random, and a write updates every copy. With `cache`, the
 * app reads through a cache (cache-aside, `ttlMs`; the cache itself is never the bottleneck): a hit costs no shard
 * work, a miss reads the shard and stores what it read. The hot key is edited every `hot.writeEveryMs`: the write goes
 * to every copy's shard (queued like a read) and is acknowledged once every copy has it. The cache isn't told: an entry
 * keeps its version until it expires.
 *
 * Saturated (as in "Is one server enough?"): at least 95% busy and the queue grew over the window, or reads came too
 * late. Service times are illustrative.
 */

export const shardScenarioSchema = z.object({
  label: z.string().trim().min(1).max(12),
  seed: z.number().int().min(0).max(999_999),
  /** 1 (the single database), 2, 4, or 8: each divides the hash's 1,000 values evenly. */
  shards: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8)]),
  workers: z.number().int().min(1).max(32).default(4),
  serviceMs: z.number().int().min(2).max(1000).default(20),
  timeoutMs: z.number().int().min(50).max(10_000).default(500),
  /** Reads a second, one measured window each. */
  steps: z.array(z.number().int().min(1).max(5000)).min(1).max(6),
  windowMs: z.number().int().min(1000).max(60_000).default(10_000),
  keys: z.number().int().min(10).max(1_000_000).default(10_000),
  hot: z
    .object({
      share: z.number().min(0).max(0.9),
      writeEveryMs: z.number().int().min(100).max(60_000).default(2000),
    })
    .default({ share: 0, writeEveryMs: 2000 }),
  copies: z.number().int().min(1).max(8).default(1),
  cache: z
    .object({ ttlMs: z.number().int().min(100).max(600_000) })
    .nullable()
    .default(null),
  /** Reads to follow: the first at or after `atMs` of the hot key, or of an ordinary key on the hot key's home shard. */
  follow: z
    .array(
      z.object({
        name: z.string().min(1).max(8),
        atMs: z.number().int().nonnegative(),
        kind: z.enum(["hot", "neighbor"]),
      }),
    )
    .max(3)
    .default([]),
  record: z.boolean().default(true),
});
export type ShardScenario = z.infer<typeof shardScenarioSchema>;
export type ShardScenarioInput = z.input<typeof shardScenarioSchema>;

export const HOT_KEY = "@nova";
/** An ordinary profile's key. */
export const ordinaryKey = (i: number) => `@u${i + 1}`;

/** FNV-1a over the key, reduced to 0–999: what the app hashes a key to before taking it mod the shard count. */
export function keyHash(key: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 1000;
}
/** The shard a key lives on. */
export const shardOf = (key: string, shards: number) => keyHash(key) % shards;
/** The shard copy `copy` of a key lives on (copy 0 is its home). */
export const copyShard = (key: string, copy: number, shards: number) =>
  (shardOf(key, shards) + copy) % shards;
/** A component id per shard (the single database is "db"). */
export const shardId = (shard: number, shards: number) => (shards === 1 ? "db" : `shard-${shard}`);
/** A cache entry serves a read while it hasn't expired. */
export const cacheHits = (entry: { storedAt: number; expiresAt: number } | undefined, t: number) =>
  entry !== undefined && t < entry.expiresAt;

export type ShardSnapshot = { queued: number; busy: number; workers: number };

export type ShardEvent = (
  | {
      kind: "read";
      t: number;
      request: string;
      person: string;
      key: string;
      hash: number;
      hot: boolean;
      /** The shard it went to (absent on a cache hit), its home shard, and which copy it picked. */
      shard?: number;
      home: number;
      copy: number;
      cache: null | { hit: boolean; storedAt?: number; expiresAt?: number };
      /** Reads waiting ahead of it on its shard. */
      ahead: number;
      /** Filled in once known. */
      waitedMs?: number;
      inTime?: boolean;
    }
  | { kind: "start"; t: number; request: string; person: string; shard: number; waitedMs: number }
  | {
      kind: "done";
      t: number;
      request: string;
      person: string;
      shard: number;
      totalMs: number;
      inTime: boolean;
    }
) & { state: ShardSnapshot };
type EventBody = ShardEvent extends infer E ? (E extends ShardEvent ? Omit<E, "state"> : never) : never;

export type ShardStat = {
  id: string;
  shard: number;
  reads: number;
  utilization: number;
  queueStart: number;
  queueEnd: number;
  late: number;
};

export type ShardWindow = {
  index: number;
  fromMs: number;
  offered: number;
  /** Reads finished in the window, a second. */
  served: number;
  p50: number;
  p95: number;
  p99: number;
  /** Ordinary and hot reads arriving in the window, and how many were answered in time. */
  ordinary: number;
  ordinaryInTime: number;
  hot: number;
  hotInTime: number;
  cacheHits: number;
  /** Hot reads that missed the cache and went to a shard. */
  hotMisses: number;
  shards: ShardStat[];
  saturated: string[];
};

export type ShardRun = {
  events: ShardEvent[];
  windows: ShardWindow[];
  home: number;
  /** Hot-key edits, shard writes they cost, and the longest from an edit to every copy having it. */
  updates: number;
  shardWrites: number;
  maxUpdateMs: number;
  /** Reads served from the cache with a version older than one already acknowledged. */
  staleCacheReads: number;
  /** Reads of an old copy that started after another copy already had the newer version. */
  oldCopyReads: number;
  /** Hot-key cache expiries, and the hot reads that reached a shard while an expired entry was being refilled. */
  expiries: number;
  expiryMisses: number;
};

export function simulateShards(input: ShardScenarioInput): ShardRun {
  const s = shardScenarioSchema.parse(input);
  const end = s.steps.length * s.windowMs;
  const loop = new EventLoop(end + 600_000, 20_000_000);
  const rng = streams(s.seed);
  const copies = Math.min(s.copies, s.shards);
  const home = shardOf(HOT_KEY, s.shards);
  const events: ShardEvent[] = [];
  type Read = {
    id: string;
    person: string;
    followed: boolean;
    at: number;
    hot: boolean;
    write?: { version: number; copy: number };
    record?: Extract<ShardEvent, { kind: "read" }>;
    onDone?: (version: number) => void;
  };
  type Shard = {
    queue: Read[];
    busy: number;
    busyArea: number[];
    last: number;
    version: number;
    reads: number[];
  };
  const nWin = s.steps.length;
  const shards: Shard[] = Array.from({ length: s.shards }, () => ({
    queue: [],
    busy: 0,
    busyArea: Array(nWin + 1).fill(0),
    last: 0,
    // The hot key's version on this shard (its copy, if it holds one).
    version: 0,
    reads: Array(nWin + 1).fill(0),
  }));
  const win = (t: number) => Math.min(nWin, Math.floor(t / s.windowMs));
  type W = {
    ordinary: number;
    ordinaryInTime: number;
    hot: number;
    hotInTime: number;
    cacheHits: number;
    hotMisses: number;
    latencies: number[];
    late: number[];
    queueStart: number[];
  };
  const windows: W[] = Array.from({ length: nWin + 1 }, () => ({
    ordinary: 0,
    ordinaryInTime: 0,
    hot: 0,
    hotInTime: 0,
    cacheHits: 0,
    hotMisses: 0,
    latencies: [],
    late: Array(s.shards).fill(0),
    queueStart: Array(s.shards).fill(0),
  }));
  const run: ShardRun = {
    events,
    windows: [],
    home,
    updates: 0,
    shardWrites: 0,
    maxUpdateMs: 0,
    staleCacheReads: 0,
    oldCopyReads: 0,
    expiries: 0,
    expiryMisses: 0,
  };
  const snapshot = (k: number): ShardSnapshot => ({
    queued: shards[k].queue.length,
    busy: shards[k].busy,
    workers: s.workers,
  });
  const log = <E extends EventBody>(e: E, shard: number, followed: boolean) => {
    if (!s.record || !followed) return undefined;
    const full = { ...e, state: snapshot(shard) } as unknown as ShardEvent;
    events.push(full);
    return full;
  };
  const advance = (k: number) => {
    const sh = shards[k];
    for (let t = sh.last; t < loop.now;) {
      const stop = Math.min(loop.now, (Math.floor(t / s.windowMs) + 1) * s.windowMs);
      sh.busyArea[win(t)] += sh.busy * (stop - t);
      t = stop;
    }
    sh.last = Math.max(sh.last, loop.now);
  };
  // Each window's queue lengths at its start, for "the queue grew".
  for (let k = 1; k <= nWin; k++)
    loop.after(k * s.windowMs, () => {
      for (let i = 0; i < s.shards; i++) windows[k].queueStart[i] = shards[i].queue.length;
    });

  const finishedIn: number[] = Array(nWin + 1).fill(0);
  // The newest version acknowledged (every copy has it), and how far the newest copy has got.
  let acked = 0;
  let newestOnACopy = 0;
  const work = (k: number) => rng(`work:${shardId(k, s.shards)}`);
  const startNext = (k: number) => {
    const sh = shards[k];
    while (sh.busy < s.workers && sh.queue.length > 0) {
      const r = sh.queue.shift()!;
      advance(k);
      sh.busy++;
      const waitedMs = loop.now - r.at;
      if (r.record) r.record.waitedMs = waitedMs;
      log({ kind: "start", t: loop.now, request: r.id, person: r.person, shard: k, waitedMs }, k, r.followed);
      const takes = Math.max(1, Math.round(s.serviceMs * (0.75 + 0.5 * work(k)())));
      loop.after(takes, () => {
        advance(k);
        sh.busy--;
        if (r.write) {
          sh.version = Math.max(sh.version, r.write.version);
          newestOnACopy = Math.max(newestOnACopy, r.write.version);
          r.onDone?.(sh.version);
        } else {
          finishedIn[win(loop.now)]++;
          const totalMs = loop.now - r.at;
          const inTime = totalMs <= s.timeoutMs;
          const w = windows[win(r.at)];
          w.latencies.push(totalMs);
          if (!inTime) w.late[k]++;
          if (r.hot) {
            if (inTime) w.hotInTime++;
          } else if (inTime) w.ordinaryInTime++;
          if (r.record) r.record.inTime = inTime;
          // A read of an old copy while another copy already has the newer version.
          if (r.hot && copies > 1 && sh.version < newestOnACopy) run.oldCopyReads++;
          r.onDone?.(sh.version);
          log(
            { kind: "done", t: loop.now, request: r.id, person: r.person, shard: k, totalMs, inTime },
            k,
            r.followed,
          );
        }
        startNext(k);
      });
    }
  };
  const enqueue = (k: number, r: Read) => {
    shards[k].queue.push(r);
    startNext(k);
  };

  // The hot key's edits: one write per copy, acknowledged once every copy has it.
  if (s.hot.share > 0)
    for (let t = s.hot.writeEveryMs; t < end; t += s.hot.writeEveryMs)
      loop.after(t, () => {
        const version = ++run.updates;
        const startedAt = loop.now;
        let left = copies;
        for (let c = 0; c < copies; c++) {
          run.shardWrites++;
          enqueue(copyShard(HOT_KEY, c, s.shards), {
            id: `W${version}.${c}`,
            person: "",
            followed: false,
            at: loop.now,
            hot: true,
            write: { version, copy: c },
            onDone: () => {
              if (--left === 0) {
                acked = Math.max(acked, version);
                run.maxUpdateMs = Math.max(run.maxUpdateMs, loop.now - startedAt);
              }
            },
          });
        }
      });

  const cache = new Map<string, { version: number; storedAt: number; expiresAt: number }>();
  const refilling = new Set<string>();
  const pending = s.follow.map((f) => ({ ...f, done: false }));
  const keysDraw = rng("keys");
  const copyDraw = rng("copy");
  const arrivals = rng("arrivals");
  let nextId = 1;
  let nextAt = 0;
  const rate = (t: number) => s.steps[Math.min(nWin - 1, Math.floor(t / s.windowMs))];
  const arrive = () => {
    const id = `R${nextId++}`;
    const hot = keysDraw() < s.hot.share;
    const key = hot ? HOT_KEY : ordinaryKey(Math.floor(keysDraw() * s.keys));
    const hash = keyHash(key);
    const homeShard = hash % s.shards;
    const copy = hot && copies > 1 ? Math.floor(copyDraw() * copies) : 0;
    const shard = (homeShard + copy) % s.shards;
    const who = pending.find(
      (f) =>
        !f.done &&
        loop.now >= f.atMs &&
        (f.kind === "hot" ? hot : !hot && homeShard === home && s.shards > 1),
    );
    if (who) who.done = true;
    const w = windows[win(loop.now)];
    if (hot) w.hot++;
    else w.ordinary++;
    const entry = cache.get(key);
    const hit = s.cache !== null && cacheHits(entry, loop.now);
    const r: Read = { id, person: who?.name ?? id, followed: !!who, at: loop.now, hot };
    const record = log(
      {
        kind: "read",
        t: loop.now,
        request: id,
        person: r.person,
        key,
        hash,
        hot,
        ...(!hit && { shard }),
        home: homeShard,
        copy,
        cache: s.cache
          ? { hit, ...(entry && { storedAt: entry.storedAt, expiresAt: entry.expiresAt }) }
          : null,
        ahead: hit ? 0 : shards[shard].queue.length,
        ...(hit && { waitedMs: 0, inTime: true }),
      },
      shard,
      !!who,
    );
    if (record?.kind === "read") r.record = record;
    if (hit) {
      w.cacheHits++;
      w.latencies.push(1);
      finishedIn[win(loop.now)]++;
      if (hot) w.hotInTime++;
      else w.ordinaryInTime++;
      if (entry!.version < acked) run.staleCacheReads++;
    } else {
      shards[shard].reads[win(loop.now)]++;
      if (hot && s.cache) {
        w.hotMisses++;
        if (entry !== undefined) {
          // The entry expired: count the hot reads reaching the shard until the refill lands.
          if (!refilling.has(key)) run.expiries++;
          run.expiryMisses++;
          refilling.add(key);
        }
      }
      if (s.cache)
        r.onDone = (version) => {
          cache.set(key, { version, storedAt: loop.now, expiresAt: loop.now + s.cache!.ttlMs });
          refilling.delete(key);
        };
      enqueue(shard, r);
    }
    schedule();
  };
  const schedule = () => {
    // A continuous clock (only each scheduled moment is rounded); the rate is the one in force at the last arrival.
    nextAt += (-Math.log(1 - arrivals()) / rate(nextAt)) * 1000;
    const at = Math.round(nextAt);
    if (at < end) loop.after(Math.max(0, at - loop.now), arrive);
  };
  schedule();
  // Close each window's busy time and queue at its end.
  const queueEnd: number[][] = Array.from({ length: nWin }, () => []);
  for (let k = 1; k <= nWin; k++)
    loop.after(k * s.windowMs, () => {
      for (let i = 0; i < s.shards; i++) {
        advance(i);
        queueEnd[k - 1][i] = shards[i].queue.length;
      }
    });
  loop.run();

  run.windows = Array.from({ length: nWin }, (_, k) => {
    const w = windows[k];
    const sorted = [...w.latencies].sort((a, b) => a - b);
    const finished = finishedIn[k];
    const stats: ShardStat[] = shards.map((sh, i) => {
      const utilization = Math.round((sh.busyArea[k] / (s.workers * s.windowMs)) * 100) / 100;
      return {
        id: shardId(i, s.shards),
        shard: i,
        reads: sh.reads[k],
        utilization,
        queueStart: w.queueStart[i],
        queueEnd: queueEnd[k][i],
        late: w.late[i],
      };
    });
    return {
      index: k,
      fromMs: k * s.windowMs,
      offered: s.steps[k],
      served: Math.round(finished / (s.windowMs / 1000)),
      p50: percentile(sorted, 50),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      ordinary: w.ordinary,
      ordinaryInTime: w.ordinaryInTime,
      hot: w.hot,
      hotInTime: w.hotInTime,
      cacheHits: w.cacheHits,
      hotMisses: w.hotMisses,
      shards: stats,
      saturated: stats
        .filter(
          (x) => x.utilization >= SATURATION_UTILIZATION && (x.queueEnd > x.queueStart + 5 || x.late > 0),
        )
        .map((x) => x.id),
    };
  });
  return run;
}

/** Rule 1's limit: no shard more than this busy in any window. */
export const BALANCE_LIMIT = 0.85;
/** Rule 2's share: ordinary reads answered in time in every window. */
export const ORDINARY_SHARE = 0.9;
export const busiest = (w: ShardWindow) =>
  w.shards.reduce((a, b) => (b.utilization > a.utilization ? b : a), w.shards[0]);
export const ordinaryShare = (w: ShardWindow) => (w.ordinary === 0 ? 1 : w.ordinaryInTime / w.ordinary);
/** Rule 1 over a run: no shard more than 85% busy in any window. */
export const balanced = (r: ShardRun) => r.windows.every((w) => busiest(w).utilization <= BALANCE_LIMIT);
/** Rule 2 over a run: at least 90% of ordinary reads answered in time in every window. */
export const ordinaryServed = (r: ShardRun) => r.windows.every((w) => ordinaryShare(w) >= ORDINARY_SHARE);
