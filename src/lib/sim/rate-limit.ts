import { z } from "zod";

import { EventLoop } from "./events";
import { streams } from "./random";

/**
 * "One client starves the rest": a shared API with `workers` workers and one first-come, first-served queue (no limit)
 * serves `clients` clients, each sending `clientRps` requests a second (seeded exponential gaps on a continuous clock,
 * one stream per client, so the same requests arrive whatever the server does). A request takes 75–125% of
 * `serviceMs`. A client gives up after `timeoutMs`; the server finishes everything it starts. From `flood.fromMs` for
 * `flood.durationMs`, one client (a partner's sync job stuck in a retry loop) sends `flood.factor` times its rate.
 *
 * With `limit`, each client has its own token bucket: it holds at most `burst` tokens (it starts full) and refills at
 * `rps` tokens a second; a request that finds a token takes it and is queued, one that doesn't gets an immediate 429
 * with Retry-After, the time until the next token. Tokens are counted in thousandths, in whole numbers, so the
 * bucket's arithmetic is exact. `allAtLimit` makes every client use all of its limit (the limits against capacity), and
 * `batch` sends `size` requests from one client at one moment (a legitimate burst).
 *
 * Rule 1 (fairness): while one client floods (from its start to 5 s after it ends), every well-behaved client gets at
 * least 90% of its requests answered in time (a 429 counts as not answered). Rule 2 (the limit holds): in any window
 * of w ms, no client has more than burst + rps × w ÷ 1000 requests admitted. Service times are illustrative.
 */

export const rateLimitScenarioSchema = z.object({
  label: z.string().trim().min(1).max(12),
  seed: z.number().int().min(0).max(999_999),
  clients: z.number().int().min(2).max(20).default(10),
  clientRps: z.number().int().min(1).max(100).default(8),
  workers: z.number().int().min(1).max(32).default(8),
  serviceMs: z.number().int().min(5).max(2000).default(40),
  timeoutMs: z.number().int().min(100).max(30_000).default(1000),
  flood: z
    .object({
      client: z.number().int().min(0).max(19).default(0),
      fromMs: z.number().int().nonnegative(),
      durationMs: z.number().int().min(0).max(120_000),
      factor: z.number().int().min(1).max(100),
    })
    .default({ client: 0, fromMs: 5000, durationMs: 20_000, factor: 20 }),
  /** Each client's token bucket (null: no limits). */
  limit: z
    .object({ rps: z.number().int().min(1).max(1000), burst: z.number().int().min(1).max(1000) })
    .nullable(),
  /** Every client sends at twice its limit for the whole run, so each uses all of it (the flood is then ignored). */
  allAtLimit: z.boolean().default(false),
  /** A legitimate burst: `size` requests from one client at one moment. */
  batch: z
    .object({
      client: z.number().int().min(0).max(19),
      atMs: z.number().int().nonnegative(),
      size: z.number().int().min(1).max(200),
    })
    .optional(),
  /** How long requests keep arriving after the flood ends. */
  afterMs: z.number().int().min(0).max(60_000).default(10_000),
  windowMs: z.number().int().min(1000).max(30_000).default(5000),
  /** Requests to follow: each client's first request at or after `atMs`. */
  follow: z
    .array(
      z.object({
        name: z.string().min(1).max(8),
        client: z.number().int().min(0).max(19),
        atMs: z.number().int().nonnegative(),
      }),
    )
    .max(3)
    .default([]),
  record: z.boolean().default(true),
});
export type RateLimitScenario = z.infer<typeof rateLimitScenarioSchema>;
export type RateLimitScenarioInput = z.input<typeof rateLimitScenarioSchema>;
export type Limit = NonNullable<RateLimitScenario["limit"]>;

/** Client labels: C1 is the one that floods in every lesson replay. */
export const clientName = (i: number) => `C${i + 1}`;

/** A bucket after `elapsedMs` of refill, in thousandths of a token (capped at the burst). */
export const refill = (milli: number, elapsedMs: number, limit: Limit) =>
  Math.min(limit.burst * 1000, milli + limit.rps * elapsedMs);
/** A request takes a token when the bucket holds at least one whole token. */
export const takesToken = (milli: number) => milli >= 1000;
/** A 429's Retry-After: the ms until the bucket holds a whole token again. */
export const retryAfterMs = (milli: number, limit: Limit) =>
  Math.max(0, Math.ceil((1000 - milli) / limit.rps));

