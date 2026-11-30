import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { storyboards } from "@/content/storyboards";
import { getLesson, getLessons, getLessonStoryboard } from "@/lib/catalog/repository";
import { buildQuickChecks, validateQuickChecks } from "@/lib/quickcheck";
import { clearWait, waitOptions } from "@/lib/quickcheck/schema";
import {
  noCrash,
  nothingLostOrLate,
  onFull,
  queueScenarioSchema,
  simulateQueue,
  type QueueScenarioInput,
} from "@/lib/sim/queues";
import {
  BOUNDS,
  buildQueueReplay,
  CONSUMERS,
  DEFAULT_QUEUE_CHOICES,
  LENGTHS,
  POLICIES,
  SURGES,
} from "@/lib/sim/queue-scenario";
import { validateStoryboard, type Scene, type Storyboard } from "@/lib/storyboard";
import { runTrace } from "@/lib/traces";
import { describeStep } from "@/lib/traces/describe";
import { QUEUE_SETUPS, queueRuns, type QueueRange } from "@/lib/traces/system-design/runaway-queue";
import { buildStepContext } from "@/lib/tutor/context";
import { sceneFitProblems } from "@/video/fit/scene";
import { textMetrics } from "@/video/text";

const KEY = "queues/runaway-queue";
const lesson = getLesson("queues", "runaway-queue")!;
const storyboard = getLessonStoryboard(lesson)!;
const [replays, range] = lesson.replays[0].args as [QueueScenarioInput[], QueueRange];
const trace = runTrace(KEY, lesson.replays[0].args);
const base: QueueScenarioInput = { label: "test", seed: 1, bound: null };
const run = (s: Partial<QueueScenarioInput>) => simulateQueue({ ...base, record: false, ...s });

