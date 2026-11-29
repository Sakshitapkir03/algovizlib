import { defineLesson } from "@/lib/catalog";

/**
 * 100 requests a second reach a product-page service with 8 workers (~20 ms of work each); 20% also call the
 * recommendations service, X (~50 ms). Clients give up after 1 s. From 3 s, X hangs for 5 s. Ana asks for a page with
 * recommendations at 3.2 s, Ben for a plain product page at 3.8 s, and Cara for one with recommendations at 4.0 s.
 */
const base = {
  seed: 1,
  rps: 100,
  share: 0.2,
  hang: { fromMs: 3000, durationMs: 5000 },
  follow: [
    { name: "Ana", atMs: 3200, needsX: true },
    { name: "Ben", atMs: 3800, needsX: false },
    { name: "Cara", atMs: 4000, needsX: true },
  ],
};

export const hangingDependency = defineLesson({
  slug: "hanging-dependency",
  topicSlug: "timeouts",
  title: "One dependency hangs, everything hangs",
  kind: "incident",
  status: "available",
  symptom: "The recommendations service hung, and product pages that never use it stopped loading too.",
  order: 0,
  minutes: 5,
  report: `A product-page service answers 100 requests a second with 8 workers. One in five pages also shows recommendations, fetched from a separate recommendations service.

The recommendations service starts hanging. Within half a second, every product page stops loading, including the four in five that never ask for recommendations.`,
  whatWentWrong: `Calls to the recommendations service had no timeout. Each request that needed it held a worker while it waited, and a hanging service never answered, so one by one all 8 workers ended up waiting on it. Plain product pages, which never needed it, queued behind them until their callers gave up. One slow dependency took down everything that shared its workers.`,
  fix: `Two changes on the service's calls to the recommendations service, X.

- **A timeout (250 ms):** a call that takes longer fails, the worker is freed, and the page goes out without recommendations. Its limit: while X hangs for everyone, every call still holds a worker for the full timeout. At 20% of 100 requests a second that's 5 worker-seconds every second out of 8; at 30%, or with a 1-second timeout, it's more than the workers have.
- **A circuit breaker:** after 5 failed calls in a row it opens, and every call fails at once with the fallback (no recommendations), so no worker waits at all. After a 2-second cooldown it's half-open: one trial call goes through; if it succeeds the breaker closes and calls resume, if not it opens again. A breaker needs the timeout: a call that hangs never fails, so on its own the breaker never opens.

Not simulated: **bulkheads**, a separate, limited pool of workers (or connections) per dependency, so a hanging X can only tie up its own pool. The trade-off: capacity split into pools sits idle in one while another is short, and each pool has to be sized.

The cost: while the breaker is open, pages that wanted recommendations go out without them.`,
  proofScope: `The simulation checks both rules over seeds 1–10, hangs of 2, 5, and 10 seconds, and 10%, 20%, and 30% of requests needing X, at 100 requests a second with 8 workers and clients giving up after 1 second. With no fix a rule breaks in 89 of 90 runs; the timeout alone (250 ms) breaks the isolation rule in 14, all with 30% needing X and hangs of 5 or 10 seconds; the breaker alone changes nothing (a hanging call never fails, so it never opens); with both, no run breaks either rule. The breaker opens after 5 failures in a row and tries again after 2 seconds. Service times are illustrative.`,
  rules: [
    "Rule 1: from the moment X starts hanging, at least 90% of the product pages that don't need X arriving in every 1-second window are answered before their caller gives up.",
    "Rule 2: from 3 seconds after X recovers, at least 90% of the requests needing X arriving in every 1-second window get their recommendations in time.",
  ],
  takeaways: [
    "A call with no timeout to a dependency that hangs holds a worker forever, and enough of them stop everything that shares those workers.",
    "A timeout frees the worker, but while the dependency hangs for everyone each call still costs the full timeout.",
    "A circuit breaker fails calls fast once they keep failing, then lets one trial through to see if the dependency is back; it needs the timeout to see failures.",
    "Serve a fallback while the breaker is open; separate pools per dependency (bulkheads) limit the damage further.",
  ],
  replays: [
    {
      args: [
        [
          { label: "no timeout", ...base, timeoutMs: null, breaker: false },
          { label: "breaker", ...base, timeoutMs: 250, breaker: true },
        ],
        { seeds: [1, 10], hangs: [2000, 5000, 10000], shares: [0.1, 0.2, 0.3] },
      ],
    },
  ],
  relatedPatterns: [],
  relatedLessons: [
    {
      topicSlug: "load-balancing",
      slug: "slow-server",
      reason:
        "Both show slow work holding workers until unrelated requests fail; there the slow part is one server behind a balancer.",
    },
  ],
  tags: ["timeouts", "circuit breaker", "fallback", "load"],
});
