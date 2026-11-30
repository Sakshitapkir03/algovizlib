import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { storyboards } from "@/content/storyboards";
import { getLesson, getLessonStoryboard } from "@/lib/catalog/repository";
import { buildQuickChecks, validateQuickChecks } from "@/lib/quickcheck";
import {
  breakerState,
  callReachesX,
  dependencyScenarioSchema,
  isolationHolds,
  recoveryHolds,
  simulateDependency,
  type DependencyScenarioInput,
} from "@/lib/sim/dependency";
import {
  buildDependencyReplay,
  DEFAULT_DEPENDENCY_CHOICES,
  HANGS,
  SHARES,
  TIMEOUTS,
} from "@/lib/sim/dependency-scenario";
import { validateStoryboard, type Scene, type Storyboard } from "@/lib/storyboard";
import { runTrace } from "@/lib/traces";
import { describeStep } from "@/lib/traces/describe";
import {
  DEPENDENCY_SETUPS,
  dependencyRuns,
  type DependencyRange,
} from "@/lib/traces/system-design/hanging-dependency";
import { buildStepContext } from "@/lib/tutor/context";
import { sceneFitProblems } from "@/video/fit/scene";
import { textMetrics } from "@/video/text";

const KEY = "timeouts/hanging-dependency";
const lesson = getLesson("timeouts", "hanging-dependency")!;
const storyboard = getLessonStoryboard(lesson)!;
const [replays, range] = lesson.replays[0].args as [DependencyScenarioInput[], DependencyRange];
const trace = runTrace(KEY, lesson.replays[0].args);
const base: DependencyScenarioInput = { label: "test", seed: 1, share: 0.2, timeoutMs: null, breaker: false };
const run = (s: Partial<DependencyScenarioInput>) => simulateDependency({ ...base, record: false, ...s });
const during = (r: ReturnType<typeof simulateDependency>) =>
  r.windows.filter((w) => w.fromMs >= 4000 && w.fromMs < 8000);

describe("the dependency simulation", () => {
  it("replays a scenario exactly, and arrivals don't depend on the setup", () => {
    const once = () => simulateDependency({ ...base, follow: replays[0].follow });
    expect(JSON.stringify(once())).toBe(JSON.stringify(once()));
    const arrivals = (s: Partial<DependencyScenarioInput>) => run(s).windows.map((w) => [w.plain, w.needsX]);
    expect(arrivals({ timeoutMs: 250, breaker: true })).toEqual(arrivals({}));
  });

  it("delivers the labeled traffic and mix", () => {
    const r = simulateDependency({
      ...base,
      afterMs: 30_000,
      hang: { fromMs: 0, durationMs: 0 },
      record: false,
    });
    const total = r.plain + r.needsX;
    expect(Math.abs(total / 30 - 100) / 100).toBeLessThan(0.03);
    expect(Math.abs(r.needsX / total - 0.2)).toBeLessThan(0.02);
  });

  it("no timeout: every worker ends up waiting on X, and product pages that never needed it fail", () => {
    const r = run({});
    for (const w of during(r)) expect([w.maxOnX, w.plainOk]).toEqual([8, 0]);
    expect(isolationHolds(r)).toBe(false);
    // Before the hang, every product page is answered.
    expect(r.windows.slice(0, 3).every((w) => w.plainOk === w.plain)).toBe(true);
  });

  it("a timeout frees the workers, but each call still costs the full timeout: 1 s at 20%, or 250 ms at 30%, falls short", () => {
    const t = run({ timeoutMs: 250 });
    expect(during(t).every((w) => w.plainOk === w.plain && w.maxOnX <= 8)).toBe(true);
    expect(t.wastedOnTimeoutsMs).toBeGreaterThan(t.timedOut * 249);
    expect(isolationHolds(run({ timeoutMs: 1000 }))).toBe(false);
    const at30 = Array.from({ length: 10 }, (_, k) => run({ timeoutMs: 250, share: 0.3, seed: k + 1 }));
    expect(at30.filter((r) => !isolationHolds(r)).length).toBe(5);
  });

  it("a breaker alone never opens: a call that hangs never fails", () => {
    const r = run({ breaker: true });
    expect(r.openedAt).toBeUndefined();
    expect(JSON.stringify(r.windows)).toBe(JSON.stringify(run({}).windows));
  });

  it("timeout + breaker: opens after 5 failures, fails fast while open, retries after the cooldown, closes once X is back", () => {
    const r = simulateDependency({ ...base, timeoutMs: 250, breaker: true });
    const changes = r.events.flatMap((e) =>
      e.kind === "breaker" ? [`${e.to}${e.afterTrial ? "*" : ""}@${e.t}`] : [],
    );
    expect(changes).toEqual(["open@3468", "half-open@5468", "open*@5831", "half-open@7831", "closed@8053"]);
    expect(during(r).every((w) => w.plainOk === w.plain && w.maxOnX <= 1)).toBe(true);
    expect(r.shortCircuited).toBeGreaterThan(80);
    expect(isolationHolds(r) && recoveryHolds(r)).toBe(true);
  });

  it("derives the breaker's state from when it opened and the cooldown", () => {
    const b = { on: true, failures: 5, threshold: 5, openedAt: 1000, cooldownMs: 2000, trial: false };
    expect([
      breakerState(b, 2999),
      breakerState(b, 3000),
      breakerState({ ...b, openedAt: null }, 3000),
    ]).toEqual(["open", "half-open", "closed"]);
    expect([callReachesX(b, 2999), callReachesX(b, 3000), callReachesX({ ...b, trial: true }, 3000)]).toEqual(
      [false, true, false],
    );
  });

  it("follows Ana, Ben, and Cara", () => {
    const none = simulateDependency({ ...base, follow: replays[0].follow });
    expect(none.events.flatMap((e) => (e.kind === "arrive" ? [`${e.person} ${e.ahead}`] : []))).toEqual([
      "Ana 0",
      "Ben 57",
      "Cara 72",
    ]);
    expect(none.events.filter((e) => e.kind === "give-up").map((e) => e.person)).toEqual([
      "Ana",
      "Ben",
      "Cara",
    ]);
    const fixed = simulateDependency({ ...base, timeoutMs: 250, breaker: true, follow: replays[1].follow });
    expect(
      fixed.events.flatMap((e) => (e.kind === "done" ? [`${e.person} ${e.inTime} ${e.fallback}`] : [])),
    ).toEqual(["Ana true true", "Ben true false", "Cara true true"]);
  });
});