describe("the queue simulation", () => {
  it("replays a scenario exactly, and the same uploads arrive whatever the queue does", () => {
    const once = () => simulateQueue({ ...base, follow: replays[0].follow });
    expect(JSON.stringify(once())).toBe(JSON.stringify(once()));
    // Windows after the last upload (a held upload's timer can outlast it) are empty either way.
    const uploads = (s: Partial<QueueScenarioInput>) => {
      const counts = run(s).windows.map((w) => w.uploads);
      while (counts.at(-1) === 0) counts.pop();
      return counts;
    };
    const reject = uploads({ bound: 100, policy: "reject" });
    expect(uploads({ bound: 100, policy: "block" })).toEqual(reject);
    expect(uploads({ bound: 100, policy: "drop-oldest" })).toEqual(reject);
    // Without a bound the run ends at the crash; every whole window before it saw the same uploads.
    const none = uploads({});
    expect(none.slice(0, -1)).toEqual(reject.slice(0, none.length - 1));
  });

  it("delivers the labeled upload rates", () => {
    const calm = run({ surge: { fromMs: 0, durationMs: 0, rps: 1 }, afterMs: 60_000 });
    expect(Math.abs(calm.uploads / 60 - 12) / 12).toBeLessThan(0.05);
    const surge = run({ surge: { fromMs: 0, durationMs: 60_000, rps: 30 }, afterMs: 0, bound: 100 });
    expect(Math.abs(surge.uploads / 60 - 30) / 30).toBeLessThan(0.03);
  });

  it("no bound: the queue grows about 10 jobs a second, jobs come out late, then the process crashes and loses everything it held", () => {
    const r = run({});
    expect([r.crashAt, r.lost, r.maxMemoryMb]).toEqual([46049, 449, 513]);
    expect(r.firstLateAt).toBeLessThan(r.crashAt!);
    expect(r.late).toBe(200);
    expect(noCrash(r) || nothingLostOrLate(r)).toBe(false);
    // Little's law: between 15 s and 35 s the queue grew at about (30 − 20) jobs a second.
    const at = (s: number) => r.windows[s / 5].maxQueue;
    expect(Math.abs((at(35) - at(15)) / 20 - 10)).toBeLessThan(1.5);
  });

  it("Little's law: a job's wait to start is about the queue ahead of it divided by the workers' throughput", () => {
    const r = simulateQueue({ ...base, follow: [{ name: "Ana", atMs: 32_000 }] });
    const ana = r.events.find((e) => e.kind === "upload")!;
    if (ana.kind !== "upload") throw new Error("no upload");
    expect([ana.ahead, ana.waitedMs, ana.outcome]).toEqual([263, 13127, "late"]);
    expect(Math.abs(ana.waitedMs! - (ana.ahead / 20) * 1000) / ana.waitedMs!).toBeLessThan(0.05);
    const ben = simulateQueue({ ...base, follow: [{ name: "Ben", atMs: 40_000 }] }).events.find(
      (e) => e.kind === "upload",
    )!;
    expect(ben.kind === "upload" && [ben.waitedMs, ben.outcome]).toEqual([undefined, "lost"]);
  });

  it("each policy keeps the queue at its bound and memory safe, and costs something different", () => {
    const costs = POLICIES.map((policy) => run({ bound: 100, policy }));
    for (const r of costs) expect([r.crashAt, r.maxQueue, r.maxMemoryMb]).toEqual([undefined, 100, 168]);
    const [reject, block, drop] = costs;
    expect([reject.rejected, reject.late, reject.inTime]).toEqual([509, 0, 1415]);
    expect([drop.dropped, drop.late, drop.inTime]).toEqual([509, 0, 1415]);
    // Block moves the wait upstream: uploads held up to the 5 s timeout, and jobs late from their upload.
    expect([block.abandoned, block.late, block.rejected, block.dropped]).toEqual([409, 727, 0, 0]);
    expect(block.maxHeldMs).toBeLessThanOrEqual(5000);
    expect(nothingLostOrLate(reject) && nothingLostOrLate(drop)).toBe(true);
    expect(nothingLostOrLate(block)).toBe(false);
  });

  it("decides a full queue's upload by policy, and drop-oldest removes the oldest queued job", () => {
    expect([
      onFull(null, "reject", 999),
      onFull(100, "reject", 99),
      onFull(100, "reject", 100),
      onFull(100, "block", 100),
      onFull(100, "drop-oldest", 100),
    ]).toEqual(["queued", "queued", "rejected", "blocked", "dropped-oldest"]);
    const r = simulateQueue({ ...base, ...replays[2] });
    for (const e of r.events)
      if (e.kind === "upload" && e.decision === "dropped-oldest") expect(e.dropped).toBe(e.state.oldest);
  });

  it("follows Ana and Ben (no bound), Cara (reject), and Dev (drop oldest)", () => {
    const follow = (i: number) =>
      simulateQueue({ ...base, ...replays[i] }).events.flatMap((e) =>
        e.kind === "upload" ? [`${e.person} ${e.job} ${e.decision} ${e.outcome}`] : [],
      );
    expect(follow(0)).toEqual(["Ana J855 queued late", "Ben J1088 queued lost"]);
    expect(follow(1)).toEqual(["Cara J493 rejected rejected"]);
    expect(follow(2)).toEqual(["Dev J634 dropped-oldest dropped"]);
  });
});

