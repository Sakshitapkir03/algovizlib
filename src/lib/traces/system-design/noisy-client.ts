import { z } from "zod";

import {
  clientName,
  FAIR_SHARE,
  fairToOthers,
  rateLimitScenarioSchema,
  simulateRateLimit,
  withinLimit,
  worstAdmittedShare,
  type Limit,
  type LimitEvent,
  type LimitSnapshot,
  type RateLimitScenario,
  type RateLimitScenarioInput,
} from "@/lib/sim/rate-limit";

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
 * "One client starves the rest" as a trace: each scenario is a replay of the same traffic (many clients, one of them
 * flooding) under one setup (no limits, or a per-client token bucket). Its steps interleave the flood, the followed
 * requests (a token taken or a 429, the queue ahead of it, its start and whether it was answered in time), and
 * measured windows. When the last replay has limits, two measurements follow: what a legitimate batch costs at
 * several burst allowances, and how the limits' total against capacity decides whether the rules hold. The last step
 * checks both rules over the range for each setup.
 */
export const limitRangeSchema = z.object({
  seeds: z.tuple([z.number().int().min(0), z.number().int().min(0)]),
  /** Flood sizes (times a client's normal rate) and client counts; total normal traffic stays the first replay's. */
  factors: z.array(z.number().int().min(1).max(100)).min(1).max(3),
  clients: z.array(z.number().int().min(2).max(20)).min(1).max(3),
});
export type LimitRange = z.infer<typeof limitRangeSchema>;

const args = z.tuple([z.array(rateLimitScenarioSchema).min(1).max(3), limitRangeSchema]);

type RowInput = TraceSimRow extends infer R ? (R extends TraceSimRow ? Omit<R, "id"> : never) : never;

/** The proof's limits sum to this share of capacity (twice each client's normal rate in the lesson). */
export const PROOF_SHARE = 0.8;
/** The limits' totals the sizing step compares, as shares of capacity. */
export const SIZING_SHARES = [0.4, 0.8, 1.5];

/** Requests a second the API finishes (each takes `serviceMs` on average). */
export const capacityOf = (s: Pick<RateLimitScenario, "workers" | "serviceMs">) =>
  Math.round((s.workers * 1000) / s.serviceMs);
/** A per-client limit whose total over `clients` is `share` of capacity, with a burst of `burstSeconds` of it. */
export const limitFor = (
  capacity: number,
  share: number,
  clients: number,
  burstSeconds: number | "one",
): Limit => {
  const rps = Math.max(1, Math.round((share * capacity) / clients));
  return { rps, burst: burstSeconds === "one" ? 1 : Math.max(1, Math.round(burstSeconds * rps)) };
};

export const limitTopology = (clients: number): TraceSystem => ({
  nodes: [
    { id: "clients", label: `C1–C${clients}`, kind: "client", x: 0, y: 0 },
    { id: "limiter", label: "Limiter", kind: "server", x: 1, y: 0 },
    { id: "api", label: "API", kind: "server", x: 2, y: 0 },
  ],
  edges: [
    { from: "clients", to: "limiter" },
    { from: "limiter", to: "api" },
  ],
  lanes: ["clients", "limiter", "api"],
});

const seconds = (ms: number) => `${ms % 1000 === 0 ? ms / 1000 : (ms / 1000).toFixed(1)} s`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const pct = (x: number) => `${Math.round(x * 100)}%`;
/** Tokens as shown: thousandths floored to hundredths, so "1.00" or more means a whole token. */
export const tokensShown = (milli: number) => (Math.floor(milli / 10) / 100).toFixed(2);

const memo = new Map<string, unknown>();
/** Deterministic and pure, so a repeated range (a learner's scenario, the tests) is computed once. */
function memoized<T>(key: unknown, make: () => T): T {
  const k = JSON.stringify(key);
  if (!memo.has(k)) memo.set(k, make());
  return memo.get(k) as T;
}

