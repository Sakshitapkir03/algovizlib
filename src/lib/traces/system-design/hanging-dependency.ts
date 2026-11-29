import { z } from "zod";

import {
  breakerState,
  dependencyScenarioSchema,
  isolationHolds,
  ISOLATION_SHARE,
  RECOVERY_AFTER_MS,
  RECOVERY_SHARE,
  recoveryHolds,
  simulateDependency,
  type BreakerSnapshot,
  type DependencyEvent,
  type DependencyScenario,
  type DependencyScenarioInput,
  type ServiceSnapshot,
} from "@/lib/sim/dependency";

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
 * "One dependency hangs, everything hangs" as a trace: each scenario is a replay of the same hang of the
 * recommendations service (X) under one setup (a timeout on calls to X or not, a circuit breaker or not). Its steps
 * interleave the hang, the breaker's changes, the followed people's requests (arriving, calling X or failing fast,
 * X answering or timing out, the page answered or given up on), and 1 s windows. The last replay, when it has a
 * timeout, adds a measurement of the timeout's limit and the fallback's cost. The last step checks both rules over the
 * range for each setup.
 */
export const dependencyRangeSchema = z.object({
  seeds: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  hangs: z.array(z.number().int().min(0).max(60_000)).min(1).max(3),
  shares: z.array(z.number().min(0).max(1)).min(1).max(3),
});
export type DependencyRange = z.infer<typeof dependencyRangeSchema>;

const args = z.tuple([z.array(dependencyScenarioSchema).min(1).max(3), dependencyRangeSchema]);

type RowInput = TraceSimRow extends infer R ? (R extends TraceSimRow ? Omit<R, "id"> : never) : never;

/** The timeout the fixed setups use. */
export const FIX_TIMEOUT_MS = 250;

/** The proof's setups: each fix alone, both, and neither. */
export const DEPENDENCY_SETUPS = [
  { name: "no fix", timeoutMs: null, breaker: false },
  { name: "timeout", timeoutMs: FIX_TIMEOUT_MS, breaker: false },
  { name: "breaker", timeoutMs: null, breaker: true },
  { name: "both", timeoutMs: FIX_TIMEOUT_MS, breaker: true },
] as const satisfies readonly { name: string; timeoutMs: number | null; breaker: boolean }[];

export const dependencyTopology = (): TraceSystem => ({
  nodes: [
    { id: "client", label: "Users", kind: "client", x: 0, y: 0 },
    { id: "service", label: "Service", kind: "server", x: 1, y: 0 },
    { id: "recs", label: "Recs (X)", kind: "external", x: 2, y: 0 },
  ],
  edges: [
    { from: "client", to: "service" },
    { from: "service", to: "recs" },
  ],
  lanes: ["client", "service", "recs"],
});

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (share: number) => `${Math.round(share * 100)}%`;
const timeoutWords = (ms: number | null) =>
  ms === null ? "no timeout" : ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;
const STATE_WORDS = { closed: "closed", open: "open", "half-open": "half-open" } as const;

const memo = new Map<string, unknown>();
/** Deterministic and pure, so a repeated range (a learner's scenario, the tests) is computed once. */
function memoized<T>(key: unknown, make: () => T): T {
  const k = JSON.stringify(key);
  if (!memo.has(k)) memo.set(k, make());
  return memo.get(k) as T;
}

const runAt = (
  base: DependencyScenario,
  setup: { timeoutMs: number | null; breaker: boolean },
  at: { seed: number; hangMs: number; share: number },
) =>
  simulateDependency({
    ...base,
    ...setup,
    seed: at.seed,
    share: at.share,
    hang: { ...base.hang, durationMs: at.hangMs },
    follow: [],
    record: false,
  });

/** Both rules over the range for one setup. */
export function dependencyRuns(
  base: DependencyScenario,
  setup: { timeoutMs: number | null; breaker: boolean },
  range: DependencyRange,
) {
  return memoized({ runs: base, setup, range }, () => {
    let runs = 0;
    let rule1 = 0;
    let rule2 = 0;
    let broken = 0;
    for (let seed = range.seeds[0]; seed <= range.seeds[1]; seed++)
      for (const hangMs of range.hangs)
        for (const share of range.shares) {
          runs++;
          const r = runAt(base, setup, { seed, hangMs, share });
          const one = !isolationHolds(r);
          const two = !recoveryHolds(r);
          if (one) rule1++;
          if (two) rule2++;
          if (one || two) broken++;
        }
    return { runs, rule1, rule2, broken };
  });
}

