import { buildQuickChecks, validateQuickChecks, type QuickCheck } from "@/lib/quickcheck";
import { estimateDurationInFrames, type Storyboard, type StoryboardInput } from "@/lib/storyboard";
import { hotKey, perShardOf, type ShardRange } from "@/lib/traces/system-design/hot-key";

import { checkReplay } from "./scenario";
import { HOT_KEY, ordinaryShare, shardScenarioSchema, simulateShards, type ShardScenario } from "./sharding";

/**
 * "Your scenario" for "One celebrity melts a shard": the number of shards, the hot key's share of reads, the cache,
 * and the hot key's copies, at 60% of total capacity. The replay is built from the simulation and checked like every
 * committed video; the rules are checked over seeds 1–10 at the chosen shards and share. Loaded only when a learner
 * opens "Your scenario".
 */
export type ShardChoices = {
  shards: 2 | 4 | 8;
  share: number;
  cache: boolean;
  copies: number;
  seed: number;
};

export const SHARD_COUNTS: ShardChoices["shards"][] = [2, 4, 8];
export const SHARES = [0, 0.1, 0.25, 0.4];
export const COPIES = [1, 2, 4, 8];
export const PROOF_SEEDS: [number, number] = [1, 10];
export const LOAD = 0.6;
export const TTL_MS = 5000;

export const DEFAULT_SHARD_CHOICES: ShardChoices = {
  shards: 4,
  share: 0.25,
  cache: false,
  copies: 1,
  seed: 1,
};

const LESSON = "sharding/hot-key";

export function toShardScenario(c: ShardChoices): ShardScenario {
  const rate = Math.round(LOAD * perShardOf({ workers: 4, serviceMs: 20 }) * c.shards);
  return shardScenarioSchema.parse({
    label: "your setup",
    seed: c.seed,
    shards: c.shards,
    steps: [rate, rate],
    hot: { share: c.share },
    cache: c.cache ? { ttlMs: TTL_MS } : null,
    copies: Math.min(c.copies, c.shards),
    // A read of the hot key, an ordinary key on its shard, and with a cache a later read of the hot key.
    follow: [
      { name: "Ben", atMs: 8000, kind: "hot" },
      { name: "Cara", atMs: 12_000, kind: "neighbor" },
      ...(c.cache ? [{ name: "Ana", atMs: 13_000, kind: "hot" as const }] : []),
    ],
  });
}

export type ShardReplay =
  | {
      ok: true;
      storyboard: Storyboard;
      checks: QuickCheck[];
      input: string;
      summary: { busiest: number; ordinary: number; broken: number; runs: number };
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

const fixWords = (s: ShardScenario) =>
  [s.cache ? "a cache" : "", s.copies > 1 ? `${s.copies} copies` : ""].filter(Boolean).join(" and ") ||
  "no fix";

function storyboardFor(c: ShardChoices, scenario: ShardScenario, range: ShardRange): StoryboardInput {
  const trace = hotKey([scenario], range);
  const last = trace.steps.length - 1;
  const setup = `${c.shards} shards, each finishing about 200 profile reads a second, get ${scenario.steps[0]} reads a second, 60% of what they can do together${c.share > 0 ? `, and ${Math.round(c.share * 100)}% of them are for ${HOT_KEY}` : ""}. A page gives up on a read after half a second. ${scenario.cache ? `A cache in front keeps each profile ${TTL_MS / 1000} seconds. ` : ""}${scenario.copies > 1 ? `${HOT_KEY} is split into ${scenario.copies} copies on different shards. ` : ""}Service times are illustrative.`;
  const scenes: StoryboardInput["scenes"] = [
    {
      id: "setup",
      caption: caption(
        `Your setup: ${c.shards} shards, ${Math.round(c.share * 100)}% for ${HOT_KEY}, ${fixWords(scenario)}`,
      ),
      narration: setup,
      durationInFrames: estimateDurationInFrames(setup),
      elements: [{ id: "system", type: "system-diagram" }],
    },
  ];
  trace.steps.slice(0, last).forEach((step, i) => {
    if (!step.key) return;
    const elements: StoryboardInput["scenes"][number]["elements"] =
      step.kind === "read"
        ? [
            { id: "system", type: "system-diagram" },
            { id: "read", type: "data-table", show: ["read"] },
          ]
        : [
            { id: "chart", type: "load-chart", label: "reads / s", labelUnit: "s" },
            { id: "metrics", type: "metrics", show: ["busiest", "others"] },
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
  const proof = trace.steps[last].sim!.shardProof!;
  scenes.push({
    id: "proof",
    caption: `Seeds ${range.seeds[0]}–${range.seeds[1]}: your setup broke a rule in ${proof.fixed} of ${proof.runs} runs`,
    narration: trace.steps[last].note,
    traceStep: last,
    durationInFrames: estimateDurationInFrames(trace.steps[last].note),
    elements: [
      { id: "metrics", type: "metrics", show: ["no-fix", "cache", "copies"] },
      {
        id: "answer",
        type: "result",
        title: "Runs breaking a rule (yours)",
        showsAnswer: true,
        detail: `Seeds ${range.seeds[0]}–${range.seeds[1]}, ${c.shards} shards, ${Math.round(c.share * 100)}% hot, 60% load`,
        tone: proof.fixed === 0 ? "success" : "info",
      },
    ],
  });
  return {
    id: "hot-key-your-scenario",
    title: "Your scenario",
    concept: "Sharding & hot keys",
    category: "system-design",
    summary: "The learner's own shards, hot-key share, cache, and copies, simulated and replayed.",
    exampleSource: "problem-native",
    takeaway: {
      pattern: "Shard by hashing the key, then spread the hot key",
      summary: "Hash mod the shard count spreads keys; a cache or copies spread a hot key, at a cost.",
      timeComplexity: "One hash and one mod per read",
      spaceComplexity: "One entry per copy of the hot key",
      whenToUse: [],
    },
    trace: { problem: LESSON, args: [[scenario], range] },
    scenes,
  };
}

export function encodeShardChoices(c: ShardChoices): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function buildShardReplay(c: ShardChoices): ShardReplay {
  let scenario: ShardScenario;
  try {
    scenario = toShardScenario(c);
  } catch {
    return { ok: false, message: "These settings can't be simulated." };
  }
  const range: ShardRange = { seeds: PROOF_SEEDS, shards: [c.shards], shares: [c.share], load: LOAD };
  const checked = checkReplay(storyboardFor(c, scenario, range));
  if (!checked.storyboard) {
    if (typeof console !== "undefined") console.warn("[scenario] refused:", checked.problems);
    return { ok: false, message: TOO_BIG };
  }
  const trace = hotKey([scenario], range);
  const checks = buildQuickChecks(checked.storyboard, trace);
  const valid = validateQuickChecks(checked.storyboard, trace, checks).length === 0;
  const proof = trace.steps.at(-1)!.sim!.shardProof!;
  const run = simulateShards({ ...scenario, record: false });
  return {
    ok: true,
    storyboard: checked.storyboard,
    checks: valid ? checks : [],
    input: encodeShardChoices(c),
    summary: {
      busiest: Math.round(Math.max(...run.windows.flatMap((w) => w.shards.map((x) => x.utilization))) * 100),
      ordinary: Math.round(Math.min(...run.windows.map(ordinaryShare)) * 100),
      broken: proof.fixed,
      runs: proof.runs,
    },
  };
}
