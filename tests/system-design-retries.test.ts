import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { storyboards } from "@/content/storyboards";
import { getLesson, getLessonStoryboard } from "@/lib/catalog/repository";
import { buildQuickChecks, clearFinish, validateQuickChecks } from "@/lib/quickcheck";
import {
  amplificationHolds,
  recoveryHolds,
  retryMaxWait,
  retryScenarioSchema,
  retryWait,
  simulateRetries,
  type RetryScenarioInput,
} from "@/lib/sim/retries";
import {
  buildRetryReplay,
  DEFAULT_RETRY_CHOICES,
  BASES,
  POLICY_CHOICES,
  RATES,
  RETRY_COUNTS,
  SLOWDOWNS,
} from "@/lib/sim/retry-scenario";
import { validateStoryboard, type Scene, type Storyboard } from "@/lib/storyboard";
import { runTrace } from "@/lib/traces";
import { describeStep } from "@/lib/traces/describe";
import { RETRY_SETUPS, retryRuns, type RetryRange } from "@/lib/traces/system-design/retry-storm";
import { buildStepContext } from "@/lib/tutor/context";
import { sceneFitProblems } from "@/video/fit/scene";
import { textMetrics } from "@/video/text";

const KEY = "idempotency/retry-storm";
const lesson = getLesson("idempotency", "retry-storm")!;
const storyboard = getLessonStoryboard(lesson)!;
const [replays, range] = lesson.replays[0].args as [RetryScenarioInput[], RetryRange];
const trace = runTrace(KEY, lesson.replays[0].args);
const base: RetryScenarioInput = { label: "test", seed: 1, rps: 100, policy: "immediate", budget: false };
const run = (s: Partial<RetryScenarioInput>) => simulateRetries({ ...base, record: false, ...s });
/** Windows from `from` s on, as [real, retries, answered in time]. */
const windows = (r: ReturnType<typeof simulateRetries>, from: number, to: number) =>
  r.windows.filter((w) => w.fromMs >= from * 1000 && w.fromMs < to * 1000);

describe("the retry simulation", () => {
  it("replays a scenario exactly, and arrivals don't depend on the retry policy", () => {
    const once = () => simulateRetries({ ...base, followAtMs: 4400 });
    expect(JSON.stringify(once())).toBe(JSON.stringify(once()));
    // The arrivals stream is independent of every other draw: the same users arrive whatever the clients do.
    const real = (s: Partial<RetryScenarioInput>) => run(s).windows.map((w) => w.originals);
    expect(real({ policy: "jitter", budget: true })).toEqual(real({}));
    expect(real({ shed: true })).toEqual(real({}));
  });

  it("delivers the labeled traffic", () => {
    for (const rps of [60, 100, 120]) {
      const r = simulateRetries({
        ...base,
        rps,
        afterMs: 30_000,
        slow: { fromMs: 0, durationMs: 0, factor: 1 },
      });
      expect(Math.abs(r.users / 30 - rps) / rps).toBeLessThan(0.03);
    }
  });

  it("retrying at once: the service gets about 5× the real traffic, every worker busy, and nobody answered, long after the slowdown", () => {
    const r = run({});
    expect(r.maxAmplification).toBeGreaterThan(4.5);
    // 2–10 s after the slowdown ended (5 s): no answer arrives in time, yet the workers are flat out finishing
    // requests whose callers have given up.
    for (const w of windows(r, 7, 15)) {
      expect([w.goodput, w.utilization]).toEqual([0, 1]);
      expect(w.retries).toBeGreaterThan(2 * w.originals);
      expect(w.wasted).toBeGreaterThan(150);
    }
    expect(r.recoveredAfterMs).toBeUndefined();
    expect(recoveryHolds(r)).toBe(false);
    expect(amplificationHolds(r)).toBe(false);
  });

  it("backoff and backoff with jitter alone still storm; a budget alone recovers", () => {
    for (const policy of ["backoff", "jitter"] as const) {
      const r = run({ policy });
      expect(r.recoveredAfterMs, policy).toBeUndefined();
      expect(r.maxAmplification, policy).toBeGreaterThan(4);
    }
    for (const policy of ["immediate", "jitter"] as const) {
      const r = run({ policy, budget: true });
      expect(r.recoveredAfterMs, policy).toBe(0);
      expect(r.maxAmplification, policy).toBeLessThan(1.25);
      expect(recoveryHolds(r) && amplificationHolds(r), policy).toBe(true);
    }
  });

  it("the budget keeps retries to about 10% of real requests, and refused users fail at once", () => {
    const r = run({ policy: "jitter", budget: true });
    expect(r.retries).toBeLessThanOrEqual(Math.ceil(0.1 * r.users) + 10);
    expect(r.refused).toBe(97);
    expect(r.failAfterMs).toBeLessThan(1200);
  });

  it("waits: none at once, exactly 100 ms × 2^k with backoff, a random time up to it with jitter", () => {
    expect([1, 2, 3].map((k) => retryWait("immediate", 100, k, 0.7))).toEqual([0, 0, 0]);
    expect([1, 2, 3].map((k) => retryWait("backoff", 100, k, 0.7))).toEqual([200, 400, 800]);
    expect([1, 2, 3].map((k) => retryMaxWait("jitter", 100, k))).toEqual([200, 400, 800]);
    for (let d = 0; d < 1; d += 0.05) expect(retryWait("jitter", 100, 2, d)).toBeLessThanOrEqual(400);
    const waits = simulateRetries({ ...base, policy: "jitter", followAtMs: 4400 }).events.flatMap((e) =>
      e.kind === "wait" ? [[e.waitMs, e.maxMs]] : [],
    );
    for (const [w, max] of waits) expect(w).toBeLessThanOrEqual(max);
  });

  it("shedding drops requests whose caller has given up instead of doing them", () => {
    const r = run({ shed: true });
    expect(r.windows.reduce((n, w) => n + w.shed, 0)).toBe(24);
    expect(r.recoveredAfterMs).toBe(0);
  });

  it("follows one user through every attempt, recording what became of each", () => {
    const events = simulateRetries({ ...base, followAtMs: 4400 }).events;
    const sends = events.flatMap((e) =>
      e.kind === "send" ? [`${e.request}#${e.attempt} ${e.outcome}`] : [],
    );
    expect(sends).toEqual(["R426#0 late", "R602#1 late", "R880#2 late", "R1268#3 late"]);
    expect(events.some((e) => e.kind === "user" && !e.answered && e.attempts === 4)).toBe(true);
    const fixed = simulateRetries({ ...base, policy: "jitter", budget: true, followAtMs: 4400 }).events;
    expect(
      fixed.flatMap((e) => (e.kind === "send" ? [`${e.request}#${e.attempt} ${e.outcome}`] : [])),
    ).toEqual(["R426#0 late", "R550#1 answered"]);
  });
});

