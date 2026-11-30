import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { storyboards } from "@/content/storyboards";
import { getLesson, getLessonStoryboard } from "@/lib/catalog/repository";
import { buildQuickChecks, validateQuickChecks } from "@/lib/quickcheck";
import { majorityAhead, retryAfterOptions } from "@/lib/quickcheck/schema";
import {
  fairToOthers,
  overLimit,
  rateLimitScenarioSchema,
  refill,
  retryAfterMs,
  simulateRateLimit,
  takesToken,
  withinLimit,
  worstShare,
  type RateLimitScenarioInput,
} from "@/lib/sim/rate-limit";
import {
  BURSTS,
  buildLimitReplay,
  CLIENT_COUNTS,
  DEFAULT_LIMIT_CHOICES,
  FACTORS,
  SHARES,
} from "@/lib/sim/rate-limit-scenario";
import { validateStoryboard, type Scene, type Storyboard } from "@/lib/storyboard";
import { runTrace } from "@/lib/traces";
import { describeStep } from "@/lib/traces/describe";
import { limitFor, limitRuns, type LimitRange } from "@/lib/traces/system-design/noisy-client";
import { buildStepContext } from "@/lib/tutor/context";
import { sceneFitProblems } from "@/video/fit/scene";
import { textMetrics } from "@/video/text";

const KEY = "rate-limiting/noisy-client";
const lesson = getLesson("rate-limiting", "noisy-client")!;
const storyboard = getLessonStoryboard(lesson)!;
const [replays, range] = lesson.replays[0].args as [RateLimitScenarioInput[], LimitRange];
const trace = runTrace(KEY, lesson.replays[0].args);
const base: RateLimitScenarioInput = { label: "test", seed: 1, limit: null };
const run = (s: Partial<RateLimitScenarioInput>) => simulateRateLimit({ ...base, record: false, ...s });
const LIMIT = { rps: 16, burst: 16 };

