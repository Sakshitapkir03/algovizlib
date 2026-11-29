import { z } from "zod";

import {
  amplificationHolds,
  FOLLOWED,
  MAX_AMPLIFICATION,
  RECOVERY_AFTER_MS,
  RECOVERY_SHARE,
  recoveryHolds,
  retryScenarioSchema,
  simulateRetries,
  type RetryEvent,
  type RetryPolicy,
  type RetryRun,
  type RetryScenario,
  type RetryScenarioInput,
  type ServiceSnapshot,
} from "@/lib/sim/retries";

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
 * "Retries made the outage worse" as a trace: each scenario is a replay of the same dependency hiccup under one retry
 * setup. Its steps interleave the slowdown, one followed user's attempts (each request, its place in the queue, the
 * caller giving up, the wait before the retry, what became of the request), and the measured 1 s windows around the
 * slowdown. The last replay, when it has a retry budget, adds two measurements: shedding expired requests (and where
 * the budget alone runs out), and the cost (users refused a retry, who fail sooner). The last step checks both rules
 * over the range for each setup.
 */
export const retryRangeSchema = z.object({
  seeds: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  slowdowns: z.array(z.number().int().min(0).max(30_000)).min(1).max(3),
  rps: z.array(z.number().int().min(10).max(400)).min(1).max(3),
});
export type RetryRange = z.infer<typeof retryRangeSchema>;

const args = z.tuple([z.array(retryScenarioSchema).min(1).max(3), retryRangeSchema]);

type RowInput = TraceSimRow extends infer R ? (R extends TraceSimRow ? Omit<R, "id"> : never) : never;

/** The proof's setups: each fix alone, both, and neither. */
export const RETRY_SETUPS = [
  { name: "no fix", policy: "immediate", budget: false },
  { name: "backoff + jitter", policy: "jitter", budget: false },
  { name: "budget", policy: "immediate", budget: true },
  { name: "both", policy: "jitter", budget: true },
] as const satisfies readonly { name: string; policy: RetryPolicy; budget: boolean }[];

/** Past the range: the heavier hiccup the shedding step measures. */
export const HEAVY = { rps: 120, slowMs: 4000 } as const;

export const retryTopology = (): TraceSystem => ({
  nodes: [
    { id: "client", label: "Users", kind: "client", x: 0, y: 0 },
    { id: "service", label: "Service", kind: "server", x: 1, y: 0 },
    { id: "dep", label: "Database", kind: "store", x: 2, y: 0 },
  ],
  edges: [
    { from: "client", to: "service" },
    { from: "service", to: "dep" },
  ],
  lanes: ["client", "service"],
});

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ordinal = (n: number) => ["first", "second", "third", "fourth", "fifth", "sixth"][n - 1] ?? `${n}th`;
export const policyWords = (policy: RetryPolicy, budget: boolean) =>
  `${policy === "immediate" ? "retries at once" : policy === "backoff" ? "backoff" : "backoff + jitter"}${budget ? ", budget" : ""}`;

const memo = new Map<string, unknown>();
/** Deterministic and pure, so a repeated range (a learner's scenario, the tests) is computed once. */
function memoized<T>(key: unknown, make: () => T): T {
  const k = JSON.stringify(key);
  if (!memo.has(k)) memo.set(k, make());
  return memo.get(k) as T;
}

/** A setup run at one seed, slowdown, and traffic (nobody followed). */
const runAt = (
  base: RetryScenario,
  setup: { policy: RetryPolicy; budget: boolean; shed?: boolean },
  at: {
    seed: number;
    slowMs: number;
    rps: number;
  },
) =>
  simulateRetries({
    ...base,
    ...setup,
    shed: setup.shed ?? false,
    seed: at.seed,
    rps: at.rps,
    slow: { ...base.slow, durationMs: at.slowMs },
    followAtMs: undefined,
    record: false,
  });

/** Both rules over the range for one setup. */
export function retryRuns(
  base: RetryScenario,
  setup: { policy: RetryPolicy; budget: boolean },
  range: RetryRange,
) {
  return memoized({ runs: base, setup, range }, () => {
    let runs = 0;
    let rule1 = 0;
    let rule2 = 0;
    let broken = 0;
    for (let seed = range.seeds[0]; seed <= range.seeds[1]; seed++)
      for (const slowMs of range.slowdowns)
        for (const rps of range.rps) {
          runs++;
          const r = runAt(base, setup, { seed, slowMs, rps });
          const one = !recoveryHolds(r);
          const two = !amplificationHolds(r);
          if (one) rule1++;
          if (two) rule2++;
          if (one || two) broken++;
        }
    return { runs, rule1, rule2, broken };
  });
}

