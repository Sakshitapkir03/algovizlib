import { z } from "zod";

import {
  noCrash,
  nothingLostOrLate,
  queueScenarioSchema,
  simulateQueue,
  type FullPolicy,
  type QueueEvent,
  type QueueScenario,
  type QueueScenarioInput,
  type QueueSnapshot,
} from "@/lib/sim/queues";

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
 * "The queue ate all the memory" as a trace: each scenario is a replay of the same surge of uploads under one queue
 * setup (unbounded, or bounded with a full-queue policy). Its steps interleave the surge, the followed uploads
 * (queued, rejected, held, or queued with the oldest dropped; started, finished in time or late, dropped, given up
 * on), the crash, and measured windows. When the last replay is bounded, two measurements follow: what each policy
 * costs at that bound, and how the bound's size decides whether the rules hold. The last step checks both rules over
 * the range for each setup.
 */
export const queueRangeSchema = z.object({
  seeds: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  /** Surge rates (uploads a second), surge lengths (ms), and worker counts. */
  surges: z.array(z.number().int().min(1).max(400)).min(1).max(3),
  lengths: z.array(z.number().int().min(0).max(120_000)).min(1).max(3),
  consumers: z.array(z.number().int().min(1).max(32)).min(1).max(3),
});
export type QueueRange = z.infer<typeof queueRangeSchema>;

const args = z.tuple([z.array(queueScenarioSchema).min(1).max(3), queueRangeSchema]);

type RowInput = TraceSimRow extends infer R ? (R extends TraceSimRow ? Omit<R, "id"> : never) : never;

/** The bound the proof's bounded setups use. */
export const FIX_BOUND = 100;

/** The proof's setups: no bound, and the bound with each full-queue policy. */
export const QUEUE_SETUPS = [
  { name: "no bound", bound: null, policy: "reject" },
  { name: "reject", bound: FIX_BOUND, policy: "reject" },
  { name: "block", bound: FIX_BOUND, policy: "block" },
  { name: "drop oldest", bound: FIX_BOUND, policy: "drop-oldest" },
] as const satisfies readonly { name: string; bound: number | null; policy: FullPolicy }[];

export const POLICY_WORDS: Record<FullPolicy, string> = {
  reject: "reject",
  block: "block",
  "drop-oldest": "drop oldest",
};

export const queueTopology = (): TraceSystem => ({
  nodes: [
    { id: "producer", label: "Uploads", kind: "client", x: 0, y: 0 },
    { id: "queue", label: "Queue", kind: "store", x: 1, y: 0 },
    { id: "workers", label: "Workers", kind: "server", x: 2, y: 0 },
  ],
  edges: [
    { from: "producer", to: "queue" },
    { from: "queue", to: "workers" },
  ],
  lanes: ["producer", "queue", "workers"],
});

const seconds = (ms: number) => `${ms % 1000 === 0 ? ms / 1000 : (ms / 1000).toFixed(1)} s`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Jobs a second the workers finish (each takes `serviceMs` on average). */
export const throughputOf = (s: Pick<QueueScenario, "consumers" | "serviceMs">) =>
  Math.round(((s.consumers * 1000) / s.serviceMs) * 10) / 10;

const memo = new Map<string, unknown>();
/** Deterministic and pure, so a repeated range (a learner's scenario, the tests) is computed once. */
function memoized<T>(key: unknown, make: () => T): T {
  const k = JSON.stringify(key);
  if (!memo.has(k)) memo.set(k, make());
  return memo.get(k) as T;
}

type Setup = { bound: number | null; policy: FullPolicy };
const runAt = (
  base: QueueScenario,
  setup: Setup,
  at: { seed: number; rps?: number; lengthMs?: number; consumers?: number },
) =>
  simulateQueue({
    ...base,
    ...setup,
    seed: at.seed,
    consumers: at.consumers ?? base.consumers,
    surge: { ...base.surge, rps: at.rps ?? base.surge.rps, durationMs: at.lengthMs ?? base.surge.durationMs },
    follow: [],
    record: false,
  });

