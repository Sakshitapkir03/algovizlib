import { z } from "zod";

import { percentile } from "./capacity";
import { EventLoop } from "./events";
import { streams } from "./random";

/**
 * "One dependency hangs, everything hangs": a product-page service with a few workers and a first-come, first-served
 * queue. Every request takes some work of its own; a share of them (`share`) also call the recommendations service,
 * X. Clients give up after `clientTimeoutMs`; the service doesn't know, and finishes what it starts.
 *
 * From `hang.fromMs`, for `hang.durationMs`, X hangs: a call started then doesn't answer until X recovers. A worker
 * that calls X waits for it, holding its place. With `timeoutMs`, a call to X that takes longer fails at the timeout
 * and the page is served without recommendations (the fallback). With `breaker`, a circuit breaker watches the calls:
 * after `breakerFailures` failures in a row it opens at that moment, and while open every call fails fast with the
 * fallback; once `cooldownMs` has passed since it opened it's half-open: the next call goes through as a trial (others
 * still fail fast while it's out), a trial that succeeds closes it, one that fails opens it again. Its state is never
 * stored, only derived: closed when it never opened (or a trial closed it), open until the cooldown has passed, then
 * half-open (`breakerState`).
 *
 * Rule 1 (isolation): in every 1 s window from the hang's start until the end of the run, at least 90% of the product
 * pages (requests that don't need X) arriving in it are answered before their caller gives up. Rule 2 (recovery):
 * from 3 s after X recovers, at least 90% of the requests needing X arriving in each window are answered in time with
 * real recommendations. Service times are illustrative.
 */

export const ISOLATION_SHARE = 0.9;
export const RECOVERY_AFTER_MS = 3000;
export const RECOVERY_SHARE = 0.9;

export const dependencyScenarioSchema = z.object({
  label: z.string().trim().min(1).max(12),
  seed: z.number().int().min(0).max(999_999),
  rps: z.number().int().min(10).max(400).default(100),
  /** The share of requests that call X (0–1). */
  share: z.number().min(0).max(1),
  workers: z.number().int().min(1).max(32).default(8),
  /** A request's own work (75–125% of it), and a call to X when it's healthy. */
  workMs: z.number().int().min(1).max(500).default(20),
  xMs: z.number().int().min(1).max(500).default(50),
  clientTimeoutMs: z.number().int().min(100).max(10_000).default(1000),
  /** The timeout on calls to X (none: wait as long as X takes). */
  timeoutMs: z.number().int().min(10).max(10_000).nullable(),
  breaker: z.boolean(),
  breakerFailures: z.number().int().min(1).max(50).default(5),
  cooldownMs: z.number().int().min(100).max(30_000).default(2000),
  hang: z
    .object({ fromMs: z.number().int().nonnegative(), durationMs: z.number().int().min(0).max(60_000) })
    .default({ fromMs: 3000, durationMs: 5000 }),
  /** How long the run lasts after X recovers. */
  afterMs: z.number().int().min(1000).max(30_000).default(6000),
  windowMs: z.number().int().min(250).max(5000).default(1000),
  /** People to follow: the first request of their kind arriving at or after `atMs`. */
  follow: z
    .array(
      z.object({ name: z.string().min(1).max(8), atMs: z.number().int().nonnegative(), needsX: z.boolean() }),
    )
    .max(3)
    .default([]),
  record: z.boolean().default(true),
});
export type DependencyScenario = z.infer<typeof dependencyScenarioSchema>;
export type DependencyScenarioInput = z.input<typeof dependencyScenarioSchema>;

export type BreakerState = "closed" | "open" | "half-open";
/** The breaker as it stands: consecutive failures, when it last opened (null: closed), and a trial call out. */
export type BreakerSnapshot = {
  on: boolean;
  failures: number;
  threshold: number;
  openedAt: number | null;
  cooldownMs: number;
  trial: boolean;
};

/** The breaker's state, derived: closed if it isn't open, open until the cooldown has passed, then half-open. */
export const breakerState = (
  b: Pick<BreakerSnapshot, "openedAt" | "cooldownMs">,
  now: number,
): BreakerState => (b.openedAt === null ? "closed" : now < b.openedAt + b.cooldownMs ? "open" : "half-open");

/** Whether a call made now goes to X: closed, or half-open with no trial already out (this call is the trial). */
export const callReachesX = (b: BreakerSnapshot, now: number) => {
  if (!b.on) return true;
  const state = breakerState(b, now);
  return state === "closed" || (state === "half-open" && !b.trial);
};

