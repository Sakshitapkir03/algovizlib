import { buildQuickChecks, validateQuickChecks, type QuickCheck } from "@/lib/quickcheck";
import { estimateDurationInFrames, type Storyboard, type StoryboardInput } from "@/lib/storyboard";
import { capacityOf, limitFor, noisyClient, type LimitRange } from "@/lib/traces/system-design/noisy-client";

import { rateLimitScenarioSchema, simulateRateLimit, type RateLimitScenario } from "./rate-limit";
import { checkReplay } from "./scenario";

/**
 * "Your scenario" for "One client starves the rest": the flood's size, the number of clients (sharing 80 requests a
 * second of normal traffic), and the limits: off, or summing to a share of capacity with a burst of one token or of
 * one or three seconds' worth. The replay is built from the simulation and checked like every committed video; the
 * rules are checked over seeds 1–10 at the chosen flood and clients. Loaded only when a learner opens "Your scenario".
 */
export type LimitChoices = {
  factor: number;
  clients: number;
  /** The limits' total as a share of capacity (null: no limits). */
  share: number | null;
  burst: "one" | 1 | 3;
  seed: number;
};

export const FACTORS = [5, 10, 20];
export const CLIENT_COUNTS = [5, 10, 20];
export const SHARES: (number | null)[] = [null, 0.4, 0.8, 1.5];
export const BURSTS: LimitChoices["burst"][] = ["one", 1, 3];
export const PROOF_SEEDS: [number, number] = [1, 10];
export const TOTAL_RPS = 80;

export const DEFAULT_LIMIT_CHOICES: LimitChoices = {
  factor: 20,
  clients: 10,
  share: null,
  burst: 1,
  seed: 1,
};

const LESSON = "rate-limiting/noisy-client";
const FLOOD_FROM = 5000;

export function toLimitScenario(c: LimitChoices): RateLimitScenario {
  const clientRps = TOTAL_RPS / c.clients;
  const capacity = capacityOf({ workers: 8, serviceMs: 40 });
  return rateLimitScenarioSchema.parse({
    label: "your setup",
    seed: c.seed,
    clients: c.clients,
    clientRps,
    flood: { client: 0, fromMs: FLOOD_FROM, durationMs: 20_000, factor: c.factor },
    limit: c.share === null ? null : limitFor(capacity, c.share, c.clients, c.burst),
    // Follow one of C1's requests well into the flood, and a well-behaved client's user after it.
    follow: [
      { name: "C1", client: 0, atMs: FLOOD_FROM + 7000 },
      { name: "Ana", client: 3, atMs: FLOOD_FROM + 9000 },
    ],
  });
}

export type LimitReplay =
  | {
      ok: true;
      storyboard: Storyboard;
      checks: QuickCheck[];
      input: string;
      summary: { worst: number; limited: number; late: number; broken: number; runs: number };
    }
  | { ok: false; message: string };

export const TOO_BIG =
  "This scenario makes a replay that can't be shown clearly on a small screen. Try other settings.";

function caption(note: string): string {
  const first = note.split(/(?<=[.:])\s/)[0].replace(/[.:]$/, "");
  if (first.length <= 80) return first;
  const cut = first.slice(0, 79);
  return `${cut.slice(0, cut.lastIndexOf(" "))}…`;
}

const limitWords = (s: RateLimitScenario) =>
  s.limit ? `limits ${s.limit.rps}/s, burst ${s.limit.burst}` : "no limits";