type Setup = { limit: Limit | null };
const runAt = (
  base: RateLimitScenario,
  limit: Limit | null,
  at: { seed: number; factor?: number; clients?: number; allAtLimit?: boolean },
) => {
  const clients = at.clients ?? base.clients;
  return simulateRateLimit({
    ...base,
    seed: at.seed,
    clients,
    clientRps: (base.clientRps * base.clients) / clients,
    flood: { ...base.flood, factor: at.factor ?? base.flood.factor },
    limit,
    allAtLimit: at.allAtLimit ?? false,
    batch: undefined,
    follow: [],
    record: false,
  });
};

/** A limit given for `from` clients, rescaled to `to` clients so its total against capacity stays the same. */
function rescale(limit: Limit, from: number, to: number): Limit {
  if (from === to) return limit;
  const rps = Math.max(1, Math.round((limit.rps * from) / to));
  return { rps, burst: limit.burst === 1 ? 1 : Math.max(1, Math.round((limit.burst / limit.rps) * rps)) };
}

/** Both rules over the range for one setup (rule 2 against the proof's limit at each client count). */
export function limitRuns(base: RateLimitScenario, setup: Setup, range: LimitRange) {
  return memoized({ runs: base, setup, range }, () => {
    const capacity = capacityOf(base);
    let runs = 0;
    let rule1 = 0;
    let rule2 = 0;
    let broken = 0;
    for (let seed = range.seeds[0]; seed <= range.seeds[1]; seed++)
      for (const factor of range.factors)
        for (const clients of range.clients) {
          runs++;
          const limit = setup.limit && rescale(setup.limit, base.clients, clients);
          const r = runAt(base, limit, { seed, factor, clients });
          const one = !fairToOthers(r);
          const two = !withinLimit(r, limit ?? limitFor(capacity, PROOF_SHARE, clients, 1));
          if (one) rule1++;
          if (two) rule2++;
          if (one || two) broken++;
        }
    return { runs, rule1, rule2, broken };
  });
}

/**
 * Runs over the seeds at one limit where a well-behaved client got under 90% answered in time while C1 flooded, and
 * where, with every client using all of its limit, the API answered under 90% of some client's admitted requests in
 * time.
 */
function sizingAt(base: RateLimitScenario, limit: Limit, seeds: [number, number]) {
  return memoized({ sizing: base, limit, seeds }, () => {
    let flood = 0;
    let allAtLimit = 0;
    for (let seed = seeds[0]; seed <= seeds[1]; seed++) {
      if (!fairToOthers(runAt(base, limit, { seed }))) flood++;
      if (worstAdmittedShare(runAt(base, limit, { seed, allAtLimit: true })) < FAIR_SHARE) allAtLimit++;
    }
    return { flood, allAtLimit };
  });
}

/** A batch from C3 with no flood, at one burst allowance: the batch's requests limited, and everyone else's. */
function batchAt(base: RateLimitScenario, limit: Limit, size: number) {
  return memoized({ batch: base, limit, size }, () => {
    const r = simulateRateLimit({
      ...base,
      flood: { ...base.flood, durationMs: 0 },
      limit,
      allAtLimit: false,
      batch: { client: 2, atMs: base.flood.fromMs + 10_000, size },
      follow: [],
      record: false,
    });
    const all = r.totals.reduce((n, t) => n + t.limited, 0);
    return { batchLimited: r.batchLimited, otherLimited: all - r.batchLimited };
  });
}

