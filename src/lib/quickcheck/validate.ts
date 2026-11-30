import { applyOperator, type Storyboard } from "@/lib/storyboard";
import type { Trace, TraceStep } from "@/lib/traces/types";

import { breakerState, callReachesX } from "@/lib/sim/dependency";
import { onFull } from "@/lib/sim/queues";
import { retryAfterMs, takesToken } from "@/lib/sim/rate-limit";
import { cacheHits, keyHash } from "@/lib/sim/sharding";

import {
  BREAKER_OPTIONS,
  cacheOrShardOptions,
  shardOptions,
  majorityAhead,
  retryAfterOptions,
  starveOptions,
  tokenOptions,
  clearWait,
  clearWaitRange,
  dropOptions,
  FULL_OPTIONS,
  waitOptions,
  callWaitWords,
  clearFinish,
  DECISION_OPTIONS,
  FETCH_OPTIONS,
  ORIGIN_OPTIONS,
  REACH_OPTIONS,
  WAIT_REASON_OPTIONS,
  retryWaitOptions,
  P99_OPTIONS,
  quickCheckSchema,
  HIT_OPTIONS,
  READ_ROUTE_OPTIONS,
  SET_OPTIONS,
  WRITE_OUTCOME_OPTIONS,
  SATURATION_OPTIONS,
  SERVER_NAMES,
  type QuickCheck,
} from "./schema";

/**
 * Proves every quick check against the trace, without the builder's code: for each option it works out from the
 * trace's state whether that option is true, and requires the marked answer to be the only true one. It also checks
 * the question sits on a scene bound to its step, after another scene, and at most three per video.
 */
