import { z } from "zod";

/**
 * A quick check: a short multiple-choice question asked just before a key step's scene plays, about what that step
 * is about to do. Built from the trace (`build.ts`), so the right answer is the algorithm's own; `claim` holds what the
 * validator (`validate.ts`) recomputes from the trace, independently, to prove the answer right and every other
 * option wrong.
 */
const cell = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]);

export const quickCheckClaimSchema = z.discriminatedUnion("kind", [
  /** "Is 4 + 45 less than, equal to, or greater than 50?": options are <, =, > in that order. */
  z.object({
    kind: z.literal("compare"),
    terms: z.array(z.number()).min(2),
    operator: z.enum(["+", "-", "×", "÷"]),
    target: z.number(),
  }),
  /** "4 + 45 vs 50: what happens next?": options are the video's own verdict words, one per comparison result. */
  z.object({
    kind: z.literal("verdict"),
    terms: z.array(z.number()).min(1),
    operator: z.enum(["+", "-", "×", "÷"]),
    target: z.number(),
  }),
  /** "Where does 7 point next?": options are node values (or "null"); `node` is the node whose link changes. */
  z.object({ kind: z.literal("rewire"), node: z.number().int().nonnegative() }),
  /** "Next choice: +4. What happens?": go deeper, record an answer, or cut the branch; `node` is the new node. */
  z.object({ kind: z.literal("explore"), node: z.number().int().nonnegative() }),
  /** "Is there already a node for a under c?": Yes / No; `parent` is a trie node, `letter` its child's letter. */
  z.object({
    kind: z.literal("trie-child"),
    parent: z.number().int().nonnegative(),
    letter: z.string().length(1),
  }),
  /** "Which one moves next?": options are the on-screen pointers, `binds` their trace names in option order. */
  z.object({ kind: z.literal("pointer"), binds: z.array(z.string()).min(2), fromStep: z.number().int() }),
  /** "Is 6 already in the register?": Yes / No. */
  z.object({ kind: z.literal("lookup"), key: z.string() }),
  /** "What value goes in the next cell?": options are numbers. */
  z.object({ kind: z.literal("cell"), cell }),
  /** "Which value leaves the heap next?": options are heap item labels; `heap` is the heap's index in the step. */
  z.object({ kind: z.literal("heap-pop"), heap: z.number().int().nonnegative() }),
  /** "How many items come off the stack?": options are counts. */
  z.object({ kind: z.literal("stack-pop") }),
  /** "Which leaves the queue next?": options are queue item labels. */
  z.object({ kind: z.literal("queue") }),
  /** "Which does it choose?": options are the step's chosen and rejected options. */
  z.object({ kind: z.literal("choice") }),
  /** "What does the call on 9 return?": options are values; `node` is the returning call's node. */
  z.object({ kind: z.literal("returns"), node: z.number().int().nonnegative() }),
  /** "Are b and d already in the same group?": Yes / No; `a`, `b` are union-find elements. */
  z.object({ kind: z.literal("same-group"), a: z.number().int(), b: z.number().int() }),
  /** "Do slow and fast meet this round?": Yes / No. */
  z.object({ kind: z.literal("meet"), slow: z.string(), fast: z.string() }),
  /** "How many new nodes does "stem" add?": options are counts. */
  z.object({ kind: z.literal("trie-new") }),
  /** "What does get(1) return?": options are outputs; `call` is the call's index in the trace's ops. */
  z.object({ kind: z.literal("output"), call: z.number().int().nonnegative() }),
  /** System design: "What does the API do?": options are the component's possible choices (`DECISION_OPTIONS`). */
  z.object({ kind: z.literal("decision"), actor: z.enum(["api", "provider"]) }),
  /** Growth stories: "Traffic goes from 40 to 60 requests a second. What happens to p99?" (`P99_OPTIONS`). */
  z.object({ kind: z.literal("p99-trend") }),
  /** Growth stories: "Which part saturates first?" (`SATURATION_OPTIONS`). */
  z.object({ kind: z.literal("saturates-first") }),
  /** Load balancing: "Where does round robin send R140?": options are the servers' names. */
  z.object({ kind: z.literal("route"), request: z.string() }),
  /** Load balancing: "Is Server 2 marked unhealthy now?": Yes / No. */
  z.object({ kind: z.literal("health"), server: z.string() }),
  /** Replication: "Which version does the replica return here?": options are versions ("v49"). */
  z.object({ kind: z.literal("replica-version") }),
  /** Replication: "Has the replica caught up to Ana's write (v51) yet?": Yes / No. */
  z.object({ kind: z.literal("caught-up") }),
  /** Replication: "Where does this read go with read-your-writes?" (`READ_ROUTE_OPTIONS`). */
  z.object({ kind: z.literal("read-route") }),
  /** Concurrent edits: "Which version does Cy's retry expect?": options are versions ("v8"). */
  z.object({ kind: z.literal("cas-expect") }),
  /** Concurrent edits: "Does Cy's write apply or get rejected?" (`WRITE_OUTCOME_OPTIONS`). */
  z.object({ kind: z.literal("write-outcome") }),
  /** Concurrent edits: "What's the stock after Cy's write?": options are stock counts. */
  z.object({ kind: z.literal("final-value") }),
  /** Caching: "Ana reloads. Hit or miss?" (`HIT_OPTIONS`). */
  z.object({ kind: z.literal("cache-hit") }),
  /** Caching: "Which price does this read return?": options are prices ("$39"). */
  z.object({ kind: z.literal("read-price") }),
  /** Caching: "Does this store get kept?" (`SET_OPTIONS`). */
  z.object({ kind: z.literal("set-kept") }),
  /** Stampede: "How many fetches of trending will the database have?": options are counts. */
  z.object({ kind: z.literal("db-count") }),
  /** Stampede: "Does R4544 fetch trending or wait?" (`FETCH_OPTIONS`). */
  z.object({ kind: z.literal("fetch-or-wait") }),
  /** Stampede: "Do these keys expire together?": Yes / No. */
  z.object({ kind: z.literal("expire-together") }),
  /** Retry storm: "Will R426 finish before Ana gives up?": Yes / No, the outcome the simulation recorded. */
  z.object({ kind: z.literal("finish-in-time") }),
  /** Retry storm: "Is R602 an original request or a retry?" (`ORIGIN_OPTIONS`). */
  z.object({ kind: z.literal("original-or-retry") }),
  /** Retry storm: "How long does the client wait before retry 1?" (`retryWaitOptions`). */
  z.object({ kind: z.literal("retry-wait") }),
  /** Hanging dependency: "Why is Ben's request waiting?" (`WAIT_REASON_OPTIONS`). */
  z.object({ kind: z.literal("why-waiting") }),
  /** Hanging dependency: "Does Cara's call reach X or fail fast?" (`REACH_OPTIONS`). */
  z.object({ kind: z.literal("reach-or-fail") }),
  /** Hanging dependency: "What state is the circuit breaker in now?" (`BREAKER_OPTIONS`). */
  z.object({ kind: z.literal("breaker-state") }),
  /** Hanging dependency: "How long does the worker wait on X?" (`callWaitOptions`). */
  z.object({ kind: z.literal("call-wait") }),
  /** Runaway queue: "Roughly how long will Ana's job wait to start?" (`waitOptions`, asked only when clear). */
  z.object({ kind: z.literal("queue-wait") }),
  /** Runaway queue: "The queue is full. What happens to Cara's upload?" (`FULL_OPTIONS`). */
  z.object({ kind: z.literal("full-queue") }),
  /** Runaway queue: "Which job does drop-oldest remove?" (`dropOptions`). */
  z.object({ kind: z.literal("drop-which") }),
  /** Noisy client: "Why does Ana's request wait?" (`starveOptions`, asked only when one owner is a majority). */
  z.object({ kind: z.literal("starved-by") }),
  /** Noisy client: "Does this request get a token?" (`tokenOptions`). */
  z.object({ kind: z.literal("limit-token") }),
  /** Noisy client: "What Retry-After does the 429 carry?" (`retryAfterOptions`, asked only when clear). */
  z.object({ kind: z.literal("retry-after") }),
  /** Hot key: "Which of the 4 shards is it on?" (`shardOptions`). */
  z.object({ kind: z.literal("shard-of") }),
  /** Hot key: "Which of the 4 shards saturates?" (`shardOptions`). */
  z.object({ kind: z.literal("hot-shard") }),
  /** Hot key: "Hit or miss?" (`cacheOrShardOptions`). */
  z.object({ kind: z.literal("cache-or-shard") }),
]);

