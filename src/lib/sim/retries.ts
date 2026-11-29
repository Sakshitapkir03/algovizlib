import { z } from "zod";

import { percentile } from "./capacity";
import { EventLoop } from "./events";
import { streams } from "./random";

/**
 * "Retries made the outage worse": users call a service with a few workers and a first-come, first-served queue. Each
 * user sends one request and waits `timeoutMs` for the answer; if it doesn't come, the client gives up on that attempt
 * and retries (up to `retries` times), after a wait set by its policy: `immediate` (none), `backoff` (100 ms × 2^k
 * before retry k), or `jitter` (a random time up to that). With `budget`, retries are capped at a share of the real
 * requests: every original request earns `budgetRatio` of a token (at most `budgetBurst` saved), a retry spends one,
 * and a client with no token to spend gives up at once. The budget is shared by every client.
 *
 * The service can't tell an original from a retry, or a request whose caller has gone from one still waited on: it
 * finishes everything it starts, in order. From `slow.fromMs`, for `slow.durationMs`, each request takes `slow.factor`
 * times as long (a dependency hiccup). With `shed`, a worker drops a queued request whose caller has already given up
 * (the request carries its deadline) instead of working on it.
 *
 * Goodput is answers delivered before the caller gave up. A request finished after its caller left is wasted work.
 * Service times are illustrative.
 *
 * Rule 1 (recovery): from 5 s after the slowdown ends until the end of the run, every 1 s window's goodput is at least
 * 90% of the real requests arriving in it. Rule 2 (amplification): in no 1 s window does the service receive more
 * than 1.5 times the real requests arriving in it.
 */

export const RETRY_POLICIES = ["immediate", "backoff", "jitter"] as const;
export type RetryPolicy = (typeof RETRY_POLICIES)[number];

/** The rules' numbers. */
export const RECOVERY_AFTER_MS = 5000;
export const RECOVERY_SHARE = 0.9;
export const MAX_AMPLIFICATION = 1.5;

export const retryScenarioSchema = z.object({
  label: z.string().trim().min(1).max(12),
  seed: z.number().int().min(0).max(999_999),
  policy: z.enum(RETRY_POLICIES),
  budget: z.boolean(),
  retries: z.number().int().min(0).max(5).default(3),
  /** Real requests a second (each from a different user). */
  rps: z.number().int().min(10).max(400),
  workers: z.number().int().min(1).max(32).default(8),
  /** A request's mean time when the service is healthy (75–125% of it). */
  serviceMs: z.number().int().min(5).max(500).default(50),
  timeoutMs: z.number().int().min(100).max(5000).default(1000),
  /** Retry k waits 2^k × this (backoff), or a random time up to it (jitter). */
  backoffMs: z.number().int().min(10).max(2000).default(100),
  budgetRatio: z.number().min(0.01).max(1).default(0.1),
  budgetBurst: z.number().int().min(1).max(100).default(10),
  slow: z
    .object({
      fromMs: z.number().int().nonnegative(),
      durationMs: z.number().int().min(0).max(30_000),
      factor: z.number().min(1).max(50),
    })
    .default({ fromMs: 3000, durationMs: 2000, factor: 4 }),
  shed: z.boolean().default(false),
  /** How long the run lasts after the slowdown ends (the recovery rule is checked up to here). */
  afterMs: z.number().int().min(1000).max(30_000).default(10_000),
  windowMs: z.number().int().min(250).max(5000).default(1000),
  /** Follow the first user whose request arrives at or after this time (none when omitted). */
  followAtMs: z.number().int().nonnegative().optional(),
  record: z.boolean().default(true),
});
export type RetryScenario = z.infer<typeof retryScenarioSchema>;
export type RetryScenarioInput = z.input<typeof retryScenarioSchema>;

/** The followed user's name in the story. */
export const FOLLOWED = "Ana";

/** The service at a moment: workers busy, requests queued, and the mean time a request now takes. */
export type ServiceSnapshot = {
  busy: number;
  queue: number;
  workers: number;
  serviceMs: number;
  slow: boolean;
};

/** What became of an attempt: answered in time, finished after its caller left, dropped by shedding, or never done. */
export type AttemptOutcome = "answered" | "late" | "shed" | "unfinished";