describe("the rules over the stated range (seeds 1–10 × 1, 2, 4 s slowdowns × 60/80/100 requests a second)", () => {
  const first = retryScenarioSchema.parse(replays[0]);

  it("is the range the lesson states", () => {
    expect(range).toEqual({ seeds: [1, 10], slowdowns: [1000, 2000, 4000], rps: [60, 80, 100] });
    expect(replays.map((r) => [r.policy, r.budget, r.rps, r.retries])).toEqual([
      ["immediate", false, 100, 3],
      ["jitter", true, 100, 3],
    ]);
  });

  it("retrying at once and backoff with jitter alone break the rules; the budget, with or without jitter, never", () => {
    const setup = (policy: "immediate" | "jitter", budget: boolean) =>
      retryRuns(first, { policy, budget }, range);
    expect(setup("immediate", false)).toEqual({ runs: 90, rule1: 36, rule2: 39, broken: 39 });
    expect(setup("jitter", false)).toEqual({ runs: 90, rule1: 36, rule2: 41, broken: 41 });
    expect(setup("immediate", true)).toEqual({ runs: 90, rule1: 0, rule2: 0, broken: 0 });
    expect(setup("jitter", true)).toEqual({ runs: 90, rule1: 0, rule2: 0, broken: 0 });
  });

  it("past the range the budget alone isn't enough: at 120 a second with a 4 s slowdown no seed recovers within 5 s, and one not within 10 s; with shedding, all within 1 s", () => {
    const heavy = { ...base, rps: 120, slow: { fromMs: 3000, durationMs: 4000, factor: 4 } };
    const budget = Array.from({ length: 10 }, (_, k) =>
      run({ ...heavy, seed: k + 1, policy: "jitter", budget: true }),
    );
    expect(budget.every((r) => !recoveryHolds(r))).toBe(true);
    expect(budget.some((r) => r.recoveredAfterMs === undefined)).toBe(true);
    for (let seed = 1; seed <= 10; seed++)
      expect(
        run({ ...heavy, seed, policy: "jitter", budget: true, shed: true }).recoveredAfterMs,
      ).toBeLessThanOrEqual(1000);
  });

  it("the lesson's trace ends with that proof for all four setups, stated with its conditions", () => {
    const last = trace.steps.at(-1)!;
    const p = last.sim!.retryProof!;
    expect(p.setups.map((x) => [x.name, x.rule1, x.rule2])).toEqual([
      ["no fix", 36, 39],
      ["backoff + jitter", 36, 41],
      ["budget", 0, 0],
      ["both", 0, 0],
    ]);
    expect(RETRY_SETUPS.map((x) => x.name)).toEqual(p.setups.map((x) => x.name));
    expect([p.runs, p.fixed, trace.answerDisplay]).toEqual([90, 0, "0 of 90"]);
    expect(last.note).toMatch(/every client follows the policy and the budget is shared by all of them/);
  });
});

