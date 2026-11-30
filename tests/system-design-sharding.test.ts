import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { storyboards } from "@/content/storyboards";
import { getLesson, getLessonStoryboard, getPattern } from "@/lib/catalog/repository";
import { buildQuickChecks, validateQuickChecks } from "@/lib/quickcheck";
import { shardOptions } from "@/lib/quickcheck/schema";
import {
  COPIES,
  buildShardReplay,
  DEFAULT_SHARD_CHOICES,
  SHARD_COUNTS,
  SHARES,
} from "@/lib/sim/shard-scenario";
import {
  balanced,
  cacheHits,
  HOT_KEY,
  keyHash,
  ordinaryKey,
  ordinaryServed,
  shardOf,
  shardScenarioSchema,
  simulateShards,
  type ShardScenarioInput,
} from "@/lib/sim/sharding";
import { validateStoryboard, type Scene, type Storyboard } from "@/lib/storyboard";
import { runTrace } from "@/lib/traces";
import { describeStep } from "@/lib/traces/describe";
import { shardRuns, type ShardRange } from "@/lib/traces/system-design/hot-key";
import { buildStepContext } from "@/lib/tutor/context";
import { sceneFitProblems } from "@/video/fit/scene";
import { textMetrics } from "@/video/text";

const KEY = "sharding/hot-key";
const lesson = getLesson("sharding", "hot-key")!;
const storyboard = getLessonStoryboard(lesson)!;
const [replays, range] = lesson.replays[0].args as [ShardScenarioInput[], ShardRange];
const trace = runTrace(KEY, lesson.replays[0].args);
const celebrity: ShardScenarioInput = {
  label: "test",
  seed: 1,
  shards: 4,
  steps: [480, 480],
  hot: { share: 0.25 },
  record: false,
};
const run = (s: Partial<ShardScenarioInput>) => simulateShards({ ...celebrity, ...s });
const util = (r: ReturnType<typeof run>) => r.windows.map((w) => w.shards.map((x) => x.utilization));