describe("the rate limit simulation", () => {
  it("replays a scenario exactly, and the same requests arrive whatever the limiter does", () => {
    const once = () => simulateRateLimit({ ...base, follow: replays[0].follow });
    expect(JSON.stringify(once())).toBe(JSON.stringify(once()));
    const sent = (s: Partial<RateLimitScenarioInput>) => run(s).totals.map((t) => t.sent);
    expect(sent({ limit: LIMIT })).toEqual(sent({}));
    expect(sent({ limit: { rps: 8, burst: 1 } })).toEqual(sent({}));
  });

  it("delivers the labeled rates, and the flood at its factor", () => {
    const calm = run({ flood: { client: 0, fromMs: 0, durationMs: 0, factor: 1 }, afterMs: 60_000 });
    expect(Math.abs(calm.totals.reduce((n, t) => n + t.sent, 0) / 60 - 80) / 80).toBeLessThan(0.02);
    const flood = run({ flood: { client: 0, fromMs: 0, durationMs: 60_000, factor: 20 }, afterMs: 0 });
    expect(Math.abs(flood.totals[0].sent / 60 - 160) / 160).toBeLessThan(0.02);
  });

  it("no limits: the flood fills the shared queue and every well-behaved client's requests come too late", () => {
    const r = run({});
    expect(r.maxQueue).toBe(603);
    expect(r.measured.slice(0, 2)).toEqual([
      { sent: 3180, inTime: 960, late: 2220, limited: 0 },
      { sent: 204, inTime: 63, late: 141, limited: 0 },
    ]);
    expect(worstShare(r)).toBeLessThan(0.25);
    expect(fairToOthers(r)).toBe(false);
    expect(withinLimit(r, LIMIT)).toBe(false);
  });

  it("limits: the flood gets 429s, every other client is answered in time and never limited", () => {
    const r = run({ limit: LIMIT });
    expect(r.measured[0]).toEqual({ sent: 3180, inTime: 375, late: 0, limited: 2805 });
    expect(r.totals.slice(1).every((t) => t.limited === 0 && t.late === 0)).toBe(true);
    expect([worstShare(r), r.maxQueue]).toEqual([1, 6]);
    expect(withinLimit(r, LIMIT)).toBe(true);
  });

  it("the token bucket: refill capped at the burst, a whole token to pass, Retry-After the time to the next one", () => {
    expect(refill(0, 500, LIMIT)).toBe(8000);
    expect(refill(15_000, 500, LIMIT)).toBe(16_000);
    expect([takesToken(999), takesToken(1000)]).toEqual([false, true]);
    expect(retryAfterMs(264, LIMIT)).toBe(46);
    expect(retryAfterMs(0, LIMIT)).toBe(63);
    // Every recorded 429 carries exactly that, and every followed request got what its bucket decided.
    for (const at of [9000, 9500, 11_750, 12_000]) {
      const e = simulateRateLimit({ ...base, limit: LIMIT, follow: [{ name: "C1", client: 0, atMs: at }] })
        .events[0];
      if (e.kind !== "arrive") continue;
      expect(e.decision === "admitted").toBe(takesToken(e.tokensMilli!));
      if (e.decision === "limited") expect(e.retryAfterMs).toBe(retryAfterMs(e.tokensMilli!, LIMIT));
    }
  });

  it("rule 2 is checked exactly over every window: a burst past the limit is caught, the limit itself isn't", () => {
    expect(overLimit([0, 0, 0], { rps: 1, burst: 3 })).toBe(0);
    expect(overLimit([0, 0, 0, 0], { rps: 1, burst: 3 })).toBe(1);
    // 3 at once, then one more a second later: allowed (burst 3 + 1 a second); a 5th a moment later isn't.
    expect(overLimit([0, 0, 0, 1000], { rps: 1, burst: 3 })).toBe(0);
    expect(overLimit([0, 0, 0, 1000, 1001], { rps: 1, burst: 3 })).toBeGreaterThan(0);
    // The engine's buckets never exceed their own limit, even with a burst of 1.
    for (const limit of [LIMIT, { rps: 8, burst: 1 }, { rps: 30, burst: 90 }])
      expect(withinLimit(run({ limit }), limit)).toBe(true);
  });

  it("a legitimate batch: limited by a small burst, absorbed by a large one; a burst of 1 refuses ordinary traffic", () => {
    const batch = (burst: number) => {
      const r = run({
        flood: { client: 0, fromMs: 5000, durationMs: 0, factor: 1 },
        limit: { rps: 16, burst },
        batch: { client: 2, atMs: 15_000, size: 30 },
      });
      return [r.batchLimited, r.totals.reduce((n, t) => n + t.limited, 0) - r.batchLimited];
    };
    expect(batch(1)).toEqual([29, 413]);
    expect(batch(16)).toEqual([14, 0]);
    expect(batch(40)).toEqual([0, 0]);
  });

  it("follows Ana (no limits), C1's 429 and Ana (limits)", () => {
    const follow = (i: number) =>
      simulateRateLimit({ ...base, ...replays[i] }).events.flatMap((e) =>
        e.kind === "arrive" ? [`${e.person} ${e.request} ${e.decision} ${e.ahead} ${e.outcome}`] : [],
      );
    expect(follow(0)).toEqual(["Ana R2484 admitted 281 late"]);
    expect(follow(1)).toEqual(["C1 R1977 limited 0 limited", "Ana R2484 admitted 0 in-time"]);
  });
});

describe("the rules over the stated range (seeds 1–10 × 5/10/20× floods × 5/10/20 clients)", () => {
  const first = rateLimitScenarioSchema.parse(replays[0]);

  it("is the range the lesson states, and the replays it shows", () => {
    expect(range).toEqual({ seeds: [1, 10], factors: [5, 10, 20], clients: [5, 10, 20] });
    expect(replays.map((r) => [r.label, r.limit])).toEqual([
      ["no limits", null],
      ["limits", LIMIT],
    ]);
    // The replayed limit is twice each client's normal rate, the limits 80% of capacity, a second's burst.
    expect(limitFor(200, 0.8, 10, 1)).toEqual(LIMIT);
  });

  it("no limits starves a client in 30 runs; no burst refuses well-behaved clients in all; limits break nothing", () => {
    const at = (limit: { rps: number; burst: number } | null) => limitRuns(first, { limit }, range);
    expect(at(null)).toEqual({ runs: 90, rule1: 30, rule2: 90, broken: 90 });
    expect(at({ rps: 16, burst: 1 })).toEqual({ runs: 90, rule1: 90, rule2: 0, broken: 90 });
    expect(at(LIMIT)).toEqual({ runs: 90, rule1: 0, rule2: 0, broken: 0 });
    // Small floods don't fill the queue: no limits keeps every client answered at 5× (rule 2 still breaks).
    expect(limitRuns(first, { limit: null }, { ...range, factors: [5] }).rule1).toBe(0);
  });

  it("the lesson's trace ends with that proof, stated with its conditions", () => {
    const last = trace.steps.at(-1)!;
    const p = last.sim!.limitProof!;
    expect(p.setups.map((x) => [x.name, x.rule1, x.rule2])).toEqual([
      ["no limits", 30, 90],
      ["burst of 1", 90, 0],
      ["limits", 0, 0],
    ]);
    expect([p.runs, p.fixed, p.capacity, p.share, trace.answerDisplay]).toEqual([90, 0, 200, 0.8, "0 of 90"]);
    expect(last.note).toMatch(/on one API server that finishes about 200 a second/);
    expect(last.note).toMatch(/The limits sum to 80% of capacity/);
  });
});