/** The server at a moment: requests waiting (and how many are the flooding client's), workers busy. */
export type LimitSnapshot = {
  queued: number;
  queuedFlood: number;
  busy: number;
  workers: number;
};

export type RequestOutcome = "in-time" | "late" | "limited";

export type LimitEvent = (
  | { kind: "flood"; t: number; until: number; client: string; rps: number }
  | { kind: "calm"; t: number; client: string }
  | { kind: "batch"; t: number; client: string; size: number; admitted: number; limited: number }
  | {
      kind: "arrive";
      t: number;
      request: string;
      person: string;
      client: string;
      flooding: boolean;
      /** The client's bucket on arrival, after refill and before taking a token (thousandths; none without limits). */
      tokensMilli?: number;
      decision: "admitted" | "limited";
      retryAfterMs?: number;
      /** Requests waiting ahead of it: in all, the flooding client's, and its own client's. */
      ahead: number;
      aheadFlood: number;
      aheadOwn: number;
      /** Filled in once known: how long it waited for a worker, and what became of it. */
      waitedMs?: number;
      outcome?: RequestOutcome;
    }
  | { kind: "start"; t: number; request: string; person: string; waitedMs: number }
  | { kind: "done"; t: number; request: string; person: string; totalMs: number; inTime: boolean }
) & { state: LimitSnapshot };
type EventBody = LimitEvent extends infer E ? (E extends LimitEvent ? Omit<E, "state"> : never) : never;

export type ClientTally = { sent: number; inTime: number; late: number; limited: number };

export type LimitWindow = {
  index: number;
  fromMs: number;
  /** Requests arriving in this window, and what became of them. */
  sent: number;
  admitted: number;
  limited: number;
  inTime: number;
  late: number;
  /** The flooding client's requests arriving here, and how many of them were limited. */
  floodSent: number;
  floodLimited: number;
  /** The worst well-behaved client's share of its requests (arriving here) answered in time, and which client. */
  worstShare: number;
  worstClient: string;
  /** The longest queue, and how many of it were the flooding client's. */
  maxQueue: number;
  maxQueueFlood: number;
  utilization: number;
};

export type LimitRun = {
  events: LimitEvent[];
  windows: LimitWindow[];
  /** Per client, requests arriving in the measured period (the flood and 5 s after). */
  measured: ClientTally[];
  /** Per client, over the whole run. */
  totals: ClientTally[];
  /** Per client, every admitted request's arrival time (for rule 2). */
  admittedAt: number[][];
  /** The batch's own requests limited (with `batch`). */
  batchLimited: number;
  maxQueue: number;
  measureFrom: number;
  measureTo: number;
  floodClient: number;
};

/** The share of a tally answered in time (1 when it sent nothing). */
export const shareInTime = (t: ClientTally) => (t.sent === 0 ? 1 : t.inTime / t.sent);