/** Both rules over the range for one setup. */
export function queueRuns(base: QueueScenario, setup: Setup, range: QueueRange) {
  return memoized({ runs: base, setup, range }, () => {
    let runs = 0;
    let rule1 = 0;
    let rule2 = 0;
    let broken = 0;
    for (let seed = range.seeds[0]; seed <= range.seeds[1]; seed++)
      for (const rps of range.surges)
        for (const lengthMs of range.lengths)
          for (const consumers of range.consumers) {
            runs++;
            const r = runAt(base, setup, { seed, rps, lengthMs, consumers });
            const one = !noCrash(r);
            const two = !nothingLostOrLate(r);
            if (one) rule1++;
            if (two) rule2++;
            if (one || two) broken++;
          }
    return { runs, rule1, rule2, broken };
  });
}

/** Runs over the seeds that broke a rule (and crashed) at one bound, at the scenario's own surge and workers. */
function boundBroken(base: QueueScenario, setup: Setup, seeds: [number, number]) {
  return memoized({ size: base, setup, seeds }, () => {
    let broken = 0;
    let crashed = 0;
    for (let seed = seeds[0]; seed <= seeds[1]; seed++) {
      const r = runAt(base, setup, { seed });
      if (!noCrash(r)) crashed++;
      if (!noCrash(r) || !nothingLostOrLate(r)) broken++;
    }
    return { broken, crashed };
  });
}

/** One run per setup at the scenario's own seed and surge: what each costs. */
const costAt = (base: QueueScenario, setup: Setup) =>
  memoized({ cost: base, setup }, () => runAt(base, setup, { seed: base.seed }));

