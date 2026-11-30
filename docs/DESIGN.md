# algovizlib: design

How the app is put together, for someone reading the code for the first time. The working reference for every
rule and convention (and the place agents and contributors read first) is [CLAUDE.md](../CLAUDE.md); this page is the
short version.

## The idea in one diagram

Every video is data, and every number on screen comes from running the real algorithm.

```
catalog problem ──► trace ──────────────► storyboard ──► validator ──► player
 (statement,        (deterministic         (scenes:       (schema +     (Remotion,
  examples,          instrumented           narration,     arithmetic +  in the
  reference          solution: every        captions,      every value   browser)
  solution)          decision as a step)    elements)      vs. the trace)
```

1. **Catalog.** 20 patterns in four groups, 103 problems. Each problem is a typed file (Zod schema): an original
   statement, examples with machine-readable `args` and `expected`, hints, and the key idea. Each example is checked
   against an independent, test-only reference solution.
2. **Trace.** For each problem, an instrumented solution (`src/lib/traces/<pattern>/<slug>.ts`) runs the algorithm on
   one example and records every decision as a step: pointers, comparisons, the state of the structure (a window, a
   heap, a DP table, a linked list's links…), and a one-sentence note. Key steps are the ones a video must show.
3. **Storyboard.** Typed data: 6–10 scenes, each with narration, a caption, and elements (cards, bars, pointers,
   equations, trees, graphs, tables: 47 primitive types). A scene can bind to a trace step and leave out every value
   the step already knows; the resolver fills them in. Storyboards are hand-written or generated offline by a model
   (`pnpm generate:storyboards`); the model writes the story, and code decides whether it's correct.
4. **Validator.** `validateStoryboard()` rejects a storyboard whose arithmetic is wrong, whose pointers sit in the
   wrong place, whose structure differs from the trace at that step, or that skips a key step. Nothing reaches the
   site without passing it.
5. **Player.** `@remotion/player` renders the storyboard as a composition in the browser (no video files). Theme,
   reduced motion, and the player's on-screen width are inputs, so text stays readable on a phone.

## System design: a simulation as the ground truth

System design lessons use the same loop with a **deterministic, seeded discrete-event simulation** in place of a
trace (`src/lib/sim/`). It runs in the browser and in tests, and every number on screen (which message was lost,
when a client timed out, which request read which stored value, how many charges the ledger holds) comes from it.

```
scenario ──► simulation ──────────────► storyboard ──► validator ──► player
 (components,   (event loop, virtual        (scenes bound     (every message,
  timings,       clock, seeded streams;      to simulation     state, table row,
  failures,      a step per event worth      steps)            metric, and the
  safeguards)    showing; rule checks)                         topology)
```

- **Determinism.** A virtual clock in whole milliseconds; events ordered by time, then by when they were scheduled.
  No `Math.random` and no real clock: every draw comes from a named stream seeded from the scenario's seed and the
  stream's name, so streams don't affect each other and the same scenario always replays exactly.
- **What a step records:** the event and its time; each component's state and a short note; the messages on their
  links; the replay's sequence of messages and notes so far; the stored tables (idempotency keys, a ledger); metrics;
  the decision a component made (charge, return a stored result, wait, deduplicate); the lesson's rules broken so far.
- **Growth rule.** In a growth story, a component the system grows (a balancer, a second server) is marked as added
  after the component the simulation measured saturated; the validator rejects any scene that shows it before an
  earlier scene showed that measurement.
- **Proving the fix.** For small scenarios, the tests and the lesson's last step lose every message of a failure-free
  run, and for each of those every message sent after it (which reaches the retries' own messages). Without the fix
  some placement breaks the rule; with it none does. Bounded, and said so on screen.
- **Limits.** Latencies are illustrative distributions, not measurements; runs are small (no traffic at scale); races
  come from scheduling, not threads; there's no clock skew yet; the proof covers lost messages, not crashes.
- **Plugging in.** A lesson's storyboard binds to the simulation through the same trace binding (steps carry a `sim`
  state; the trace carries the system's components), so resolution, key-step coverage, quick checks, the tutor's step
  context, progress, resume, and the review queue work unchanged. Four primitives draw it: a system diagram with
  messages travelling links, a sequence view of one replay, stored tables, and metrics.

**Curriculum.** Fundamentals (estimates, load balancing, caching and stampedes, replication lag, sharding and hot
keys, concurrent writes, idempotency and retry storms, backpressure, rate limiting, timeouts) and case studies (URL
shortener, rate limiter service, chat, news feed, payments), each an **incident replay** (a real class of bug, then
the fix under the same failures) or a **growth story** (one server upward, a component added only after the
simulation measures the bottleneck that justifies it).

**The first growth story, "Is one server enough?"** Estimate the peak (40,000 users × 54 requests a day ÷ 86,400 s
= 25 req/s on average, × 3 = 75 at peak), then ramp traffic on one server: at 60 req/s its 4 workers saturate (about
50 served a second, the queue growing, p99 at a second; the database 2% busy). Only after that measured bottleneck
does a balancer and a second server appear (the validator's growth rule), and the replay measures the new limit
(about 100 req/s). Tests check the saturation point against workers ÷ service time and Little's law.

**"One slow server takes everyone down."** Two servers behind a round-robin balancer; server 2 becomes 6× slower.
Round robin keeps sending it every other request, so about half of all requests are slow or time out while server
1 sits mostly idle. Least-outstanding routing never sends a request to a full server while the other has room (with
equal workers on both, checked at every routing decision, counting requests in transit), and health checks take
server 2 out of rotation until it recovers. Checked over seeds 1–20 × four slowdowns at 40 req/s: round robin breaks
the rule in 80 of 80 runs, the fix in 0.

**"I posted a comment and it vanished."** Writes go to a primary, reads to a replica fed by an ordered replication
stream (a mean lag with a long tail, plus a lag spike). Ana posts during a spike, reloads 300 ms after "posted", and
the replica, two versions behind, returns the page without her comment; it comes back once the replica applies her
version 1.8 s later. Rerunning the traffic at mean lags of 50, 200, 500, and 1000 ms shows the stale reloads growing.
The fix, read-your-writes: the session keeps its last confirmed write's version, and the replica serves a read only
once it has applied it (otherwise the primary does). Its cost is measured: 11–20% of reads move to the primary as lag
grows. Checked on every read issued after a confirmed write over seeds 1–20 × 4 lags × spike on/off × 3 reload delays:
reading the replica breaks the rule in 469 of 480 runs, the fix in 0. It depends on one primary with one ordered stream,
the token on every read of the session (a second device without it breaks it, tested), and no failover; versions, not
clock times, decide.

**"The queue ate all the memory."** An upload service puts a thumbnail job on an in-memory queue for every upload; 4
workers finish about 20 a second. Uploads come at 12 a second, then 30 a second for a minute. A thumbnail is useful for
10 s after its upload (the upload page then shows a placeholder), and the process holds 64 MB plus 1 MB a job, 512 MB
at most. With no bound the queue grows about 10 jobs a second; by Little's law a job's wait is about the queue ÷ the
throughput, so Ana's job, joining 263 others, waits 13.1 s and comes out late; at 46 s the process runs out of memory
and loses the 449 jobs it held, Ben's among them, with no one told. A bound of 100 keeps waits near 5 s and memory at
168 MB, and the full-queue policy decides who pays: reject turns away 509 new uploads, each told at once; drop-oldest
removes 509 jobs that had waited longest, each uploader told; block holds uploads upstream, so 409 users give up after
5 s and 727 jobs finish late, because the deadline counts from the upload. The bound has to fit both the deadline (200
at 20 a second) and memory (about 444): 200 breaks the deadline in 10 of 10 runs, 494 crashes in 10 of 10. Over seeds
1–10 × 24/30/36 uploads a second × 20/40/60 s × 3/4/6 workers: no bound breaks a rule in 169 of 270 runs (85
crashes), block 158, reject and drop-oldest 0 (rules: memory never passes its limit; every accepted job processed
within 10 s of its upload or dropped with its uploader told). Autoscaling and durable queues are described, not
simulated.

**"One celebrity melts a shard."** A growth story with an incident inside it. Profile reads go to one database (4
workers at about 20 ms a read, about 200 a second), which the simulation measures saturating at 200 reads a second;
only then is the data split across 4 shards by `hash(key) mod 4` (the hash reduced to 0–999 so a learner can do the
mod), which spread evenly and saturate together at about 800. Then 25% of 480 reads a second are for `@nova` (hash 397,
shard 1): shard 1 is 100% busy while the others are 43–46%, and an ordinary profile on shard 1 (Cara's, hash 717)
waits behind the flood and times out. The validator enforces the order: shards may appear only after a scene measured
the database saturated, and a hot-key fix only after a scene measured shard 1 saturated while the others weren't (a
node's `notSaturated` list and step-level `grownAfter` gates, since copies add no component). A cache in front puts
shard 1 back at the others' load but serves stale profiles (77% of hits, up to the 5 s TTL) and sends a few reads to the
shard at each expiry; 4 copies bring every shard to 59–64% at 4 shard writes per edit, and 2 copies aren't enough
(80%). Over seeds 1–10 × 2/4/8 shards × 10/25/40% hot at 60% load: no fix breaks a rule in 54 of 90 runs, the cache
and one copy per shard in 0 (rules: no shard over 85% busy; at least 90% of ordinary reads in time, in every window).
Consistent hashing and resharding are described, not simulated.

**"One client starves the rest."** Ten clients send 8 requests a second each to one API whose 8 workers finish about
200 a second; clients give up after 1 s. From 5 s, C1 (a partner's sync job stuck in a retry loop) sends 160 a second
for 20 s. With one shared queue the queue reaches 603, mostly C1's, and from 15 to 20 s not one of 1,147 requests is
answered in time, from any client; Ana's request joins 281 waiting, 201 of them C1's. A token bucket per client (16 a
second, burst 16: twice the normal rate, the limits 80% of capacity) answers C1's excess with an immediate 429 and
Retry-After, the time to its next token (46 ms for a bucket holding 0.26 tokens), and every other client gets 100%
answered with no 429s. The costs are measured: a legitimate batch of 30 has 29 refused with a burst of 1 (plus 413
ordinary requests, since random traffic clumps), 14 with 16, none with 40; limits at a client's own average refuse its
clumps (8 of 10 runs), and limits adding up to 150% of capacity overload the API when every client uses them (10 of
10). Over seeds 1–10 × 5/10/20× floods × 5/10/20 clients sharing 80 requests a second, on one server: no limits starve
a client in 30 of 90 runs (and exceed the limit in all 90), a burst of 1 refuses well-behaved clients in 90, the limits
break neither rule (rules: every well-behaved client at least 90% answered in time while one floods; no client admitted
more than burst + rate × window in any window, checked exactly). Several servers and fixed and sliding windows are
described, not simulated.

**"One dependency hangs, everything hangs."** 100 requests a second reach a product-page service with 8 workers;
20% also call the recommendations service, X. From 3 s X hangs for 5 s. With no timeout, each call holds a worker,
all 8 are waiting on X within half a second, and product pages that never needed X go from all answered to 0 of 74 a
second, 264 queued. A 250 ms timeout frees the workers but each call still costs the full timeout (about 5 of the 8
workers' seconds every second here), so at 30% needing X or with a 1 s timeout it falls short; a circuit breaker on
its own never opens, because a call that hangs never fails. Together: the breaker opens after 5 failures in a row,
fails calls fast with a fallback (no recommendations), tries one call after 2 s, and closes 0.1 s after X recovers;
product pages stay at 74 of 74. Over seeds 1–10 × 2/5/10 s hangs × 10/20/30% needing X: no fix breaks a rule in 89 of
90 runs, the timeout alone 14, the breaker alone 89, both 0 (rules: from the hang on, 90% of product pages answered in
time; from 3 s after X recovers, 90% of requests needing X get recommendations). Bulkheads are described, not
simulated.

**"Retries made the outage worse."** 100 users a second call a service with 8 workers at about 50 ms a request
(about 160 a second of capacity). From 3 s the database it calls is 4× slower for 2 s; clients give up after 1 s and
retry at once, up to 3 times. The queue passes what the workers clear in a second, every request times out and is
sent again, and the service, which can't tell a retry from a new request and finishes everything it starts, gets 4.8×
the real traffic: 2 s after the slowdown ended, 108 real requests and 294 retries a second, every worker busy, 161
requests finished after their caller left, and none answered in time. It never recovers in the 10 s after the
slowdown. Backoff with jitter spreads retries out and helps most when its waits are comparable to the outage: without a
budget, over seeds 1–10, a 100 ms base breaks a rule in 10 of 10 runs, 500 ms in 9, 1 s in 7 (the replay's seed
recovers fully with 500 ms or 1 s), but it doesn't limit how many retries each client sends, and with a 4 s slowdown
even a 1 s base breaks a rule in 10 of 10. A retry budget (at most 10% of requests, shared by all clients) caps them:
back within 1 s. Over seeds 1–10 × 1/2/4 s slowdowns × 60/80/100
requests a second, retrying at once breaks a rule in 39 of 90 runs, backoff with jitter (100 ms base) in 41, the budget in none
(rules: from 5 s after the slowdown, 90% of real requests answered in time; never more than 1.5× the real traffic).
Shedding requests whose caller has given up drains the backlog faster and recovers 120/s with a 4 s slowdown, past
the range, where the budget alone doesn't. The cost: 97 of 1,507 users get an error sooner when the budget refuses
their retry, 1 of whom would have been answered.

**"Everything fell over when the cache expired."** The home page is built from four cached entries, all filled by a
deploy with the same 10-second TTL; at 500 page views a second the database's 8 workers sit idle. At 10 s all four
expire together: 76 queries for 4 values in half a second, the 64-slot queue full, p99 448 ms, 17 pages failed.
Single-flight (the first miss for a key fetches; the others wait for that result) makes it 4 queries, p99 52 ms.
Jittered TTLs (within 20%) spread keys set together; single-flight alone still queues 24 deep when 32 keys expire
together against 8 workers. Over seeds 1–10 × 200/500/1000 pages a second × 1/4/16/32 keys on one app node, both fixes
together break neither rule (one fetch per key at a time per node; a queue no longer than the workers, no failed pages).
The cost: waiting requests take the fetch's time, and single-flight is per app node unless coordinated.
Stale-while-revalidate and early refresh are described, not simulated.

**"The price changed but users see the old one."** A product page reads the price ($49, version 7) through a cache,
cache-aside, with a 10-second TTL. The admin changes it to $39. Not told, the cache serves $49 for about 10 seconds
after the update is saved. Deleting the entry after the write fixes most reads, but not this race: Ben's page missed,
read $49, paused, and stored it after the delete, replacing a fresh $39, so the old price is back for another TTL. The
fix, versioned invalidation: the delete leaves the new version behind and the cache keeps a store only if it isn't
older (Memcached's check-and-set or a Redis script can do that check atomically). Every interleaving of one writer and
one or two readers, warm and cold, plus a read after everything: no invalidation 72 of 148, delete after write 71 of
577, versioned 0 of 577, under the conditions that the conditional store is atomic and the version marker outlives any
read. The cost: about one extra database read per update.

**"Two edits, one lost."** One stock row at version 7 (20 in stock); Bo sells 3 and Cy receives 5. Both read version 7;
Bo's write lands as version 8 (17), then Cy's, computed from version 7, replaces it with 25: Bo's sale is gone with no
error. The fix, compare-and-set on the version: Cy's write expects version 7, finds version 8, and is rejected; Cy
re-reads and writes 22. Every interleaving is enumerated: two editors, 4 of 6 lose an edit with blind writes and none of
the 6 schedules with compare-and-set; three editors, 84 of 90, then none of 498. It depends on one database comparing
and writing atomically on the version, changes recomputed from the value just read, and retries until the write
applies. The cost is measured: with 16 editors at once, 5.9 retries per editor on average and 10 at most, and 56 of 320
edits gave up after 10 retries: compare-and-set prevents lost updates, not starvation. Atomic increments (counters) and
locks (long edits, at the price of waiting) are described, not simulated.

**The flagship, "Why was the customer charged twice?"** A client pays through an API that charges a payment provider;
either hop can lose a message. Without protection, a retry after a lost "paid" answer is a second payment. The fix: one
idempotency key per order, sent on every retry; the API claims it as "in progress" atomically before charging (an
overlapping retry waits for the result), stores the result under it, and forwards it to the provider, which
deduplicates too (so the API's own retries are safe). Checked against every single and double lost message on both hops (not crashes): 66 runs, 0
double charges. A crash between charging and recording is left for the Payments case study.

## Where things live

```
src/app/            routes (Next.js App Router, Cache Components): landing, /dsa, patterns, problems, /system-design
                    and its lessons, /review,
                    /me, auth pages, /api/* (auth, progress, quick checks, review, tutor, health)
src/content/        catalog (one file per pattern and problem), storyboards (+ generated JSON), narration manifest
src/lib/catalog/    schemas and the repository: the only way pages read content
src/lib/traces/     instrumented solutions (app code: the video resolves values from them)
src/lib/storyboard/ schemas, resolver, validator, shared timeline
src/video/          the Remotion composition, primitives, layout, and the phone-width fit checks
src/lib/progress/   progress records and rules, browser and account copies
src/lib/quickcheck/ questions built from the trace, their validator, and recorded answers
src/lib/walkthrough/"Try your own input": specs, parsing, and the in-browser build pipeline
src/lib/review/     the review queue's rules and schedule
src/lib/sim/        system design: the event loop, seeded streams, models (payments), proofs, "Your scenario"
src/lib/tutor/      "Ask about this step" (server only)
src/lib/generation/ offline storyboard and narration generation (never imported by the app)
tests/              Vitest; tests/reference-solutions/ is test-only
```

## Decisions worth knowing

**Static pages, data in the browser.** Every catalog page is prerendered. Session, progress, and the review queue
load in the browser, so a deploy serves HTML from the CDN and only `/api/*` runs on the server. The Remotion player is
loaded with `next/dynamic({ ssr: false })` because it reads the clock while rendering.

**Correctness by construction, not by review.** The model (or a person) can write anything; the schema, the resolver,
and the validator decide what ships. The same checks run on "Try your own input", where the browser builds a
walkthrough from the learner's input, refuses it if it fails validation or wouldn't fit a phone screen, and simplifies
scenes before giving up.

**One timeline.** `getSceneTimeline()` is the only source of scene start frames and cross-fade overlap. The
composition, scene list, scrubber, keyboard shortcuts, narration, quick-check pause points, and resume positions all
read it.

**Narration follows a single track.** Voiced videos play one stitched ElevenLabs MP3 per video; scene lengths come from
where each scene's speech starts in that track, so scene changes never touch the audio. Unvoiced videos use the
browser's speech synthesis, and the video waits at a scene's end rather than cutting a sentence.

**Accounts are optional.** Guests keep progress, quick-check answers, and review state in localStorage. Signing in
(GitHub or Google; email + password behind a flag) merges that into Postgres with rules that never lose information:
the more advanced status wins, the newer video position wins, every answer is kept once. Unverified accounts stay on
the browser copy.

**Features fail safe.** A missing table (a deploy whose migration hasn't run) returns a 503 with a log line naming the
fix; the browser keeps its data and the page keeps working. `/api/health` reports missing tables and pending
migrations.

**Server code stays on the server.** Modules holding secrets import `server-only`, and a test reads every client
component's imports. Generation code and AI SDKs are forbidden in app code by an ESLint rule and a test (the tutor's
server modules are the one exception).

## Data model

Postgres through Prisma 7 (`prisma/schema.prisma`, committed migrations): Auth.js's tables, `AuthToken` (hashed,
single-use verification and reset tokens), `RateLimit` (fixed-window counters shared by every instance), `Progress`,
`CheckResult` (quick-check answers), `ReviewState` (review intervals and snoozes), and `AskCache` (tutor answers to
suggested questions, with nothing that identifies the asker). Deleting a user cascades.

## Testing

Vitest, no network: models and OAuth providers are mocked, and the database tests run against a local Postgres
(skipped without one).

- Every catalog example against its reference solution, with the problem's judge (exact, unordered, float…).
- Every trace against the reference solution on every example that fits on screen.
- Every storyboard through the schema and the validator, plus mutated copies that must fail.
- Every scene of every video laid out at phone width: values fit their cards, pointers don't overlap, nothing runs into
  the bottom panel. A test forbids literal font sizes in the video code.
- Every quick-check question validated against the trace, with every word checked against what's on screen.
- 70 walkthrough specs with seeded random inputs: each parses back to itself, matches the reference answer, and builds a
  walkthrough that validates and fits.
- Auth flows, rate limits, token single use, account linking, progress merge, the tutor's grounding and limits, the
  review queue's rules, and the narration pipeline (stitching is checked by cross-correlating each clip in the track).

Browser checks (Playwright, muted, with a silent speech fake) cover phone and desktop widths in both themes with axe.