function storyboardFor(c: LimitChoices, scenario: RateLimitScenario, range: LimitRange): StoryboardInput {
  const trace = noisyClient([scenario], range);
  const last = trace.steps.length - 1;
  const capacity = capacityOf(scenario);
  const setup = `${c.clients} clients share an API that finishes about ${capacity} requests a second, each sending ${scenario.clientRps} a second, and give up on a request after a second. From 5 seconds, C1 sends ${c.factor} times its rate for 20 seconds. ${scenario.limit ? `Each client has a token bucket refilling at ${scenario.limit.rps} a second with a burst of ${scenario.limit.burst}; the limits add up to ${Math.round((c.share ?? 0) * 100)}% of capacity.` : "There are no limits."} Service times are illustrative.`;
  const scenes: StoryboardInput["scenes"] = [
    {
      id: "setup",
      caption: caption(
        `Your setup: ${c.clients} clients, C1 floods at ${c.factor}×, ${limitWords(scenario)}`,
      ),
      narration: setup,
      durationInFrames: estimateDurationInFrames(setup),
      elements: [{ id: "system", type: "system-diagram" }],
    },
  ];
  trace.steps.slice(0, last).forEach((step, i) => {
    if (!step.key) return;
    const elements: StoryboardInput["scenes"][number]["elements"] =
      step.kind === "window"
        ? [
            {
              id: "chart",
              type: "load-chart",
              label: "requests / s",
              labelUnit: "s",
              limitLine: false,
              chips: false,
            },
            { id: "metrics", type: "metrics", show: ["worst", scenario.limit ? "limited" : "queued"] },
          ]
        : step.kind === "burst" || step.kind === "sizing"
          ? [
              { id: "system", type: "system-diagram" },
              { id: step.kind, type: "data-table", show: [step.kind] },
            ]
          : [
              { id: "system", type: "system-diagram" },
              { id: "table", type: "data-table", show: [scenario.limit ? "bucket" : "queue"] },
            ];
    scenes.push({
      id: `s${i}`,
      caption: caption(step.note),
      narration: step.note,
      traceStep: i,
      durationInFrames: estimateDurationInFrames(step.note),
      elements,
    });
  });
  const proof = trace.steps[last].sim!.limitProof!;
  scenes.push({
    id: "proof",
    caption: `Seeds ${range.seeds[0]}–${range.seeds[1]}: your setup broke a rule in ${proof.fixed} of ${proof.runs} runs`,
    narration: trace.steps[last].note,
    traceStep: last,
    durationInFrames: estimateDurationInFrames(trace.steps[last].note),
    elements: [
      { id: "metrics", type: "metrics", show: ["no-limits", "limits"] },
      {
        id: "answer",
        type: "result",
        title: "Runs breaking a rule (yours)",
        showsAnswer: true,
        detail: `Seeds ${range.seeds[0]}–${range.seeds[1]}, ${c.factor}× flood, ${c.clients} clients, one server`,
        tone: proof.fixed === 0 ? "success" : "info",
      },
    ],
  });
  return {
    id: "noisy-client-your-scenario",
    title: "Your scenario",
    concept: "Rate limiting",
    category: "system-design",
    summary: "The learner's own flood, clients, and per-client limits, simulated and replayed.",
    exampleSource: "problem-native",
    takeaway: {
      pattern: "A per-client token bucket in front of shared capacity",
      summary:
        "Each client's bucket refills at its rate and holds a burst; over it, an immediate 429 with Retry-After.",
      timeComplexity: "One bucket check per request",
      spaceComplexity: "One bucket per client",
      whenToUse: [],
    },
    trace: { problem: LESSON, args: [[scenario], range] },
    scenes,
  };
}

export function encodeLimitChoices(c: LimitChoices): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildLimitReplay(c: LimitChoices): LimitReplay {
  let scenario: RateLimitScenario;
  try {
    scenario = toLimitScenario(c);
  } catch {
    return { ok: false, message: "These settings can't be simulated." };
  }
  const range: LimitRange = { seeds: PROOF_SEEDS, factors: [c.factor], clients: [c.clients] };
  const checked = checkReplay(storyboardFor(c, scenario, range));
  if (!checked.storyboard) {
    if (typeof console !== "undefined") console.warn("[scenario] refused:", checked.problems);
    return { ok: false, message: TOO_BIG };
  }
  const trace = noisyClient([scenario], range);
  const checks = buildQuickChecks(checked.storyboard, trace);
  const valid = validateQuickChecks(checked.storyboard, trace, checks).length === 0;
  const proof = trace.steps.at(-1)!.sim!.limitProof!;
  const run = simulateRateLimit({ ...scenario, record: false });
  const others = run.measured.filter((_, i) => i !== run.floodClient);
  return {
    ok: true,
    storyboard: checked.storyboard,
    checks: valid ? checks : [],
    input: encodeLimitChoices(c),
    summary: {
      worst: Math.round(Math.min(...others.map((t) => (t.sent ? t.inTime / t.sent : 1))) * 100),
      limited: run.totals.reduce((n, t) => n + t.limited, 0),
      late: run.totals.reduce((n, t) => n + t.late, 0),
      broken: proof.fixed,
      runs: proof.runs,
    },
  };
}