export function validateQuickChecks(
  storyboard: Pick<Storyboard, "scenes">,
  trace: Trace,
  checks: readonly QuickCheck[],
): string[] {
  const issues: string[] = [];
  if (checks.length > 3) issues.push(`${checks.length} quick checks: at most 3 per video`);
  if (new Set(checks.map((c) => c.sceneId)).size !== checks.length)
    issues.push("two quick checks share a scene");
  for (const check of checks) {
    const where = `quick check "${check.id}"`;
    const parsed = quickCheckSchema.safeParse(check);
    if (!parsed.success) {
      issues.push(`${where}: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      continue;
    }
    const index = storyboard.scenes.findIndex((s) => s.id === check.sceneId);
    if (index < 1) issues.push(`${where}: needs a scene before it to pause on`);
    else if (storyboard.scenes[index].traceStep !== check.step)
      issues.push(`${where}: its scene isn't bound to step ${check.step}`);
    const step = trace.steps[check.step];
    if (!step) {
      issues.push(`${where}: no step ${check.step}`);
      continue;
    }
    if (check.explanation !== step.note) issues.push(`${where}: the explanation isn't the step's note`);
    let truths: (boolean | undefined)[];
    try {
      truths = check.options.map((option, k) => truth(check, option, k, trace, step, storyboard.scenes));
    } catch (error) {
      issues.push(`${where}: ${(error as Error).message}`);
      continue;
    }
    truths.forEach((t, k) => {
      if (t === undefined)
        issues.push(`${where}: option "${check.options[k]}" can't be checked against the trace`);
      else if (k === check.answer && !t) issues.push(`${where}: the answer "${check.options[k]}" is wrong`);
      else if (k !== check.answer && t)
        issues.push(`${where}: the wrong option "${check.options[k]}" is also right`);
    });
  }
  return issues;
}

const before = (trace: Trace, i: number): TraceStep | undefined => (i > 0 ? trace.steps[i - 1] : undefined);

/** Whether a followed request's own "done" step in its replay says it was answered in time. */
const answeredInTime = (trace: Trace, run: number, request: string) =>
  trace.steps.some(
    (x) =>
      x.sim?.run === run &&
      x.sim.retry?.event === "done" &&
      x.sim.retry.request === request &&
      x.sim.retry.outcome === "answered",
  );

/** Whether one option is a true answer to the check's question, worked out from the trace alone. */
function truth(
  check: QuickCheck,
  option: string,
  k: number,
  trace: Trace,
  step: TraceStep,
  scenes: Pick<Storyboard, "scenes">["scenes"],
): boolean | undefined {
  const c = check.claim;
  const yes = option === "Yes" ? true : option === "No" ? false : undefined;
  switch (c.kind) {
    case "compare": {
      const eq = step.equation;
      if (!eq?.comparison || eq.comparison.target !== c.target || eq.operator !== c.operator)
        return undefined;
      if (eq.terms.join() !== c.terms.join()) return undefined;
      const value = applyOperator(c.operator, c.terms);
      const sign = value < c.target ? 0 : value === c.target ? 1 : 2;
      return sign === k;
    }
    case "verdict": {
      const eq = step.equation;
      if (!eq?.comparison || eq.comparison.target !== c.target || eq.operator !== c.operator)
        return undefined;
      if (eq.terms.join() !== c.terms.join()) return undefined;
      const sign = (value: number, target: number) => Math.sign(value - target);
      const mine = sign(applyOperator(c.operator, c.terms), c.target);
      // The results (by the arithmetic) of every scene whose equation shows this verdict word.
      const uses = new Set<number>();
      for (const scene of scenes) {
        const shown = scene.elements.find((e) => e.type === "equation");
        const bound = scene.traceStep === undefined ? undefined : trace.steps[scene.traceStep]?.equation;
        if (shown?.type !== "equation" || shown.verdict !== option || !bound?.comparison) continue;
        uses.add(sign(applyOperator(bound.operator, bound.terms), bound.comparison.target));
      }
      if (uses.size === 0) return undefined;
      return uses.size === 1 && uses.has(mine);
    }
    case "rewire": {
      const node = step.links?.nodes.find((n) => n.id === c.node);
      const earlier = before(trace, check.step)?.links?.nodes ?? [];
      if (!node) return undefined;
      if (option === "null") return node.next === null;
      const named = earlier.filter((n) => String(n.value) === option);
      if (named.length !== 1) return undefined;
      return node.next === named[0].id;
    }
    case "explore": {
      const node = trace.searchTree?.nodes[c.node];
      if (!node || !step.explore?.reached.includes(c.node)) return undefined;
      const outcome = node.pruned
        ? "Cut the branch"
        : step.explore.solutions.includes(c.node)
          ? "Record an answer"
          : "Go deeper";
      if (!["Go deeper", "Record an answer", "Cut the branch"].includes(option)) return undefined;
      return option === outcome;
    }
    case "trie-child": {
      if (yes === undefined || !step.trie) return undefined;
      const earlier = before(trace, check.step)?.trie?.nodes ?? [{ id: 0, parent: null, letter: "" }];
      return earlier.some((n) => n.parent === c.parent && n.letter === c.letter) === yes;
    }
    case "pointer": {
      const shown = trace.steps[c.fromStep]?.pointers;
      const bind = c.binds[k];
      if (!shown || shown[bind] === undefined || step.pointers[bind] === undefined) return undefined;
      return shown[bind] !== step.pointers[bind];
    }
    case "lookup": {
      if (step.map?.lookup?.key !== c.key || yes === undefined) return undefined;
      // Was the key there before this step looked it up?
      const earlier = before(trace, check.step)?.map?.entries ?? [];
      return earlier.some((e) => e.key === c.key) === yes;
    }
    case "cell": {
      const value = step.table?.cells[c.cell[0]]?.[c.cell[1]];
      const current = step.table?.current;
      if (typeof value !== "number" || !current || current.join() !== c.cell.join()) return undefined;
      return Number(option) === value;
    }
    case "heap-pop": {
      const heap = step.heaps?.[c.heap];
      if (!heap?.popped) return undefined;
      // The popped item is the heap's extreme over everything it held this step.
      const all = [...heap.items, heap.popped];
      const top =
        heap.kind === "min" ? Math.min(...all.map((x) => x.key)) : Math.max(...all.map((x) => x.key));
      if (heap.popped.key !== top) throw new Error("the popped item isn't the heap's top");
      if (option === heap.popped.label) return true;
      return heap.items.some((x) => x.label === option) ? false : undefined;
    }
    case "stack-pop": {
      const pile = step.pile;
      if (!pile) return undefined;
      const count =
        (before(trace, check.step)?.pile?.items.length ?? 0) + (pile.pushed ?? 0) - pile.items.length;
      if (count !== (pile.popped?.length ?? 0)) throw new Error("the stack's sizes don't add up");
      return Number(option) === count;
    }
    case "queue": {
      const queued = before(trace, check.step)?.queue?.items;
      if (!queued?.length || !step.queue?.dequeued) return undefined;
      // First in, first out: the front leaves.
      if (queued[0].label !== step.queue.dequeued.label) throw new Error("the queue's front isn't what left");
      if (option === queued[0].label) return true;
      return queued.some((x) => x.label === option) ? false : undefined;
    }
    case "choice": {
      if (!step.choice) return undefined;
      if (option === step.choice.chosen) return true;
      return option === step.choice.rejected ? false : undefined;
    }
    case "returns": {
      const result = step.tree?.results?.find((r) => r.node === c.node);
      const returned = step.tree?.returned;
      const nodes = trace.tree?.nodes;
      if (!result || !returned || !nodes || nodes[returned.to]?.[returned.side] !== c.node) return undefined;
      return option === result.value;
    }
    case "same-group": {
      if (yes === undefined || !step.forest) return undefined;
      // Roots in the forest as it stood before this step.
      const parents = before(trace, check.step)?.forest?.parents ?? step.forest.labels.map((_, i) => i);
      const root = (x: number) => {
        let at = x;
        for (let n = 0; n <= parents.length && parents[at] !== at; n++) at = parents[at];
        return at;
      };
      return (root(c.a) === root(c.b)) === yes;
    }
    case "meet": {
      const moves = step.race?.moves ?? [];
      const slow = moves.find((m) => m.pointer === c.slow);
      const fast = moves.find((m) => m.pointer === c.fast);
      if (!slow || !fast || yes === undefined || slow.blocked !== undefined || fast.blocked !== undefined)
        return undefined;
      return (slow.to !== null && slow.to === fast.to) === yes;
    }
    case "trie-new": {
      if (!step.trie) return undefined;
      const added = step.trie.nodes.length - (before(trace, check.step)?.trie?.nodes.length ?? 1);
      return Number(option) === added;
    }
    case "output": {
      const call = trace.ops?.[c.call];
      if (!call || step.op?.current !== c.call || !step.op.returned) return undefined;
      return option === call.output;
    }
    case "p99-trend": {
      const load = step.sim?.load;
      if (!load || load.current === undefined || load.current === 0) return undefined;
      const now = load.windows[load.current];
      const before = load.windows[load.current - 1];
      // Only a change of traffic is a question (the same rate twice is a fault, not a ramp).
      if (before.group !== now.group || before.offered === now.offered) return undefined;
      if (!(P99_OPTIONS as readonly string[]).includes(option)) return undefined;
      // Recomputed here from the ratio, independently of the builder.
      const ratio = before.p99 > 0 ? now.p99 / before.p99 : Infinity;
      const meaning = ratio < 1.25 ? 0 : ratio < 3 ? 1 : 2;
      return option === P99_OPTIONS[meaning];
    }
    case "saturates-first": {
      const load = step.sim?.load;
      if (!load || load.current === undefined) return undefined;
      const now = load.windows[load.current];
      if (load.windows.slice(0, load.current).some((w) => w.saturated.length)) return undefined;
      if (option === SATURATION_OPTIONS.servers) return now.saturated.some((id) => id.startsWith("server"));
      if (option === SATURATION_OPTIONS.db) return now.saturated.includes("db");
      return undefined;
    }
    case "route": {
      const r = step.sim?.route;
      if (!r || r.request !== c.request) return undefined;
      const id = Object.entries(SERVER_NAMES).find(([, name]) => name === option)?.[0];
      if (!id) return undefined;
      return id === r.chosen;
    }
    case "health": {
      const h = step.sim?.health?.find((x) => x.id === c.server);
      if (!h || yes === undefined) return undefined;
      return yes === !h.healthy;
    }
    case "replica-version": {
      const r = step.sim?.read;
      const asked = /^v(\d+)$/.exec(option);
      if (!r || r.store !== "replica" || !asked) return undefined;
      // A replica applies versions in order, so a read can't return less than it had when the app decided.
      if (r.returned < r.replicaAt) throw new Error("the replica returned less than it had applied");
      return Number(asked[1]) === r.returned;
    }
    case "caught-up": {
      const r = step.sim?.read;
      if (!r || !r.token || yes === undefined) return undefined;
      return yes === r.replicaAt >= r.token;
    }
    case "read-route": {
      const r = step.sim?.read;
      if (!r?.fix || !r.token) return undefined;
      // Read-your-writes, recomputed: the replica only if it had applied the session's token.
      const store = r.replicaAt >= r.token ? "replica" : "primary";
      if (store !== r.store) throw new Error("the read didn't go where read-your-writes sends it");
      const named = Object.entries(READ_ROUTE_OPTIONS).find(([, words]) => words === option)?.[0];
      if (named === undefined) return undefined;
      return named === store;
    }
    case "cas-expect": {
      const e = step.sim?.edit;
      const asked = /^v(\d+)$/.exec(option);
      if (!e?.cas || e.op !== "write" || !asked) return undefined;
      // What the write expects is the version its editor last read, in this replay.
      const read = trace.steps
        .slice(0, check.step)
        .reverse()
        .find(
          (s) => s.sim?.run === step.sim!.run && s.sim?.edit?.editor === e.editor && s.sim.edit.op === "read",
        );
      if (!read) return undefined;
      if (read.sim!.edit!.expected !== e.expected)
        throw new Error("the write doesn't expect the version its editor read");
      return Number(asked[1]) === read.sim!.edit!.expected;
    }
    case "write-outcome": {
      const e = step.sim?.edit;
      if (!e || e.op !== "write") return undefined;
      // Blind writes always apply; compare-and-set applies only if the row is still at the expected version.
      const outcome = !e.cas || e.rowVersion === e.expected ? "applied" : "rejected";
      if (outcome !== e.outcome)
        throw new Error("the write's recorded outcome isn't what compare-and-set decides");
      const named = Object.entries(WRITE_OUTCOME_OPTIONS).find(([, words]) => words === option)?.[0];
      if (named === undefined) return undefined;
      return named === outcome;
    }
    case "final-value": {
      const e = step.sim?.edit;
      if (!e || e.op !== "write" || e.kind !== "stock" || e.delta === undefined || !/^-?\d+$/.test(option))
        return undefined;
      const applied = !e.cas || e.rowVersion === e.expected;
      // The stock after the write: the value it computed from what it read, if it applied; else unchanged.
      const after = applied ? Number(e.read) + e.delta : undefined;
      if (after === undefined || String(after) !== e.after)
        throw new Error("the row's value isn't what the write computed");
      return Number(option) === after;
    }
    case "cache-hit": {
      const c = step.sim?.cacheOp;
      if (!c || c.op !== "get") return undefined;
      // A hit is a live entry when the get arrives.
      const hit = c.entryBefore !== undefined;
      if (hit !== c.hit) throw new Error("the read's hit or miss doesn't match the cache");
      const named = Object.entries(HIT_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : (named === "hit") === hit;
    }
    case "read-price": {
      const c = step.sim?.cacheOp;
      const asked = /^\$(\d+)$/.exec(option);
      if (!c || c.op !== "get" || !asked) return undefined;
      // Cache-aside: a hit returns the cached price; a miss, the database's.
      const price = c.entryBefore ? c.entryBefore.price : c.db.price;
      if (price !== c.price) throw new Error("the read didn't return what cache-aside returns");
      return Number(asked[1]) === price;
    }
    case "set-kept": {
      const c = step.sim?.cacheOp;
      if (!c || c.op !== "set" || c.version === undefined) return undefined;
      // A versioned store is kept only if its version is at least the newest the cache knows.
      const outcome =
        !c.versioned || c.knownBefore === undefined || c.version >= c.knownBefore ? "stored" : "rejected";
      if (outcome !== c.outcome) throw new Error("the store's outcome isn't what the cache's rule decides");
      const named = Object.entries(SET_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === outcome;
    }
    case "expire-together": {
      const st = step.sim?.stampede;
      if (st?.event !== "deploy" || !st.expires?.length || yes === undefined) return undefined;
      return yes === (new Set(st.expires.map((x) => x.at)).size === 1);
    }
    case "fetch-or-wait": {
      const st = step.sim?.stampede;
      if (st?.event !== "miss" || st.inflightNode === undefined) return undefined;
      // Single-flight: a miss waits when a fetch for its key is already on its way from its node.
      const action = st.singleFlight && st.inflightNode > 0 ? "wait" : "fetch";
      if (action !== st.action) throw new Error("the miss didn't do what single-flight decides");
      const named = Object.entries(FETCH_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === action;
    }
    case "db-count": {
      const st = step.sim?.stampede;
      if (st?.event !== "miss" || st.inflightAll === undefined || !/^\d+$/.test(option)) return undefined;
      if (st.singleFlight || st.action !== "fetch") return undefined;
      // Without single-flight every miss is another fetch: the ones already on their way, plus this one.
      return Number(option) === st.inflightAll + 1;
    }
    case "finish-in-time": {
      const r = step.sim?.retry;
      if (
        r?.event !== "send" ||
        r.ahead === undefined ||
        r.workers === undefined ||
        r.serviceMs === undefined ||
        r.outcome === undefined ||
        yes === undefined
      )
        return undefined;
      // The answer is what happened; the question is fair only when the numbers on screen settle it the same way.
      const finished = r.outcome === "answered";
      const clear = clearFinish(r.ahead, r.workers, r.serviceMs, r.timeoutMs);
      if (clear === undefined) throw new Error("the numbers on screen don't settle it with a clear margin");
      if (clear !== finished)
        throw new Error("the estimate from the numbers on screen disagrees with what happened");
      if (finished !== (r.request !== undefined && answeredInTime(trace, step.sim!.run, r.request)))
        throw new Error("the recorded outcome doesn't match the request's answer");
      return yes === finished;
    }
    case "original-or-retry": {
      const r = step.sim?.retry;
      if (r?.event !== "send" || r.attempt === undefined) return undefined;
      // The user's earlier requests in this replay: an original has none.
      const run = step.sim!.run;
      const earlier = trace.steps
        .slice(0, trace.steps.indexOf(step))
        .filter(
          (x) => x.sim?.run === run && x.sim.retry?.event === "send" && x.sim.retry.user === r.user,
        ).length;
      if (earlier !== r.attempt)
        throw new Error("the attempt number doesn't match the user's earlier requests");
      const named = Object.entries(ORIGIN_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : (named === "retry") === earlier > 0;
    }
    case "retry-wait": {
      const r = step.sim?.retry;
      if (r?.event !== "wait" || r.retry === undefined || r.waitMs === undefined) return undefined;
      // Retry k: no wait, exactly base × 2^k, or a random time from 0 up to it.
      const max = r.backoffMs * 2 ** r.retry;
      const fits =
        r.policy === "immediate"
          ? r.waitMs === 0
          : r.policy === "backoff"
            ? r.waitMs === max
            : r.waitMs <= max;
      if (!fits) throw new Error("the recorded wait doesn't follow the policy");
      const named = Object.entries(retryWaitOptions(max)).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === r.policy;
    }
    case "queue-wait": {
      const q = step.sim?.queueJob;
      if (q?.decision !== "queued" || q.waitedMs === undefined) return undefined;
      // The answer is the wait that happened; the question is fair only when the estimate from the numbers on screen
      // (jobs ahead × the time a job takes ÷ workers) lands in the same range with a clear margin.
      const estimate = clearWaitRange((q.ahead * q.serviceMs) / q.consumers, q.deadlineMs);
      if (estimate === undefined)
        throw new Error("the numbers on screen don't settle the wait with a clear margin");
      const range = clearWait(q.ahead, q.consumers, q.serviceMs, q.waitedMs, q.deadlineMs);
      if (range === undefined)
        throw new Error("the estimate from the numbers on screen disagrees with what happened");
      const at = waitOptions(q.deadlineMs).indexOf(option);
      return at === -1 ? undefined : at === range;
    }
    case "full-queue": {
      const q = step.sim?.queueJob;
      if (!q || q.bound === null) return undefined;
      if (q.ahead < q.bound) throw new Error("the queue isn't full");
      // A full queue: reject turns the upload away, block holds it, drop-oldest queues it and drops the oldest.
      if (onFull(q.bound, q.policy, q.ahead) !== q.decision)
        throw new Error("the upload didn't get what the policy decides");
      const named = Object.entries(FULL_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === q.decision;
    }
    case "drop-which": {
      const q = step.sim?.queueJob;
      if (q?.decision !== "dropped-oldest" || !q.oldest) return undefined;
      if (q.dropped !== q.oldest) throw new Error("the job dropped wasn't the oldest queued");
      const named = Object.entries(dropOptions(q.oldest, q.job)).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === "oldest";
    }
    case "shard-of": {
      const r = step.sim?.shardRead;
      if (!r || r.hot) return undefined;
      // A key lives on hash(key) mod shards; the hash is recomputed from the key.
      if (keyHash(r.key) !== r.hash) throw new Error("the key's hash isn't what hashing it gives");
      if (r.home !== r.hash % r.shards || (r.shard !== undefined && r.shard !== r.home))
        throw new Error("the read went to a shard other than hash mod shards");
      const at = shardOptions(r.home, r.shards).indexOf(option);
      return at === -1 ? undefined : option === `Shard ${r.hash % r.shards}`;
    }
    case "hot-shard": {
      const load = step.sim?.shardLoad;
      if (!load?.hot) return undefined;
      const saturated = load.shards.filter((x) => x.saturated);
      if (saturated.length !== 1) throw new Error("not exactly one shard saturated");
      if (keyHash(load.hot.key) !== load.hot.hash)
        throw new Error("the hot key's hash isn't what hashing it gives");
      const named = load.shards.findIndex((x, i) => option === `Shard ${i}` && x.id.endsWith(`-${i}`));
      return named === -1 ? undefined : load.shards[named].saturated;
    }
    case "cache-or-shard": {
      const r = step.sim?.shardRead;
      if (!r?.cache || r.cache.expiresAt === undefined || r.cache.storedAt === undefined) return undefined;
      // An entry serves reads until it expires.
      const hit = cacheHits({ storedAt: r.cache.storedAt, expiresAt: r.cache.expiresAt }, step.sim!.t);
      if (r.cache.expiresAt !== r.cache.storedAt + r.cache.ttlMs)
        throw new Error("the entry doesn't last its TTL");
      if (hit !== r.cache.hit) throw new Error("the read didn't do what the cache entry decides");
      const named = Object.entries(cacheOrShardOptions((r.home + r.copy) % r.shards)).find(
        ([, w]) => w === option,
      )?.[0];
      return named === undefined ? undefined : (named === "hit") === hit;
    }
    case "starved-by": {
      const q = step.sim?.limitRequest;
      if (!q || q.limit) return undefined;
      // It waits because every worker is busy; what's ahead of it is mostly the flood's, other clients', or its own.
      if (q.ahead === 0 || q.busy < q.workers) throw new Error("the request isn't waiting");
      if (q.client === q.floodClient) throw new Error("the request is the flooding client's own");
      if (q.aheadFlood + q.aheadOwn > q.ahead) throw new Error("the queue's owners don't add up");
      const owner = majorityAhead(q.ahead, q.aheadFlood, q.aheadOwn);
      if (owner === undefined) throw new Error("no one's requests are a majority of the queue");
      const named = Object.entries(starveOptions(q.floodClient, q.client)).find(([, w]) => w === option)?.[0];
      return named === undefined ? undefined : named === owner;
    }
    case "limit-token": {
      const q = step.sim?.limitRequest;
      if (!q?.limit || q.tokensMilli === undefined) return undefined;
      if (q.tokensMilli > q.limit.burst * 1000) throw new Error("the bucket holds more than its burst");
      // A whole token in the client's own bucket lets it through; another client's flood never touches that bucket.
      const gets = takesToken(q.tokensMilli);
      if (gets !== (q.decision === "admitted"))
        throw new Error("the request didn't get what its bucket decides");
      const named = Object.entries(tokenOptions(q.floodClient, q.client)).find(([, w]) => w === option)?.[0];
      return named === undefined ? undefined : named === "yes" ? gets : named === "no" ? !gets : false;
    }
    case "retry-after": {
      const q = step.sim?.limitRequest;
      if (!q?.limit || q.tokensMilli === undefined || q.decision !== "limited") return undefined;
      // Retry-After is the time to refill the rest of one token at the client's rate.
      if (retryAfterMs(q.tokensMilli, q.limit) !== q.retryAfterMs)
        throw new Error("the 429's Retry-After isn't the time to the next token");
      const ra = retryAfterOptions(q.tokensMilli, q.limit);
      if (!ra.clear) throw new Error("the bucket's numbers don't settle the Retry-After clearly");
      return ra.options.includes(option) ? option === ra.answer : undefined;
    }
    case "why-waiting": {
      const d = step.sim?.dependency;
      if (d?.event !== "arrive" || d.needsX === undefined || d.ahead === undefined) return undefined;
      const { busy, onX, workers } = d.service;
      if (onX > busy || busy > workers) throw new Error("the workers' state is impossible");
      // It waits because no worker is free: either all of them wait on X, or all of them work on other pages.
      if (d.ahead === 0 || busy < workers) throw new Error("the request isn't waiting");
      const named = Object.entries(WAIT_REASON_OPTIONS).find(([, words]) => words === option)?.[0];
      if (named === undefined) return undefined;
      return named === "onX" ? onX === workers : named === "needsX" ? d.needsX : busy - onX === workers;
    }
    case "reach-or-fail": {
      const d = step.sim?.dependency;
      if (d?.event !== "call" || d.reaches === undefined || !d.breaker.on) return undefined;
      // Closed: the call goes through; open: it fails fast; half-open: only the trial goes through.
      const reaches = callReachesX(d.breaker, step.sim!.t);
      if (reaches !== d.reaches) throw new Error("the call didn't do what the breaker decides");
      const named = Object.entries(REACH_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : (named === "reaches") === reaches;
    }
    case "call-wait": {
      const d = step.sim?.dependency;
      if (d?.event !== "call" || !d.reaches) return undefined;
      // A call to X holds its worker until X answers, or at most the timeout.
      if (option === callWaitWords(null)) return d.timeoutMs === null;
      const m = /^At most (\d+(?:\.\d+)?) (ms|s)$/.exec(option);
      if (!m) return undefined;
      const ms = Number(m[1]) * (m[2] === "s" ? 1000 : 1);
      if (callWaitWords(ms) !== option) return undefined;
      return d.timeoutMs === ms;
    }
    case "breaker-state": {
      const d = step.sim?.dependency;
      if (d?.event !== "breaker" || !d.to) return undefined;
      // Derived from when it last opened and the cooldown: closed when it isn't open.
      const state = breakerState(d.breaker, step.sim!.t);
      if (state !== d.to) throw new Error("the breaker's recorded state doesn't follow from its record");
      const named = Object.entries(BREAKER_OPTIONS).find(([, words]) => words === option)?.[0];
      return named === undefined ? undefined : named === state;
    }
    case "decision": {
      const d = step.sim?.decision;
      if (!d || d.actor !== c.actor) return undefined;
      const meaning = Object.entries(DECISION_OPTIONS[c.actor]).find(([, words]) => words === option)?.[0];
      if (meaning === undefined) return undefined;
      return meaning === d.choice;
    }
  }
}