/** The service at a moment: workers busy, how many of them are waiting on X, requests queued, X hanging or not. */
export type ServiceSnapshot = { busy: number; onX: number; queue: number; workers: number; hanging: boolean };

export type DependencyEvent = (
  | { kind: "hang"; t: number; until: number }
  | { kind: "recover"; t: number }
  | { kind: "breaker"; t: number; to: BreakerState; request?: string; afterTrial?: boolean }
  | {
      kind: "arrive";
      t: number;
      request: string;
      person: string;
      needsX: boolean;
      /** Requests ahead of it in the queue. */
      ahead: number;
    }
  | {
      kind: "call";
      t: number;
      request: string;
      person: string;
      /** The call goes to X (and how long X would take), or fails fast with the fallback. */
      reaches: boolean;
      xWouldTakeMs?: number;
      trial: boolean;
    }
  | {
      kind: "x-done";
      t: number;
      request: string;
      person: string;
      outcome: "answered" | "timed-out";
      waitedMs: number;
    }
  | {
      kind: "done";
      t: number;
      request: string;
      person: string;
      needsX: boolean;
      latencyMs: number;
      inTime: boolean;
      fallback: boolean;
    }
  | { kind: "give-up"; t: number; request: string; person: string }
) & { service: ServiceSnapshot; breaker: BreakerSnapshot };
type EventBody = DependencyEvent extends infer E
  ? E extends DependencyEvent
    ? Omit<E, "service" | "breaker">
    : never
  : never;

export type DependencyWindow = {
  index: number;
  fromMs: number;
  /** Arrivals: product pages and requests needing X. */
  plain: number;
  needsX: number;
  /** Of those arriving here: product pages answered in time, and X requests answered in time with real recommendations. */
  plainOk: number;
  xReal: number;
  /** X requests answered in time with the fallback. */
  xFallback: number;
  /** Answers delivered in time in this window (any kind). */
  served: number;
  /** Most workers waiting on X at once, and the longest queue. */
  maxOnX: number;
  maxQueue: number;
  utilization: number;
  /** Calls to X that timed out, and calls that failed fast, in this window. */
  timedOut: number;
  shortCircuited: number;
  p99: number;
};

export type DependencyRun = {
  events: DependencyEvent[];
  windows: DependencyWindow[];
  hangEndMs: number;
  /** Rule 1: the first window from the hang's start where product pages fell short (none: held). */
  isolationWindow?: number;
  /** Rule 2: the first window from 3 s after recovery where X requests fell short (none: held). */
  recoveryWindow?: number;
  /** Totals. */
  plain: number;
  plainOk: number;
  needsX: number;
  xReal: number;
  xFallback: number;
  timedOut: number;
  shortCircuited: number;
  /** When the breaker first opened, and when it closed again (ms). */
  openedAt?: number;
  closedAt?: number;
  /** Worker-seconds spent waiting on X calls that timed out. */
  wastedOnTimeoutsMs: number;
};