export function simulateRateLimit(input: RateLimitScenarioInput): LimitRun {
  const s = rateLimitScenarioSchema.parse(input);
  const floodEnd = s.flood.fromMs + s.flood.durationMs;
  const arrivalsEnd = floodEnd + s.afterMs;
  const measureFrom = s.flood.fromMs;
  const measureTo = floodEnd + 5000;
  const floodClient = Math.min(s.flood.client, s.clients - 1);
  const loop = new EventLoop(arrivalsEnd + 3_600_000, 10_000_000);
  const rng = streams(s.seed);
  const events: LimitEvent[] = [];
  const tally = () => Array.from({ length: s.clients }, () => ({ sent: 0, inTime: 0, late: 0, limited: 0 }));
  const run: LimitRun = {
    events,
    windows: [],
    measured: tally(),
    totals: tally(),
    admittedAt: Array.from({ length: s.clients }, () => []),
    batchLimited: 0,
    maxQueue: 0,
    measureFrom,
    measureTo,
    floodClient,
  };
  type Win = {
    sent: number;
    admitted: number;
    limited: number;
    inTime: number;
    late: number;
    maxQueue: number;
    maxQueueFlood: number;
  };
  const windows: (Win & { busyArea: number; perClient: ClientTally[] })[] = [];
  const windowOf = (t: number) => {
    const i = Math.floor(t / s.windowMs);
    while (windows.length <= i)
      windows.push({
        sent: 0,
        admitted: 0,
        limited: 0,
        inTime: 0,
        late: 0,
        maxQueue: 0,
        maxQueueFlood: 0,
        busyArea: 0,
        perClient: tally(),
      });
    return windows[i];
  };

  type Req = {
    id: string;
    client: number;
    person: string;
    followed: boolean;
    at: number;
    arrival?: Extract<LimitEvent, { kind: "arrive" }>;
  };
  const queue: Req[] = [];
  let queuedFlood = 0;
  let busy = 0;
  let last = 0;
  const snapshot = (): LimitSnapshot => ({ queued: queue.length, queuedFlood, busy, workers: s.workers });
  const log = <E extends EventBody>(e: E, followed = true) => {
    if (!s.record || !followed) return undefined;
    const full = { ...e, state: snapshot() } as unknown as LimitEvent;
    events.push(full);
    return full;
  };
  const advance = () => {
    for (let t = last; t < loop.now;) {
      const end = Math.min(loop.now, (Math.floor(t / s.windowMs) + 1) * s.windowMs);
      windowOf(t).busyArea += busy * (end - t);
      t = end;
    }
    last = Math.max(last, loop.now);
  };
  const tallies = (r: Req) => {
    const out = [run.totals[r.client], windowOf(r.at).perClient[r.client]];
    if (r.at >= measureFrom && r.at < measureTo) out.push(run.measured[r.client]);
    return out;
  };

  const startNext = () => {
    while (busy < s.workers && queue.length > 0) {
      const r = queue.shift()!;
      if (r.client === floodClient) queuedFlood--;
      advance();
      busy++;
      const waitedMs = loop.now - r.at;
      if (r.arrival) r.arrival.waitedMs = waitedMs;
      log({ kind: "start", t: loop.now, request: r.id, person: r.person, waitedMs }, r.followed);
      const takes = Math.max(1, Math.round(s.serviceMs * (0.75 + 0.5 * rng("work")())));
      loop.after(takes, () => {
        advance();
        busy--;
        const totalMs = loop.now - r.at;
        const inTime = totalMs <= s.timeoutMs;
        const w = windowOf(r.at);
        if (inTime) w.inTime++;
        else w.late++;
        for (const t of tallies(r)) {
          if (inTime) t.inTime++;
          else t.late++;
        }
        if (r.arrival) r.arrival.outcome = inTime ? "in-time" : "late";
        log({ kind: "done", t: loop.now, request: r.id, person: r.person, totalMs, inTime }, r.followed);
        startNext();
      });
    }
  };

  const buckets = Array.from({ length: s.clients }, () => ({ milli: (s.limit?.burst ?? 0) * 1000, at: 0 }));
  let nextId = 1;
  const pending = s.follow.map((f) => ({ ...f, done: false }));

  /** One request from client `c` arriving now: the bucket decides, then the queue. */
  const admit = (c: number, inBatch = false) => {
    const id = `R${nextId++}`;
    const who = inBatch ? undefined : pending.find((f) => !f.done && f.client === c && loop.now >= f.atMs);
    if (who) who.done = true;
    const r: Req = { id, client: c, person: who?.name ?? id, followed: !!who, at: loop.now };
    let tokensMilli: number | undefined;
    let ok = true;
    if (s.limit) {
      const b = buckets[c];
      b.milli = refill(b.milli, loop.now - b.at, s.limit);
      b.at = loop.now;
      tokensMilli = b.milli;
      ok = takesToken(b.milli);
      if (ok) b.milli -= 1000;
    }
    const w = windowOf(loop.now);
    w.sent++;
    for (const t of tallies(r)) t.sent++;
    const own = who ? queue.filter((q) => q.client === c).length : 0;
    const arrival = log(
      {
        kind: "arrive",
        t: loop.now,
        request: id,
        person: r.person,
        client: clientName(c),
        flooding: c === floodClient && loop.now >= s.flood.fromMs && loop.now < floodEnd && !s.allAtLimit,
        ...(tokensMilli !== undefined && { tokensMilli }),
        decision: ok ? "admitted" : "limited",
        ...(!ok && s.limit && { retryAfterMs: retryAfterMs(tokensMilli!, s.limit) }),
        ahead: queue.length,
        aheadFlood: queuedFlood,
        aheadOwn: own,
        ...(!ok && { outcome: "limited" as const }),
      },
      r.followed,
    );
    if (arrival?.kind === "arrive") r.arrival = arrival;
    if (!ok) {
      w.limited++;
      for (const t of tallies(r)) t.limited++;
      if (inBatch) run.batchLimited++;
      return false;
    }
    w.admitted++;
    run.admittedAt[c].push(loop.now);
    queue.push(r);
    if (c === floodClient) queuedFlood++;
    if (queue.length > w.maxQueue) {
      w.maxQueue = queue.length;
      w.maxQueueFlood = queuedFlood;
    }
    run.maxQueue = Math.max(run.maxQueue, queue.length);
    startNext();
    return true;
  };

  if (s.flood.durationMs > 0 && !s.allAtLimit) {
    const client = clientName(floodClient);
    loop.after(s.flood.fromMs, () =>
      log({ kind: "flood", t: loop.now, until: floodEnd, client, rps: s.clientRps * s.flood.factor }),
    );
    loop.after(floodEnd, () => log({ kind: "calm", t: loop.now, client }));
  }
  if (s.batch) {
    const b = s.batch;
    loop.after(b.atMs, () => {
      let admitted = 0;
      for (let k = 0; k < b.size; k++) if (admit(b.client, true)) admitted++;
      log({
        kind: "batch",
        t: loop.now,
        client: clientName(b.client),
        size: b.size,
        admitted,
        limited: b.size - admitted,
      });
    });
  }

  const rate = (c: number, t: number) =>
    s.allAtLimit && s.limit
      ? 2 * s.limit.rps
      : c === floodClient && t >= s.flood.fromMs && t < floodEnd
        ? s.clientRps * s.flood.factor
        : s.clientRps;
  for (let c = 0; c < s.clients; c++) {
    let nextAt = 0;
    const draw = rng(`arrivals:${clientName(c)}`);
    const schedule = () => {
      // A continuous clock (only each scheduled moment is rounded); the rate is the one in force at the last arrival.
      nextAt += (-Math.log(1 - draw()) / rate(c, nextAt)) * 1000;
      const at = Math.round(nextAt);
      if (at < arrivalsEnd)
        loop.after(Math.max(0, at - loop.now), () => {
          admit(c);
          schedule();
        });
    };
    schedule();
  }
  loop.run();
  advance();

  const end = loop.now;
  run.windows = windows.map((w, i) => {
    const { busyArea, perClient, ...rest } = w;
    const span = Math.max(1, Math.min(s.windowMs, end - i * s.windowMs));
    let worst = 0;
    perClient.forEach((t, c) => {
      if (c !== floodClient && (worst === floodClient || shareInTime(t) < shareInTime(perClient[worst])))
        worst = c;
    });
    return {
      index: i,
      fromMs: i * s.windowMs,
      ...rest,
      floodSent: perClient[floodClient].sent,
      floodLimited: perClient[floodClient].limited,
      worstShare: shareInTime(perClient[worst]),
      worstClient: clientName(worst),
      utilization: Math.round((busyArea / (s.workers * span)) * 100) / 100,
    };
  });
  return run;
}