export function noisyClient(input: RateLimitScenarioInput[], range: LimitRange): Trace {
  const scenarios = input.map((s) => rateLimitScenarioSchema.parse(s));
  const firstScenario = scenarios[0];
  const system = limitTopology(firstScenario.clients);
  const steps: TraceStep[] = [];
  const capacity = capacityOf(firstScenario);

  scenarios.forEach((s, run) => {
    const result = simulateRateLimit(s);
    const floodEnd = s.flood.fromMs + s.flood.durationMs;
    const flooder = clientName(result.floodClient);
    const floodRps = s.clientRps * s.flood.factor;
    const rows: TraceSimRow[] = [];
    let rowSeq = 0;
    const chart: TraceLoadWindow[] = [];
    const lone = scenarios.length === 1;
    const addRow = (row: RowInput) => {
      const id = `r${++rowSeq}`;
      rows.push({ ...row, id } as TraceSimRow);
      return id;
    };
    const flooding = (t: number) => t >= s.flood.fromMs && t < floodEnd;
    const limitWords = s.limit ? `${s.limit.rps}/s · burst ${s.limit.burst}` : "off";
    const nodes = (st: LimitSnapshot, t: number): TraceSim["nodes"] => [
      {
        id: "clients",
        state: flooding(t) ? "busy" : "idle",
        badge: flooding(t) ? `${flooder} floods: ${floodRps}/s` : `${s.clientRps} req/s each`,
      },
      { id: "limiter", state: s.limit ? "busy" : "idle", badge: limitWords },
      {
        id: "api",
        state: st.busy >= st.workers ? (st.queued > 0 ? "waiting" : "busy") : "idle",
        badge: st.queued > 0 ? `${st.queued} queued` : `${st.busy}/${st.workers} busy`,
      },
    ];
    const metrics = (st: LimitSnapshot): TraceSim["metrics"] => [
      { id: "queued", label: "waiting", value: String(st.queued) },
      { id: "flood-queued", label: `${flooder}'s waiting`, value: String(st.queuedFlood) },
      { id: "capacity", label: "API finishes", value: `${capacity}/s` },
      { id: "timeout", label: "clients wait", value: seconds(s.timeoutMs) },
    ];
    const base = (e: LimitEvent, current?: string): TraceSim => ({
      run,
      runLabel: s.label,
      t: e.t,
      nodes: nodes(e.state, e.t),
      tokens: [],
      rows: rows.map((r) => ({ ...r })),
      ...(current && { current }),
      tables: [],
      metrics: metrics(e.state),
      violations: [],
    });

    // The chart: windows with traffic from a window before the flood, at most 8.
    const shown = result.windows
      .filter((w) => w.sent > 0 && w.fromMs >= Math.max(0, s.flood.fromMs - s.windowMs))
      .slice(0, 8);
    const keyWindow = shown.reduce<(typeof shown)[number] | undefined>(
      (a, w) =>
        !a || w.worstShare < a.worstShare || (w.worstShare === a.worstShare && w.sent > a.sent) ? w : a,
      undefined,
    );

    type Item = { t: number; event?: LimitEvent; window?: number };
    // A window's step comes a timeout after its end: by then every request that arrived in it is answered in time or
    // given up on.
    const items: Item[] = [
      ...result.events.map((event) => ({ t: event.t, event })),
      ...shown.map((w) => ({ t: w.fromMs + s.windowMs + s.timeoutMs, window: w.index })),
    ].sort((a, b) => a.t - b.t);

    for (const item of items) {
      if (item.window !== undefined) {
        const w = result.windows[item.window];
        const secs = s.windowMs / 1000;
        const short = w.worstShare < 0.9;
        chart.push({
          label: (w.fromMs / 1000).toFixed(0),
          group: s.label,
          offered: Math.round(w.sent / secs),
          served: Math.round(w.inTime / secs),
          p95: 0,
          // No p99 chips: the question here is who gets answered, not how latency trends.
          p99: 0,
          errors: w.late + w.limited,
          saturated: short ? ["api"] : [],
          utilization: [{ id: "api", value: w.utilization }],
        });
        steps.push({
          kind: "window",
          key: (run === 0 || lone || s.limit !== null) && w === keyWindow,
          pointers: {},
          note: `Requests arriving from ${seconds(w.fromMs)} to ${seconds(w.fromMs + s.windowMs)}${flooding(w.fromMs) || flooding(w.fromMs + s.windowMs - 1) ? `, while ${flooder} floods` : ""}: ${w.sent} (${Math.round(w.sent / secs)} a second, ${w.floodSent} of them ${flooder}'s) against an API that finishes about ${capacity} a second. ${w.inTime} were answered in time, ${w.late} came too late${s.limit ? `, and ${w.limited} got a 429 (${w.floodLimited} of them ${flooder}'s)` : ""}. The worst well-behaved client, ${w.worstClient}, got ${pct(w.worstShare)} of its requests answered in time${w.maxQueue > 0 ? `; the queue reached ${w.maxQueue}, ${w.maxQueueFlood} of them ${flooder}'s` : ""}.`,
          sim: {
            run,
            runLabel: s.label,
            t: item.t,
            nodes: nodes(
              {
                queued: w.maxQueue,
                queuedFlood: w.maxQueueFlood,
                busy: w.utilization >= 0.95 ? s.workers : 0,
                workers: s.workers,
              },
              w.fromMs,
            ),
            tokens: [],
            rows: rows.map((r) => ({ ...r })),
            tables: [],
            metrics: [
              { id: "worst", label: "worst client", value: `${w.worstClient} · ${pct(w.worstShare)}` },
              { id: "queued", label: "most waiting", value: String(w.maxQueue) },
              { id: "limited", label: "429s", value: String(w.limited) },
              { id: "late", label: "too late", value: String(w.late) },
            ],
            violations: short ? [`${w.worstClient} got ${pct(w.worstShare)} answered in time`] : [],
            load: { windows: chart.map((c) => ({ ...c })), current: chart.length - 1 },
          },
        });
        continue;
      }
      const e = item.event!;
      switch (e.kind) {
        case "flood": {
          const current = addRow({
            kind: "note",
            lane: "clients",
            text: `⚠ ${e.client} floods: ${e.rps}/s`,
            at: e.t,
            tone: "negative",
          });
          steps.push({
            kind: "flood",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} ${e.client}, a partner's sync job stuck in a retry loop, starts sending ${e.rps} requests a second until ${seconds(e.until)}, ${s.flood.factor} times its usual ${s.clientRps}. With everyone else's ${s.clientRps * (s.clients - 1)}, that's more than the ${capacity} a second the API can finish.`,
            sim: base(e, current),
          });
          break;
        }
        case "calm": {
          const current = addRow({
            kind: "note",
            lane: "clients",
            text: `${e.client} back to ${s.clientRps}/s`,
            at: e.t,
            tone: "neutral",
          });
          steps.push({
            kind: "calm",
            key: false,
            pointers: {},
            note: `At ${seconds(e.t)} ${e.client}'s flood stops; ${plural(e.state.queued, "request")} are waiting.`,
            sim: base(e, current),
          });
          break;
        }
        case "batch":
          break;
        case "arrive": {
          const who =
            e.person === e.request || e.person === e.client ? e.client : `${e.person} (${e.client})`;
          const current =
            e.decision === "limited"
              ? addRow({
                  kind: "note",
                  lane: "limiter",
                  text: `✕ ${e.request}: 429, retry ${e.retryAfterMs} ms`,
                  at: e.t,
                  tone: "negative",
                })
              : addRow({
                  kind: "message",
                  from: "clients",
                  to: s.limit ? "limiter" : "api",
                  label: `${e.person === e.request ? e.client : e.person}: ${e.request}`,
                  at: e.t,
                  status: "in-flight",
                });
          const key = run === 0 ? s.follow[0]?.name === e.person || lone : true;
          const bucket = s.limit && e.tokensMilli !== undefined;
          const waitEstimate = Math.round((e.ahead / capacity) * 10) / 10;
          steps.push({
            kind: "arrive",
            key,
            pointers: {},
            note: bucket
              ? e.decision === "limited"
                ? `${who} sends ${e.request} at ${seconds(e.t)}${e.flooding ? `, flooding at ${floodRps} a second` : ""}. ${e.client}'s bucket holds ${tokensShown(e.tokensMilli!)} tokens, less than one, so the limiter answers 429 at once, with Retry-After ${e.retryAfterMs} ms: the time to refill the rest of a token at ${s.limit!.rps} a second. No worker is used.`
                : `${who} sends ${e.request} at ${seconds(e.t)}. ${e.client}'s bucket holds ${tokensShown(e.tokensMilli!)} tokens, so it takes one and ${e.ahead === 0 ? "goes straight to a free worker" : `joins ${plural(e.ahead, "waiting request")}${e.aheadFlood ? `, ${e.aheadFlood} of them ${flooder}'s` : ""}`}. Each client has its own bucket, so ${e.client === flooder ? "the others' traffic" : `${flooder}'s flood`} can't use up ${e.client}'s tokens.`
              : `${who} sends ${e.request} at ${seconds(e.t)} and joins ${plural(e.ahead, "waiting request")}${e.aheadFlood ? `, ${e.aheadFlood} of them ${flooder}'s` : ""}${e.client !== flooder ? ` and ${e.aheadOwn} ${e.client}'s own` : ""}, with ${e.state.busy} of ${e.state.workers} workers busy. The API finishes about ${capacity} a second, so it waits about ${e.ahead} ÷ ${capacity} ≈ ${waitEstimate} s, and ${e.client} gives up after ${seconds(s.timeoutMs)}.`,
            sim: {
              ...base(e, current),
              tables: [
                bucket
                  ? {
                      id: "bucket",
                      title: `${e.client}'s bucket`,
                      columns: ["what", "now"],
                      rows: [
                        {
                          cells: ["tokens", `${tokensShown(e.tokensMilli!)} of ${s.limit!.burst}`],
                          ...(e.tokensMilli! < 1000 && { mark: "waiting" as const }),
                        },
                        { cells: ["refill", `${s.limit!.rps} a second`] },
                        { cells: ["waiting", plural(e.ahead, "request")] },
                        {
                          cells: [
                            "arriving",
                            `${e.request} (${e.person === e.request ? e.client : e.person})`,
                          ],
                          mark: "new",
                        },
                      ],
                    }
                  : {
                      id: "queue",
                      title: "API queue",
                      columns: ["what", "now"],
                      rows: [
                        { cells: ["waiting", plural(e.ahead, "request")] },
                        {
                          cells: [`from ${flooder}`, String(e.aheadFlood)],
                          ...(e.aheadFlood * 2 > e.ahead && { mark: "waiting" as const }),
                        },
                        ...(e.client !== flooder
                          ? [{ cells: [`from ${e.client}`, String(e.aheadOwn)] as [string, string] }]
                          : []),
                        { cells: ["workers", `${e.state.busy}/${e.state.workers} · ${capacity}/s`] },
                        {
                          cells: [
                            "arriving",
                            `${e.request} (${e.person === e.request ? e.client : e.person})`,
                          ],
                          mark: "new",
                        },
                      ],
                    },
              ],
              limitRequest: {
                request: e.request,
                person: e.person,
                client: e.client,
                floodClient: flooder,
                flooding: e.flooding,
                limit: s.limit,
                ...(e.tokensMilli !== undefined && { tokensMilli: e.tokensMilli }),
                decision: e.decision,
                ...(e.retryAfterMs !== undefined && { retryAfterMs: e.retryAfterMs }),
                ahead: e.ahead,
                aheadFlood: e.aheadFlood,
                aheadOwn: e.aheadOwn,
                workers: e.state.workers,
                busy: e.state.busy,
                ...(e.waitedMs !== undefined && { waitedMs: e.waitedMs }),
                ...(e.outcome && { outcome: e.outcome }),
              },
            },
          });
          break;
        }
        case "start": {
          const sent = [...rows]
            .reverse()
            .find((r) => r.kind === "message" && r.label.endsWith(`: ${e.request}`));
          if (sent?.kind === "message") sent.status = "delivered";
          const current = addRow({
            kind: "message",
            from: s.limit ? "limiter" : "clients",
            to: "api",
            label: `${e.request} starts`,
            at: e.t,
            status: "delivered",
          });
          steps.push({
            kind: "start",
            key: false,
            pointers: {},
            note: `A worker takes ${e.person}'s request, ${e.request}, at ${seconds(e.t)}, after ${seconds(e.waitedMs)} in the queue${e.waitedMs > s.timeoutMs ? `: its client gave up ${seconds(e.waitedMs - s.timeoutMs)} ago` : ""}.`,
            sim: base(e, current),
          });
          break;
        }
        case "done": {
          const current = addRow({
            kind: "note",
            lane: "api",
            text: e.inTime ? `✓ ${e.request} answered (${seconds(e.totalMs)})` : `⏱ ${e.request} too late`,
            at: e.t,
            tone: e.inTime ? "positive" : "negative",
          });
          steps.push({
            kind: "done",
            key: false,
            pointers: {},
            note: e.inTime
              ? `${e.person}'s request is answered at ${seconds(e.t)}, ${seconds(e.totalMs)} after it was sent: in time.`
              : `${e.person}'s request is answered at ${seconds(e.t)}, ${seconds(e.totalMs)} after it was sent: the client stopped waiting ${seconds(e.totalMs - s.timeoutMs)} ago, so the work is wasted.`,
            sim: base(e, current),
          });
          break;
        }
      }
    }
  });

  const fix = scenarios.at(-1)!;
  if (fix.limit !== null) {
    const limit = rescale(fix.limit, fix.clients, firstScenario.clients);
    const clean = (sim: TraceSim): TraceSim => {
      const next = { ...sim, rows: sim.rows.map((r) => ({ ...r })) };
      delete next.current;
      delete next.load;
      delete next.limitRequest;
      delete next.limitBurst;
      delete next.limitSizing;
      return next;
    };
    // A legitimate batch from C3, about two seconds' worth of its limit at once, at three burst allowances.
    const size = Math.round(1.875 * limit.rps);
    const bursts = [...new Set([1, limit.rps, Math.round(2.5 * limit.rps)])];
    const cases = bursts.map((burst) => ({
      burst,
      ...batchAt(firstScenario, { rps: limit.rps, burst }, size),
    }));
    const prev = clean(steps.at(-1)!.sim!);
    const burstWords = (b: number) =>
      b === 1 ? "1 token" : `${b} (${seconds(Math.round((b / limit.rps) * 1000))})`;
    steps.push({
      kind: "burst",
      key: true,
      pointers: {},
      note: `The cost: a legitimate burst is limited too. With no flood, C3 sends a batch of ${size} at once, at a limit of ${limit.rps} a second. ${cases
        .map(
          (c, i) =>
            `${i === 0 ? "With" : "with"} a burst of ${c.burst === 1 ? "1 token" : c.burst}, ${c.batchLimited} of the ${size} get a 429${c.otherLimited ? `, and so do ${c.otherLimited} ordinary requests from every client over the run` : ""}`,
        )
        .join(
          "; ",
        )}. Ordinary traffic comes in clumps, so a bucket with no room to spare refuses well-behaved clients; the burst allowance absorbs clumps and batches up to its size, and it's also how much a flooding client gets through at once.`,
      sim: {
        ...prev,
        nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
        tables: [
          {
            id: "burst",
            title: `A batch of ${size}`,
            columns: ["burst", "429s"],
            rows: cases.map((c) => ({
              cells: [
                burstWords(c.burst),
                c.otherLimited
                  ? `${c.batchLimited} + ${c.otherLimited} others`
                  : `${c.batchLimited} of ${size}`,
              ] as [string, string],
              mark: c.batchLimited + c.otherLimited === 0 ? ("read" as const) : ("duplicate" as const),
            })),
          },
        ],
        metrics: [
          { id: "batch", label: "batch", value: `${size} at once` },
          { id: "limit", label: "limit", value: `${limit.rps}/s` },
        ],
        violations: [],
        limitBurst: { client: clientName(2), size, rps: limit.rps, cases },
      },
    });

    // The limits' total against capacity: too tight limits well-behaved clients, too loose overloads the API.
    const seedsRun = range.seeds[1] - range.seeds[0] + 1;
    const sizes = SIZING_SHARES.map((share) => {
      const l = limitFor(capacity, share, firstScenario.clients, 1);
      return { share, rps: l.rps, ...sizingAt(firstScenario, l, range.seeds) };
    });
    const [tight, , loose] = sizes;
    steps.push({
      kind: "sizing",
      key: true,
      pointers: {},
      note: `The limit has to be chosen with total capacity in mind. Over seeds ${range.seeds[0]}–${range.seeds[1]} with ${firstScenario.clients} clients sending ${firstScenario.clientRps} a second each and a burst of a second: ${sizes
        .map(
          (c) =>
            `limits of ${c.rps} a second (${pct(c.share)} of the ${capacity} the API finishes) failed a well-behaved client in ${c.flood} of ${seedsRun} runs while ${clientName(0)} flooded, and failed admitted requests in ${c.allAtLimit} when every client used all of its limit`,
        )
        .join(
          "; ",
        )}. ${tight.flood ? `At ${tight.rps} a second, a client's own average, its ordinary clumps get 429s. ` : ""}${loose.allAtLimit ? `At ${loose.rps}, the limits promise more than the API has, so a busy hour overloads it anyway.` : ""}`,
      sim: {
        ...clean(steps.at(-1)!.sim!),
        tables: [
          {
            id: "sizing",
            title: "Limits vs capacity",
            columns: ["limits", "broken"],
            rows: sizes.map((c) => ({
              cells: [`${c.rps}/s · ${pct(c.share)}`, `${c.flood} · ${c.allAtLimit} of ${seedsRun}`] as [
                string,
                string,
              ],
              mark: c.flood + c.allAtLimit === 0 ? ("read" as const) : ("duplicate" as const),
            })),
          },
        ],
        metrics: [
          { id: "capacity", label: "API finishes", value: `${capacity}/s` },
          {
            id: "normal",
            label: "normal total",
            value: `${firstScenario.clientRps * firstScenario.clients}/s`,
          },
        ],
        violations: [],
        limitSizing: { runs: seedsRun, capacity, clients: firstScenario.clients, cases: sizes },
      },
    });
  }

  // The proof: both rules over the range, for each setup.
  const setupList: { name: string; limit: Limit | null }[] = [
    { name: "no limits", limit: null },
    {
      name: "burst of 1",
      limit: limitFor(capacity, PROOF_SHARE, firstScenario.clients, "one"),
    },
    { name: "limits", limit: limitFor(capacity, PROOF_SHARE, firstScenario.clients, 1) },
  ];
  const setups = setupList.map((x) => ({ ...x, ...limitRuns(firstScenario, { limit: x.limit }, range) }));
  const mine = limitRuns(
    firstScenario,
    { limit: fix.limit && rescale(fix.limit, fix.clients, firstScenario.clients) },
    range,
  );
  const fixed = mine.broken;
  const prev = steps.at(-1)!.sim!;
  const runs = setups[0].runs;
  const proofLimit = limitFor(capacity, PROOF_SHARE, firstScenario.clients, 1);
  const totalRps = firstScenario.clientRps * firstScenario.clients;
  steps.push({
    kind: "proof",
    key: true,
    pointers: {},
    note: `Over seeds ${range.seeds[0]}–${range.seeds[1]}, floods of ${range.factors.map((f) => `${f}×`).join(", ")} a client's rate, and ${range.clients.join(", ")} clients sharing ${totalRps} requests a second of normal traffic, on one API server that finishes about ${capacity} a second: ${setups.map((x) => `${x.name} broke rule 1 in ${x.rule1} and rule 2 in ${x.rule2} of ${x.runs} runs`).join("; ")}. The limits sum to ${pct(PROOF_SHARE)} of capacity (${proofLimit.rps} a second each with ${firstScenario.clients} clients, twice the normal rate), with a burst of a second's worth; rule 2 is checked against them in every window.`,
    sim: {
      ...prev,
      run: scenarios.length,
      runLabel: "every seed, flood, and client count",
      nodes: system.nodes.map((n) => ({ id: n.id, state: "idle" as const })),
      rows: [],
      tables: [],
      metrics: setups.map((x) => ({
        id: x.name.replace(/[^a-z0-9]+/g, "-"),
        label: x.name,
        value: `${x.broken} of ${x.runs}`,
      })),
      violations: [],
      limitProof: {
        runs,
        seeds: range.seeds,
        factors: range.factors,
        clients: range.clients,
        totalRps,
        capacity,
        share: PROOF_SHARE,
        workers: firstScenario.workers,
        serviceMs: firstScenario.serviceMs,
        timeoutMs: firstScenario.timeoutMs,
        setups: setups.map(({ name, limit, rule1, rule2 }) => ({
          name,
          limited: limit !== null,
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
  delete proof.limitRequest;
  delete proof.limitBurst;
  delete proof.limitSizing;

  return {
    problem: "rate-limiting/noisy-client",
    row: { values: system.nodes.map((n) => n.label), display: "system" },
    system,
    pointerNames: [],
    steps,
    answer: { fixed, runs },
    answerDisplay: `${fixed} of ${runs}`,
  };
}

export const noisyClientTrace: TraceDefinition<z.infer<typeof args>> = {
  problem: "rate-limiting/noisy-client",
  exampleIndex: 0,
  exampleSource: "problem-native",
  args,
  run: noisyClient,
};