describe("the lesson", () => {
  it("keys the story's beats", () => {
    expect(trace.steps.flatMap((s, i) => (s.key ? [`${i}:${s.kind}`] : []))).toEqual([
      "3:arrive",
      "7:window",
      "15:arrive",
      "16:arrive",
      "19:window",
      "25:burst",
      "26:sizing",
      "27:proof",
    ]);
  });

  it("measures the starved window, the fair one, a batch's cost, and the limits against capacity", () => {
    const m = (step: number) => trace.steps[step].sim!.metrics.map((x) => `${x.id} ${x.value}`);
    expect(m(7)).toEqual(["worst C2 · 0%", "queued 479", "limited 0", "late 1147"]);
    expect(m(19)).toEqual(["worst C2 · 100%", "queued 1", "limited 728", "late 0"]);
    const rows = (step: number) => trace.steps[step].sim!.tables[0].rows.map((r) => r.cells.join(" "));
    expect(rows(3)).toEqual([
      "waiting 281 requests",
      "from C1 201",
      "from C4 7",
      "workers 8/8 · 200/s",
      "arriving R2484 (Ana)",
    ]);
    expect(rows(15)).toEqual([
      "tokens 0.26 of 16",
      "refill 16 a second",
      "waiting 0 requests",
      "arriving R1977 (C1)",
    ]);
    expect(rows(25)).toEqual(["1 token 29 + 413 others", "16 (1 s) 14 of 30", "40 (2.5 s) 0 of 30"]);
    expect(rows(26)).toEqual(["8/s · 40% 8 · 0 of 10", "16/s · 80% 0 · 0 of 10", "30/s · 150% 0 · 10 of 10"]);
  });

  it("has a storyboard that passes the validator and fits every player size", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    for (const width of [343, 500, 640, 1280])
      for (const scene of storyboard.scenes)
        expect(sceneFitProblems(scene.elements, textMetrics(width)), `${scene.id} at ${width}`).toEqual([]);
  });

  it("states the range and conditions, both costs, and what isn't simulated", () => {
    const closing = storyboard.scenes.at(-1)!;
    const card = closing.elements.find((e) => e.type === "result");
    expect(card?.type === "result" && card.detail).toBe(
      "Seeds 1–10 × 5/10/20× floods × 5/10/20 clients, one server",
    );
    expect(closing.narration).toMatch(/on a single API server/);
    expect(closing.narration).toMatch(/Limits adding up to 80 percent of capacity/);
    expect(closing.narration).toMatch(
      /several servers, the buckets need a shared counter, and its race is a later case study/,
    );
    expect(storyboard.scenes[0].narration).toMatch(/Service times are illustrative/);
    const idea = storyboard.scenes.find((s) => s.id === "idea")!.narration;
    expect(idea).toMatch(/429, Too Many Requests, with Retry-After/);
    expect(idea).toMatch(/Fixed windows[^.]*twice its limit across a window's edge; sliding windows/);
    expect(storyboard.scenes.find((s) => s.id === "burst")!.narration).toMatch(
      /A legitimate burst is limited too/,
    );
    expect(storyboard.scenes.find((s) => s.id === "sizing")!.narration).toMatch(
      /chosen with total capacity in mind/,
    );
    expect(lesson.fix).toMatch(/several servers/);
    expect(lesson.fix).toMatch(/Fixed windows/);
    expect(lesson.fix).toMatch(/sliding windows/);
    expect(lesson.proofScope).toMatch(/single API server/);
  });

  it("links the retry storm and the runaway queue with reasons, and no DSA pattern", () => {
    expect(lesson.relatedLessons.map((r) => `${r.topicSlug}/${r.slug}`)).toEqual([
      "idempotency/retry-storm",
      "queues/runaway-queue",
    ]);
    for (const r of lesson.relatedLessons) expect(getLesson(r.topicSlug, r.slug)).toBeDefined();
    expect(lesson.relatedLessons[0].reason).toMatch(/backs off/);
    expect(lesson.relatedPatterns).toEqual([]);
  });

  it("asks why Ana waits, C1's Retry-After, and whether Ana's request gets a token, each proven from the record", () => {
    const checks = buildQuickChecks(storyboard, trace);
    expect(checks.map((c) => `${c.sceneId} ${c.claim.kind}:${c.options[c.answer]}`)).toEqual([
      "ana starved-by:Most requests ahead are C1's",
      "c1 retry-after:46 ms",
      "ana-limited limit-token:Yes: it takes a token",
    ]);
    expect(checks[2].options).toContain("No: C1's flood used them up");
    expect(validateQuickChecks(storyboard, trace, checks)).toEqual([]);
    const wrong = checks.map((c) => ({ ...c, answer: (c.answer + 1) % c.options.length }));
    const issues = validateQuickChecks(storyboard, trace, wrong).join("\n");
    for (const c of checks) expect(issues).toContain(`quick check "${c.id}": the answer`);
  });

  it("asks Retry-After only when the bucket's numbers settle it clearly, and why-waiting only with a majority", () => {
    expect(retryAfterOptions(264, LIMIT)).toEqual({
      clear: true,
      answer: "46 ms",
      options: ["46 ms", "63 ms", "1000 ms"],
    });
    // Under a fifth of a token, the answer is too close to a whole token's refill.
    expect(retryAfterOptions(100, LIMIT).clear).toBe(false);
    expect(retryAfterOptions(500, { rps: 16, burst: 1 }).options).toEqual(["32 ms", "63 ms", "0 ms"]);
    expect([majorityAhead(281, 201, 7), majorityAhead(10, 2, 1), majorityAhead(10, 5, 0)]).toEqual([
      "flood",
      "normal",
      undefined,
    ]);
  });

  it("the validator recomputes each answer: owners that don't add up, a bucket that disagrees, a wrong Retry-After", () => {
    const checks = buildQuickChecks(storyboard, trace);
    const issues = (change: (t: typeof trace) => void) => {
      const broken = structuredClone(trace);
      change(broken);
      return validateQuickChecks(storyboard, broken, checks).join("\n");
    };
    expect(issues((t) => void (t.steps[3].sim!.limitRequest!.aheadFlood = 140))).toMatch(/no one's requests/);
    expect(issues((t) => void (t.steps[3].sim!.limitRequest!.busy = 5))).toMatch(/isn't waiting/);
    expect(issues((t) => void (t.steps[15].sim!.limitRequest!.retryAfterMs = 63))).toMatch(
      /isn't the time to the next token/,
    );
    expect(issues((t) => void (t.steps[15].sim!.limitRequest!.tokensMilli = 100))).toMatch(
      /isn't the time to the next token/,
    );
    expect(issues((t) => void (t.steps[16].sim!.limitRequest!.tokensMilli = 400))).toMatch(
      /didn't get what its bucket decides/,
    );
  });

  it("names only what's on screen in its questions", () => {
    const fixed = new Set(
      "request joins waiting requests why does it wait so long most ahead are other clients' normal traffic sent too many itself bucket holds tokens and refills a second what retry-after the 429 carry finds in get token yes takes no gets flood used them up".split(
        " ",
      ),
    );
    const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}'-]+/gu) ?? [];
    const text = (scenes: Scene[]) =>
      new Set(words(JSON.stringify(scenes.map((s) => [s.caption, s.elements]))));
    for (const c of buildQuickChecks(storyboard, trace)) {
      const at = storyboard.scenes.findIndex((s) => s.id === c.sceneId);
      const seen = text(storyboard.scenes.slice(at - 1, at + 1));
      // Retry-After options are times worked out from the numbers on screen (the answer can't be on screen).
      const optionWords = c.claim.kind === "retry-after" ? [] : c.options;
      for (const w of words([c.prompt, ...optionWords].join(" ")))
        expect(fixed.has(w) || seen.has(w), `${c.sceneId}: "${w}"`).toBe(true);
    }
  });

  it("the growth story's questions aren't asked of this lesson's windows", () => {
    const kinds = buildQuickChecks(storyboard, trace).map((c) => c.claim.kind);
    expect(kinds).not.toContain("p99-trend");
    expect(kinds).not.toContain("saturates-first");
  });

  it("grounds the tutor in the bucket, the queue, and the proof, without giving away a request's fate", () => {
    const scene = storyboard.scenes.find((s) => s.traceStep === 15)!;
    const ctx = buildStepContext(KEY, scene.id)!;
    expect(ctx.text).toContain("One client starves the rest");
    expect(ctx.text).toContain(
      "C1 sends R1977 while C1 floods; per-client limit 16 requests/s, burst 16; C1's bucket holds 0.264 tokens; 429 with Retry-After 46 ms",
    );
    const ana = describeStep(trace.steps[3], 3);
    expect(ana).toContain(
      "Ana (C4) sends R2484; no rate limits; it is queued; 281 requests waiting ahead of it (201 from C1, 7 from C4)",
    );
    expect(ana).not.toMatch(/1423|late|in-time/);
    expect(describeStep(trace.steps[27], 27)).toContain("no limits: rule 1 broken in 30, rule 2 in 90 of 90");
  }, 60_000);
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

  it("a fuller bucket, a shorter queue, a window with answers, a proof claiming another count, and a skipped beat", () => {
    type Tables = { tables: { rows: { cells: string[] }[] }[] };
    expect(
      mutate((sb) => {
        el<Tables>(sb, "c1", "data-table").tables[0].rows[0].cells[1] = "1.26 of 16";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<Tables>(sb, "ana", "data-table").tables[0].rows[1].cells[1] = "20";
      }),
    ).toMatch(/doesn't match/);
    expect(
      mutate((sb) => {
        el<{ windows: { served: number }[] }>(sb, "starved", "load-chart").windows.at(-1)!.served = 150;
      }),
    ).toMatch(/load chart doesn't match/);
    expect(
      mutate((sb) => {
        el<{ value: string }>(sb, "proof", "result").value = "0 of 270";
      }),
    ).toMatch(/must display exactly "0 of 90"/);
    expect(mutate((sb) => void (sb.scenes = sb.scenes.filter((s) => s.id !== "burst")))).toMatch(
      /Key trace step 25 \(burst\) is not shown/,
    );
  }, 60_000);
});

describe("your own scenario", () => {
  it("every combination of flood, clients, limits, and burst builds a checked replay that fits every width", () => {
    let n = 0;
    let unasked = 0;
    for (const factor of FACTORS)
      for (const clients of CLIENT_COUNTS)
        for (const share of SHARES)
          for (const burst of share === null ? (["one"] as const) : BURSTS) {
            n++;
            const choices = { ...DEFAULT_LIMIT_CHOICES, factor, clients, share, burst };
            const r = buildLimitReplay(choices);
            expect(r.ok, JSON.stringify(choices)).toBe(true);
            if (!r.ok) continue;
            for (const width of [343, 500, 640, 1280])
              for (const scene of r.storyboard.scenes)
                expect(sceneFitProblems(scene.elements, textMetrics(width))).toEqual([]);
            const t = runTrace(KEY, r.storyboard.trace!.args);
            expect(validateQuickChecks(r.storyboard, t, r.checks)).toEqual([]);
            // With limits there's always a bucket to ask about; without, only when Ana actually waits.
            if (share !== null) expect(r.checks.length).toBeGreaterThan(0);
            else if (r.checks.length === 0) {
              unasked++;
              expect(r.summary.worst).toBe(100);
            }
            // Limits within capacity with a second's burst or more keep every client answered over the seeds.
            if (share === 0.8 && burst !== "one") expect(r.summary.broken).toBe(0);
          }
    expect([n, unasked]).toEqual([90, 6]);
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
    const later = [`rate-limiting${path.sep}noisy-client`, `sharding${path.sep}hot-key`];
    const existing = files.filter((f) => !later.some((l) => f.includes(l))).sort();
    const h = createHash("sha256");
    for (const f of existing) h.update(f).update(readFileSync(f));
    expect([existing.length, h.digest("hex").slice(0, 16)]).toEqual([112, "f66ee484fc2b2e12"]);
  });

  it("every existing video resolves to exactly the same storyboard", () => {
    const h = createHash("sha256");
    const ids = storyboards
      .map((s) => s.id)
      .filter((id) => !["rate-limiting-noisy-client", "sharding-hot-key"].includes(id))
      .sort();
    for (const id of ids) h.update(id).update(JSON.stringify(storyboards.find((s) => s.id === id)));
    expect([ids.length, h.digest("hex").slice(0, 16)]).toEqual([113, "2d2c84d103229578"]);
  });

  it("the ten earlier lessons' traces are byte-identical", () => {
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
    expect(hash("queues", "runaway-queue")).toBe("7e06262a65c1a03a");
  }, 60_000);
});