/** Runs over the seeds where product pages fell short (rule 1), for one setup at one hang and share. */
function isolationBroken(
  base: DependencyScenario,
  setup: { timeoutMs: number | null; breaker: boolean },
  seeds: [number, number],
  hangMs: number,
  share: number,
) {
  return memoized({ iso: base, setup, seeds, hangMs, share }, () => {
    let broken = 0;
    for (let seed = seeds[0]; seed <= seeds[1]; seed++)
      if (!isolationHolds(runAt(base, setup, { seed, hangMs, share }))) broken++;
    return broken;
  });
}

export function hangingDependency(input: DependencyScenarioInput[], range: DependencyRange): Trace {
  const scenarios = input.map((s) => dependencyScenarioSchema.parse(s));
  const system = dependencyTopology();
  const steps: TraceStep[] = [];
  const results: ReturnType<typeof simulateDependency>[] = [];

  scenarios.forEach((s, run) => {
    const result = simulateDependency(s);
    results.push(result);
    const hangEnd = s.hang.fromMs + s.hang.durationMs;
    const rows: TraceSimRow[] = [];
    let rowSeq = 0;
    const chart: TraceLoadWindow[] = [];
    const lone = scenarios.length === 1;
    const [first, second, third] = s.follow;
    let closedShown = false;
    const addRow = (row: RowInput) => {
      const id = `r${++rowSeq}`;
      rows.push({ ...row, id } as TraceSimRow);
      return id;
    };
    const workersTable = (svc: ServiceSnapshot): TraceSim["tables"][number] => ({
      id: "workers",
      title: "Workers",
      columns: ["what", "now"],
      rows: [
        {
          cells: ["waiting on X", `${svc.onX} of ${svc.workers}`],
          ...(svc.onX >= svc.workers && { mark: "duplicate" as const }),
        },
        { cells: ["other work", `${svc.busy - svc.onX}`] },
        {
          cells: ["queue", `${svc.queue} waiting`],
          ...(svc.queue > svc.workers && { mark: "waiting" as const }),
        },
      ],
    });
    const breakerTable = (b: BreakerSnapshot, t: number): TraceSim["tables"][number] => ({
      id: "breaker",
      title: "Circuit breaker",
      columns: ["what", "now"],
      rows: [
        { cells: ["state", STATE_WORDS[breakerState(b, t)]], mark: "new" },
        { cells: ["fails in a row", `${b.failures} of ${b.threshold}`] },
        { cells: ["opened at", b.openedAt === null ? "—" : seconds(b.openedAt)] },
        { cells: ["cooldown", seconds(b.cooldownMs)] },
      ],
    });
    const nodes = (svc: ServiceSnapshot): TraceSim["nodes"] => [
      { id: "client", state: "idle", badge: `${s.rps}/s · ${pct(s.share)} need X` },
      {
        id: "service",
        state: svc.onX >= svc.workers ? "waiting" : svc.busy >= svc.workers ? "busy" : "idle",
        badge:
          svc.queue < 100 ? `${svc.onX}/${svc.workers} on X · ${svc.queue} queued` : `${svc.queue} queued`,
      },
      { id: "recs", state: svc.hanging ? "waiting" : "idle", badge: svc.hanging ? "hanging" : "normal" },
    ];
    const metrics = (svc: ServiceSnapshot): TraceSim["metrics"] => [
      { id: "on-x", label: "waiting on X", value: `${svc.onX}/${svc.workers}` },
      { id: "queue", label: "queued", value: String(svc.queue) },
      { id: "timeout", label: "call timeout", value: timeoutWords(s.timeoutMs) },
    ];
    const base = (e: DependencyEvent, current?: string): TraceSim => ({
      run,
      runLabel: s.label,
      t: e.t,
      nodes: nodes(e.service),
      tokens: [],
      rows: rows.map((r) => ({ ...r })),
      ...(current && { current }),
      tables: [workersTable(e.service), ...(s.breaker ? [breakerTable(e.breaker, e.t)] : [])],
      metrics: metrics(e.service),
      violations: [],
    });
    const depInfo = (e: DependencyEvent) => ({
      timeoutMs: s.timeoutMs,
      breaker: { ...e.breaker },
      service: { ...e.service },
    });

    // The chart: windows from a second before the hang, at most 8 of them.
    const chartFrom = Math.max(0, s.hang.fromMs - s.windowMs);
    const shown = result.windows
      .filter((w) => w.fromMs >= chartFrom && w.fromMs + s.windowMs <= hangEnd + s.afterMs)
      .slice(0, 8);
    const keyWindow = shown.find((w) => w.fromMs === s.hang.fromMs + 2 * s.windowMs) ?? shown.at(-1);

    type Item = { t: number; event?: DependencyEvent; window?: number };
    const items: Item[] = [
      ...result.events.map((event) => ({ t: event.t, event })),
      ...shown.map((w) => ({ t: w.fromMs + s.windowMs, window: w.index })),
    ].sort((a, b) => a.t - b.t);

    for (const item of items) {
      if (item.window !== undefined) {
        const w = result.windows[item.window];
        const short = w.plainOk < ISOLATION_SHARE * w.plain;
        chart.push({
          label: (w.fromMs / 1000).toFixed(0),
          group: s.label,
          offered: w.plain + w.needsX,
          served: w.served,
          p95: 0,
          // No p99 chips: these windows are a fault at one traffic level, not a ramp.
          p99: 0,
          errors: w.plain - w.plainOk,
          saturated: short ? ["service"] : [],
          utilization: [{ id: "service", value: w.utilization }],
        });
        const during = w.fromMs + s.windowMs > s.hang.fromMs && w.fromMs < hangEnd;
        steps.push({
          kind: "window",
          key: w === keyWindow,
          pointers: {},
          note: `From ${seconds(w.fromMs)} to ${seconds(w.fromMs + s.windowMs)}${during ? ", while X hangs" : w.fromMs >= hangEnd ? ", after X recovered" : ""}: ${w.plainOk} of ${plural(w.plain, "product page")} answered in time; of ${plural(w.needsX, "request")} needing X, ${w.xReal} got recommendations and ${w.xFallback} the fallback in time; at most ${w.maxOnX} of ${s.workers} workers waiting on X and ${plural(w.maxQueue, "request")} queued.`,
          sim: {
            run,
            runLabel: s.label,
            t: item.t,
            nodes: nodes({
              busy: w.utilization >= 0.95 ? s.workers : 0,
              onX: w.maxOnX,
              queue: w.maxQueue,
              workers: s.workers,
              hanging: during,
            }),
            tokens: [],
            rows: rows.map((r) => ({ ...r })),
            tables: [],
            metrics: [
              { id: "pages", label: "pages answered", value: `${w.plainOk}/${w.plain}` },
              { id: "on-x", label: "waiting on X", value: `${w.maxOnX}/${s.workers}` },
              { id: "queue", label: "queued", value: String(w.maxQueue) },
              { id: "fallback", label: "no recs shown", value: String(w.xFallback) },
            ],
            violations: short ? ["product pages under 90% answered in time"] : [],
            load: { windows: chart.map((c) => ({ ...c })), current: chart.length - 1 },
          },
        });
        continue;
      }
      const e = item.event!;
      switch (e.kind) {
        case "hang": {
          const current = addRow({
            kind: "note",
            lane: "recs",
            text: `⚠ X hangs until ${seconds(e.until)}`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "hang",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} the recommendations service, X, starts hanging: until ${seconds(e.until)} a call to it doesn't answer until it recovers.`,
            sim: base(e, current),
          });
          break;
        }
        case "recover": {
          const current = addRow({
            kind: "note",
            lane: "recs",
            text: "✓ X answers again",
            at: e.t,
            tone: "positive",
          });
          steps.push({
            kind: "recover",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} X recovers; ${e.service.onX} of ${e.service.workers} workers were waiting on it and ${plural(e.service.queue, "request")} queued.`,
            sim: base(e, current),
          });
          break;
        }
        case "breaker": {
          const text =
            e.to === "open"
              ? e.afterTrial
                ? "✕ trial fails, reopens"
                : "✕ breaker opens"
              : e.to === "half-open"
                ? "breaker half-open"
                : "✓ breaker closes";
          const current = addRow({
            kind: "note",
            lane: "service",
            text,
            at: e.t,
            tone: e.to === "open" ? "negative" : e.to === "closed" ? "positive" : "neutral",
          });
          const key = e.to === "closed" && e.t >= hangEnd && !closedShown && (run > 0 || lone);
          if (e.to === "closed" && e.t >= hangEnd) closedShown = true;
          steps.push({
            kind: "breaker",
            key,
            pointers: {},
            note:
              e.to === "open" && e.afterTrial
                ? `The trial call, ${e.request}, times out too: X is still hanging, so the breaker opens again at ${seconds(e.t)} for another ${seconds(e.breaker.cooldownMs)}.`
                : e.to === "open"
                  ? `${plural(e.breaker.threshold, "call")} to X in a row have failed (the last, ${e.request}), so the breaker opens at ${seconds(e.t)}: for the next ${seconds(e.breaker.cooldownMs)}, calls to X fail at once and pages are served without recommendations.`
                  : e.to === "half-open"
                    ? `${seconds(e.breaker.cooldownMs)} after it opened, the breaker is half-open: the next call to X goes through as a trial, and the others still fail fast while it's out.`
                    : `The trial call, ${e.request}, gets its answer from X in time, so the breaker closes at ${seconds(e.t)}: calls to X resume ${seconds(e.t - hangEnd)} after X recovered.`,
            sim: {
              ...base(e, current),
              dependency: {
                ...depInfo(e),
                event: "breaker",
                to: e.to,
                ...(e.request && { request: e.request }),
              },
            },
          });
          break;
        }
        case "arrive": {
          const current = addRow({
            kind: "message",
            from: "client",
            to: "service",
            label: `${e.person}: ${e.needsX ? "page + recs" : "page"}`,
            at: e.t,
            status: "in-flight",
          });
          const key = run === 0 && !e.needsX && second?.name === e.person;
          steps.push({
            kind: "arrive",
            key,
            pointers: {},
            note: `${e.person}'s request (${e.request}) arrives at ${seconds(e.t)}: ${e.needsX ? "a product page with recommendations from X" : "a product page that doesn't need X"}. ${plural(e.ahead, "request")} ${e.ahead === 1 ? "is" : "are"} ahead of it, and ${e.service.onX} of ${e.service.workers} workers are waiting on X.`,
            sim: {
              ...base(e, current),
              dependency: {
                ...depInfo(e),
                event: "arrive",
                request: e.request,
                person: e.person,
                needsX: e.needsX,
                ahead: e.ahead,
              },
            },
          });
          break;
        }
        case "call": {
          const current = e.reaches
            ? addRow({
                kind: "message",
                from: "service",
                to: "recs",
                label: `${e.person} → X`,
                at: e.t,
                status: "in-flight",
              })
            : addRow({
                kind: "note",
                lane: "service",
                text: `${e.person}: fail fast, no recs`,
                at: e.t,
                tone: "neutral",
              });
          const key =
            (run === 0 && first?.name === e.person && first.needsX) ||
            ((run > 0 || lone) && s.breaker && third?.name === e.person);
          steps.push({
            kind: "call",
            key,
            pointers: {},
            note: e.reaches
              ? `A worker calls X for ${e.person}'s recommendations at ${seconds(e.t)}${e.trial ? " as the breaker's trial call" : ""}${e.service.hanging ? ", but X is hanging" : ""}: ${s.timeoutMs === null ? "with no timeout, the worker waits as long as X takes" : `it waits at most ${timeoutWords(s.timeoutMs)}`}.`
              : `${e.person}'s call to X fails at once at ${seconds(e.t)}: the breaker is ${breakerState(e.breaker, e.t)}, so the page is served without recommendations and the worker moves on.`,
            sim: {
              ...base(e, current),
              dependency: {
                ...depInfo(e),
                event: "call",
                request: e.request,
                person: e.person,
                reaches: e.reaches,
                trial: e.trial,
              },
            },
          });
          break;
        }
        case "x-done": {
          const sent = [...rows].reverse().find((r) => r.kind === "message" && r.label === `${e.person} → X`);
          if (sent?.kind === "message") sent.status = e.outcome === "answered" ? "delivered" : "lost";
          const current =
            e.outcome === "answered"
              ? addRow({
                  kind: "message",
                  from: "recs",
                  to: "service",
                  label: `recs (${seconds(e.waitedMs)})`,
                  at: e.t,
                  status: "delivered",
                })
              : addRow({
                  kind: "note",
                  lane: "service",
                  text: `⏱ X timed out (${timeoutWords(s.timeoutMs)})`,
                  at: e.t,
                  tone: "negative",
                });
          steps.push({
            kind: "x-done",
            key: false,
            pointers: {},
            note:
              e.outcome === "answered"
                ? `X answers ${e.person}'s call at ${seconds(e.t)}, after ${seconds(e.waitedMs)}; the worker was held all that time.`
                : `${e.person}'s call to X times out at ${seconds(e.t)} after ${timeoutWords(s.timeoutMs)}, freeing the worker; the page goes out without recommendations.`,
            sim: base(e, current),
          });
          break;
        }
        case "done": {
          const sent = [...rows]
            .reverse()
            .find((r) => r.kind === "message" && r.from === "client" && r.label.startsWith(`${e.person}:`));
          if (sent?.kind === "message") sent.status = e.inTime ? "delivered" : "ignored";
          const current = addRow({
            kind: "message",
            from: "service",
            to: "client",
            label: `${e.person}: page${e.fallback ? ", no recs" : ""}`,
            at: e.t,
            status: e.inTime ? "delivered" : "ignored",
          });
          steps.push({
            kind: "done",
            key: false,
            pointers: {},
            note: e.inTime
              ? `${e.person}'s page is answered after ${seconds(e.latencyMs)}${e.needsX ? (e.fallback ? ", without recommendations" : ", with recommendations") : ""}.`
              : `${e.person}'s page is finished after ${seconds(e.latencyMs)}, long after they gave up: the work is wasted.`,
            sim: base(e, current),
          });
          break;
        }
        case "give-up": {
          const current = addRow({
            kind: "note",
            lane: "client",
            text: `⏱ ${e.person} gives up`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "give-up",
            key: false,
            pointers: {},
            note: `${seconds(s.clientTimeoutMs)} after asking, ${e.person} still has no page and gives up; the request is still in the service.`,
            sim: base(e, current),
          });
          break;
        }
      }
    }
  });

  // The last replay, with a timeout: what the timeout alone can't do, and what the fallback costs.
  const fix = scenarios.at(-1)!;
  const fixRun = results.at(-1)!;
  const first = scenarios[0];
  if (fix.timeoutMs !== null) {
    const last = steps.at(-1)!.sim!;
    const seeds = range.seeds;
    const hangMs = fix.hang.durationMs;
    const heavier = Math.min(1, Math.round((fix.share + 0.1) * 100) / 100);
    const cases = [
      {
        label: `${timeoutWords(fix.timeoutMs)} · ${pct(fix.share)}`,
        setup: { timeoutMs: fix.timeoutMs, breaker: false },
        share: fix.share,
      },
      {
        label: `${timeoutWords(fix.timeoutMs)} · ${pct(heavier)}`,
        setup: { timeoutMs: fix.timeoutMs, breaker: false },
        share: heavier,
      },
      { label: `1 s · ${pct(fix.share)}`, setup: { timeoutMs: 1000, breaker: false }, share: fix.share },
      {
        label: `+breaker · ${pct(heavier)}`,
        setup: { timeoutMs: fix.timeoutMs, breaker: true },
        share: heavier,
        fixed: true,
      },
    ].map((c) => ({ ...c, broken: isolationBroken(fix, c.setup, seeds, hangMs, c.share) }));
    const runs = seeds[1] - seeds[0] + 1;
    const workerMsPerSecond = Math.round(fix.rps * fix.share * fix.timeoutMs);
    steps.push({
      kind: "limit",
      key: true,
      pointers: {},
      note: `A timeout's limit: while X hangs for everyone, every call still holds a worker for the full ${timeoutWords(fix.timeoutMs)}, about ${(workerMsPerSecond / 1000).toFixed(1)} worker-seconds every second at ${fix.rps} requests a second with ${pct(fix.share)} needing X, against ${fix.workers} workers. Over seeds ${seeds[0]}–${seeds[1]} with a ${seconds(hangMs)} hang, the timeout alone lets product pages fall short in ${cases
        .map((c) => `${c.broken} of ${runs} runs at ${c.label}`)
        .slice(0, 3)
        .join(
          ", ",
        )}; with the breaker too, ${cases[3].broken} of ${runs} at ${pct(heavier)}. The cost: in this replay ${plural(fixRun.xFallback, "page")} went out without recommendations, out of ${fixRun.needsX} that needed X.`,
      sim: {
        ...last,
        rows: last.rows.map((r) => ({ ...r })),
        tables: [
          {
            id: "limit",
            title: "Pages fell short",
            columns: ["setup", "runs"],
            rows: cases.map((c) => ({
              cells: [c.label, `${c.broken} of ${runs}`] as [string, string],
              ...(c.fixed ? { mark: "read" as const } : c.broken > 0 ? { mark: "duplicate" as const } : {}),
            })),
          },
        ],
        metrics: [
          { id: "held", label: "worker time / s", value: `${(workerMsPerSecond / 1000).toFixed(1)} s` },
          { id: "workers", label: "workers", value: String(fix.workers) },
          { id: "fallback", label: "no recs shown", value: `${fixRun.xFallback}/${fixRun.needsX}` },
        ],
        violations: [],
        dependencyLimit: {
          timeoutMs: fix.timeoutMs,
          hangMs,
          runs,
          cases: cases.map((c) => ({
            label: c.label,
            timeoutMs: c.setup.timeoutMs,
            breaker: c.setup.breaker,
            share: c.share,
            broken: c.broken,
          })),
          fallback: fixRun.xFallback,
          needsX: fixRun.needsX,
        },
      },
    });
    const limit = steps.at(-1)!.sim!;
    delete limit.current;
    delete limit.load;
    delete limit.dependency;
  }

  // The proof: both rules over the range, for each setup.
  const setups = DEPENDENCY_SETUPS.map((x) => ({ ...x, ...dependencyRuns(first, x, range) }));
  const mine = dependencyRuns(first, { timeoutMs: fix.timeoutMs, breaker: fix.breaker }, range);
  const prev = steps.at(-1)!.sim!;
  const runs = setups[0].runs;
  steps.push({
    kind: "proof",
    key: true,
    pointers: {},
    note: `Over seeds ${range.seeds[0]}–${range.seeds[1]}, hangs of ${range.hangs.map((h) => `${h / 1000} s`).join(", ")}, and ${range.shares.map(pct).join(", ")} of requests needing X, at ${first.rps} requests a second with ${first.workers} workers and clients giving up after ${seconds(first.clientTimeoutMs)}: ${setups.map((x) => `${x.name} broke the isolation rule in ${x.rule1} and the recovery rule in ${x.rule2} of ${x.runs} runs`).join("; ")}. The timeout is ${timeoutWords(FIX_TIMEOUT_MS)}; the breaker opens after ${plural(first.breakerFailures, "failure")} in a row and tries again after ${seconds(first.cooldownMs)}. A breaker can't open without a timeout: a call that hangs never fails.`,
    sim: {
      ...prev,
      run: scenarios.length,
      runLabel: "every seed, hang, and mix",
      nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
      rows: [],
      tables: [],
      metrics: setups.map((x) => ({
        id: x.name.replace(/[^a-z]+/g, "-"),
        label: x.name,
        value: `${x.broken} of ${x.runs}`,
      })),
      violations: [],
      dependencyProof: {
        runs,
        seeds: range.seeds,
        hangs: range.hangs,
        shares: range.shares,
        rps: first.rps,
        workers: first.workers,
        timeoutMs: FIX_TIMEOUT_MS,
        breakerFailures: first.breakerFailures,
        cooldownMs: first.cooldownMs,
        isolationShare: ISOLATION_SHARE,
        recoveryAfterMs: RECOVERY_AFTER_MS,
        recoveryShare: RECOVERY_SHARE,
        setups: setups.map(({ name, timeoutMs, breaker, rule1, rule2 }) => ({
          name,
          timeoutMs,
          breaker,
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
  delete proof.dependency;
  delete proof.dependencyLimit;

  return {
    problem: "timeouts/hanging-dependency",
    row: { values: system.nodes.map((n) => n.label), display: "system" },
    system,
    pointerNames: [],
    steps,
    answer: { fixed: mine.broken, runs },
    answerDisplay: `${mine.broken} of ${runs}`,
  };
}

export const hangingDependencyTrace: TraceDefinition<z.infer<typeof args>> = {
  problem: "timeouts/hanging-dependency",
  exampleIndex: 0,
  exampleSource: "problem-native",
  args,
  run: hangingDependency,
};