export type RetryEvent = (
  | { kind: "slow"; t: number; until: number; factor: number }
  | { kind: "recover"; t: number }
  | {
      kind: "send";
      t: number;
      request: string;
      user: string;
      /** 0 for the original, k for retry k. */
      attempt: number;
      /** Requests ahead of it when it arrived (queued, not counting those being worked on). */
      ahead: number;
      outcome: AttemptOutcome;
      /** When it finished (or was dropped), if it did. */
      doneAt?: number;
    }
  | { kind: "give-up"; t: number; request: string; user: string; attempt: number }
  | {
      kind: "wait";
      t: number;
      user: string;
      /** The retry about to be sent (1 for the first retry). */
      retry: number;
      policy: RetryPolicy;
      waitMs: number;
      /** The longest this retry's policy waits (jitter draws up to it; backoff waits exactly it). */
      maxMs: number;
    }
  | { kind: "refused"; t: number; user: string; retry: number; tokens: number }
  | { kind: "done"; t: number; request: string; user: string; attempt: number; outcome: AttemptOutcome }
  | { kind: "user"; t: number; user: string; answered: boolean; attempts: number; afterMs: number }
) & { service: ServiceSnapshot };
type EventBody = RetryEvent extends infer E ? (E extends RetryEvent ? Omit<E, "service"> : never) : never;

export type RetryWindow = {
  index: number;
  fromMs: number;
  /** Real requests (originals) and retries arriving at the service in this window. */
  originals: number;
  retries: number;
  /** Answers delivered in time, finished after the caller left, and dropped unworked. */
  goodput: number;
  wasted: number;
  shed: number;
  /** Users who gave up for good in this window (out of retries, or refused by the budget). */
  failed: number;
  /** Of the real requests arriving in this window, how many got their answer in time (on any attempt). */
  answeredOf: number;
  maxQueue: number;
  utilization: number;
  /** p99 time from a user's first request to their answer, over users answered in this window. */
  p99: number;
};

export type RetryRun = {
  events: RetryEvent[];
  windows: RetryWindow[];
  users: number;
  answered: number;
  /** Users who gave up because the budget refused a retry, and the ids of all who gave up for good. */
  refused: number;
  failedUsers: string[];
  answeredUsers: string[];
  attempts: number;
  retries: number;
  /** Rule 1: the first window from 5 s after the slowdown ends whose goodput fell short (none: the rule held). */
  shortWindow?: number;
  /** When goodput first got back to 90% and stayed there, ms after the slowdown ended (undefined: never). */
  recoveredAfterMs?: number;
  /** Rule 2: the most traffic the service received in one window, as a multiple of the real requests in it. */
  maxAmplification: number;
  /** Mean time from a failed user's first request to their giving up (ms). */
  failAfterMs: number;
  slowEndMs: number;
};

export function retryWait(policy: RetryPolicy, backoffMs: number, retry: number, draw: number): number {
  const max = backoffMs * 2 ** retry;
  return policy === "immediate" ? 0 : policy === "backoff" ? max : Math.floor(draw * (max + 1));
}
export const retryMaxWait = (policy: RetryPolicy, backoffMs: number, retry: number) =>
  policy === "immediate" ? 0 : backoffMs * 2 ** retry;