export function simulateDependency(input: DependencyScenarioInput): DependencyRun {
  const s = dependencyScenarioSchema.parse(input);
  const hangEnd = s.hang.fromMs + s.hang.durationMs;
  const durationMs = hangEnd + s.afterMs;
  const loop = new EventLoop(durationMs + 120_000, 5_000_000);
  const rng = streams(s.seed);
  const events: DependencyEvent[] = [];
  const windowCount = Math.ceil(durationMs / s.windowMs);
  const perWindow = Array.from({ length: windowCount }, () => ({
    plain: 0,
    needsX: 0,
    plainOk: 0,
    xReal: 0,
    xFallback: 0,
    served: 0,
    maxOnX: 0,
    maxQueue: 0,
    busyArea: 0,
    timedOut: 0,
    shortCircuited: 0,
    latencies: [] as number[],
  }));
  const windowOf = (t: number) => perWindow[Math.floor(t / s.windowMs)];
  let busy = 0;
  let onX = 0;
  let last = 0;
  type Req = { id: string; person: string; needsX: boolean; arrived: number; followed: boolean };
  const queue: Req[] = [];
  const breaker: BreakerSnapshot = {
    on: s.breaker,
    failures: 0,
    threshold: s.breakerFailures,
    openedAt: null,
    cooldownMs: s.cooldownMs,
    trial: false,
  };
  const run: DependencyRun = {
    events,
    windows: [],
    hangEndMs: hangEnd,
    plain: 0,
    plainOk: 0,
    needsX: 0,
    xReal: 0,
    xFallback: 0,
    timedOut: 0,
    shortCircuited: 0,
    wastedOnTimeoutsMs: 0,
  };
  const hanging = (t: number) => s.hang.durationMs > 0 && t >= s.hang.fromMs && t < hangEnd;
  const snapshot = (): ServiceSnapshot => ({
    busy,
    onX,
    queue: queue.length,
    workers: s.workers,
    hanging: hanging(loop.now),
  });
  const log = (e: EventBody, followed = true) => {
    if (s.record && followed)
      events.push({ ...e, service: snapshot(), breaker: { ...breaker } } as DependencyEvent);
  };
  const advance = () => {
    for (let t = last; t < loop.now;) {
      const w = Math.floor(t / s.windowMs);
      const end = Math.min(loop.now, (w + 1) * s.windowMs);
      if (w < windowCount) perWindow[w].busyArea += busy * (end - t);
      t = end;
    }
    last = Math.max(last, loop.now);
  };
  const note = () => {
    const w = windowOf(loop.now);
    if (w) {
      w.maxQueue = Math.max(w.maxQueue, queue.length);
      w.maxOnX = Math.max(w.maxOnX, onX);
    }
  };

  if (s.hang.durationMs > 0) {
    loop.after(s.hang.fromMs, () => log({ kind: "hang", t: loop.now, until: hangEnd }));
    loop.after(hangEnd, () => log({ kind: "recover", t: loop.now }));
  }

  const open = (request: string, afterTrial = false) => {
    breaker.openedAt = loop.now;
    if (run.openedAt === undefined) run.openedAt = loop.now;
    log({ kind: "breaker", t: loop.now, to: "open", request, ...(afterTrial && { afterTrial }) });
    const at = loop.now;
    // Note the moment it becomes half-open (its state is derived; this only records it).
    loop.after(s.cooldownMs, () => {
      if (breaker.openedAt === at) log({ kind: "breaker", t: loop.now, to: "half-open" });
    });
  };

  const finish = (r: Req, fallback: boolean) => {
    advance();
    busy--;
    const latencyMs = loop.now - r.arrived;
    const inTime = latencyMs <= s.clientTimeoutMs;
    const from = windowOf(r.arrived);
    const w = windowOf(loop.now);
    if (inTime) {
      if (w) {
        w.served++;
        w.latencies.push(latencyMs);
      }
      if (from) {
        if (!r.needsX) from.plainOk++;
        else if (fallback) from.xFallback++;
        else from.xReal++;
      }
      if (!r.needsX) run.plainOk++;
      else if (fallback) run.xFallback++;
      else run.xReal++;
    }
    log(
      {
        kind: "done",
        t: loop.now,
        request: r.id,
        person: r.person,
        needsX: r.needsX,
        latencyMs,
        inTime,
        fallback,
      },
      r.followed,
    );
    startNext();
  };

  const callX = (r: Req) => {
    const reaches = callReachesX(breaker, loop.now);
    if (!reaches) {
      run.shortCircuited++;
      const w = windowOf(loop.now);
      if (w) w.shortCircuited++;
      log(
        { kind: "call", t: loop.now, request: r.id, person: r.person, reaches: false, trial: false },
        r.followed,
      );
      return finish(r, true);
    }
    const trial = s.breaker && breakerState(breaker, loop.now) === "half-open";
    if (trial) breaker.trial = true;
    const healthy = Math.max(1, Math.round(s.xMs * (0.75 + 0.5 * rng("x")())));
    // A call made while X hangs answers only once X recovers.
    const takes = hanging(loop.now) ? hangEnd - loop.now + healthy : healthy;
    log(
      {
        kind: "call",
        t: loop.now,
        request: r.id,
        person: r.person,
        reaches: true,
        xWouldTakeMs: takes,
        trial,
      },
      r.followed,
    );
    advance();
    onX++;
    note();
    const started = loop.now;
    const timedOut = s.timeoutMs !== null && takes > s.timeoutMs;
    loop.after(timedOut ? s.timeoutMs! : takes, () => {
      advance();
      onX--;
      const waitedMs = loop.now - started;
      if (timedOut) {
        run.timedOut++;
        run.wastedOnTimeoutsMs += waitedMs;
        const w = windowOf(loop.now);
        if (w) w.timedOut++;
      }
      log(
        {
          kind: "x-done",
          t: loop.now,
          request: r.id,
          person: r.person,
          outcome: timedOut ? "timed-out" : "answered",
          waitedMs,
        },
        r.followed,
      );
      if (s.breaker) {
        if (trial) {
          breaker.trial = false;
          if (timedOut) open(r.id, true);
          else {
            breaker.openedAt = null;
            breaker.failures = 0;
            if (run.closedAt === undefined || (run.openedAt !== undefined && run.closedAt < run.openedAt))
              run.closedAt = loop.now;
            log({ kind: "breaker", t: loop.now, to: "closed", request: r.id });
          }
        } else if (breakerState(breaker, loop.now) === "closed") {
          if (timedOut) {
            breaker.failures++;
            if (breaker.failures >= breaker.threshold) open(r.id);
          } else breaker.failures = 0;
        }
      }
      finish(r, timedOut);
    });
  };

  const startNext = () => {
    while (busy < s.workers && queue.length > 0) {
      const r = queue.shift()!;
      advance();
      busy++;
      note();
      const work = Math.max(1, Math.round(s.workMs * (0.75 + 0.5 * rng("work")())));
      loop.after(work, () => (r.needsX ? callX(r) : finish(r, false)));
    }
  };

  let nextId = 1;
  const pending = s.follow.map((f) => ({ ...f, done: false }));
  let nextAt = 0;
  const schedule = () => {
    nextAt += (-Math.log(1 - rng("arrivals")()) / s.rps) * 1000;
    const at = Math.round(nextAt);
    if (at < durationMs) loop.after(Math.max(0, at - loop.now), arrive);
  };
  const arrive = () => {
    const needsX = rng("kind")() < s.share;
    const id = `R${nextId++}`;
    const who = pending.find((f) => !f.done && f.needsX === needsX && loop.now >= f.atMs);
    if (who) who.done = true;
    const r: Req = { id, person: who?.name ?? id, needsX, arrived: loop.now, followed: !!who };
    const w = windowOf(loop.now);
    if (needsX) {
      run.needsX++;
      if (w) w.needsX++;
    } else {
      run.plain++;
      if (w) w.plain++;
    }
    log(
      { kind: "arrive", t: loop.now, request: id, person: r.person, needsX, ahead: queue.length },
      r.followed,
    );
    if (r.followed)
      loop.after(s.clientTimeoutMs, () => {
        const done = events.some((e) => e.kind === "done" && e.request === id && e.t <= loop.now);
        if (!done) log({ kind: "give-up", t: loop.now, request: id, person: r.person });
      });
    queue.push(r);
    note();
    startNext();
    schedule();
  };
  schedule();
  loop.run();
  loop.now = Math.max(loop.now, durationMs);
  advance();

  run.windows = perWindow.map((w, i) => ({
    index: i,
    fromMs: i * s.windowMs,
    plain: w.plain,
    needsX: w.needsX,
    plainOk: w.plainOk,
    xReal: w.xReal,
    xFallback: w.xFallback,
    served: w.served,
    maxOnX: w.maxOnX,
    maxQueue: w.maxQueue,
    utilization: Math.round((w.busyArea / (s.workers * s.windowMs)) * 100) / 100,
    timedOut: w.timedOut,
    shortCircuited: w.shortCircuited,
    p99: percentile(
      [...w.latencies].sort((a, b) => a - b),
      99,
    ),
  }));
  const whole = run.windows.filter((w) => w.fromMs + s.windowMs <= durationMs);
  run.isolationWindow = whole.find(
    (w) => w.fromMs + s.windowMs > s.hang.fromMs && w.plainOk < ISOLATION_SHARE * w.plain,
  )?.index;
  run.recoveryWindow = whole.find(
    (w) => w.fromMs >= hangEnd + RECOVERY_AFTER_MS && w.xReal < RECOVERY_SHARE * w.needsX,
  )?.index;
  return run;
}

/** Rule 1 over a run: product pages kept 90% answered in time in every window from the hang on. */
export const isolationHolds = (r: DependencyRun) => r.isolationWindow === undefined;
/** Rule 2 over a run: from 3 s after X recovers, 90% of the requests needing X got real recommendations in time. */
export const recoveryHolds = (r: DependencyRun) => r.recoveryWindow === undefined;