describe("the sharding simulation", () => {
  it("replays a scenario exactly, and the same reads arrive whatever the fix", () => {
    const once = () =>
      simulateShards({ ...celebrity, record: true, follow: [{ name: "Ben", atMs: 8000, kind: "hot" }] });
    expect(JSON.stringify(once())).toBe(JSON.stringify(once()));
    const mix = (s: Partial<ShardScenarioInput>) => run(s).windows.map((w) => [w.hot, w.ordinary]);
    expect(mix({ cache: { ttlMs: 5000 } })).toEqual(mix({}));
    expect(mix({ copies: 4 })).toEqual(mix({}));
  });

  it("places a key on hash mod shards, with a hash a learner can reduce by hand, and spreads keys evenly", () => {
    expect([keyHash(HOT_KEY), shardOf(HOT_KEY, 4), keyHash("@u4584"), shardOf("@u4584", 4)]).toEqual([
      397, 1, 717, 1,
    ]);
    for (let i = 0; i < 1000; i++) expect(keyHash(ordinaryKey(i))).toBeLessThan(1000);
    for (const shards of [2, 4, 8]) {
      const counts = Array(shards).fill(0);
      for (let i = 0; i < 10_000; i++) counts[shardOf(ordinaryKey(i), shards)]++;
      for (const c of counts) expect(Math.abs(c - 10_000 / shards) / (10_000 / shards)).toBeLessThan(0.06);
    }
    // Plain mod N: adding a fifth shard to four moves about four in five keys (consistent hashing moves about 1/N).
    let moved = 0;
    for (let i = 0; i < 10_000; i++) if (keyHash(ordinaryKey(i)) % 4 !== keyHash(ordinaryKey(i)) % 5) moved++;
    expect(Math.abs(moved / 10_000 - 0.8)).toBeLessThan(0.02);
  });

  it("the single database saturates at about workers ÷ service time; 4 shards about four times that, evenly", () => {
    const db = simulateShards({
      label: "db",
      seed: 1,
      shards: 1,
      steps: [100, 150, 200, 250],
      record: false,
    });
    expect(db.windows.map((w) => w.saturated)).toEqual([[], [], ["db"], ["db"]]);
    expect(Math.max(...db.windows.map((w) => w.served))).toBeLessThanOrEqual(205);
    const four = simulateShards({
      label: "4",
      seed: 1,
      shards: 4,
      steps: [400, 600, 800, 900],
      record: false,
    });
    expect(four.windows[0].shards.map((x) => x.utilization)).toEqual([0.51, 0.5, 0.5, 0.49]);
    expect(four.windows[2].saturated).toHaveLength(4);
    expect(Math.abs(Math.max(...four.windows.map((w) => w.served)) - 800) / 800).toBeLessThan(0.05);
  });

  it("a hot key saturates its one shard while the others idle, and ordinary keys on that shard suffer", () => {
    const r = run({});
    expect(util(r)).toEqual([
      [0.45, 1, 0.43, 0.46],
      [0.43, 1, 0.44, 0.45],
    ]);
    expect(r.windows.map((w) => w.saturated)).toEqual([["shard-1"], ["shard-1"]]);
    expect(balanced(r)).toBe(false);
    expect(ordinaryServed(r)).toBe(false);
  });

  it("the cache takes the hot key off its shard, and serves stale profiles until entries expire", () => {
    const r = run({ cache: { ttlMs: 5000 } });
    expect(r.windows.every((w) => w.saturated.length === 0)).toBe(true);
    expect(balanced(r) && ordinaryServed(r)).toBe(true);
    const hits = r.windows.reduce((n, w) => n + w.cacheHits, 0);
    expect([r.staleCacheReads, hits, r.expiries, r.expiryMisses]).toEqual([2568, 3345, 3, 11]);
    expect([
      cacheHits({ storedAt: 0, expiresAt: 5000 }, 4999),
      cacheHits({ storedAt: 0, expiresAt: 5000 }, 5000),
    ]).toEqual([true, false]);
  });

  it("copies spread the hot key but cost a write per copy; two copies aren't enough", () => {
    const four = run({ copies: 4 });
    expect(balanced(four) && ordinaryServed(four)).toBe(true);
    expect([four.updates, four.shardWrites, four.maxUpdateMs, four.oldCopyReads]).toEqual([9, 36, 49, 6]);
    const two = run({ copies: 2 });
    expect(two.shardWrites).toBe(18);
    expect(Math.max(...util(two).flat())).toBeGreaterThan(0.75);
  });

  it("follows Ben (hot, too late), Cara (ordinary, same shard, too late), and Ana (a cache hit)", () => {
    const follow = (i: number) =>
      simulateShards({ ...replays[i] }).events.flatMap((e) =>
        e.kind === "read"
          ? [`${e.person} ${e.key} ${e.hash} ${e.shard ?? "cache"} ${e.ahead} ${e.inTime}`]
          : [],
      );
    expect(follow(2)).toEqual(["Ben @nova 397 1 129 false", "Cara @u4584 717 1 215 false"]);
    expect(follow(3)).toEqual(["Ana @nova 397 cache 0 true"]);
  });
});

