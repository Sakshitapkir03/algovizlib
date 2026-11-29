import { defineLesson } from "@/lib/catalog";

/**
 * A shared API with 8 workers takes about 40 ms a request (about 200 a second). Ten clients send 8 requests a second
 * each; clients give up after 1 s. From 5 s for 20 s, C1 (a partner's sync job stuck in a retry loop) sends 20 times
 * its rate. Ana uses C4's app at 14 s; in the limited replay C1's request at 11.75 s finds less than a token.
 */
const base = { seed: 1 };

export const noisyClient = defineLesson({
  slug: "noisy-client",
  topicSlug: "rate-limiting",
  title: "One client starves the rest",
  kind: "incident",
  status: "available",
  symptom: "One customer's script made the API slow for everyone, until most requests timed out.",
  order: 0,
  minutes: 6,
  report: `A public API serves ten client apps, each sending about 8 requests a second. Its 8 workers finish about 200 a second, so normal traffic, 80 a second, uses well under half of it. Clients give up on a request after a second.

One afternoon a partner's sync job gets stuck in a retry loop and sends 160 requests a second for 20 seconds. Within seconds, every other app's requests start timing out, though none of them changed anything.`,
  whatWentWrong: `The API had one first-come, first-served queue for everyone and no limit per client. The flood and everyone else's traffic, 240 a second together, was more than the 200 a second the workers could finish, so the queue grew by about 40 requests a second, most of them the flooding client's. A well-behaved client's request waited behind all of them: once the queue passed about 200, the wait passed a second and the request was answered after its client had given up. The API was busy the whole time, mostly doing work no one was waiting for.`,
  fix: `Give each client its own **token bucket**: it holds up to a burst of tokens and refills at the client's rate. A request takes a token and goes on; a request that finds less than a whole token gets an immediate **429 Too Many Requests** with **Retry-After**, the time until the next token, and never reaches a worker. The flooding client is held to its rate, and everyone else's requests find a short queue.

The replayed limit is 16 requests a second with a burst of 16, twice each client's normal rate and a second's worth of burst. Retry-After here is exact; the HTTP header counts whole seconds (rounded up), and many APIs also send the exact reset time.

Honest costs:

- **Legitimate bursts are limited too.** A client sending 30 requests at once gets 14 of them refused with a burst of 16, and none with 40. With a burst of 1, even ordinary traffic gets 429s, because random arrivals come in clumps. The burst allowance absorbs clumps, but it's also how much a flood gets through at once.
- **The limit must be chosen with total capacity in mind.** A limit at a client's own average refuses its ordinary clumps. Limits that add up to more than the API can do promise capacity it doesn't have: at 30 a second each (300 in all, against 200), every run overloads when all clients use their limits. The replayed limits add up to 80% of capacity.
- **Clients must back off.** A client that retries a 429 at once just spends its tokens faster; it should wait the Retry-After (see "Retries made the outage worse").

Not simulated: limiting across **several servers** needs a shared counter (in Redis, say), and two servers checking and taking the last token at the same moment both succeed unless the check-and-take is atomic, a race a later case study covers. **Fixed windows** (count requests per calendar second or minute) are the simplest, but let a client send twice its limit across a window boundary; **sliding windows** (a log of request times, or a weighted count over the last two windows) close that gap at the cost of memory or approximation. A token bucket gives a steady rate with an explicit burst.`,
  proofScope: `The simulation checks both rules over seeds 1–10, floods of 5×, 10×, and 20× a client's rate lasting 20 seconds, and 5, 10, and 20 clients sharing 80 requests a second of normal traffic, on a single API server with 8 workers at about 40 ms a request (about 200 a second). Limits add up to 80% of capacity (twice each client's normal rate) with a burst of one second's worth; clients give up after 1 second and don't retry. Rule 1 counts requests arriving from the flood's start to 5 seconds after it ends. Service times are illustrative.`,
  rules: [
    "Rule 1 (fairness): while one client floods, every well-behaved client gets at least 90% of its requests answered within 1 second (a 429 counts as not answered).",
    "Rule 2 (the limit holds): in any window of time, no client has more requests admitted than its burst plus its rate times the window.",
  ],
  takeaways: [
    "One shared queue lets the heaviest client decide everyone's wait; a per-client limit keeps one client's flood its own problem.",
    "A token bucket allows a steady rate plus a burst; over the limit, answer 429 with Retry-After at once, before using a worker.",
    "Too tight a limit refuses ordinary clumps of traffic, and no burst allowance refuses even well-behaved clients.",
    "Limits must add up to less than capacity, or a busy hour overloads the API anyway.",
  ],
  replays: [
    {
      args: [
        [
          { label: "no limits", ...base, limit: null, follow: [{ name: "Ana", client: 3, atMs: 14000 }] },
          {
            label: "limits",
            ...base,
            limit: { rps: 16, burst: 16 },
            follow: [
              { name: "C1", client: 0, atMs: 11750 },
              { name: "Ana", client: 3, atMs: 14000 },
            ],
          },
        ],
        { seeds: [1, 10], factors: [5, 10, 20], clients: [5, 10, 20] },
      ],
    },
  ],
  relatedPatterns: [],
  relatedLessons: [
    {
      topicSlug: "idempotency",
      slug: "retry-storm",
      reason: "A client retrying in a loop is a common flood, and a 429 only helps if the client backs off.",
    },
    {
      topicSlug: "queues",
      slug: "runaway-queue",
      reason:
        "Both lessons turn work away early, before it waits in a queue past the point anyone is waiting for it.",
    },
  ],
  tags: ["rate limiting", "token bucket", "429", "fairness"],
});