describe("the lesson", () => {
  it("keys the story's beats", () => {
    expect(trace.steps.flatMap((s, i) => (s.key ? [`${i}:${s.kind}`] : []))).toEqual([
      "3:send",
      "8:send",
      "19:window",
      "33:wait",
      "39:window",
      "43:shed",
      "44:cost",
      "45:proof",
    ]);
  });

  it("measures the storm after the slowdown, the recovery with the fix, shedding, and the cost", () => {
    const w = (step: number) => trace.steps[step].sim!.load!.windows.at(-1)!;
    expect([w(19).offered, w(19).served, w(19).saturated]).toEqual([402, 0, ["service"]]);
    expect(trace.steps[19].sim!.metrics.map((m) => `${m.id} ${m.value}`)).toEqual([
      "real 108",
      "retries 294",
      "goodput 0",
      "wasted 161",
      "util 100%",
    ]);
    expect([w(39).offered, w(39).served, w(39).saturated]).toEqual([99, 158, []]);
    expect(trace.steps[43].sim!.tables[0].rows.map((r) => r.cells.join(" "))).toEqual([
      "100/s · fixes 1.0 s",
      "100/s · +shed at once",
      "120/s · fixes not in 10 s",
      "120/s · +shed 1.0 s",
    ]);
    expect(trace.steps[44].sim!.tables[0].rows.map((r) => r.cells.join(" "))).toEqual([
      "answered 1410 vs 338",
      "refused retry 97 users",
      "would have won 1 of 97",
      "error after 1.1 s vs 4.0 s",
    ]);
  });

  it("measures backoff on its own at longer bases: it helps when its waits are comparable to the outage, but doesn't limit retries", () => {
    const step = trace.steps[33];
    expect(step.sim!.tables.find((t) => t.id === "backoff")!.rows.map((r) => r.cells.join(" "))).toEqual([
      "100 ms 10 of 10",
      "500 ms 9 of 10",
      "1 s 7 of 10",
      "1 s + budget 0 of 10",
    ]);
    expect(step.note).toMatch(/helps most when its delays are comparable to the outage/);
    expect(step.note).toMatch(/with a slowdown of 4 s, a 1 s base breaks a rule in 10 of 10/);
    // The replay's own seed recovers fully with the longer bases, without a budget.
    for (const backoffMs of [500, 1000]) {
      const r = run({ policy: "jitter", backoffMs });
      expect([r.recoveredAfterMs, r.answered === r.users]).toEqual([0, true]);
    }
    const wait = storyboard.scenes.find((s) => s.id === "wait")!;
    expect(wait.narration).toMatch(/doesn't limit how many retries each client sends/);
    expect(lesson.fix).toMatch(/helps most when its waits are comparable to the outage/);
    expect(lesson.fix).not.toMatch(/On its own it doesn't end the storm/);
  }, 60_000);

  it("has a storyboard that passes the validator and fits every player size", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    for (const width of [343, 500, 640, 1280])
      for (const scene of storyboard.scenes)
        expect(sceneFitProblems(scene.elements, textMetrics(width)), `${scene.id} at ${width}`).toEqual([]);
  });

  it("states the range and the conditions on screen, and labels latencies illustrative", () => {
    const closing = storyboard.scenes.at(-1)!;
    const card = closing.elements.find((e) => e.type === "result");
    expect(card?.type === "result" && card.detail).toBe("Seeds 1–10 × 1, 2, 4 s slowdowns × 60/80/100 req/s");
    expect(closing.narration).toMatch(/every client follows the policy and shares the budget/);
    expect(storyboard.scenes[0].narration).toMatch(/Service times are illustrative/);
    expect(lesson.proofScope).toMatch(/Service times are illustrative/);
    expect(lesson.proofScope).toMatch(
      /at 120 a second with a 4-second slowdown, the budget alone doesn't recover/,
    );
  });

  it("asks finish in time, original or retry, and how long the wait is, each proven from the record", () => {
    const checks = buildQuickChecks(storyboard, trace);
    expect(checks.map((c) => `${c.sceneId} ${c.claim.kind}:${c.options[c.answer]}`)).toEqual([
      "first finish-in-time:No",
      "retry original-or-retry:A retry",
      "wait retry-wait:A random time up to 200 ms",
    ]);
    expect(validateQuickChecks(storyboard, trace, checks)).toEqual([]);
    const wrong = checks.map((c) => ({ ...c, answer: (c.answer + 1) % c.options.length }));
    const issues = validateQuickChecks(storyboard, trace, wrong).join("\n");
    for (const c of checks) expect(issues).toContain(`quick check "${c.id}": the answer`);
  });

  it("asks finish in time only with a clear margin from what's on screen, and its answer is what happened", () => {
    const step = trace.steps[3].sim!.retry!;
    // 82 ahead, 8 workers at ~200 ms: about 2.2 s against a 1 s timeout.
    expect([step.ahead, step.workers, step.serviceMs, step.outcome]).toEqual([82, 8, 200, "late"]);
    expect(clearFinish(82, 8, 200, 1000)).toBe(false);
    // R602 (177 ahead at ~50 ms, about 1.2 s) is too close to call, so it gets another question.
    expect(clearFinish(177, 8, 50, 1000)).toBeUndefined();
    const shown = storyboard.scenes.find((s) => s.id === "first")!;
    const table = shown.elements.find((e) => e.type === "data-table");
    const cells = table?.type === "data-table" ? table.tables[0].rows.map((r) => r.cells.join(" ")) : [];
    expect(cells).toEqual([
      "ahead of it 82 requests",
      "workers 8, 8 busy",
      "each request ~200 ms",
      "gives up after 1.0 s",
    ]);

    const checks = buildQuickChecks(storyboard, trace);
    const issues = (change: (t: typeof trace) => void) => {
      const broken = structuredClone(trace);
      change(broken);
      return validateQuickChecks(storyboard, broken, checks).join("\n");
    };
    // An outcome that disagrees with the numbers on screen, or numbers that don't settle it, is refused.
    expect(issues((t) => void (t.steps[3].sim!.retry!.outcome = "answered"))).toMatch(
      /disagrees with what happened/,
    );
    expect(issues((t) => void (t.steps[3].sim!.retry!.ahead = 40))).toMatch(/clear margin/);
    // The other two are recomputed too.
    expect(issues((t) => void (t.steps[8].sim!.retry!.attempt = 0))).toMatch(
      /doesn't match the user's earlier/,
    );
    expect(issues((t) => void (t.steps[33].sim!.retry!.waitMs = 250))).toMatch(/doesn't follow the policy/);
  });

  it("names only what's on screen in its questions", () => {
    const fixed = new Set(
      "joins the queue will it finish before gives up on from reaches service is an original request or a retry yes no client gave that how long does wait at once exactly random time up to ms"
        .split(" ")
        .concat(["it's"]),
    );
    const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
    const text = (scenes: Scene[]) =>
      new Set(words(JSON.stringify(scenes.map((s) => [s.caption, s.elements]))));
    for (const c of buildQuickChecks(storyboard, trace)) {
      const at = storyboard.scenes.findIndex((s) => s.id === c.sceneId);
      const seen = text(storyboard.scenes.slice(at - 1, at + 1));
      for (const w of words([c.prompt, ...c.options].join(" ")))
        if (!/^\d+$/.test(w)) expect(fixed.has(w) || seen.has(w), `${c.sceneId}: "${w}"`).toBe(true);
    }
  });

  it("the growth story's questions aren't asked of this lesson's windows", () => {
    const kinds = buildQuickChecks(storyboard, trace).map((c) => c.claim.kind);
    expect(kinds).not.toContain("p99-trend");
    expect(kinds).not.toContain("saturates-first");
  });

  it("grounds the tutor in Ana's request, the queue ahead of it, and the policy", () => {
    const scene = storyboard.scenes.find((s) => s.traceStep === 33)!;
    const ctx = buildStepContext(KEY, scene.id)!;
    expect(ctx.text).toContain("Retries made the outage worse");
    expect(ctx.text).toContain(
      "Ana's client (backoff with jitter from 100 ms, retry budget; gives up after 1000 ms): waits 165 ms (at most 200 ms) before retry 1",
    );
    expect(describeStep(trace.steps[3], 3)).toContain(
      "sends R426, the original request, with 82 requests ahead of it in the queue, 8 workers, about 200 ms per request now",
    );
    // The tutor isn't told what became of a request before the video shows it.
    expect(describeStep(trace.steps[3], 3)).not.toMatch(/late|wasted/);
    expect(describeStep(trace.steps[45], 45)).toContain(
      "budget: recovery rule broken in 0, traffic rule in 0 of 90",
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

  it("a retry drawn as answered, and a storm with answers in it", () => {
    type Seq = { rows: { kind: string; label?: string; status?: string }[] };
    expect(
      mutate((sb) => {
        el<Seq>(sb, "retry", "sequence").rows.find((r) => r.label === "Ana: R602")!.status = "delivered";
      }),
    ).toMatch(/sequence doesn't match/);
    expect(
      mutate((sb) => {
        el<{ windows: { served: number }[] }>(sb, "storm", "load-chart").windows.at(-1)!.served = 90;
      }),
    ).toMatch(/load chart doesn't match/);
  }, 60_000);

  it("a shorter queue ahead, a proof claiming a different count, and a skipped beat", () => {
    expect(
      mutate((sb) => {
        el<{ tables: { rows: { cells: string[] }[] }[] }>(
          sb,
          "first",
          "data-table",
        ).tables[0].rows[0].cells[1] = "8 requests";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<{ value: string }>(sb, "proof", "result").value = "0 of 80";
      }),
    ).toMatch(/must display exactly "0 of 90"/);
    expect(mutate((sb) => void (sb.scenes = sb.scenes.filter((s) => s.id !== "cost")))).toMatch(
      /Key trace step 44 \(cost\) is not shown/,
    );
  }, 60_000);
});

describe("your own scenario", () => {
  it("every combination of policy, backoff base, retries, slowdown, and traffic builds a checked replay that fits every width", () => {
    let n = 0;
    for (const policy of POLICY_CHOICES)
      for (const backoffMs of BASES)
        for (const retries of RETRY_COUNTS)
          for (const slowMs of SLOWDOWNS)
            for (const rps of RATES) {
              n++;
              const choices = { ...DEFAULT_RETRY_CHOICES, policy, backoffMs, retries, slowMs, rps };
              const r = buildRetryReplay(choices);
              expect(r.ok, JSON.stringify(choices)).toBe(true);
              if (!r.ok) continue;
              for (const width of [343, 500, 640, 1280])
                for (const scene of r.storyboard.scenes)
                  expect(sceneFitProblems(scene.elements, textMetrics(width))).toEqual([]);
              const t = runTrace(KEY, r.storyboard.trace!.args);
              expect(validateQuickChecks(r.storyboard, t, r.checks)).toEqual([]);
              expect(r.checks.length).toBeGreaterThan(0);
              // The budget never breaks a rule inside the lesson's range; retrying at once breaks one whenever the
              // slowdown turns into a storm.
              if (policy === "budget" && rps <= 100) expect(r.summary.broken).toBe(0);
              if (policy === "immediate" && retries === 3 && slowMs === 4000)
                expect(r.summary.broken).toBeGreaterThan(0);
            }
    expect(n).toBe(288);
  }, 180_000);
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
    // Later lessons add their own files (each pins the rest in its own test).
    const later = [
      `idempotency${path.sep}retry-storm`,
      `timeouts${path.sep}hanging-dependency`,
      `queues${path.sep}runaway-queue`,
      `rate-limiting${path.sep}noisy-client`,
      `sharding${path.sep}hot-key`,
    ];
    const existing = files.filter((f) => !later.some((l) => f.includes(l))).sort();
    const h = createHash("sha256");
    for (const f of existing) h.update(f).update(readFileSync(f));
    expect([existing.length, h.digest("hex").slice(0, 16)]).toEqual([109, "ce21e2b9e4c4612b"]);
  });

  it("every existing video resolves to exactly the same storyboard", () => {
    const h = createHash("sha256");
    const ids = storyboards
      .map((s) => s.id)
      .filter(
        (id) =>
          ![
            "idempotency-retry-storm",
            "timeouts-hanging-dependency",
            "queues-runaway-queue",
            "rate-limiting-noisy-client",
            "sharding-hot-key",
          ].includes(id),
      )
      .sort();
    for (const id of ids) h.update(id).update(JSON.stringify(storyboards.find((s) => s.id === id)));
    expect([ids.length, h.digest("hex").slice(0, 16)]).toEqual([110, "bb8708c1dbc57d60"]);
  });

  it("the seven earlier lessons' traces are byte-identical", () => {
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
  });
});
