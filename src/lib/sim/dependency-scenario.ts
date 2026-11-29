import { buildQuickChecks, validateQuickChecks, type QuickCheck } from "@/lib/quickcheck";
import { estimateDurationInFrames, type Storyboard, type StoryboardInput } from "@/lib/storyboard";
import { hangingDependency, type DependencyRange } from "@/lib/traces/system-design/hanging-dependency";

import { dependencyScenarioSchema, simulateDependency, type DependencyScenario } from "./dependency";
import { checkReplay } from "./scenario";

/**
 * "Your scenario" for "One dependency hangs, everything hangs": the timeout on calls to X (off or its length), the
 * circuit breaker on or off, how long X hangs, and the share of requests that need X. The replay is built from the
 * simulation and checked like every committed video; the rules are checked over seeds 1–10 at the chosen hang and
 * share. Loaded only when a learner opens "Your scenario".
 */
export type DependencyChoices = {
  timeoutMs: number | null;
  breaker: boolean;
  hangMs: number;
  share: number;
  seed: number;
};

export const TIMEOUTS: (number | null)[] = [null, 250, 1000];
export const HANGS = [2000, 5000, 10000];
export const SHARES = [0.1, 0.2, 0.3];
export const PROOF_SEEDS: [number, number] = [1, 10];

export const DEFAULT_DEPENDENCY_CHOICES: DependencyChoices = {
  timeoutMs: null,
  breaker: false,
  hangMs: 5000,
  share: 0.2,
  seed: 1,
};

const LESSON = "timeouts/hanging-dependency";
const HANG_FROM = 3000;
const pct = (share: number) => `${Math.round(share * 100)}%`;
export const timeoutLabel = (ms: number | null) =>
  ms === null ? "no timeout" : ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`;

export function toDependencyScenario(c: DependencyChoices): DependencyScenario {
  return dependencyScenarioSchema.parse({
    label: "your setup",
    seed: c.seed,
    share: c.share,
    timeoutMs: c.timeoutMs,
    breaker: c.breaker,
    hang: { fromMs: HANG_FROM, durationMs: c.hangMs },
    follow: [
      { name: "Ana", atMs: HANG_FROM + 200, needsX: true },
      { name: "Ben", atMs: HANG_FROM + 1500, needsX: false },
      { name: "Cara", atMs: HANG_FROM + 1000, needsX: true },
    ],
  });
}

export type DependencyReplay =
  | {
      ok: true;
      storyboard: Storyboard;
      checks: QuickCheck[];
      input: string;
      summary: { pagesOk: number; pages: number; fallback: number; broken: number; runs: number };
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

function storyboardFor(
  c: DependencyChoices,
  scenario: DependencyScenario,
  range: DependencyRange,
): StoryboardInput {
  const trace = hangingDependency([scenario], range);
  const last = trace.steps.length - 1;
  const setup = `100 requests a second reach a product-page service with 8 workers; ${pct(c.share)} also call the recommendations service, X. Clients give up after 1 second. At 3 seconds X hangs for ${c.hangMs / 1000} seconds. Calls to X have ${c.timeoutMs === null ? "no timeout" : `a ${timeoutLabel(c.timeoutMs)} timeout`}, and the circuit breaker is ${c.breaker ? "on" : "off"}. Service times are illustrative.`;
  const scenes: StoryboardInput["scenes"] = [
    {
      id: "setup",
      caption: caption(
        `Your setup: ${pct(c.share)} need X, a ${c.hangMs / 1000} s hang, ${timeoutLabel(c.timeoutMs)}, breaker ${c.breaker ? "on" : "off"}`,
      ),
      narration: setup,
      durationInFrames: estimateDurationInFrames(setup),
      elements: [{ id: "system", type: "system-diagram" }],
    },
  ];
  trace.steps.slice(0, last).forEach((step, i) => {
    if (!step.key) return;
    const d = step.sim?.dependency;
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
            { id: "metrics", type: "metrics", show: ["pages", "on-x"] },
          ]
        : step.kind === "limit"
          ? [
              { id: "system", type: "system-diagram" },
              { id: "limit", type: "data-table", show: ["limit"] },
            ]
          : step.kind === "arrive"
            ? [
                { id: "system", type: "system-diagram" },
                { id: "workers", type: "data-table", show: ["workers"] },
              ]
            : step.kind === "call" && d?.breaker.on && !d.reaches
              ? [
                  { id: "system", type: "system-diagram" },
                  { id: "breaker", type: "data-table", show: ["breaker"] },
                ]
              : [
                  { id: "seq", type: "sequence", title: "your setup" },
                  { id: "metrics", type: "metrics", show: ["on-x", "timeout"] },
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
  const proof = trace.steps[last].sim!.dependencyProof!;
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
        detail: `Seeds ${range.seeds[0]}–${range.seeds[1]}, a ${c.hangMs / 1000} s hang, ${pct(c.share)} needing X`,
        tone: proof.fixed === 0 ? "success" : "info",
      },
    ],
  });
  return {
    id: "hanging-dependency-your-scenario",
    title: "Your scenario",
    concept: "Timeouts & failure",
    category: "system-design",
    summary: "The learner's own timeout, breaker, hang, and mix of requests, simulated and replayed.",
    exampleSource: "problem-native",
    takeaway: {
      pattern: "Timeout + circuit breaker with a fallback",
      summary: "Calls to a dependency bounded by a timeout, and stopped while they keep failing.",
      timeComplexity: "A failed call costs at most the timeout",
      spaceComplexity: "One failure count and timestamp per dependency",
      whenToUse: [],
    },
    trace: { problem: LESSON, args: [[scenario], range] },
    scenes,
  };
}

export function encodeDependencyChoices(c: DependencyChoices): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildDependencyReplay(c: DependencyChoices): DependencyReplay {
  let scenario: DependencyScenario;
  try {
    scenario = toDependencyScenario(c);
  } catch {
    return { ok: false, message: "These settings can't be simulated." };
  }
  const range: DependencyRange = { seeds: PROOF_SEEDS, hangs: [c.hangMs], shares: [c.share] };
  const checked = checkReplay(storyboardFor(c, scenario, range));
  if (!checked.storyboard) {
    if (typeof console !== "undefined") console.warn("[scenario] refused:", checked.problems);
    return { ok: false, message: TOO_BIG };
  }
  const trace = hangingDependency([scenario], range);
  const checks = buildQuickChecks(checked.storyboard, trace);
  const valid = validateQuickChecks(checked.storyboard, trace, checks).length === 0;
  const proof = trace.steps.at(-1)!.sim!.dependencyProof!;
  const run = simulateDependency({ ...scenario, record: false });
  return {
    ok: true,
    storyboard: checked.storyboard,
    checks: valid ? checks : [],
    input: encodeDependencyChoices(c),
    summary: {
      pagesOk: run.plainOk,
      pages: run.plain,
      fallback: run.xFallback,
      broken: proof.fixed,
      runs: proof.runs,
    },
  };
}