/** The share rule 1 asks of every well-behaved client. */
export const FAIR_SHARE = 0.9;
/** The worst well-behaved client's share answered in time over the measured period. */
export const worstShare = (r: LimitRun) =>
  Math.min(...r.measured.filter((_, c) => c !== r.floodClient).map(shareInTime));
/**
 * The worst client's share of its admitted requests answered in time over the measured period: whether the API keeps
 * up with what the limits let through.
 */
export const worstAdmittedShare = (r: LimitRun) =>
  Math.min(...r.measured.map((t) => shareInTime({ ...t, sent: t.sent - t.limited })));
/** Rule 1 over a run: every well-behaved client got at least 90% answered in time while one client flooded. */
export const fairToOthers = (r: LimitRun) => worstShare(r) >= FAIR_SHARE;

/**
 * The most requests one client had admitted in any window, beyond what the limit allows there: the largest
 * (j − i + 1) − burst − rps × (a_j − a_i) ÷ 1000 over i ≤ j, worked out exactly in thousandths in one pass (the
 * smallest 1000 × i − rps × a_i seen so far). At most 0 means the limit held in every window.
 */
export function overLimit(times: number[], limit: Limit) {
  let worst = -Infinity;
  let lowest = Infinity;
  times.forEach((a, j) => {
    lowest = Math.min(lowest, 1000 * j - limit.rps * a);
    worst = Math.max(worst, 1000 * j - limit.rps * a - lowest + 1000 - limit.burst * 1000);
  });
  return times.length === 0 ? 0 : worst / 1000;
}
/** Rule 2 over a run: no client's admitted requests exceeded burst + rate × window in any window. */
export const withinLimit = (r: LimitRun, limit: Limit) => r.admittedAt.every((t) => overLimit(t, limit) <= 0);