/** The slowest recovery over the seeds (ms after the slowdown ends; undefined: some run never recovered). */
function worstRecovery(
  base: RetryScenario,
  setup: { policy: RetryPolicy; budget: boolean; shed?: boolean },
  at: {
    seeds: [number, number];
    slowMs: number;
    rps: number;
  },
) {
  return memoized({ worst: base, setup, at }, () => {
    let worst: number | undefined = 0;
    for (let seed = at.seeds[0]; seed <= at.seeds[1]; seed++) {
      const r = runAt(base, setup, { seed, slowMs: at.slowMs, rps: at.rps });
      if (r.recoveredAfterMs === undefined) return undefined;
      worst = Math.max(worst, r.recoveredAfterMs);
    }
    return worst;
  });
}
/** Backoff bases the lesson compares (ms): the first retry waits up to twice the base. */
export const BACKOFF_BASES = [100, 500, 1000] as const;

/**
 * Backoff without a budget at one slowdown and traffic, for each base, over the seeds: how many runs broke a rule and
 * how many retries were sent per user; and the longest base with the budget, for comparison.
 */
export function backoffSweep(
  base: RetryScenario,
  policy: "backoff" | "jitter",
  seeds: [number, number],
  slowMs: number,
) {
  return memoized({ backoff: base, policy, seeds, slowMs }, () => {
    const measure = (backoffMs: number, budget: boolean) => {
      let broken = 0;
      let retries = 0;
      let users = 0;
      for (let seed = seeds[0]; seed <= seeds[1]; seed++) {
        const r = runAt({ ...base, backoffMs }, { policy, budget }, { seed, slowMs, rps: base.rps });
        if (!recoveryHolds(r) || !amplificationHolds(r)) broken++;
        retries += r.retries;
        users += r.users;
      }
      return { backoffMs, budget, broken, runs: seeds[1] - seeds[0] + 1, retriesPerUser: retries / users };
    };
    const longest = BACKOFF_BASES.at(-1)!;
    // The same longest base against a slowdown twice as long: the outage outlasts the waits.
    const longer = (() => {
      const longMs = Math.min(30_000, 2 * slowMs);
      let broken = 0;
      for (let seed = seeds[0]; seed <= seeds[1]; seed++) {
        const r = runAt(
          { ...base, backoffMs: longest },
          { policy, budget: false },
          { seed, slowMs: longMs, rps: base.rps },
        );
        if (!recoveryHolds(r) || !amplificationHolds(r)) broken++;
      }
      return { slowMs: longMs, broken };
    })();
    return {
      bases: BACKOFF_BASES.map((b) => measure(b, false)),
      withBudget: measure(longest, true),
      longer,
    };
  });
}
const baseWords = (ms: number) => (ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`);

const recoveryWords = (ms: number | undefined, afterMs: number) =>
  ms === undefined ? `not in ${seconds(afterMs).replace(".0", "")}` : ms === 0 ? "at once" : seconds(ms);

export function retryStorm(input: RetryScenarioInput[], range: RetryRange): Trace {
  const scenarios = input.map((s) => retryScenarioSchema.parse(s));
  const system = retryTopology();
  const steps: TraceStep[] = [];
  const results: RetryRun[] = [];

  scenarios.forEach((s, run) => {
    const result = simulateRetries(s);
    results.push(result);
    const slowEnd = s.slow.fromMs + s.slow.durationMs;
    const rows: TraceSimRow[] = [];
    let rowSeq = 0;
    const chart: TraceLoadWindow[] = [];
    const tries: { request: string; state: string; mark?: "new" | "read" | "duplicate" | "waiting" }[] = [];
    let sends = 0;
    let waitShown = false;
    const addRow = (row: RowInput) => {
      const id = `r${++rowSeq}`;
      rows.push({ ...row, id } as TraceSimRow);
      return id;
    };
    const serviceTable = (svc: ServiceSnapshot): TraceSim["tables"][number] => ({
      id: "service",
      title: "Service",
      columns: ["what", "now"],
      rows: [
        { cells: ["workers", `${svc.busy}/${svc.workers} busy`] },
        {
          cells: ["queue", `${svc.queue} waiting`],
          ...(svc.queue > svc.workers && { mark: "waiting" as const }),
        },
        { cells: ["each request", `~${svc.serviceMs} ms`], ...(svc.slow && { mark: "duplicate" as const }) },
      ],
    });
    const triesTable = (): TraceSim["tables"][number] => ({
      id: "tries",
      title: `${FOLLOWED}'s requests`,
      columns: ["request", "state"],
      rows: tries.slice(-5).map((x) => ({ cells: [x.request, x.state], ...(x.mark && { mark: x.mark }) })),
    });
    const nodes = (svc: ServiceSnapshot): TraceSim["nodes"] => [
      { id: "client", state: "idle", badge: `${s.rps} users/s` },
      {
        id: "service",
        state: svc.queue > svc.workers ? "waiting" : svc.busy >= svc.workers ? "busy" : "idle",
        badge: svc.queue > 0 ? `${svc.queue} queued` : `${svc.busy}/${svc.workers} busy`,
      },
      {
        id: "dep",
        state: svc.slow ? "waiting" : "idle",
        badge: svc.slow ? `${s.slow.factor}× slower` : "normal",
      },
    ];
    const metrics = (svc: ServiceSnapshot): TraceSim["metrics"] => [
      { id: "queue", label: "queued", value: String(svc.queue) },
      { id: "busy", label: "workers busy", value: `${svc.busy}/${svc.workers}` },
      { id: "timeout", label: "gives up after", value: seconds(s.timeoutMs) },
    ];
    const base = (t: number, svc: ServiceSnapshot, current?: string): TraceSim => ({
      run,
      runLabel: s.label,
      t,
      nodes: nodes(svc),
      tokens: [],
      rows: rows.map((r) => ({ ...r })),
      ...(current && { current }),
      tables: [serviceTable(svc), ...(tries.length ? [triesTable()] : [])],
      metrics: metrics(svc),
      violations: [],
    });
    const retryInfo = {
      user: FOLLOWED,
      policy: s.policy,
      budget: s.budget,
      backoffMs: s.backoffMs,
      timeoutMs: s.timeoutMs,
    };

    // The chart: windows from a second before the slowdown to 5 s after it ends, at most the last 8 of them.
    const chartTo = slowEnd + RECOVERY_AFTER_MS;
    const chartFrom = Math.max(0, s.slow.fromMs - s.windowMs, chartTo - 8 * s.windowMs);
    const shown = result.windows.filter((w) => w.fromMs >= chartFrom && w.fromMs + s.windowMs <= chartTo);
    // The replay's beat: the first window after the slowdown from which the chart's goodput stays at 90% of the real
    // requests (recovered), or, if it never does, the window 2 s after the slowdown ended (still down).
    const chartShort = (w: (typeof shown)[number]) => w.goodput < RECOVERY_SHARE * w.originals;
    const afterSlow = shown.filter((w) => w.fromMs >= slowEnd);
    const lastShort = afterSlow.findLastIndex(chartShort);
    const keyWindow =
      lastShort < afterSlow.length - 1
        ? afterSlow[lastShort + 1]
        : (afterSlow.find((w) => w.fromMs === slowEnd + 2 * s.windowMs) ?? shown.at(-1));

    type Item = { t: number; event?: RetryEvent; window?: number };
    const items: Item[] = [
      ...result.events.map((event) => ({ t: event.t, event })),
      ...shown.map((w) => ({ t: w.fromMs + s.windowMs, window: w.index })),
    ].sort((a, b) => a.t - b.t);

    for (const item of items) {
      if (item.window !== undefined) {
        const w = result.windows[item.window];
        const short = chartShort(w);
        chart.push({
          label: (w.fromMs / 1000).toFixed(0),
          group: s.label,
          offered: w.originals + w.retries,
          served: w.goodput,
          p95: 0,
          // No p99 chips: these windows are a fault at one traffic level, not a ramp.
          p99: 0,
          errors: w.failed,
          saturated: short ? ["service"] : [],
          utilization: [{ id: "service", value: w.utilization }],
        });
        const after = w.fromMs >= slowEnd;
        steps.push({
          kind: "window",
          key: w === keyWindow,
          pointers: {},
          note: `From ${seconds(w.fromMs)} to ${seconds(w.fromMs + s.windowMs)}${w.fromMs === slowEnd ? ", the first second after the slowdown ended" : w.fromMs > slowEnd ? `, ${seconds(w.fromMs - slowEnd)} after the slowdown ended` : w.fromMs + s.windowMs > s.slow.fromMs ? ", during the slowdown" : ""}: ${plural(w.originals, "real request")} and ${plural(w.retries, "retry", "retries")} reach the service, ${plural(w.goodput, "answer")} ${w.goodput === 1 ? "arrives" : "arrive"} in time, ${plural(w.wasted, "request")} ${w.wasted === 1 ? "finishes" : "finish"} after the caller gave up${w.shed ? `, ${plural(w.shed, "request")} dropped unworked` : ""}, and the workers are ${Math.round(w.utilization * 100)}% busy.`,
          sim: {
            ...base(item.t, {
              busy: w.utilization >= 0.95 ? s.workers : 0,
              queue: w.maxQueue,
              workers: s.workers,
              serviceMs: s.serviceMs,
              slow: !after && w.fromMs + s.windowMs > s.slow.fromMs,
            }),
            metrics: [
              { id: "real", label: "real/s", value: String(w.originals) },
              { id: "retries", label: "retries/s", value: String(w.retries) },
              { id: "goodput", label: "in time/s", value: String(w.goodput) },
              { id: "wasted", label: "too late/s", value: String(w.wasted) },
              { id: "util", label: "busy", value: `${Math.round(w.utilization * 100)}%` },
            ],
            tables: [],
            violations: short ? ["fewer than 90% of real requests answered in time"] : [],
            load: { windows: chart.map((c) => ({ ...c })), current: chart.length - 1 },
          },
        });
        continue;
      }
      const e = item.event!;
      switch (e.kind) {
        case "slow": {
          const current = addRow({
            kind: "note",
            lane: "service",
            text: `⚠ ${e.factor}× slower until ${seconds(e.until)}`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "slow",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} the database hiccups: until ${seconds(e.until)} every request takes ${e.factor} times as long, about ${e.service.serviceMs} ms instead of ${s.serviceMs} ms, so ${s.workers} workers can answer about ${Math.round((s.workers * 1000) / e.service.serviceMs)} requests a second instead of ${Math.round((s.workers * 1000) / s.serviceMs)}.`,
            sim: base(e.t, e.service, current),
          });
          break;
        }
        case "recover": {
          const current = addRow({
            kind: "note",
            lane: "service",
            text: "✓ database back to normal",
            at: e.t,
            tone: "positive",
          });
          steps.push({
            kind: "recover",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} the database is back to normal; ${e.service.queue} requests are still waiting in the queue.`,
            sim: base(e.t, e.service, current),
          });
          break;
        }
        case "send": {
          sends++;
          tries.push({ request: e.request, state: "waiting", mark: "new" });
          const current = addRow({
            kind: "message",
            from: "client",
            to: "service",
            label: `${FOLLOWED}: ${e.request}`,
            at: e.t,
            status: "in-flight",
          });
          const first = sends === 1 && run === 0;
          const retryKey = run === 0 && scenarios.length > 1 && e.attempt === 1;
          const svc = e.service;
          steps.push({
            kind: "send",
            key: first || retryKey,
            pointers: {},
            note: `${e.attempt === 0 ? `${FOLLOWED} sends her request, ${e.request},` : `${FOLLOWED}'s client sends ${e.request}, her ${ordinal(e.attempt)} retry,`} at ${seconds(e.t)}: ${plural(e.ahead, "request")} ${e.ahead === 1 ? "is" : "are"} ahead of it in the queue, ${svc.workers} workers take about ${svc.serviceMs} ms each, and she gives up after ${seconds(s.timeoutMs)}.`,
            sim: {
              ...base(e.t, svc, current),
              metrics: [
                { id: "ahead", label: "ahead of it", value: String(e.ahead) },
                { id: "busy", label: "workers busy", value: `${svc.busy}/${svc.workers}` },
                { id: "timeout", label: "gives up after", value: seconds(s.timeoutMs) },
              ],
              // What a viewer needs to tell whether it finishes in time: the queue ahead, the workers, the time each
              // request takes now, and the timeout.
              tables: [
                {
                  id: "service",
                  title: "Service",
                  columns: ["what", "now"],
                  rows: [
                    { cells: ["ahead of it", plural(e.ahead, "request")], mark: "new" },
                    { cells: ["workers", `${svc.workers}, ${svc.busy} busy`] },
                    {
                      cells: ["each request", `~${svc.serviceMs} ms`],
                      ...(svc.slow && { mark: "duplicate" as const }),
                    },
                    { cells: ["gives up after", seconds(s.timeoutMs)] },
                  ],
                },
                ...(tries.length ? [triesTable()] : []),
              ],
              retry: {
                ...retryInfo,
                event: "send",
                request: e.request,
                attempt: e.attempt,
                ahead: e.ahead,
                workers: svc.workers,
                serviceMs: svc.serviceMs,
                outcome: e.outcome,
              },
            },
          });
          tries.at(-1)!.mark = undefined;
          break;
        }
        case "give-up": {
          const t = tries.find((x) => x.request === e.request);
          if (t) Object.assign(t, { state: "✕ gave up", mark: "duplicate" });
          const current = addRow({
            kind: "note",
            lane: "client",
            text: `⏱ gave up on ${e.request}`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "give-up",
            key: false,
            pointers: {},
            note: `${seconds(s.timeoutMs)} later ${e.request} still hasn't been answered, so ${FOLLOWED}'s client gives up on it; the request stays in the service's queue.`,
            sim: {
              ...base(e.t, e.service, current),
              retry: { ...retryInfo, event: "give-up", request: e.request },
            },
          });
          if (t) t.mark = undefined;
          break;
        }
        case "wait": {
          const current = addRow({
            kind: "note",
            lane: "client",
            text: e.waitMs === 0 ? "retry at once" : `wait ${e.waitMs} ms, then retry`,
            at: e.t,
            tone: "neutral",
          });
          const key = run > 0 || scenarios.length === 1 ? !waitShown : false;
          waitShown = true;
          // The replay's first wait with backoff also measures backoff on its own, at several bases.
          const sweep =
            key && e.policy !== "immediate"
              ? backoffSweep(s, e.policy, range.seeds, s.slow.durationMs)
              : undefined;
          const sweepNote = sweep
            ? ` Backoff spreads retries out over time, and helps most when its delays are comparable to the outage: without a budget, over seeds ${range.seeds[0]}–${range.seeds[1]} at this slowdown and traffic, ${sweep.bases.map((b) => `a ${baseWords(b.backoffMs)} base breaks a rule in ${b.broken} of ${b.runs} runs (${b.retriesPerUser.toFixed(1)} retries per user)`).join(", ")}. It doesn't limit how many retries each client sends, so when the outage outlasts the waits they all still arrive: with a slowdown of ${(sweep.longer.slowMs / 1000).toFixed(0)} s, a ${baseWords(BACKOFF_BASES.at(-1)!)} base breaks a rule in ${sweep.longer.broken} of ${sweep.withBudget.runs}. With the budget, a ${baseWords(sweep.withBudget.backoffMs)} base breaks a rule in ${sweep.withBudget.broken}.`
            : "";
          const stepBase = base(e.t, e.service, current);
          steps.push({
            kind: "wait",
            key,
            pointers: {},
            note:
              (e.policy === "immediate"
                ? `${FOLLOWED}'s client retries at once: no wait before her ${ordinal(e.retry)} retry.`
                : e.policy === "backoff"
                  ? `With exponential backoff, ${FOLLOWED}'s client waits ${e.maxMs} ms (${s.backoffMs} ms × 2^${e.retry}) before her ${ordinal(e.retry)} retry.`
                  : `With backoff and jitter, ${FOLLOWED}'s client waits a random time up to ${e.maxMs} ms (${s.backoffMs} ms × 2^${e.retry}) before her ${ordinal(e.retry)} retry: this time ${e.waitMs} ms.`) +
              sweepNote,
            sim: {
              ...stepBase,
              ...(sweep && {
                tables: [
                  ...stepBase.tables,
                  {
                    id: "backoff",
                    title: "Backoff alone",
                    columns: ["base", "broken"],
                    rows: [
                      ...sweep.bases.map((b) => ({
                        cells: [baseWords(b.backoffMs), `${b.broken} of ${b.runs}`] as [string, string],
                        ...(b.backoffMs === s.backoffMs && { mark: "new" as const }),
                      })),
                      {
                        cells: [
                          `${baseWords(sweep.withBudget.backoffMs)} + budget`,
                          `${sweep.withBudget.broken} of ${sweep.withBudget.runs}`,
                        ] as [string, string],
                        mark: "read" as const,
                      },
                    ],
                  },
                ],
                metrics: [
                  ...stepBase.metrics,
                  ...sweep.bases.map((b) => ({
                    id: `retries-${b.backoffMs}`,
                    label: `${baseWords(b.backoffMs)} base`,
                    value: `${b.retriesPerUser.toFixed(1)} per user`,
                  })),
                ],
              }),
              retry: { ...retryInfo, event: "wait", retry: e.retry, waitMs: e.waitMs, maxMs: e.maxMs },
            },
          });
          break;
        }
        case "refused": {
          const current = addRow({
            kind: "note",
            lane: "client",
            text: "✕ no retry budget left",
            at: e.t,
            tone: "negative",
          });
          const key = run > 0 || scenarios.length === 1 ? !waitShown : false;
          waitShown = true;
          steps.push({
            kind: "refused",
            key,
            pointers: {},
            note: `The retry budget is spent (retries may be at most ${Math.round(s.budgetRatio * 100)}% of requests), so ${FOLLOWED}'s client doesn't retry: she gets an error now instead of waiting through more attempts.`,
            sim: {
              ...base(e.t, e.service, current),
              retry: { ...retryInfo, event: "refused", retry: e.retry },
            },
          });
          break;
        }
        case "done": {
          const t = tries.find((x) => x.request === e.request);
          const sent = [...rows]
            .reverse()
            .find((r) => r.kind === "message" && r.label === `${FOLLOWED}: ${e.request}`);
          if (sent?.kind === "message") sent.status = e.outcome === "answered" ? "delivered" : "ignored";
          if (t)
            Object.assign(
              t,
              e.outcome === "answered"
                ? { state: "✓ answered", mark: "read" }
                : e.outcome === "shed"
                  ? { state: "dropped", mark: "duplicate" }
                  : { state: `done ${seconds(e.t)}, late`, mark: "duplicate" },
            );
          const current =
            e.outcome === "shed"
              ? addRow({
                  kind: "note",
                  lane: "service",
                  text: `✕ ${e.request} dropped`,
                  at: e.t,
                  tone: "neutral",
                })
              : addRow({
                  kind: "message",
                  from: "service",
                  to: "client",
                  label: `${e.request} answer`,
                  at: e.t,
                  status: e.outcome === "answered" ? "delivered" : "ignored",
                });
          steps.push({
            kind: "done",
            key: false,
            pointers: {},
            note:
              e.outcome === "answered"
                ? `${e.request} is answered at ${seconds(e.t)}, in time: ${FOLLOWED} has her answer.`
                : e.outcome === "shed"
                  ? `A worker reaches ${e.request} at ${seconds(e.t)}, sees its caller has already given up, and drops it without doing the work.`
                  : `The service finishes ${e.request} at ${seconds(e.t)}, but ${FOLLOWED}'s client gave up on it long ago: the work is wasted.`,
            sim: {
              ...base(e.t, e.service, current),
              retry: { ...retryInfo, event: "done", request: e.request, outcome: e.outcome },
            },
          });
          if (t) t.mark = undefined;
          break;
        }
        case "user": {
          const current = addRow({
            kind: "note",
            lane: "client",
            text: e.answered ? `✓ ${FOLLOWED} answered` : `✕ ${FOLLOWED} gets an error`,
            at: e.t,
            tone: e.answered ? "positive" : "negative",
          });
          steps.push({
            kind: "user",
            key: false,
            pointers: {},
            note: e.answered
              ? `${FOLLOWED} has her answer ${seconds(e.afterMs)} after her first request, on attempt ${e.attempts}.`
              : `${FOLLOWED} gives up for good after ${plural(e.attempts, "attempt")} and ${seconds(e.afterMs)}.`,
            sim: base(e.t, e.service, current),
          });
          break;
        }
      }
    }
  });

  // The last replay, when it has a budget: shedding expired requests, and the cost.
  const fix = scenarios.at(-1)!;
  const fixRun = results.at(-1)!;
  const first = scenarios[0];
  if (fix.budget) {
    const last = steps.at(-1)!.sim!;
    const fixSetup = { policy: fix.policy, budget: true };
    const seeds = range.seeds;
    const here = { seeds, slowMs: fix.slow.durationMs, rps: fix.rps };
    const heavy = { seeds, slowMs: HEAVY.slowMs, rps: HEAVY.rps };
    const rec = {
      here: worstRecovery(fix, fixSetup, here),
      hereShed: worstRecovery(fix, { ...fixSetup, shed: true }, here),
      heavy: worstRecovery(fix, fixSetup, heavy),
      heavyShed: worstRecovery(fix, { ...fixSetup, shed: true }, heavy),
    };
    const words = (ms: number | undefined) => recoveryWords(ms, fix.afterMs);
    steps.push({
      kind: "shed",
      key: true,
      pointers: {},
      note: `Shedding: the request carries its deadline, and a worker drops a queued request whose caller has already given up instead of doing it. Worst over seeds ${seeds[0]}–${seeds[1]}, goodput is back to ${Math.round(RECOVERY_SHARE * 100)}% ${words(rec.here)} after a ${seconds(fix.slow.durationMs)} slowdown at ${fix.rps} requests a second with the fixes, and ${words(rec.hereShed)} with shedding too. At ${HEAVY.rps} a second with a ${seconds(HEAVY.slowMs)} slowdown the backlog built during the slowdown outlasts the budget's help: ${words(rec.heavy)} with the fixes, ${words(rec.heavyShed)} with shedding.`,
      sim: {
        ...last,
        rows: last.rows.map((r) => ({ ...r })),
        tables: [
          {
            id: "shed",
            title: "Back to 90% after",
            columns: ["setup", "worst"],
            rows: [
              { cells: [`${fix.rps}/s · fixes`, words(rec.here)] },
              { cells: [`${fix.rps}/s · +shed`, words(rec.hereShed)] },
              {
                cells: [`${HEAVY.rps}/s · fixes`, words(rec.heavy)],
                ...(rec.heavy === undefined && { mark: "duplicate" as const }),
              },
              { cells: [`${HEAVY.rps}/s · +shed`, words(rec.heavyShed)], mark: "read" },
            ],
          },
        ],
        metrics: [
          { id: "fix-rec", label: "fixes", value: words(rec.here) },
          { id: "shed-rec", label: "+ shedding", value: words(rec.hereShed) },
          { id: "heavy-rec", label: `${HEAVY.rps}/s, fixes`, value: words(rec.heavy) },
          { id: "heavy-shed", label: `${HEAVY.rps}/s, + shed`, value: words(rec.heavyShed) },
        ],
        violations: [],
      },
    });
    delete steps.at(-1)!.sim!.current;
    delete steps.at(-1)!.sim!.load;
    delete steps.at(-1)!.sim!.retry;

    // The cost: users the budget refused, and how many of them retrying without it would have answered.
    const baseline =
      results.length > 1 && !first.budget && first.policy === "immediate"
        ? results[0]
        : runAt(
            fix,
            { policy: "immediate", budget: false },
            { seed: fix.seed, slowMs: fix.slow.durationMs, rps: fix.rps },
          );
    const unlimited = runAt(
      fix,
      { policy: fix.policy, budget: false },
      {
        seed: fix.seed,
        slowMs: fix.slow.durationMs,
        rps: fix.rps,
      },
    );
    const answeredWithout = new Set(unlimited.answeredUsers);
    const refusedIds = fixRun.failedUsers;
    const wouldHave = refusedIds.filter((u) => answeredWithout.has(u)).length;
    steps.push({
      kind: "cost",
      key: true,
      pointers: {},
      note: `The cost: ${plural(fixRun.refused, "user")} out of ${fixRun.users} get an error because the budget refused their retry; ${wouldHave} of the ${plural(fixRun.failedUsers.length, "user")} who failed would have been answered by retrying without a budget. Their errors come sooner, ${seconds(fixRun.failAfterMs)} after their first request on average against ${seconds(baseline.failAfterMs)} for retrying at once. Overall ${fixRun.answered} of ${fixRun.users} users are answered, against ${baseline.answered} of ${baseline.users} retrying at once.`,
      sim: {
        ...last,
        rows: last.rows.map((r) => ({ ...r })),
        tables: [
          {
            id: "cost",
            title: "The cost",
            columns: ["what", "measured"],
            rows: [
              { cells: ["answered", `${fixRun.answered} vs ${baseline.answered}`], mark: "read" },
              { cells: ["refused retry", plural(fixRun.refused, "user")], mark: "duplicate" },
              { cells: ["would have won", `${wouldHave} of ${fixRun.failedUsers.length}`] },
              {
                cells: ["error after", `${seconds(fixRun.failAfterMs)} vs ${seconds(baseline.failAfterMs)}`],
              },
            ],
          },
        ],
        metrics: [
          { id: "answered", label: "users answered", value: `${fixRun.answered}/${fixRun.users}` },
          { id: "refused", label: "refused a retry", value: String(fixRun.refused) },
          { id: "would", label: "would have won", value: String(wouldHave) },
          { id: "fail-after", label: "error after", value: seconds(fixRun.failAfterMs) },
        ],
        violations: [],
        retryCost: {
          users: fixRun.users,
          answered: fixRun.answered,
          refused: fixRun.refused,
          failed: fixRun.failedUsers.length,
          wouldHave,
          failAfterMs: fixRun.failAfterMs,
          baseline: { answered: baseline.answered, users: baseline.users, failAfterMs: baseline.failAfterMs },
        },
      },
    });
    delete steps.at(-1)!.sim!.current;
    delete steps.at(-1)!.sim!.load;
    delete steps.at(-1)!.sim!.retry;
  }

  // The proof: both rules over the range, for each setup.
  const setups = RETRY_SETUPS.map((x) => ({ ...x, ...retryRuns(first, x, range) }));
  const mine = retryRuns(first, { policy: fix.policy, budget: fix.budget }, range);
  const prev = steps.at(-1)!.sim!;
  const runs = setups[0].runs;
  const slows = range.slowdowns.map((ms) => seconds(ms).replace(".0", "")).join(", ");
  steps.push({
    kind: "proof",
    key: true,
    pointers: {},
    note: `Over seeds ${range.seeds[0]}–${range.seeds[1]}, slowdowns of ${slows} (${first.slow.factor}× slower), and ${range.rps.join(", ")} real requests a second, with ${first.workers} workers, a ${seconds(first.timeoutMs)} timeout, and up to ${plural(first.retries, "retry", "retries")}: ${setups.map((x) => `${x.name} broke the recovery rule in ${x.rule1} and the traffic rule in ${x.rule2} of ${x.runs} runs`).join("; ")}. It assumes every client follows the policy and the budget is shared by all of them.`,
    sim: {
      ...prev,
      run: scenarios.length,
      runLabel: "every seed, slowdown, and traffic level",
      nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
      rows: [],
      tables: [],
      metrics: setups.map((x) => ({
        id: x.name.replace(/[^a-z]+/g, "-"),
        label: x.name,
        value: `${x.broken} of ${x.runs}`,
      })),
      violations: [],
      retryProof: {
        runs,
        seeds: range.seeds,
        slowdowns: range.slowdowns,
        rps: range.rps,
        factor: first.slow.factor,
        workers: first.workers,
        timeoutMs: first.timeoutMs,
        retries: first.retries,
        recoveryAfterMs: RECOVERY_AFTER_MS,
        recoveryShare: RECOVERY_SHARE,
        maxAmplification: MAX_AMPLIFICATION,
        setups: setups.map(({ name, policy, budget, rule1, rule2 }) => ({
          name,
          policy,
          budget,
          rule1,
          rule2,
        })),
        fixed: mine.broken,
      },
    },
  });
  const proof = steps.at(-1)!.sim!;
  delete proof.load;
  delete proof.current;
  delete proof.retry;
  delete proof.retryCost;

  return {
    problem: "idempotency/retry-storm",
    row: { values: system.nodes.map((n) => n.label), display: "system" },
    system,
    pointerNames: [],
    steps,
    answer: { fixed: mine.broken, runs },
    answerDisplay: `${mine.broken} of ${runs}`,
  };
}

export const retryStormTrace: TraceDefinition<z.infer<typeof args>> = {
  problem: "idempotency/retry-storm",
  exampleIndex: 0,
  exampleSource: "problem-native",
  args,
  run: retryStorm,
};