/** A queued job's wait, in three ranges around the deadline: under half of it, half to all of it, past it. */
export const waitOptions = (deadlineMs: number) => {
  const s = (ms: number) => `${ms / 1000} s`;
  return [`Under ${s(deadlineMs / 2)}`, `${s(deadlineMs / 2)} to ${s(deadlineMs)}`, `Over ${s(deadlineMs)}`];
};
/** Which range a wait falls in with a clear margin (at most 0.4×, 0.6–0.8×, at least 1.2× the deadline), else none. */
export const clearWaitRange = (ms: number, deadlineMs: number) =>
  ms <= 0.4 * deadlineMs
    ? 0
    : ms >= 0.6 * deadlineMs && ms <= 0.8 * deadlineMs
      ? 1
      : ms >= 1.2 * deadlineMs
        ? 2
        : undefined;
/**
 * The range a job's wait to start falls in, when the numbers on screen (jobs ahead, workers, the time a job takes)
 * give an estimate (ahead × time ÷ workers, Little's law) in the same range, with a clear margin, as the wait the
 * simulation recorded; otherwise none, and the question isn't asked.
 */
export function clearWait(
  ahead: number,
  consumers: number,
  serviceMs: number,
  waitedMs: number,
  deadlineMs: number,
) {
  const estimate = clearWaitRange((ahead * serviceMs) / consumers, deadlineMs);
  return estimate !== undefined && estimate === clearWaitRange(waitedMs, deadlineMs) ? estimate : undefined;
}
/** What happens to an upload that finds the queue full, by the policy's decision. */
export const FULL_OPTIONS = {
  rejected: "It's rejected at once",
  blocked: "It waits for room",
  "dropped-oldest": "It's queued; the oldest is dropped",
} as const;
/** Which job drop-oldest removes. */
export const dropOptions = (oldest: string, arriving: string) => ({
  oldest: `${oldest}, the oldest queued`,
  arriving: `${arriving}, the one arriving`,
  random: "A random queued job",
});

