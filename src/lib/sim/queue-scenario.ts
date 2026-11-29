import { buildQuickChecks, validateQuickChecks, type QuickCheck } from "@/lib/quickcheck";
import { estimateDurationInFrames, type Storyboard, type StoryboardInput } from "@/lib/storyboard";
import { POLICY_WORDS, runawayQueue, type QueueRange } from "@/lib/traces/system-design/runaway-queue";

import { queueScenarioSchema, simulateQueue, type FullPolicy, type QueueScenario } from "./queues";
import { checkReplay } from "./scenario";

/**
 * "Your scenario" for "The queue ate all the memory": the surge's rate and length, the workers, the queue's bound (off
 * or its size), and the full-queue policy. The replay is built from the simulation and checked like every committed
 * video; the rules are checked over seeds 1–10 at the chosen surge and workers. Loaded only when a learner opens
 * "Your scenario".
 */
export type QueueChoices = {
  surgeRps: number;
  lengthMs: number;
  consumers: number;
  bound: number | null;
  policy: FullPolicy;
  seed: number;
};

export const SURGES = [24, 30, 36];
export const LENGTHS = [20000, 40000, 60000];
export const CONSUMERS = [3, 4, 6];
export const BOUNDS: (number | null)[] = [null, 50, 100, 300];
export const POLICIES: FullPolicy[] = ["reject", "block", "drop-oldest"];
export const PROOF_SEEDS: [number, number] = [1, 10];

export const DEFAULT_QUEUE_CHOICES: QueueChoices = {
  surgeRps: 30,
  lengthMs: 60000,
  consumers: 4,
  bound: null,
  policy: "reject",
  seed: 1,
};

const LESSON = "queues/runaway-queue";
const SURGE_FROM = 5000;

export function toQueueScenario(c: QueueChoices): QueueScenario {
  return queueScenarioSchema.parse({
    label: "your setup",
    seed: c.seed,
    consumers: c.consumers,
    surge: { fromMs: SURGE_FROM, durationMs: c.lengthMs, rps: c.surgeRps },
    bound: c.bound,
    policy: c.policy,
    // Follow one upload early in the surge, one well into it, and with a bound one that finds the queue full.
    follow: [
      { name: "Ben", atMs: SURGE_FROM + 1000 },
      { name: "Ana", atMs: SURGE_FROM + Math.round(0.45 * c.lengthMs) },
      ...(c.bound !== null
        ? [{ name: "Cara", atMs: SURGE_FROM + Math.round(0.6 * c.lengthMs), whenFull: true }]
        : []),
    ],
  });
}