describe("the rules over the stated range (seeds 1–10 × 2/5/10 s hangs × 10/20/30% needing X)", () => {
  const first = dependencyScenarioSchema.parse(replays[0]);

  it("is the range the lesson states", () => {
    expect(range).toEqual({ seeds: [1, 10], hangs: [2000, 5000, 10000], shares: [0.1, 0.2, 0.3] });
    expect(replays.map((r) => [r.timeoutMs, r.breaker, r.share])).toEqual([
      [null, false, 0.2],
      [250, true, 0.2],
    ]);
  });

  it("no fix and the breaker alone break the rules; the timeout alone at 30% only; both, never", () => {
    const setup = (timeoutMs: number | null, breaker: boolean) =>
      dependencyRuns(first, { timeoutMs, breaker }, range);
    expect(setup(null, false)).toEqual({ runs: 90, rule1: 89, rule2: 21, broken: 89 });
    expect(setup(250, false)).toEqual({ runs: 90, rule1: 14, rule2: 0, broken: 14 });
    expect(setup(null, true)).toEqual({ runs: 90, rule1: 89, rule2: 21, broken: 89 });
    expect(setup(250, true)).toEqual({ runs: 90, rule1: 0, rule2: 0, broken: 0 });
    // Every failure of the timeout alone is at 30% needing X, with a 5 or 10 s hang.
    expect(
      dependencyRuns(first, { timeoutMs: 250, breaker: false }, { ...range, shares: [0.1, 0.2] }).broken,
    ).toBe(0);
    expect(
      dependencyRuns(first, { timeoutMs: 250, breaker: false }, { ...range, hangs: [2000] }).broken,
    ).toBe(0);
  });

  it("the lesson's trace ends with that proof for all four setups, stated with its conditions", () => {
    const last = trace.steps.at(-1)!;
    const p = last.sim!.dependencyProof!;
    expect(p.setups.map((x) => [x.name, x.rule1, x.rule2])).toEqual([
      ["no fix", 89, 21],
      ["timeout", 14, 0],
      ["breaker", 89, 21],
      ["both", 0, 0],
    ]);
    expect(DEPENDENCY_SETUPS.map((x) => x.name)).toEqual(p.setups.map((x) => x.name));
    expect([p.runs, p.fixed, trace.answerDisplay]).toEqual([90, 0, "0 of 90"]);
    expect(last.note).toMatch(/A breaker can't open without a timeout: a call that hangs never fails/);
  });
});

describe("the lesson", () => {
  it("keys the story's beats", () => {
    expect(trace.steps.flatMap((s, i) => (s.key ? [`${i}:${s.kind}`] : []))).toEqual([
      "3:call",
      "4:arrive",
      "11:window",
      "34:call",
      "39:window",
      "44:breaker",
      "47:limit",
      "48:proof",
    ]);
  });

  it("measures the stuck workers, the unaffected pages with the fix, the timeout's limit, and the fallback's cost", () => {
    const m = (step: number) => trace.steps[step].sim!.metrics.map((x) => `${x.id} ${x.value}`);
    expect(m(11)).toEqual(["pages 0/74", "on-x 8/8", "queue 264", "fallback 0"]);
    expect(m(39)).toEqual(["pages 74/74", "on-x 1/8", "queue 1", "fallback 25"]);
    expect(trace.steps[47].sim!.tables[0].rows.map((r) => r.cells.join(" "))).toEqual([
      "250 ms · 20% 0 of 10",
      "250 ms · 30% 5 of 10",
      "1 s · 20% 10 of 10",
      "+breaker · 30% 0 of 10",
    ]);
    expect(trace.steps[47].sim!.dependencyLimit!).toMatchObject({ fallback: 112, needsX: 313 });
  });

  it("has a storyboard that passes the validator and fits every player size", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    for (const width of [343, 500, 640, 1280])
      for (const scene of storyboard.scenes)
        expect(sceneFitProblems(scene.elements, textMetrics(width)), `${scene.id} at ${width}`).toEqual([]);
  });

  it("states the range and the conditions on screen, mentions bulkheads, and labels latencies illustrative", () => {
    const closing = storyboard.scenes.at(-1)!;
    const card = closing.elements.find((e) => e.type === "result");
    expect(card?.type === "result" && card.detail).toBe("Seeds 1–10 × 2/5/10 s hangs × 10/20/30% needing X");
    expect(closing.narration).toMatch(/a call that hangs never fails and the breaker never opens/);
    expect(storyboard.scenes[0].narration).toMatch(/Service times are illustrative/);
    expect(lesson.fix).toMatch(/bulkheads/);
    expect(lesson.fix).toMatch(/trade-off/);
    expect(lesson.proofScope).toMatch(/Service times are illustrative/);
  });

  it("asks why Ben waits, whether Cara's call reaches X, and the breaker's state, each proven from the record", () => {
    const checks = buildQuickChecks(storyboard, trace);
    expect(checks.map((c) => `${c.sceneId} ${c.claim.kind}:${c.options[c.answer]}`)).toEqual([
      "ben why-waiting:Every worker is waiting on X",
      "cara reach-or-fail:It fails fast, no recs",
      "closed breaker-state:Closed",
    ]);
    expect(validateQuickChecks(storyboard, trace, checks)).toEqual([]);
    const wrong = checks.map((c) => ({ ...c, answer: (c.answer + 1) % c.options.length }));
    const issues = validateQuickChecks(storyboard, trace, wrong).join("\n");
    for (const c of checks) expect(issues).toContain(`quick check "${c.id}": the answer`);
  });

  it("the validator recomputes each answer: a call that disobeys the breaker, a wrong breaker record, a request not waiting", () => {
    const checks = buildQuickChecks(storyboard, trace);
    const issues = (change: (t: typeof trace) => void) => {
      const broken = structuredClone(trace);
      change(broken);
      return validateQuickChecks(storyboard, broken, checks).join("\n");
    };
    expect(issues((t) => void (t.steps[34].sim!.dependency!.reaches = true))).toMatch(
      /didn't do what the breaker decides/,
    );
    expect(issues((t) => void (t.steps[44].sim!.dependency!.breaker.openedAt = 8000))).toMatch(
      /doesn't follow from its record/,
    );
    expect(issues((t) => void (t.steps[4].sim!.dependency!.ahead = 0))).toMatch(/isn't waiting/);
  });

  it("asks how long the worker waits on X only with a timeout and no breaker", () => {
    const r = buildDependencyReplay({ ...DEFAULT_DEPENDENCY_CHOICES, timeoutMs: 250, share: 0.1 });
    if (!r.ok) throw new Error(r.message);
    const check = r.checks.find((c) => c.claim.kind === "call-wait")!;
    expect([check.options, check.options[check.answer]]).toEqual([
      ["Until X answers", "At most 250 ms", "At most 1 s"],
      "At most 250 ms",
    ]);
    expect(buildQuickChecks(storyboard, trace).map((c) => c.claim.kind)).not.toContain("call-wait");
  });

  it("names only what's on screen in its questions", () => {
    const fixed = new Set(
      "page doesn't need why does it wait in the queue every worker is waiting on needs too other pages recommendations does call reach or fail fast no recs the trial breaker's gets its answer from in time what state breaker now closed open half-open reaches fails".split(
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

  it("grounds the tutor in Ben's request, the workers waiting on X, and the breaker", () => {
    const scene = storyboard.scenes.find((s) => s.traceStep === 34)!;
    const ctx = buildStepContext(KEY, scene.id)!;
    expect(ctx.text).toContain("One dependency hangs, everything hangs");
    expect(ctx.text).toContain("Cara's call to X fails fast with the fallback (no recommendations)");
    expect(ctx.text).toContain("breaker: 5 failures in a row of 5, opened at 3468 ms, cooldown 2000 ms");
    expect(describeStep(trace.steps[4], 4)).toContain(
      "Ben's request R373 arrives (doesn't need X) with 57 requests ahead of it; workers 8/8 busy, 8 waiting on X",
    );
    expect(describeStep(trace.steps[48], 48)).toContain(
      "breaker: isolation rule broken in 89, recovery rule in 21 of 90",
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

  it("Ana's call drawn as answered, and a hang with pages answered", () => {
    type Seq = { rows: { kind: string; label?: string; status?: string }[] };
    expect(
      mutate((sb) => {
        el<Seq>(sb, "ana", "sequence").rows.find((r) => r.label === "Ana → X")!.status = "delivered";
      }),
    ).toMatch(/sequence doesn't match/);
    expect(
      mutate((sb) => {
        el<{ windows: { served: number }[] }>(sb, "stuck", "load-chart").windows.at(-1)!.served = 90;
      }),
    ).toMatch(/load chart doesn't match/);
  }, 60_000);

  it("fewer workers on X, a breaker drawn closed, a proof claiming a different count, and a skipped beat", () => {
    type Tables = { tables: { rows: { cells: string[] }[] }[] };
    expect(
      mutate((sb) => {
        el<Tables>(sb, "ben", "data-table").tables[0].rows[0].cells[1] = "2 of 8";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<Tables>(sb, "cara", "data-table").tables[0].rows[0].cells[1] = "closed";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<{ value: string }>(sb, "proof", "result").value = "0 of 80";
      }),
    ).toMatch(/must display exactly "0 of 90"/);
    expect(mutate((sb) => void (sb.scenes = sb.scenes.filter((s) => s.id !== "limit")))).toMatch(
      /Key trace step 47 \(limit\) is not shown/,
    );
  }, 60_000);
});

describe("your own scenario", () => {
  it("every combination of timeout, breaker, hang, and share builds a checked replay that fits every width", () => {
    let n = 0;
    for (const timeoutMs of TIMEOUTS)
      for (const breaker of [false, true])
        for (const hangMs of HANGS)
          for (const share of SHARES) {
            n++;
            const choices = { ...DEFAULT_DEPENDENCY_CHOICES, timeoutMs, breaker, hangMs, share };
            const r = buildDependencyReplay(choices);
            expect(r.ok, JSON.stringify(choices)).toBe(true);
            if (!r.ok) continue;
            for (const width of [343, 500, 640, 1280])
              for (const scene of r.storyboard.scenes)
                expect(sceneFitProblems(scene.elements, textMetrics(width))).toEqual([]);
            const t = runTrace(KEY, r.storyboard.trace!.args);
            expect(validateQuickChecks(r.storyboard, t, r.checks)).toEqual([]);
            expect(r.checks.length).toBeGreaterThan(0);
            // Timeout and breaker together never break a rule; with no timeout, every setup breaks one.
            if (timeoutMs !== null && breaker) expect(r.summary.broken).toBe(0);
            if (timeoutMs === null && hangMs >= 5000) expect(r.summary.broken).toBe(10);
          }
    expect(n).toBe(54);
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
      `timeouts${path.sep}hanging-dependency`,
      `queues${path.sep}runaway-queue`,
      `rate-limiting${path.sep}noisy-client`,
      `sharding${path.sep}hot-key`,
    ];
    const existing = files.filter((f) => !later.some((l) => f.includes(l))).sort();
    const h = createHash("sha256");
    for (const f of existing) h.update(f).update(readFileSync(f));
    expect([existing.length, h.digest("hex").slice(0, 16)]).toEqual([110, "b1e0b24ab0fac4da"]);
  });

  it("every existing video resolves to exactly the same storyboard", () => {
    const h = createHash("sha256");
    const ids = storyboards
      .map((s) => s.id)
      .filter(
        (id) =>
          !["timeouts-hanging-dependency", "queues-runaway-queue", "rate-limiting-noisy-client", "sharding-hot-key"].includes(id),
      )
      .sort();
    for (const id of ids) h.update(id).update(JSON.stringify(storyboards.find((s) => s.id === id)));
    expect([ids.length, h.digest("hex").slice(0, 16)]).toEqual([111, "14dbb5dbf9e86224"]);
  });

  it("the eight earlier lessons' traces are byte-identical", () => {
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
  });
});