export function simulateRetries(input: RetryScenarioInput): RetryRun {
  const s = retryScenarioSchema.parse(input);
  const slowEnd = s.slow.fromMs + s.slow.durationMs;
  const durationMs = slowEnd + s.afterMs;
  const loop = new EventLoop(durationMs + 60_000, 5_000_000);
  const rng = streams(s.seed);
  const events: RetryEvent[] = [];
  const windowCount = Math.ceil(durationMs / s.windowMs);
  const perWindow = Array.from({ length: windowCount }, () => ({
    originals: 0,
    retries: 0,
    goodput: 0,
    wasted: 0,
    shed: 0,
    failed: 0,
    answeredOf: 0,
    maxQueue: 0,
    busyArea: 0,
    latencies: [] as number[],
  }));
  const windowOf = (t: number) => perWindow[Math.floor(t / s.windowMs)];
  let busy = 0;
  let last = 0;
  type Attempt = {
    request: string;
    user: User;
    attempt: number;
    sent: number;
    event?: Extract<RetryEvent, { kind: "send" }>;
  };
  type User = {
    id: string;
    start: number;
    attempts: number;
    current?: Attempt;
    settled: boolean;
    followed: boolean;
  };
  const queue: Attempt[] = [];
  let tokens = s.budgetBurst;
  const run: RetryRun = {
    events,
    windows: [],
    users: 0,
    answered: 0,
    refused: 0,
    failedUsers: [],
    answeredUsers: [],
    attempts: 0,
    retries: 0,
    maxAmplification: 0,
    failAfterMs: 0,
    slowEndMs: slowEnd,
  };
  const failTimes: number[] = [];
  const slowNow = () => loop.now >= s.slow.fromMs && loop.now < slowEnd && s.slow.durationMs > 0;
  const meanNow = () => Math.round(s.serviceMs * (slowNow() ? s.slow.factor : 1));
  const snapshot = (): ServiceSnapshot => ({
    busy,
    queue: queue.length,
    workers: s.workers,
    serviceMs: meanNow(),
    slow: slowNow(),
  });
  const log = (e: EventBody, followed = true) => {
    if (s.record && followed) {
      const full = { ...e, service: snapshot() } as RetryEvent;
      events.push(full);
      return full;
    }
    return undefined;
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
  const noteQueue = () => {
    const w = windowOf(loop.now);
    if (w) w.maxQueue = Math.max(w.maxQueue, queue.length);
  };

  if (s.slow.durationMs > 0) {
    loop.after(s.slow.fromMs, () =>
      log({ kind: "slow", t: loop.now, until: slowEnd, factor: s.slow.factor }),
    );
    loop.after(slowEnd, () => log({ kind: "recover", t: loop.now }));
  }

  const settle = (u: User, answered: boolean, refused = false) => {
    u.settled = true;
    if (answered) {
      run.answered++;
      const from = windowOf(u.start);
      if (from) from.answeredOf++;
      run.answeredUsers.push(u.id);
    } else {
      run.failedUsers.push(u.id);
      failTimes.push(loop.now - u.start);
      if (refused) run.refused++;
      const w = windowOf(loop.now);
      if (w) w.failed++;
    }
    log(
      { kind: "user", t: loop.now, user: u.id, answered, attempts: u.attempts, afterMs: loop.now - u.start },
      u.followed,
    );
  };

  /** A worker takes the next queued request (dropping expired ones when shedding). */
  const startNext = () => {
    while (busy < s.workers && queue.length > 0) {
      const a = queue.shift()!;
      noteQueue();
      if (s.shed && loop.now - a.sent > s.timeoutMs) {
        const w = windowOf(loop.now);
        if (w) w.shed++;
        finish(a, "shed");
        continue;
      }
      advance();
      busy++;
      const work = Math.max(1, Math.round(meanNow() * (0.75 + 0.5 * rng("service")())));
      loop.after(work, () => {
        advance();
        busy--;
        const inTime = loop.now - a.sent <= s.timeoutMs && a.user.current === a && !a.user.settled;
        const w = windowOf(loop.now);
        if (inTime) {
          if (w) {
            w.goodput++;
            w.latencies.push(loop.now - a.user.start);
          }
        } else if (w) w.wasted++;
        finish(a, inTime ? "answered" : "late");
        if (inTime) settle(a.user, true);
        startNext();
      });
    }
  };
  const finish = (a: Attempt, outcome: AttemptOutcome) => {
    if (a.event) {
      a.event.outcome = outcome;
      a.event.doneAt = loop.now;
    }
    log(
      { kind: "done", t: loop.now, request: a.request, user: a.user.id, attempt: a.attempt, outcome },
      a.user.followed,
    );
  };

  let nextRequest = 1;
  const send = (u: User) => {
    advance();
    const a: Attempt = { request: `R${nextRequest++}`, user: u, attempt: u.attempts, sent: loop.now };
    u.attempts++;
    u.current = a;
    run.attempts++;
    const w = windowOf(loop.now);
    if (a.attempt === 0) {
      if (w) w.originals++;
      tokens = Math.min(s.budgetBurst, tokens + s.budgetRatio);
    } else {
      run.retries++;
      if (w) w.retries++;
    }
    a.event = log(
      {
        kind: "send",
        t: loop.now,
        request: a.request,
        user: u.id,
        attempt: a.attempt,
        ahead: queue.length,
        outcome: "unfinished",
      },
      u.followed,
    ) as Attempt["event"];
    queue.push(a);
    noteQueue();
    startNext();
    loop.after(s.timeoutMs, () => {
      if (u.settled || u.current !== a) return;
      log({ kind: "give-up", t: loop.now, request: a.request, user: u.id, attempt: a.attempt }, u.followed);
      const retry = a.attempt + 1;
      if (retry > s.retries) return settle(u, false);
      if (s.budget) {
        if (tokens < 1) {
          log({ kind: "refused", t: loop.now, user: u.id, retry, tokens }, u.followed);
          return settle(u, false, true);
        }
        tokens -= 1;
      }
      const waitMs = retryWait(s.policy, s.backoffMs, retry, rng("backoff")());
      log(
        {
          kind: "wait",
          t: loop.now,
          user: u.id,
          retry,
          policy: s.policy,
          waitMs,
          maxMs: retryMaxWait(s.policy, s.backoffMs, retry),
        },
        u.followed,
      );
      loop.after(waitMs, () => send(u));
    });
  };

  // Arrival times on a continuous clock; only each scheduled moment is rounded, so rounding never accumulates.
  let nextAt = 0;
  let nextUser = 1;
  let followed = s.followAtMs === undefined;
  const schedule = () => {
    nextAt += (-Math.log(1 - rng("arrivals")()) / s.rps) * 1000;
    const at = Math.round(nextAt);
    if (at < durationMs) loop.after(Math.max(0, at - loop.now), arrive);
  };
  const arrive = () => {
    const follow = !followed && loop.now >= s.followAtMs!;
    if (follow) followed = true;
    const u: User = {
      id: follow ? FOLLOWED : `U${nextUser}`,
      start: loop.now,
      attempts: 0,
      settled: false,
      followed: follow,
    };
    nextUser++;
    run.users++;
    send(u);
    schedule();
  };
  schedule();
  loop.run();
  loop.now = Math.max(loop.now, durationMs);
  advance();

  run.windows = perWindow.map((w, i) => ({
    index: i,
    fromMs: i * s.windowMs,
    originals: w.originals,
    retries: w.retries,
    goodput: w.goodput,
    wasted: w.wasted,
    shed: w.shed,
    failed: w.failed,
    answeredOf: w.answeredOf,
    maxQueue: w.maxQueue,
    utilization: Math.round((w.busyArea / (s.workers * s.windowMs)) * 100) / 100,
    p99: percentile(
      [...w.latencies].sort((a, b) => a - b),
      99,
    ),
  }));
  // Only whole windows inside the run count for the rules.
  const whole = run.windows.filter((w) => w.fromMs + s.windowMs <= durationMs);
  const short = (w: RetryWindow) => w.answeredOf < RECOVERY_SHARE * w.originals;
  run.shortWindow = whole.find((w) => w.fromMs >= slowEnd + RECOVERY_AFTER_MS && short(w))?.index;
  const after = whole.filter((w) => w.fromMs >= slowEnd);
  const lastShort = after.findLastIndex(short);
  run.recoveredAfterMs =
    lastShort === after.length - 1 ? undefined : lastShort === -1 ? 0 : after[lastShort + 1].fromMs - slowEnd;
  run.maxAmplification = Math.max(
    0,
    ...whole.map((w) => (w.originals ? (w.originals + w.retries) / w.originals : 0)),
  );
  run.failAfterMs = failTimes.length
    ? Math.round(failTimes.reduce((a, b) => a + b, 0) / failTimes.length)
    : 0;
  return run;
}

/** Rule 1 over a run: goodput is back to 90% of real requests from 5 s after the slowdown ends, and stays there. */
export const recoveryHolds = (r: RetryRun) => r.shortWindow === undefined;
/** Rule 2 over a run: no window's traffic is more than 1.5 times its real requests. */
export const amplificationHolds = (r: RetryRun) => r.maxAmplification <= MAX_AMPLIFICATION;
