import { buildQuickChecks, validateQuickChecks, type QuickCheck } from "@/lib/quickcheck";
import { estimateDurationInFrames, type Storyboard, type StoryboardInput } from "@/lib/storyboard";
import { BACKOFF_BASES, retryStorm, type RetryRange } from "@/lib/traces/system-design/retry-storm";

import { retryScenarioSchema, simulateRetries, type RetryScenario } from "./retries";
import { checkReplay } from "./scenario";

/**
 * "Your scenario" for "Retries made the outage worse": the clients' retry policy, its backoff base, how many retries,
 * how long the database hiccup lasts, and the traffic. The replay is built from the simulation and checked like every committed
 * video; the rules are checked over seeds 1–10 at the chosen slowdown and traffic. Loaded only when a learner opens
 * "Your scenario".
 */
export type RetryPolicyChoice = "immediate" | "backoff" | "jitter" | "budget";
export type RetryChoices = {
  policy: RetryPolicyChoice;
  /** The backoff base (ms): retry k waits up to base × 2^k (ignored when retrying at once). */
  backoffMs: number;
  retries: number;
  slowMs: number;
  rps: number;
  seed: number;
};

export const POLICY_CHOICES: RetryPolicyChoice[] = ["immediate", "backoff", "jitter", "budget"];
export const POLICY_LABEL: Record<RetryPolicyChoice, string> = {
  immediate: "Retry at once",
  backoff: "Exponential backoff",
  jitter: "Backoff with jitter",
  budget: "Backoff with jitter + retry budget",
};
export const BASES: readonly number[] = BACKOFF_BASES;
export const RETRY_COUNTS = [1, 3];
export const SLOWDOWNS = [1000, 2000, 4000];
export const RATES = [60, 80, 100, 120];
export const PROOF_SEEDS: [number, number] = [1, 10];

export const DEFAULT_RETRY_CHOICES: RetryChoices = {
  policy: "immediate",
  backoffMs: 100,
  retries: 3,
  slowMs: 2000,
  rps: 100,
  seed: 1,
};

const LESSON = "idempotency/retry-storm";
const SLOW_FROM = 3000;

export function toRetryScenario(c: RetryChoices): RetryScenario {
  return retryScenarioSchema.parse({
    label: "your setup",
    seed: c.seed,
    policy: c.policy === "budget" ? "jitter" : c.policy,
    budget: c.policy === "budget",
    retries: c.retries,
    backoffMs: c.backoffMs,
    rps: c.rps,
    slow: { fromMs: SLOW_FROM, durationMs: c.slowMs, factor: 4 },
    // Follow a user who arrives well into the slowdown, while the queue is long.
    followAtMs: SLOW_FROM + Math.round(0.7 * c.slowMs),
  });
}

export type RetryReplay =
  | {
      ok: true;
      storyboard: Storyboard;
      checks: QuickCheck[];
      input: string;
      summary: { answered: number; users: number; maxAmplification: number; broken: number; runs: number };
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

function storyboardFor(c: RetryChoices, scenario: RetryScenario, range: RetryRange): StoryboardInput {
  const trace = retryStorm([scenario], range);
  const last = trace.steps.length - 1;
  const policy = `${POLICY_LABEL[c.policy].toLowerCase()}${c.policy === "immediate" ? "" : ` from ${c.backoffMs >= 1000 ? `${c.backoffMs / 1000} s` : `${c.backoffMs} ms`}`}`;
  const setup = `${c.rps} users a second call a service with 8 workers at about 50 milliseconds a request. At 3 seconds the database it calls is 4 times slower for ${c.slowMs / 1000} ${c.slowMs === 1000 ? "second" : "seconds"}. Clients give up after 1 second and retry up to ${c.retries} ${c.retries === 1 ? "time" : "times"}: ${policy}. Service times are illustrative.`;
  const scenes: StoryboardInput["scenes"] = [
    {
      id: "setup",
      caption: caption(
        `Your setup: ${c.rps}/s, a ${c.slowMs / 1000} s slowdown, ${c.retries} ${c.retries === 1 ? "retry" : "retries"}, ${policy}`,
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
            { id: "metrics", type: "metrics", show: ["retries", "goodput"] },
          ]
        : step.kind === "send"
          ? [
              { id: "system", type: "system-diagram" },
              { id: "service", type: "data-table", show: ["service", "tries"] },
            ]
          : step.kind === "shed"
            ? [
                { id: "system", type: "system-diagram" },
                { id: "shed", type: "data-table", show: ["shed"] },
              ]
            : step.kind === "cost"
              ? [
                  { id: "system", type: "system-diagram" },
                  { id: "cost", type: "data-table", show: ["cost"] },
                ]
              : [
                  { id: "seq", type: "sequence", title: "your setup" },
                  { id: "metrics", type: "metrics", show: ["queue", "timeout"] },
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
  const proof = trace.steps[last].sim!.retryProof!;
  scenes.push({
    id: "proof",
    caption: `Seeds ${range.seeds[0]}–${range.seeds[1]}: your setup broke a rule in ${proof.fixed} of ${proof.runs} runs`,
    narration: trace.steps[last].note,
    traceStep: last,
    durationInFrames: estimateDurationInFrames(trace.steps[last].note),
    elements: [
      { id: "metrics", type: "metrics", show: ["no-fix", "both"] },
      {
        id: "answer",
        type: "result",
        title: "Runs breaking a rule (yours)",
        showsAnswer: true,
        detail: `Seeds ${range.seeds[0]}–${range.seeds[1]}, ${c.rps} req/s, a ${c.slowMs / 1000} s slowdown`,
        tone: proof.fixed === 0 ? "success" : "info",
      },
    ],
  });
  return {
    id: "retry-storm-your-scenario",
    title: "Your scenario",
    concept: "Idempotency & retries",
    category: "system-design",
    summary: "The learner's own retry policy, retries, slowdown, and traffic, simulated and replayed.",
    exampleSource: "problem-native",
    takeaway: {
      pattern: "Retry budget + backoff with jitter",
      summary: "Retries kept to a small share of traffic, spread out in time.",
      timeComplexity: "Traffic at most about (1 + budget) × the real requests",
      spaceComplexity: "One shared token count",
      whenToUse: [],
    },
    trace: { problem: LESSON, args: [[scenario], range] },
    scenes,
  };
}

export function encodeRetryChoices(c: RetryChoices): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildRetryReplay(c: RetryChoices): RetryReplay {
  let scenario: RetryScenario;
  try {
    scenario = toRetryScenario(c);
  } catch {
    return { ok: false, message: "These settings can't be simulated." };
  }
  const range: RetryRange = { seeds: PROOF_SEEDS, slowdowns: [c.slowMs], rps: [c.rps] };
  const checked = checkReplay(storyboardFor(c, scenario, range));
  if (!checked.storyboard) {
    if (typeof console !== "undefined") console.warn("[scenario] refused:", checked.problems);
    return { ok: false, message: TOO_BIG };
  }
  const trace = retryStorm([scenario], range);
  const checks = buildQuickChecks(checked.storyboard, trace);
  const valid = validateQuickChecks(checked.storyboard, trace, checks).length === 0;
  const proof = trace.steps.at(-1)!.sim!.retryProof!;
  const run = simulateRetries({ ...scenario, record: false });
  return {
    ok: true,
    storyboard: checked.storyboard,
    checks: valid ? checks : [],
    input: encodeRetryChoices(c),
    summary: {
      answered: run.answered,
      users: run.users,
      maxAmplification: Math.round(run.maxAmplification * 10) / 10,
      broken: proof.fixed,
      runs: proof.runs,
    },
  };
}