describe("the growth rule", () => {
  type Mutable = Storyboard & {
    scenes: (Storyboard["scenes"][number] & { elements: Record<string, unknown>[] })[];
  };
  const drop = (...ids: string[]) => {
    const copy = structuredClone(storyboard) as Mutable;
    copy.scenes = copy.scenes.filter((s) => !ids.includes(s.id));
    return validateStoryboard(copy)
      .issues.map((i) => i.message)
      .join("\n");
  };

  it("marks shards as added after the database saturated, and the cache after one shard saturated alone", () => {
    const nodes = Object.fromEntries(trace.system!.nodes.map((n) => [n.id, n]));
    expect(nodes.shards.addedAfter).toBe("db");
    expect([nodes.cache.addedAfter, nodes.cache.notSaturated]).toEqual([
      "shard-1",
      ["shard-0", "shard-2", "shard-3"],
    ]);
    expect(trace.systemStart!.nodes.map((n) => n.id)).toEqual(["app", "db"]);
  });

  it("rejects shards before a scene shows the single database saturated", () => {
    const issues = drop("database");
    expect(issues).toMatch(/grew after db saturated, and no earlier scene shows that measurement/);
    expect(issues).toMatch(
      /"4 shards" is added before any earlier scene shows the simulation measuring db saturated/,
    );
  });

  it("rejects the hot-key fix before a scene shows one shard saturated while the others are not", () => {
    // Without the hot window, the only measurement of shard 1 saturated is the 800 reads a second window, where every
    // shard saturated together: that isn't the imbalance a hot-key fix answers.
    const issues = drop("hot");
    expect(issues).toMatch(
      /"Cache" is added before any earlier scene shows shard-1 saturated while shard-0, shard-2, shard-3 were not/,
    );
    expect(issues).toMatch(/grew after shard-1 saturated while shard-0, shard-2, shard-3 were not/);
    // The copies replay adds no component; its steps carry the same gate.
    const copies = trace.steps[19].sim!.grownAfter!;
    expect(copies.at(-1)).toEqual({ saturated: "shard-1", notSaturated: ["shard-0", "shard-2", "shard-3"] });
  });

  it("passes with the measurements in place, and lone scenarios carry no gate", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    const lone = runTrace(KEY, [[{ ...replays[3] }], range]);
    expect(lone.steps.some((s) => s.sim?.grownAfter)).toBe(false);
    expect(lone.system!.nodes.some((n) => n.addedAfter)).toBe(false);
  }, 60_000);
});

describe("the rules over the stated range (seeds 1–10 × 2/4/8 shards × 10/25/40% hot, at 60% load)", () => {
  const base = shardScenarioSchema.parse(replays[2]);

  it("is the range the lesson states", () => {
    expect(range).toEqual({ seeds: [1, 10], shards: [2, 4, 8], shares: [0.1, 0.25, 0.4], load: 0.6 });
  });

  it("no fix breaks both rules; the cache and one copy per shard break neither", () => {
    expect(shardRuns(base, { cache: null, copies: "one" }, range)).toEqual({
      runs: 90,
      rule1: 54,
      rule2: 43,
      broken: 54,
    });
    expect(shardRuns(base, { cache: { ttlMs: 5000 }, copies: "one" }, range).broken).toBe(0);
    expect(shardRuns(base, { cache: null, copies: "per-shard" }, range).broken).toBe(0);
    // A mild hot key on few shards needs no fix: 2 shards at 10% never break a rule.
    expect(
      shardRuns(base, { cache: null, copies: "one" }, { ...range, shards: [2], shares: [0.1] }).broken,
    ).toBe(0);
  });

  it("the lesson's trace ends with that proof, stated with its conditions", () => {
    const last = trace.steps.at(-1)!;
    const p = last.sim!.shardProof!;
    expect(p.setups.map((x) => [x.name, x.rule1, x.rule2])).toEqual([
      ["no fix", 54, 43],
      ["cache", 0, 0],
      ["copies", 0, 0],
    ]);
    expect([p.runs, p.fixed, p.perShard, p.load, trace.answerDisplay]).toEqual([90, 0, 200, 0.6, "0 of 90"]);
    expect(last.note).toMatch(/is never itself the bottleneck/);
  });
});