describe("the rules over the stated range (seeds 1–10 × 24/30/36 uploads a second × 20/40/60 s × 3/4/6 workers)", () => {
  const first = queueScenarioSchema.parse(replays[0]);

  it("is the range the lesson states", () => {
    expect(range).toEqual({
      seeds: [1, 10],
      surges: [24, 30, 36],
      lengths: [20000, 40000, 60000],
      consumers: [3, 4, 6],
    });
    expect(replays.map((r) => [r.label, r.bound, r.policy])).toEqual([
      ["no bound", null, undefined],
      ["reject", 100, "reject"],
      ["drop oldest", 100, "drop-oldest"],
    ]);
  });

  it("no bound crashes or loses jobs; block keeps memory safe but finishes jobs late; reject and drop-oldest never break a rule", () => {
    const setup = (i: number) => queueRuns(first, QUEUE_SETUPS[i], range);
    expect(QUEUE_SETUPS.map((x) => x.name)).toEqual(["no bound", "reject", "block", "drop oldest"]);
    expect(setup(0)).toEqual({ runs: 270, rule1: 85, rule2: 169, broken: 169 });
    expect(setup(1)).toEqual({ runs: 270, rule1: 0, rule2: 0, broken: 0 });
    expect(setup(2)).toEqual({ runs: 270, rule1: 0, rule2: 158, broken: 158 });
    expect(setup(3)).toEqual({ runs: 270, rule1: 0, rule2: 0, broken: 0 });
    // Short, small surges against 6 workers clear on their own, even with no bound.
    expect(queueRuns(first, QUEUE_SETUPS[0], { ...range, surges: [24], consumers: [6] }).broken).toBe(0);
  });

  it("the lesson's trace ends with that proof for all four setups, stated with its conditions", () => {
    const last = trace.steps.at(-1)!;
    const p = last.sim!.queueProof!;
    expect(p.setups.map((x) => [x.name, x.rule1, x.rule2])).toEqual([
      ["no bound", 85, 169],
      ["reject", 0, 0],
      ["block", 0, 158],
      ["drop oldest", 0, 0],
    ]);
    expect([p.runs, p.fixed, trace.answerDisplay]).toEqual([270, 0, "0 of 270"]);
    expect(last.note).toMatch(/a thumbnail is useful for 10 s after its upload/);
  });
});