/** Shards to choose from: every shard up to 4; with more, the right one, the one 4 away, and its two neighbors. */
export function shardOptions(right: number, shards: number) {
  const picks =
    shards <= 4
      ? Array.from({ length: shards }, (_, i) => i)
      : [...new Set([right, (right + 4) % shards, (right + 1) % shards, (right + shards - 1) % shards])].sort(
          (a, b) => a - b,
        );
  return picks.map((i) => `Shard ${i}`);
}
/** A read through a cache: the cache answers, or it goes to its shard. */
export const cacheOrShardOptions = (shard: number) => ({
  hit: "Hit: the cache answers",
  miss: `Miss: it goes to shard ${shard}`,
});

/** Why a request waits behind a shared queue: whose requests make up most of what's ahead of it. */
export const starveOptions = (flooder: string, own: string) => ({
  flood: `Most requests ahead are ${flooder}'s`,
  normal: "Other clients' normal traffic",
  own: `${own} sent too many itself`,
});
/** Whose requests are a strict majority of those ahead (none: no one is). */
export function majorityAhead(ahead: number, aheadFlood: number, aheadOwn: number) {
  const others = ahead - aheadFlood - aheadOwn;
  return aheadFlood * 2 > ahead
    ? "flood"
    : others * 2 > ahead
      ? "normal"
      : aheadOwn * 2 > ahead
        ? "own"
        : undefined;
}
/** Whether a request gets a token from its own client's bucket (another client's flood never takes it). */
export const tokenOptions = (flooder: string, client: string) => ({
  yes: "Yes: it takes a token",
  no: "No: it gets a 429",
  ...(client !== flooder && { flood: `No: ${flooder}'s flood used them up` }),
});
/**
 * A 429's Retry-After, the time to refill the rest of one token, against a whole token's refill and a full bucket's.
 * Asked only when the bucket holds at least a fifth of a token, so the answer is clearly not a whole token's refill.
 */
export function retryAfterOptions(milli: number, limit: { rps: number; burst: number }) {
  const full = Math.round(1000 / limit.rps);
  const wait = Math.max(0, Math.ceil((1000 - milli) / limit.rps));
  const clear = wait >= 1 && wait <= 0.8 * (1000 / limit.rps);
  const bucket = Math.round((limit.burst * 1000) / limit.rps);
  return {
    clear,
    answer: `${wait} ms`,
    options: [`${wait} ms`, `${full} ms`, bucket === full ? "0 ms" : `${bucket} ms`],
  };
}