describe("the lesson", () => {
  it("keys the story's beats", () => {
    expect(trace.steps.flatMap((s, i) => (s.key ? [`${i}:${s.kind}`] : []))).toEqual([
      "2:saturated",
      "6:saturated",
      "8:read",
      "11:saturated",
      "12:read",
      "17:read",
      "19:window",
      "21:fixes",
      "22:proof",
    ]);
  });

  it("measures the saturations, the hot shard, the fixes, and their costs", () => {
    const m = (step: number) => trace.steps[step].sim!.metrics.map((x) => `${x.id} ${x.value}`);
    expect(m(11)).toEqual([
      "offered 480/s",
      "served 464/s",
      "p99 817 ms",
      "busiest shard 1 100%",
      "ordinary 91%",
      "others 43%–46%",
    ]);
    expect(m(21)).toEqual(["stale 77%", "writes 4"]);
    const rows = (step: number) => trace.steps[step].sim!.tables[0].rows.map((r) => r.cells.join(" "));
    expect(rows(12)).toEqual([
      "key @u4584 (Cara)",
      "hash 717 mod 4 = 1",
      "waiting 215 reads",
      "workers 4/4 busy",
    ]);
    expect(rows(17)).toEqual(["key @nova (Ana)", "hash 397 mod 4 = 1", "cache until 15.1 s"]);
    expect(rows(21)).toEqual([
      "no fix shard 1 · 100%",
      "cache shard 1 · 41%",
      "2 copies shard 1 · 80%",
      "4 copies shard 1 · 64%",
    ]);
  });

  it("has a storyboard that passes the validator and fits every player size", () => {
    expect(validateStoryboard(storyboard)).toEqual({ ok: true, issues: [] });
    for (const width of [343, 500, 640, 1280])
      for (const scene of storyboard.scenes)
        expect(sceneFitProblems(scene.elements, textMetrics(width)), `${scene.id} at ${width}`).toEqual([]);
  });

  it("states the range and conditions, both fixes' costs, and what isn't simulated", () => {
    const closing = storyboard.scenes.at(-1)!;
    const card = closing.elements.find((e) => e.type === "result");
    expect(card?.type === "result" && card.detail).toBe(
      "Seeds 1–10 × 2/4/8 shards × 10/25/40% hot, 60% load",
    );
    expect(closing.narration).toMatch(/the cache is never itself the bottleneck/);
    expect(storyboard.scenes[0].narration).toMatch(/Service times are illustrative/);
    const shards = storyboard.scenes.find((s) => s.id === "shards")!.narration;
    expect(shards).toMatch(/Consistent hashing/);
    expect(shards).toMatch(/resharding/);
    expect(shards).toMatch(/Neither is simulated here/);
    const fixes = storyboard.scenes.find((s) => s.id === "fixes")!.narration;
    expect(fixes).toMatch(/77 percent of its hits returned a profile older/);
    expect(fixes).toMatch(/every edit becomes 4 shard writes/);
    expect(lesson.fix).toMatch(/Consistent hashing/);
    expect(lesson.fix).toMatch(/Resharding/);
    expect(lesson.proofScope).toMatch(/Service times are illustrative/);
  });

  it("links Arrays & Hashing with a learner's reason, and the related lessons", () => {
    expect(lesson.relatedPatterns.map((r) => r.slug)).toEqual(["arrays-hashing"]);
    expect(getPattern("arrays-hashing")).toBeDefined();
    expect(lesson.relatedPatterns[0].reason).toMatch(/hash the key, then take it mod the number of buckets/);
    expect(lesson.relatedLessons.map((r) => `${r.topicSlug}/${r.slug}`)).toEqual([
      "estimates/one-server",
      "caching/stale-price",
      "caching/stampede",
    ]);
    for (const r of lesson.relatedLessons) expect(getLesson(r.topicSlug, r.slug)).toBeDefined();
  });

  it("asks which shard saturates, which shard Cara's key is on, and whether Ana's read hits the cache", () => {
    const checks = buildQuickChecks(storyboard, trace);
    expect(checks.map((c) => `${c.sceneId} ${c.claim.kind}:${c.options[c.answer]}`)).toEqual([
      "hot hot-shard:Shard 1",
      "cara shard-of:Shard 1",
      "ana cache-or-shard:Hit: the cache answers",
    ]);
    expect(validateQuickChecks(storyboard, trace, checks)).toEqual([]);
    const wrong = checks.map((c) => ({ ...c, answer: (c.answer + 1) % c.options.length }));
    const issues = validateQuickChecks(storyboard, trace, wrong).join("\n");
    for (const c of checks) expect(issues).toContain(`quick check "${c.id}": the answer`);
    // The growth story's p99 question isn't asked of a sharded window.
    expect(checks.map((c) => c.claim.kind)).not.toContain("p99-trend");
    expect(shardOptions(5, 8)).toEqual(["Shard 1", "Shard 4", "Shard 5", "Shard 6"]);
  });

  it("the validator recomputes each answer: a wrong hash, a wrong shard, two saturated shards, a cache that disobeys", () => {
    const checks = buildQuickChecks(storyboard, trace);
    const issues = (change: (t: typeof trace) => void) => {
      const broken = structuredClone(trace);
      change(broken);
      return validateQuickChecks(storyboard, broken, checks).join("\n");
    };
    expect(issues((t) => void (t.steps[12].sim!.shardRead!.hash = 718))).toMatch(
      /isn't what hashing it gives/,
    );
    expect(issues((t) => void (t.steps[12].sim!.shardRead!.home = 2))).toMatch(/other than hash mod shards/);
    expect(issues((t) => void (t.steps[11].sim!.shardLoad!.shards[0].saturated = true))).toMatch(
      /not exactly one shard saturated/,
    );
    expect(
      issues((t) => {
        const c = t.steps[17].sim!.shardRead!.cache!;
        c.storedAt = 6000;
        c.expiresAt = 11_000;
      }),
    ).toMatch(/didn't do what the cache entry decides/);
    expect(issues((t) => void (t.steps[17].sim!.shardRead!.cache!.storedAt = 9000))).toMatch(
      /doesn't last its TTL/,
    );
  });

  it("names only what's on screen in its questions", () => {
    const fixed = new Set(
      "of reads are for whose hash is which the shards saturates profile hashes to it on shard at its cache entry lasts until hit or miss answers goes s 0 1 2 3".split(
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

  it("grounds the tutor in the key, its hash and shard, the shards' load, and the proof, without a read's fate", () => {
    const scene = storyboard.scenes.find((s) => s.traceStep === 12)!;
    const ctx = buildStepContext(KEY, scene.id)!;
    expect(ctx.text).toContain("One celebrity melts a shard");
    expect(ctx.text).toContain(
      "Cara reads @u4584 (an ordinary key); hash 717, 717 mod 4 = home shard 1; 215 reads waiting on its shard",
    );
    const hot = describeStep(trace.steps[11], 11);
    expect(hot).toContain("shard-1 100% (saturated)");
    expect(hot).toContain("hot key @nova (hash 397) gets 25% of reads");
    expect(describeStep(trace.steps[12], 12)).not.toMatch(/1086|in time|too late/);
    expect(describeStep(trace.steps[22], 22)).toContain("no fix: rule 1 broken in 54, rule 2 in 43 of 90");
  }, 60_000);
});

describe("your own scenario", () => {
  it("every combination of shards, hot share, cache, and copies builds a checked replay that fits every width", () => {
    let n = 0;
    for (const shards of SHARD_COUNTS)
      for (const share of SHARES)
        for (const cache of [false, true])
          for (const copies of COPIES.filter((c) => c <= shards)) {
            n++;
            const choices = { ...DEFAULT_SHARD_CHOICES, shards, share, cache, copies };
            const r = buildShardReplay(choices);
            expect(r.ok, JSON.stringify(choices)).toBe(true);
            if (!r.ok) continue;
            for (const width of [343, 500, 640, 1280])
              for (const scene of r.storyboard.scenes)
                expect(sceneFitProblems(scene.elements, textMetrics(width))).toEqual([]);
            const t = runTrace(KEY, r.storyboard.trace!.args);
            expect(validateQuickChecks(r.storyboard, t, r.checks)).toEqual([]);
            expect(r.checks.length).toBeGreaterThan(0);
            // A cache, or one copy per shard, keeps every rule over the seeds.
            if (cache || copies === shards) expect(r.summary.broken).toBe(0);
          }
    expect(n).toBe(72);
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
    const existing = files.filter((f) => !f.includes(`sharding${path.sep}hot-key`)).sort();
    const h = createHash("sha256");
    for (const f of existing) h.update(f).update(readFileSync(f));
    expect([existing.length, h.digest("hex").slice(0, 16)]).toEqual([113, "562c38673f87f122"]);
  });

  it("every existing video resolves to exactly the same storyboard", () => {
    const h = createHash("sha256");
    const ids = storyboards
      .map((s) => s.id)
      .filter((id) => id !== "sharding-hot-key")
      .sort();
    for (const id of ids) h.update(id).update(JSON.stringify(storyboards.find((s) => s.id === id)));
    expect([ids.length, h.digest("hex").slice(0, 16)]).toEqual([114, "49b7431e2aa61d4c"]);
  });

  it("the eleven earlier lessons' traces are byte-identical", () => {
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
    expect(hash("rate-limiting", "noisy-client")).toBe("b604dc491cbe03ef");
  }, 60_000);
});