describe("the lesson", () => {
  it("keys the story's beats", () => {
    expect(trace.steps.flatMap((s, i) => (s.key ? [`${i}:${s.kind}`] : []))).toEqual([
      "6:upload",
      "10:window",
      "13:crash",
      "19:upload",
      "31:upload",
      "37:policies",
      "38:sizing",
      "39:proof",
    ]);
  });

  it("measures the growing queue, the crash, each policy's cost, and the bound's size", () => {
    const m = (step: number) => trace.steps[step].sim!.metrics.map((x) => `${x.id} ${x.value}`);
    expect(m(10)).toEqual(["queued 423", "memory 491/512 MB", "wait 21 s", "late 100"]);
    expect(trace.steps[13].note).toMatch(
      /the 449 jobs it held, queued or in progress, are lost, Ben's among them/,
    );
    const rows = (step: number) => trace.steps[step].sim!.tables[0].rows.map((r) => r.cells.join(" "));
    expect(rows(37)).toEqual([
      "no bound 449 lost, crash",
      "reject 509 rejected",
      "drop oldest 509 dropped",
      "block 727 late",
    ]);
    expect(rows(38)).toEqual([
      "100 · 168 MB 0 of 10",
      "200 · 268 MB 10 of 10 late",
      "494 · 562 MB 10 of 10 crash",
    ]);
    expect(trace.steps[37].sim!.queuePolicies!.costs.find((c) => c.policy === "block")!.abandoned).toBe(409);
  });

  it("has a storyboard that passes the validator and fits every player size", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    for (const width of [343, 500, 640, 1280])
      for (const scene of storyboard.scenes)
        expect(sceneFitProblems(scene.elements, textMetrics(width)), `${scene.id} at ${width}`).toEqual([]);
  });

  it("states the range and conditions, when each policy fits, the retry storm, and what isn't simulated", () => {
    const closing = storyboard.scenes.at(-1)!;
    const card = closing.elements.find((e) => e.type === "result");
    expect(card?.type === "result" && card.detail).toBe(
      "Seeds 1–10 × 24/30/36 per s × 20/40/60 s × 3/4/6 workers",
    );
    expect(closing.narration).toMatch(/a thumbnail is useful for 10 seconds after its upload/);
    expect(storyboard.scenes[0].narration).toMatch(/Service times and memory are illustrative/);
    const policies = storyboard.scenes.find((s) => s.id === "policies")!.narration;
    expect(policies).toMatch(/reject[^.]*use it when every job matters and the client can retry/i);
    expect(policies).toMatch(/only fresh data matters, like a live dashboard/);
    expect(policies).toMatch(/only when the producer can genuinely slow down without a user waiting/);
    expect(storyboard.scenes.find((s) => s.id === "cara")!.narration).toMatch(
      /retried at once, they'd recreate a retry storm, so retries need backoff and a retry budget/,
    );
    expect(storyboard.scenes.find((s) => s.id === "ana")!.narration).toMatch(/Little's law/);
    expect(lesson.fix).toMatch(/autoscaling/);
    expect(lesson.fix).toMatch(/durable queue/);
    expect(lesson.proofScope).toMatch(/Service times and memory are illustrative/);
  });

  it("links the retry storm lesson with a reason, and every lesson's related lessons resolve", () => {
    expect(lesson.relatedLessons.map((r) => `${r.topicSlug}/${r.slug}`)).toEqual(["idempotency/retry-storm"]);
    expect(lesson.relatedLessons[0].reason).toMatch(/backoff and a budget/);
    for (const l of getLessons())
      for (const r of l.relatedLessons) {
        expect(getLesson(r.topicSlug, r.slug), `${l.slug} → ${r.slug}`).toBeDefined();
        expect(`${r.topicSlug}/${r.slug}`).not.toBe(`${l.topicSlug}/${l.slug}`);
      }
    // Only where the connection is real: some lessons link none.
    expect(
      Object.fromEntries(getLessons().map((l) => [l.slug, l.relatedLessons.map((r) => r.slug).join(" ")])),
    ).toEqual({
      "charged-twice": "retry-storm",
      "one-server": "slow-server",
      "slow-server": "one-server hanging-dependency",
      "vanished-comment": "stale-price",
      "lost-update": "stale-price",
      "stale-price": "stampede vanished-comment lost-update",
      stampede: "stale-price",
      "retry-storm": "charged-twice runaway-queue",
      "hanging-dependency": "slow-server",
      "runaway-queue": "retry-storm",
      "noisy-client": "retry-storm runaway-queue",
      "hot-key": "one-server stale-price stampede",
    });
  });

  it("asks Ana's wait, Cara's fate, and which job drop-oldest removes, each proven from the record", () => {
    const checks = buildQuickChecks(storyboard, trace);
    expect(checks.map((c) => `${c.sceneId} ${c.claim.kind}:${c.options[c.answer]}`)).toEqual([
      "ana queue-wait:Over 10 s",
      "cara full-queue:It's rejected at once",
      "dev drop-which:J534, the oldest queued",
    ]);
    expect(validateQuickChecks(storyboard, trace, checks)).toEqual([]);
    const wrong = checks.map((c) => ({ ...c, answer: (c.answer + 1) % c.options.length }));
    const issues = validateQuickChecks(storyboard, trace, wrong).join("\n");
    for (const c of checks) expect(issues).toContain(`quick check "${c.id}": the answer`);
  });

  it("asks roughly how long only when the numbers on screen settle it with a clear margin and match what happened", () => {
    expect(waitOptions(10_000)).toEqual(["Under 5 s", "5 s to 10 s", "Over 10 s"]);
    expect(clearWait(263, 4, 200, 13127, 10_000)).toBe(2);
    // Too close to the deadline to call, or an estimate that disagrees with the wait that happened.
    expect(clearWait(210, 4, 200, 10500, 10_000)).toBeUndefined();
    expect(clearWait(263, 4, 200, 7000, 10_000)).toBeUndefined();
  });

  it("the validator recomputes each answer: a wait off the estimate, a margin too close, a policy disobeyed, a wrong drop", () => {
    const checks = buildQuickChecks(storyboard, trace);
    const issues = (change: (t: typeof trace) => void) => {
      const broken = structuredClone(trace);
      change(broken);
      return validateQuickChecks(storyboard, broken, checks).join("\n");
    };
    expect(issues((t) => void (t.steps[6].sim!.queueJob!.waitedMs = 3000))).toMatch(
      /disagrees with what happened/,
    );
    expect(issues((t) => void (t.steps[6].sim!.queueJob!.ahead = 210))).toMatch(/don't settle the wait/);
    expect(issues((t) => void (t.steps[19].sim!.queueJob!.decision = "blocked"))).toMatch(
      /didn't get what the policy decides/,
    );
    expect(issues((t) => void (t.steps[19].sim!.queueJob!.ahead = 90))).toMatch(/isn't full/);
    expect(issues((t) => void (t.steps[31].sim!.queueJob!.dropped = "J600"))).toMatch(/wasn't the oldest/);
  });

  it("names only what's on screen in its questions", () => {
    const fixed = new Set(
      "job joins queued jobs and the workers finish a second roughly how long will it wait to start under s to over queue is full of what happens upload it's rejected at once waits for room queued oldest dropped arrives which does drop-oldest remove the one arriving random 5 10".split(
        " ",
      ),
    );
    const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? [];
    const text = (scenes: Scene[]) =>
      new Set(words(JSON.stringify(scenes.map((s) => [s.caption, s.elements]))));
    for (const c of buildQuickChecks(storyboard, trace)) {
      const at = storyboard.scenes.findIndex((s) => s.id === c.sceneId);
      const seen = text(storyboard.scenes.slice(at - 1, at + 1));
      for (const w of words([c.prompt, ...c.options].join(" ")))
        expect(fixed.has(w) || seen.has(w), `${c.sceneId}: "${w}"`).toBe(true);
    }
  });

  it("the growth story's questions aren't asked of this lesson's windows", () => {
    const kinds = buildQuickChecks(storyboard, trace).map((c) => c.claim.kind);
    expect(kinds).not.toContain("p99-trend");
    expect(kinds).not.toContain("saturates-first");
  });

  it("grounds the tutor in the queue, the policy, and the proof, without giving away a job's fate", () => {
    const scene = storyboard.scenes.find((s) => s.traceStep === 31)!;
    const ctx = buildStepContext(KEY, scene.id)!;
    expect(ctx.text).toContain("The queue ate all the memory");
    expect(ctx.text).toContain(
      "Dev's upload J634 arrives with 100 jobs queued ahead of it (queue bounded at 100, policy when full: drop-oldest); the oldest queued job J534 is dropped and it is queued",
    );
    const ana = describeStep(trace.steps[6], 6);
    expect(ana).toContain("Ana's upload J855 arrives with 263 jobs queued ahead of it (queue with no limit)");
    expect(ana).not.toMatch(/13127|late|lost/);
    expect(describeStep(trace.steps[39], 39)).toContain(
      "block: crashed in 0, lost or late jobs in 158 of 270",
    );
  }, 60_000);

  it("links no DSA pattern", () => {
    expect(lesson.relatedPatterns).toEqual([]);
  });
});

describe("the validator rejects a story that disagrees with the simulation", () => {
  type Mutable = Storyboard & {
    scenes: (Storyboard["scenes"][number] & { elements: Record<string, unknown>[] })[];
  };
  const mutate = (change: (sb: Mutable) => void) => {
    const copy = structuredClone(storyboard) as Mutable;
    change(copy);
    return validateStoryboard(copy)
      .issues.map((i) => i.message)
      .join("\n");
  };
  const el = <T>(sb: Mutable, scene: string, type: string) =>
    sb.scenes.find((s) => s.id === scene)!.elements.find((e) => e.type === type) as unknown as T;

  it("a crash drawn without the loss, and a window with thumbnails in time", () => {
    type Seq = { rows: { kind: string; text?: string; tone?: string }[] };
    expect(
      mutate((sb) => {
        el<Seq>(sb, "crash", "sequence").rows.find((r) => r.text?.startsWith("✕ out of memory"))!.text =
          "✓ all fine";
      }),
    ).toMatch(/sequence doesn't match/);
    expect(
      mutate((sb) => {
        el<{ windows: { served: number }[] }>(sb, "climbing", "load-chart").windows.at(-1)!.served = 20;
      }),
    ).toMatch(/load chart doesn't match/);
  }, 60_000);

  it("a smaller queue, a policy that loses nothing, a proof claiming a different count, and a skipped beat", () => {
    type Tables = { tables: { rows: { cells: string[] }[] }[] };
    expect(
      mutate((sb) => {
        el<Tables>(sb, "ana", "data-table").tables[0].rows[0].cells[1] = "20 jobs";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<Tables>(sb, "policies", "data-table").tables[0].rows[3].cells[1] = "0 late";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<{ value: string }>(sb, "proof", "result").value = "0 of 90";
      }),
    ).toMatch(/must display exactly "0 of 270"/);
    expect(mutate((sb) => void (sb.scenes = sb.scenes.filter((s) => s.id !== "sizing")))).toMatch(
      /Key trace step 38 \(sizing\) is not shown/,
    );
  }, 60_000);
});

describe("your own scenario", () => {
  it("every combination of surge, length, workers, bound, and policy builds a checked replay that fits every width", () => {
    let n = 0;
    for (const surgeRps of SURGES)
      for (const lengthMs of LENGTHS)
        for (const consumers of CONSUMERS)
          for (const bound of BOUNDS)
            for (const policy of bound === null ? (["reject"] as const) : POLICIES) {
              n++;
              const choices = { ...DEFAULT_QUEUE_CHOICES, surgeRps, lengthMs, consumers, bound, policy };
              const r = buildQueueReplay(choices);
              expect(r.ok, JSON.stringify(choices)).toBe(true);
              if (!r.ok) continue;
              for (const width of [343, 500, 640, 1280])
                for (const scene of r.storyboard.scenes)
                  expect(sceneFitProblems(scene.elements, textMetrics(width))).toEqual([]);
              const t = runTrace(KEY, r.storyboard.trace!.args);
              expect(validateQuickChecks(r.storyboard, t, r.checks)).toEqual([]);
              expect(r.checks.length).toBeGreaterThan(0);
              // A bound of 100 with reject or drop-oldest never breaks a rule over the seeds.
              if (bound === 100 && policy !== "block") expect(r.summary.broken).toBe(0);
            }
    expect(n).toBe(270);
  }, 300_000);
});

describe("existing lessons and videos are unchanged", () => {
  it("every storyboard file but this lesson's is byte-identical", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".json")) files.push(p);
      }
    };
    walk("src/content/storyboards/generated");
    const later = [`queues${path.sep}runaway-queue`, `rate-limiting${path.sep}noisy-client`, `sharding${path.sep}hot-key`];
    const existing = files.filter((f) => !later.some((l) => f.includes(l))).sort();
    const h = createHash("sha256");
    for (const f of existing) h.update(f).update(readFileSync(f));
    expect([existing.length, h.digest("hex").slice(0, 16)]).toEqual([111, "74a98d1916e117ef"]);
  });

  it("every existing video resolves to exactly the same storyboard", () => {
    const h = createHash("sha256");
    const ids = storyboards
      .map((s) => s.id)
      .filter((id) => !["queues-runaway-queue", "rate-limiting-noisy-client", "sharding-hot-key"].includes(id))
      .sort();
    for (const id of ids) h.update(id).update(JSON.stringify(storyboards.find((s) => s.id === id)));
    expect([ids.length, h.digest("hex").slice(0, 16)]).toEqual([112, "89c7563911592db1"]);
  });

  it("the nine earlier lessons' traces are byte-identical", () => {
    const hash = (topic: string, slug: string) =>
      createHash("sha256")
        .update(JSON.stringify(runTrace(`${topic}/${slug}`, getLesson(topic, slug)!.replays[0].args)))
        .digest("hex")
        .slice(0, 16);
    expect(hash("idempotency", "charged-twice")).toBe("a9629989cdea67d3");
    expect(hash("estimates", "one-server")).toBe("23fe936ce8c1da31");
    expect(hash("load-balancing", "slow-server")).toBe("fe0066504d944a98");
    expect(hash("replication", "vanished-comment")).toBe("3ba57e32b2427a19");
    expect(hash("consistency", "lost-update")).toBe("0fd36a67832e499e");
    expect(hash("caching", "stale-price")).toBe("8d44bdf4b4609dac");
    expect(hash("caching", "stampede")).toBe("140a6a1171fcd0ee");
    expect(hash("idempotency", "retry-storm")).toBe("e83245ef09df6d32");
    expect(hash("timeouts", "hanging-dependency")).toBe("c6f981815baf4966");
  }, 60_000);
});