export function runawayQueue(input: QueueScenarioInput[], range: QueueRange): Trace {
  const scenarios = input.map((s) => queueScenarioSchema.parse(s));
  const system = queueTopology();
  const steps: TraceStep[] = [];

  scenarios.forEach((s, run) => {
    const result = simulateQueue(s);
    const surgeEnd = s.surge.fromMs + s.surge.durationMs;
    const throughput = throughputOf(s);
    const rows: TraceSimRow[] = [];
    let rowSeq = 0;
    const chart: TraceLoadWindow[] = [];
    const lone = scenarios.length === 1;
    const [first] = s.follow;
    const addRow = (row: RowInput) => {
      const id = `r${++rowSeq}`;
      rows.push({ ...row, id } as TraceSimRow);
      return id;
    };
    const rateAt = (t: number) => (t >= s.surge.fromMs && t < surgeEnd ? s.surge.rps : s.baseRps);
    const limitWords = s.bound === null ? "no limit" : `max ${s.bound}`;
    const queueTable = (
      st: QueueSnapshot,
      arriving?: { job: string; person: string },
    ): TraceSim["tables"][number] => ({
      id: "queue",
      title: `Queue · ${limitWords}`,
      columns: ["what", "now"],
      rows: [
        {
          cells: ["queued", `${st.queued} jobs`],
          ...(s.bound !== null && st.queued >= s.bound && { mark: "waiting" as const }),
        },
        {
          cells: ["memory", `${st.memoryMb} of ${s.memoryLimitMb} MB`],
          ...(st.memoryMb > s.memoryLimitMb && { mark: "duplicate" as const }),
        },
        { cells: ["workers", `${st.consumers} · ${throughput} jobs/s`] },
        { cells: ["oldest", st.oldest ? `${st.oldest} · ${seconds(st.oldestAgeMs!)}` : "—"] },
        ...(arriving
          ? [
              {
                cells: ["arriving", `${arriving.job} (${arriving.person})`] as [string, string],
                mark: "new" as const,
              },
            ]
          : []),
      ],
    });
    const nodes = (st: QueueSnapshot, t: number): TraceSim["nodes"] => [
      {
        id: "producer",
        state: st.blocked > 0 ? "waiting" : "idle",
        badge: st.blocked > 0 ? `${st.blocked} held` : `${rateAt(t)} uploads/s`,
      },
      {
        id: "queue",
        state:
          st.memoryMb > s.memoryLimitMb
            ? "waiting"
            : s.bound !== null && st.queued >= s.bound
              ? "busy"
              : "idle",
        badge: `${st.queued} jobs · ${st.memoryMb} MB`,
      },
      {
        id: "workers",
        state: st.working >= st.consumers ? "busy" : "idle",
        badge: `${st.working}/${st.consumers} busy`,
      },
    ];
    const metrics = (st: QueueSnapshot): TraceSim["metrics"] => [
      { id: "queued", label: "queued", value: String(st.queued) },
      { id: "memory", label: "memory", value: `${st.memoryMb}/${s.memoryLimitMb} MB` },
      { id: "throughput", label: "workers finish", value: `${throughput} jobs/s` },
      { id: "wait", label: "wait estimate", value: `${Math.round(st.queued / throughput)} s` },
      { id: "deadline", label: "deadline", value: seconds(s.deadlineMs) },
    ];
    const base = (e: QueueEvent, current?: string, arriving?: { job: string; person: string }): TraceSim => ({
      run,
      runLabel: s.label,
      t: e.t,
      nodes: nodes(e.state, e.t),
      tokens: [],
      rows: rows.map((r) => ({ ...r })),
      ...(current && { current }),
      tables: [queueTable(e.state, arriving)],
      metrics: metrics(e.state),
      violations: [],
    });

    // The chart: whole windows; with a crash the 8 ending at it, else the first 8 from a window before the surge.
    const whole = result.windows.filter(
      (w) => w.fromMs + s.windowMs <= (result.crashAt ?? Infinity) && !w.crashed,
    );
    const shown =
      result.crashAt !== undefined
        ? whole.slice(-8)
        : whole.filter((w) => w.fromMs >= Math.max(0, s.surge.fromMs - s.windowMs)).slice(0, 8);
    const keyWindow =
      result.crashAt !== undefined
        ? shown.at(-1)
        : shown.reduce<(typeof shown)[number] | undefined>(
            (a, w) => (!a || w.maxQueue > a.maxQueue ? w : a),
            undefined,
          );

    type Item = { t: number; event?: QueueEvent; window?: number };
    const items: Item[] = [
      ...result.events.map((event) => ({ t: event.t, event })),
      ...shown.map((w) => ({ t: w.fromMs + s.windowMs, window: w.index })),
    ].sort((a, b) => a.t - b.t);

    for (const item of items) {
      if (item.window !== undefined) {
        const w = result.windows[item.window];
        const secs = s.windowMs / 1000;
        const turnedAway = w.rejected + w.dropped + w.abandoned;
        chart.push({
          label: (w.fromMs / 1000).toFixed(0),
          group: s.label,
          offered: Math.round(w.uploads / secs),
          served: Math.round(w.inTime / secs),
          p95: 0,
          // No p99 chips: these windows are one surge, not a traffic ramp.
          p99: 0,
          errors: w.late + w.lost + turnedAway,
          saturated: w.utilization >= 0.95 ? ["workers"] : [],
          utilization: [{ id: "workers", value: w.utilization }],
        });
        const surging = w.fromMs + s.windowMs > s.surge.fromMs && w.fromMs < surgeEnd;
        const waitEstimate = Math.round(w.maxQueue / throughput);
        steps.push({
          kind: "window",
          key: (run === 0 || lone) && w === keyWindow,
          pointers: {},
          note: `From ${seconds(w.fromMs)} to ${seconds(w.fromMs + s.windowMs)}${surging ? ", during the surge" : ""}: ${plural(w.uploads, "upload")} (${Math.round(w.uploads / secs)} a second) against workers that finish about ${throughput} a second; ${w.inTime} thumbnails ready in time and ${w.late} late${turnedAway ? `, ${turnedAway} turned away (${[w.rejected && `${w.rejected} rejected`, w.dropped && `${w.dropped} dropped`, w.abandoned && `${w.abandoned} uploads given up`].filter(Boolean).join(", ")})` : ""}. The queue reached ${plural(w.maxQueue, "job")} and ${w.maxMemoryMb} of ${s.memoryLimitMb} MB; by Little's law a job joining it waits about ${w.maxQueue} ÷ ${throughput} ≈ ${waitEstimate} s, against a ${seconds(s.deadlineMs)} deadline.`,
          sim: {
            run,
            runLabel: s.label,
            t: item.t,
            nodes: nodes(
              {
                queued: w.maxQueue,
                working: w.utilization >= 0.95 ? s.consumers : 0,
                blocked: 0,
                consumers: s.consumers,
                memoryMb: w.maxMemoryMb,
              },
              w.fromMs,
            ),
            tokens: [],
            rows: rows.map((r) => ({ ...r })),
            tables: [],
            metrics: [
              { id: "queued", label: "most queued", value: String(w.maxQueue) },
              { id: "memory", label: "memory", value: `${w.maxMemoryMb}/${s.memoryLimitMb} MB` },
              { id: "wait", label: "wait estimate", value: `${waitEstimate} s` },
              { id: "late", label: "late", value: String(w.late) },
            ],
            violations: w.late > 0 ? ["thumbnails finished after the deadline"] : [],
            load: { windows: chart.map((c) => ({ ...c })), current: chart.length - 1 },
          },
        });
        continue;
      }
      const e = item.event!;
      switch (e.kind) {
        case "surge": {
          const current = addRow({
            kind: "note",
            lane: "producer",
            text: `⚠ surge: ${e.rps} uploads/s`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "surge",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} a surge begins: ${e.rps} uploads a second until ${seconds(e.until)}, against workers that finish about ${throughput} a second.`,
            sim: base(e, current),
          });
          break;
        }
        case "calm": {
          const current = addRow({
            kind: "note",
            lane: "producer",
            text: `surge over: ${s.baseRps}/s`,
            at: e.t,
            tone: "neutral",
          });
          steps.push({
            kind: "calm",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} the surge ends and uploads drop back to ${s.baseRps} a second; ${plural(e.state.queued, "job")} are queued.`,
            sim: base(e, current),
          });
          break;
        }
        case "upload": {
          const arriving = { job: e.job, person: e.person };
          const current =
            e.decision === "rejected"
              ? addRow({
                  kind: "note",
                  lane: "producer",
                  text: `✕ ${e.person}: rejected, full`,
                  at: e.t,
                  tone: "negative",
                })
              : e.decision === "blocked"
                ? addRow({
                    kind: "note",
                    lane: "producer",
                    text: `⏸ ${e.person}: waits for room`,
                    at: e.t,
                    tone: "neutral",
                  })
                : addRow({
                    kind: "message",
                    from: "producer",
                    to: "queue",
                    label: `${e.person}: ${e.job}`,
                    at: e.t,
                    status: "in-flight",
                  });
          if (e.decision === "dropped-oldest")
            addRow({
              kind: "note",
              lane: "queue",
              text: `✕ ${e.dropped} dropped (oldest)`,
              at: e.t,
              tone: "negative",
            });
          const key =
            ((run === 0 || lone) && first?.name === e.person) ||
            (lone && s.follow.some((f) => !f.whenFull && f.name === e.person)) ||
            (s.bound !== null &&
              e.decision !== "queued" &&
              s.follow.some((f) => f.whenFull && f.name === e.person));
          const estimate = Math.round(e.ahead / throughput);
          steps.push({
            kind: "upload",
            key,
            pointers: {},
            note:
              e.decision === "queued"
                ? `${e.person}'s photo arrives at ${seconds(e.t)} and its job, ${e.job}, joins ${plural(e.ahead, "queued job")}${s.bound === null ? " in a queue with no limit" : ""}. The workers finish about ${throughput} a second, so by Little's law it waits about ${e.ahead} ÷ ${throughput} ≈ ${estimate} s to start, against a ${seconds(s.deadlineMs)} deadline.`
                : e.decision === "rejected"
                  ? `${e.person}'s photo arrives at ${seconds(e.t)} and the queue is full (${e.ahead} of ${s.bound}): with reject, the upload service gets an error at once, so it can tell ${e.person} to try again later. Nothing is queued, and no memory is used.`
                  : e.decision === "blocked"
                    ? `${e.person}'s photo arrives at ${seconds(e.t)} and the queue is full (${e.ahead} of ${s.bound}): with block, the upload service holds the upload until there's room, and ${e.person} waits, for up to ${seconds(s.uploadTimeoutMs)}.`
                    : `${e.person}'s photo arrives at ${seconds(e.t)} and the queue is full (${e.ahead} of ${s.bound}): with drop-oldest, the oldest queued job, ${e.dropped}, is removed and its uploader told, and ${e.job} joins the back of the queue.`,
            sim: {
              ...base(e, current, arriving),
              queueJob: {
                event: "upload",
                job: e.job,
                person: e.person,
                ahead: e.ahead,
                decision: e.decision,
                ...(e.dropped && { dropped: e.dropped }),
                ...(e.state.oldest && { oldest: e.state.oldest }),
                bound: s.bound,
                policy: s.policy,
                consumers: s.consumers,
                serviceMs: s.serviceMs,
                deadlineMs: s.deadlineMs,
                ...(e.waitedMs !== undefined && { waitedMs: e.waitedMs }),
                ...(e.outcome && { outcome: e.outcome }),
              },
            },
          });
          break;
        }
        case "admit": {
          const current = addRow({
            kind: "message",
            from: "producer",
            to: "queue",
            label: `${e.person}: ${e.job}`,
            at: e.t,
            status: "in-flight",
          });
          steps.push({
            kind: "admit",
            key: false,
            pointers: {},
            note: `Room frees up at ${seconds(e.t)}: the upload service hands ${e.person}'s job, ${e.job}, to the queue after holding it ${seconds(e.heldMs)}.`,
            sim: base(e, current),
          });
          break;
        }
        case "start": {
          const sent = [...rows]
            .reverse()
            .find((r) => r.kind === "message" && r.label === `${e.person}: ${e.job}`);
          if (sent?.kind === "message") sent.status = "delivered";
          const current = addRow({
            kind: "message",
            from: "queue",
            to: "workers",
            label: `${e.job} starts`,
            at: e.t,
            status: "delivered",
          });
          steps.push({
            kind: "start",
            key: false,
            pointers: {},
            note: `A worker takes ${e.person}'s job, ${e.job}, at ${seconds(e.t)}, ${seconds(e.waitedMs)} after the upload${e.waitedMs > s.deadlineMs ? `: already past the ${seconds(s.deadlineMs)} deadline` : ""}.`,
            sim: base(e, current),
          });
          break;
        }
        case "done": {
          const current = addRow({
            kind: "note",
            lane: "workers",
            text: e.inTime
              ? `✓ ${e.job} ready (${seconds(e.totalMs)})`
              : `⏱ ${e.job} late (${seconds(e.totalMs)})`,
            at: e.t,
            tone: e.inTime ? "positive" : "negative",
          });
          steps.push({
            kind: "done",
            key: false,
            pointers: {},
            note: e.inTime
              ? `${e.person}'s thumbnail is ready at ${seconds(e.t)}, ${seconds(e.totalMs)} after the upload: in time.`
              : `${e.person}'s thumbnail is ready at ${seconds(e.t)}, ${seconds(e.totalMs)} after the upload: the upload page showed a placeholder ${seconds(e.totalMs - s.deadlineMs)} ago, so the work is wasted.`,
            sim: base(e, current),
          });
          break;
        }
        case "dropped": {
          const sent = [...rows]
            .reverse()
            .find((r) => r.kind === "message" && r.label === `${e.person}: ${e.job}`);
          if (sent?.kind === "message") sent.status = "lost";
          const current = addRow({
            kind: "note",
            lane: "queue",
            text: `✕ ${e.person}: dropped, told`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "dropped",
            key: false,
            pointers: {},
            note: `${e.person}'s job, ${e.job}, is the oldest in the queue when ${e.by} arrives at ${seconds(e.t)}: after waiting ${seconds(e.waitedMs)}, it's dropped and ${e.person} is told the thumbnail won't come.`,
            sim: base(e, current),
          });
          break;
        }
        case "abandon": {
          const current = addRow({
            kind: "note",
            lane: "producer",
            text: `⏱ ${e.person} gives up`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "abandon",
            key: false,
            pointers: {},
            note: `${seconds(s.uploadTimeoutMs)} after uploading, ${e.person}'s upload is still held by the upload service, so ${e.person} gets an error: the slowdown has moved upstream.`,
            sim: base(e, current),
          });
          break;
        }
        case "crash": {
          for (const r of rows)
            if (
              r.kind === "message" &&
              r.status === "in-flight" &&
              e.followedLost.some((p) => r.label.startsWith(`${p}:`))
            )
              r.status = "lost";
          const current = addRow({
            kind: "note",
            lane: "queue",
            text: `✕ out of memory: ${e.lost} lost`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "crash",
            key: true,
            pointers: {},
            note: `At ${seconds(e.t)} the process needs ${e.state.memoryMb} MB, past its ${s.memoryLimitMb} MB limit, and crashes: the ${plural(e.lost, "job")} it held, queued or in progress, are lost${e.followedLost.length ? `, ${e.followedLost.join(" and ")}'s among them` : ""}. The queue lived only in memory, so nothing records them, and no uploader is told.`,
            sim: {
              ...base(e, current),
              violations: [`out of memory: ${e.lost} jobs lost`],
            },
          });
          break;
        }
      }
    }
  });

  const firstScenario = scenarios[0];
  const fix = scenarios.at(-1)!;
  const bounded = scenarios.filter((s, i) => s.bound !== null && (i > 0 || scenarios.length === 1));
  if (fix.bound !== null) {
    // What each policy costs at the last replay's bound, on the first replay's surge and seed.
    const at = { ...firstScenario, label: firstScenario.label };
    const setups: (Setup & { name: string })[] = [
      { name: "no bound", bound: null, policy: "reject" },
      { name: "reject", bound: fix.bound, policy: "reject" },
      { name: "drop oldest", bound: fix.bound, policy: "drop-oldest" },
      { name: "block", bound: fix.bound, policy: "block" },
    ];
    const costs = setups.map((x) => ({ ...x, r: costAt(at, x) }));
    const cost = (c: (typeof costs)[number]) =>
      c.r.crashAt !== undefined
        ? `${c.r.lost} lost, crash`
        : c.policy === "reject"
          ? `${c.r.rejected} rejected`
          : c.policy === "drop-oldest"
            ? `${c.r.dropped} dropped`
            : `${c.r.late} late`;
    const [none, reject, drop, block] = costs;
    const last = steps.at(-1)!.sim!;
    steps.push({
      kind: "policies",
      key: true,
      pointers: {},
      note: `Each policy at a bound of ${fix.bound}, on the same surge: with no bound the process crashes and loses ${none.r.lost} jobs no one is told about${none.r.crashAt === undefined ? " (here it doesn't crash: " + `${none.r.late} late)` : ""}. Reject turns away the newest uploads as they arrive, ${reject.r.rejected} of them, each told at once, and every accepted job is ready in time (${reject.r.late} late). Drop-oldest removes jobs that had already waited longest, ${drop.r.dropped} of them, each uploader told, and keeps the fresh ones in time (${drop.r.late} late). Block holds uploads at the upload service: ${block.r.abandoned} uploaders gave up after ${seconds(fix.uploadTimeoutMs)}, and ${block.r.late} jobs finished late, because the deadline counts from the upload and the wait moved upstream.`,
      sim: {
        ...last,
        rows: last.rows.map((r) => ({ ...r })),
        nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
        tables: [
          {
            id: "policies",
            title: `At max ${fix.bound}`,
            columns: ["policy", "cost"],
            rows: costs.map((c) => ({
              cells: [c.name, cost(c)] as [string, string],
              ...(c.r.crashAt !== undefined || c.r.late > 0
                ? { mark: "duplicate" as const }
                : { mark: "read" as const }),
            })),
          },
        ],
        metrics: [
          { id: "lost", label: "no bound: lost", value: String(none.r.lost) },
          { id: "gave-up", label: "block: gave up", value: String(block.r.abandoned) },
          { id: "late", label: "block: late", value: String(block.r.late) },
        ],
        violations: [],
        queuePolicies: {
          bound: fix.bound,
          costs: costs.map((c) => ({
            name: c.name,
            bound: c.bound,
            policy: c.policy,
            crashed: c.r.crashAt !== undefined,
            lost: c.r.lost,
            late: c.r.late,
            rejected: c.r.rejected,
            dropped: c.r.dropped,
            abandoned: c.r.abandoned,
            inTime: c.r.inTime,
          })),
        },
      },
    });
    const pol = steps.at(-1)!.sim!;
    delete pol.current;
    delete pol.load;
    delete pol.queueJob;

    // The bound's size: it has to fit both the deadline (Little's law) and memory.
    const sizing = bounded[0] ?? fix;
    const throughput = throughputOf(firstScenario);
    const deadlineCap = Math.floor((throughput * firstScenario.deadlineMs) / 1000);
    const memoryCap =
      Math.floor((firstScenario.memoryLimitMb - firstScenario.baseMb) / firstScenario.jobMb) -
      firstScenario.consumers;
    const sizes = [...new Set([fix.bound, deadlineCap, memoryCap + 50])].sort((a, b) => a - b);
    const runs = range.seeds[1] - range.seeds[0] + 1;
    const cases = sizes.map((bound) => ({
      bound,
      memoryMb: firstScenario.baseMb + firstScenario.jobMb * (bound + firstScenario.consumers),
      ...boundBroken(firstScenario, { bound, policy: sizing.policy }, range.seeds),
    }));
    steps.push({
      kind: "sizing",
      key: true,
      pointers: {},
      note: `The bound's size has to fit two limits. The deadline: at ${throughput} jobs a second, a queue of ${deadlineCap} already means a ${seconds(firstScenario.deadlineMs)} wait (Little's law). Memory: ${firstScenario.memoryLimitMb} MB at ${firstScenario.jobMb} MB a job holds about ${memoryCap} jobs. Over seeds ${range.seeds[0]}–${range.seeds[1]} with ${POLICY_WORDS[sizing.policy]}, ${cases
        .map(
          (c) =>
            `a bound of ${c.bound} broke a rule in ${c.broken} of ${runs} runs${c.crashed ? ` (${c.crashed} crashed)` : c.broken ? " (jobs late)" : ""}`,
        )
        .join(", ")}.`,
      sim: {
        ...pol,
        rows: pol.rows.map((r) => ({ ...r })),
        tables: [
          {
            id: "sizing",
            title: "Bound size",
            columns: ["bound", "broken"],
            rows: cases.map((c) => ({
              cells: [
                `${c.bound} · ${c.memoryMb} MB`,
                `${c.broken} of ${runs}${c.crashed ? " crash" : c.broken ? " late" : ""}`,
              ] as [string, string],
              ...(c.broken > 0 ? { mark: "duplicate" as const } : { mark: "read" as const }),
            })),
          },
        ],
        metrics: [
          { id: "deadline-cap", label: "deadline allows", value: `${deadlineCap} jobs` },
          { id: "memory-cap", label: "memory allows", value: `${memoryCap} jobs` },
        ],
        violations: [],
        queueSizing: {
          policy: sizing.policy,
          runs,
          throughput,
          deadlineCap,
          memoryCap,
          cases,
        },
      },
    });
    delete steps.at(-1)!.sim!.queuePolicies;
  }

  // The proof: both rules over the range, for each setup.
  const setups = QUEUE_SETUPS.map((x) => ({ ...x, ...queueRuns(firstScenario, x, range) }));
  const mine = (bounded.length ? bounded : [fix]).map((x) =>
    queueRuns(firstScenario, { bound: x.bound, policy: x.policy }, range),
  );
  const fixed = Math.max(...mine.map((m) => m.broken));
  const prev = steps.at(-1)!.sim!;
  const runs = setups[0].runs;
  steps.push({
    kind: "proof",
    key: true,
    pointers: {},
    note: `Over seeds ${range.seeds[0]}–${range.seeds[1]}, surges of ${range.surges.join(", ")} uploads a second lasting ${range.lengths.map((l) => `${l / 1000} s`).join(", ")}, and ${range.consumers.join(", ")} workers, with ${firstScenario.baseRps} uploads a second otherwise: ${setups.map((x) => `${x.name} crashed in ${x.rule1} and lost or finished jobs late in ${x.rule2} of ${x.runs} runs`).join("; ")}. Bounded setups hold at most ${FIX_BOUND} jobs; each job takes about ${seconds(firstScenario.serviceMs)} and ${firstScenario.jobMb} MB, the process ${firstScenario.memoryLimitMb} MB in all, and a thumbnail is useful for ${seconds(firstScenario.deadlineMs)} after its upload.`,
    sim: {
      ...prev,
      run: scenarios.length,
      runLabel: "every seed, surge, and worker count",
      nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
      rows: [],
      tables: [],
      metrics: setups.map((x) => ({
        id: x.name.replace(/[^a-z]+/g, "-"),
        label: x.name,
        value: `${x.broken} of ${x.runs}`,
      })),
      violations: [],
      queueProof: {
        runs,
        seeds: range.seeds,
        surges: range.surges,
        lengths: range.lengths,
        consumers: range.consumers,
        baseRps: firstScenario.baseRps,
        bound: FIX_BOUND,
        serviceMs: firstScenario.serviceMs,
        deadlineMs: firstScenario.deadlineMs,
        jobMb: firstScenario.jobMb,
        memoryLimitMb: firstScenario.memoryLimitMb,
        setups: setups.map(({ name, bound, policy, rule1, rule2 }) => ({
          name,
          bound,
          policy,
          rule1,
          rule2,
        })),
        fixed,
      },
    },
  });
  const proof = steps.at(-1)!.sim!;
  delete proof.load;
  delete proof.current;
  delete proof.queueJob;
  delete proof.queuePolicies;
  delete proof.queueSizing;

  return {
    problem: "queues/runaway-queue",
    row: { values: system.nodes.map((n) => n.label), display: "system" },
    system,
    pointerNames: [],
    steps,
    answer: { fixed, runs },
    answerDisplay: `${fixed} of ${runs}`,
  };
}

export const runawayQueueTrace: TraceDefinition<z.infer<typeof args>> = {
  problem: "queues/runaway-queue",
  exampleIndex: 0,
  exampleSource: "problem-native",
  args,
  run: runawayQueue,
};