export type QueueReplay =
  | {
      ok: true;
      storyboard: Storyboard;
      checks: QuickCheck[];
      input: string;
      summary: {
        inTime: number;
        late: number;
        lost: number;
        turnedAway: number;
        crashed: boolean;
        broken: number;
        runs: number;
      };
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

const boundWords = (c: QueueChoices) =>
  c.bound === null ? "no bound" : `max ${c.bound}, ${POLICY_WORDS[c.policy]}`;

function storyboardFor(c: QueueChoices, scenario: QueueScenario, range: QueueRange): StoryboardInput {
  const trace = runawayQueue([scenario], range);
  const last = trace.steps.length - 1;
  const setup = `An upload service puts a thumbnail job on a queue for every upload, and ${c.consumers} workers make about ${(c.consumers * 1000) / 200} thumbnails a second. Uploads come at 12 a second, then at ${c.surgeRps} a second for ${c.lengthMs / 1000} seconds. A thumbnail is useful for 10 seconds after its upload, and the process crashes past 512 MB. The queue ${c.bound === null ? "has no limit" : `holds at most ${c.bound} jobs, and when it's full: ${POLICY_WORDS[c.policy]}`}. Service times and memory are illustrative.`;
  const scenes: StoryboardInput["scenes"] = [
    {
      id: "setup",
      caption: caption(
        `Your setup: ${c.surgeRps}/s for ${c.lengthMs / 1000} s, ${c.consumers} workers, ${boundWords(c)}`,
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
              label: "jobs / s",
              labelUnit: "s",
              limitLine: false,
              chips: false,
            },
            { id: "metrics", type: "metrics", show: ["memory", "wait"] },
          ]
        : step.kind === "policies"
          ? [
              { id: "system", type: "system-diagram" },
              { id: "policies", type: "data-table", show: ["policies"] },
            ]
          : step.kind === "sizing"
            ? [
                { id: "system", type: "system-diagram" },
                { id: "sizing", type: "data-table", show: ["sizing"] },
              ]
            : step.kind === "crash"
              ? [
                  { id: "seq", type: "sequence", title: "your setup" },
                  { id: "metrics", type: "metrics", show: ["queued", "memory"] },
                ]
              : [
                  { id: "system", type: "system-diagram" },
                  { id: "queue", type: "data-table", show: ["queue"] },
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
  const proof = trace.steps[last].sim!.queueProof!;
  scenes.push({
    id: "proof",
    caption: `Seeds ${range.seeds[0]}–${range.seeds[1]}: your setup broke a rule in ${proof.fixed} of ${proof.runs} runs`,
    narration: trace.steps[last].note,
    traceStep: last,
    durationInFrames: estimateDurationInFrames(trace.steps[last].note),
    elements: [
      {
        id: "metrics",
        type: "metrics",
        show: [
          "no-bound",
          c.bound === null ? "reject" : c.policy === "drop-oldest" ? "drop-oldest" : c.policy,
        ],
      },
      {
        id: "answer",
        type: "result",
        title: "Runs breaking a rule (yours)",
        showsAnswer: true,
        detail: `Seeds ${range.seeds[0]}–${range.seeds[1]}, ${c.surgeRps}/s for ${c.lengthMs / 1000} s, ${c.consumers} workers`,
        tone: proof.fixed === 0 ? "success" : "info",
      },
    ],
  });
  return {
    id: "runaway-queue-your-scenario",
    title: "Your scenario",
    concept: "Queues & backpressure",
    category: "system-design",
    summary: "The learner's own surge, workers, queue bound, and full-queue policy, simulated and replayed.",
    exampleSource: "problem-native",
    takeaway: {
      pattern: "A bounded queue with a deliberate full-queue policy",
      summary: "A bound sized from the deadline and memory, and a decision for what happens when it's full.",
      timeComplexity: "A job waits about queue length ÷ throughput (Little's law)",
      spaceComplexity: "At most the bound's jobs in memory",
      whenToUse: [],
    },
    trace: { problem: LESSON, args: [[scenario], range] },
    scenes,
  };
}

export function encodeQueueChoices(c: QueueChoices): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildQueueReplay(c: QueueChoices): QueueReplay {
  let scenario: QueueScenario;
  try {
    scenario = toQueueScenario(c);
  } catch {
    return { ok: false, message: "These settings can't be simulated." };
  }
  const range: QueueRange = {
    seeds: PROOF_SEEDS,
    surges: [c.surgeRps],
    lengths: [c.lengthMs],
    consumers: [c.consumers],
  };
  const checked = checkReplay(storyboardFor(c, scenario, range));
  if (!checked.storyboard) {
    if (typeof console !== "undefined") console.warn("[scenario] refused:", checked.problems);
    return { ok: false, message: TOO_BIG };
  }
  const trace = runawayQueue([scenario], range);
  const checks = buildQuickChecks(checked.storyboard, trace);
  const valid = validateQuickChecks(checked.storyboard, trace, checks).length === 0;
  const proof = trace.steps.at(-1)!.sim!.queueProof!;
  const run = simulateQueue({ ...scenario, record: false });
  return {
    ok: true,
    storyboard: checked.storyboard,
    checks: valid ? checks : [],
    input: encodeQueueChoices(c),
    summary: {
      inTime: run.inTime,
      late: run.late,
      lost: run.lost,
      turnedAway: run.rejected + run.dropped + run.abandoned,
      crashed: run.crashAt !== undefined,
      broken: proof.fixed,
      runs: proof.runs,
    },
  };
}