/** Why a request that doesn't need X waits in the queue. */
export const WAIT_REASON_OPTIONS = {
  onX: "Every worker is waiting on X",
  needsX: "It needs X too",
  other: "Every worker is on other pages",
} as const;
/** A call to X under a circuit breaker. */
export const REACH_OPTIONS = { reaches: "It reaches X", fails: "It fails fast, no recs" } as const;
/** How long a worker waits on a call to X: until it answers (no timeout), or at most a timeout. */
export const callWaitWords = (ms: number | null) =>
  ms === null ? "Until X answers" : `At most ${ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`}`;
export const callWaitOptions = (timeouts: readonly number[]) => [
  callWaitWords(null),
  ...timeouts.map((ms) => callWaitWords(ms)),
];
/** A circuit breaker's states. */
export const BREAKER_OPTIONS = { closed: "Closed", open: "Open", "half-open": "Half-open" } as const;

/** A request as the service sees it. */
export const ORIGIN_OPTIONS = { original: "An original request", retry: "A retry" } as const;

/** The three waits a retry policy can set before retry k, with `maxMs` = the backoff base × 2^k. */
export const retryWaitOptions = (maxMs: number) => ({
  immediate: "No wait: at once",
  backoff: `Exactly ${maxMs} ms`,
  jitter: `A random time up to ${maxMs} ms`,
});

/**
 * The quick estimate a viewer can make from what's on screen: the requests ahead of this one are worked `workers` at a
 * time, about `serviceMs` each, and then this one. "Yes" when it's at most half the timeout, "No" when it's at least
 * twice the timeout, and undefined (too close to call: don't ask) in between.
 */
export function clearFinish(ahead: number, workers: number, serviceMs: number, timeoutMs: number) {
  const estimate = (Math.floor(ahead / workers) + 1) * serviceMs;
  return estimate <= timeoutMs / 2 ? true : estimate >= 2 * timeoutMs ? false : undefined;
}

/** A miss's two paths under single-flight. */
export const FETCH_OPTIONS = { fetch: "It queries the database", wait: "It waits for that fetch" } as const;

/** A cache lookup's outcomes, and a store's. */
export const HIT_OPTIONS = { hit: "Hit", miss: "Miss" } as const;
export const SET_OPTIONS = { stored: "It's stored", rejected: "It's kept out" } as const;

/** A write's outcomes, as a question names them. */
export const WRITE_OUTCOME_OPTIONS = { applied: "It applies", rejected: "It's rejected" } as const;

/** Where a read can go, as the sequence's lanes name the stores. */
export const READ_ROUTE_OPTIONS = { replica: "Replica", primary: "Primary" } as const;

/** The servers a route question names, by id. */
export const SERVER_NAMES: Record<string, string> = { "server-1": "Server 1", "server-2": "Server 2" };

/** p99's change from the previous window, by ratio: under 1.25 the same, under 3 a little, else sharply. */
export const P99_OPTIONS = ["Stays about the same", "Rises a little", "Climbs sharply"] as const;
export function p99Trend(previous: number, current: number): (typeof P99_OPTIONS)[number] {
  const ratio = previous > 0 ? current / previous : Infinity;
  return ratio < 1.25 ? P99_OPTIONS[0] : ratio < 3 ? P99_OPTIONS[1] : P99_OPTIONS[2];
}
/** What each option of "which part saturates first?" names: the app servers, or the database. */
export const SATURATION_OPTIONS = { servers: "An app server's workers", db: "The database" } as const;

/** What each option of a decision question means: the simulation's recorded choice it names. */
export const DECISION_OPTIONS = {
  api: {
    charge: "Charges again",
    "stored-result": "Returns the stored result",
    wait: "Waits for the first attempt",
  },
  provider: { charge: "Charges again", dedupe: "Returns the first charge" },
} as const;

export const quickCheckSchema = z
  .object({
    /** Unique within a video: the scene it's asked before. */
    id: z.string().min(1),
    /** The scene the question is asked before: playback pauses just as it would start. */
    sceneId: z.string().min(1),
    /** The trace step the question is about (the scene's bound step). */
    step: z.number().int().nonnegative(),
    prompt: z.string().trim().min(1).max(140),
    options: z.array(z.string().trim().min(1).max(40)).min(2).max(4),
    /** The correct option's index. */
    answer: z.number().int().nonnegative(),
    /** Shown after answering: the step's own note. */
    explanation: z.string().trim().min(1),
    claim: quickCheckClaimSchema,
  })
  .refine((q) => q.answer < q.options.length, "answer must be one of the options")
  .refine((q) => new Set(q.options).size === q.options.length, "options must be distinct");

export type QuickCheck = z.infer<typeof quickCheckSchema>;
export type QuickCheckClaim = z.infer<typeof quickCheckClaimSchema>;
export type QuickCheckKind = QuickCheckClaim["kind"];

/** At most this many questions per video. */
export const MAX_CHECKS = 3;
