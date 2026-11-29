import { defineLesson } from "@/lib/catalog";

/**
 * 100 users a second call a service with 8 workers at ~50 ms a request (about 160 a second of capacity). From 3 s, a
 * dependency hiccup makes every request 4× slower for 2 s. Clients give up after 1 s and retry up to 3 times. Ana, the
 * first user to arrive at or after 4.4 s, is followed through every attempt.
 */
const base = { seed: 1, rps: 100, retries: 3, followAtMs: 4400 };

export const retryStorm = defineLesson({
  slug: "retry-storm",
  topicSlug: "idempotency",
  title: "Retries made the outage worse",
  kind: "incident",
  status: "available",
  symptom: "A 2-second slowdown turned into an outage that didn't end when the slowdown did.",
  order: 1,
  minutes: 5,
  report: `A service answers 100 requests a second with 8 workers and room to spare. A dependency it calls hiccups for 2 seconds and every request takes four times as long.

The dependency recovers, but the service doesn't: its workers stay flat out, yet almost no user gets an answer, and it stays that way long after the slowdown has ended.`,
  whatWentWrong: `Clients give up after 1 second and retry at once, up to three times. During the slowdown the queue grew past what the workers clear in a second, so every request timed out and was sent again. The service can't tell a retry from a new request, and it finishes every request it starts, including the ones whose caller has already left. It received almost five times the real traffic, spent all its work on answers nobody was waiting for, and the retries alone kept the queue too long for anything to finish in time.`,
  fix: `Two changes to the clients, and one to the service.

- **Exponential backoff with jitter:** wait before retry k a random time up to a base × 2^k (100 ms here), so retries spread out over time instead of arriving in step. It helps most when its waits are comparable to the outage: without a budget, over seeds 1–10 of this 2-second slowdown, a 100 ms base still breaks a rule in 10 of 10 runs, 500 ms in 9, and 1 second in 7 (seed 1, the replay, recovers fully with 500 ms or 1 s). It doesn't limit how many retries each client sends, so when the outage outlasts the waits they all still arrive: with a 4-second slowdown, even a 1-second base breaks a rule in 10 of 10. That's why a budget is still needed.
- **A retry budget:** retries may be at most 10% of requests. Every real request earns a tenth of a token (at most 10 saved), a retry spends one, and a client with nothing to spend returns the error at once. This is what ends the storm: the service never gets more than about 1.2 times the real traffic, and the backlog drains.
- **Shedding (optional):** the request carries its deadline, and a worker drops a queued request whose caller has already given up instead of working on it. It clears the backlog faster, and it's what recovers a heavier hiccup that the budget alone doesn't.

The cost: some users get an error sooner, when the budget refuses their retry, and a few of them would have been answered on a later retry.`,
  proofScope: `The simulation checks both rules over seeds 1–10, slowdowns of 1, 2, and 4 seconds (each request 4× slower), and 60, 80, and 100 real requests a second, with 8 workers, a 1-second timeout, and up to 3 retries per user. Retrying at once breaks a rule in 39 of 90 runs (short slowdowns at low traffic clear on their own); backoff with jitter alone (100 ms base) in 41; with the budget, with or without jitter, no run breaks either rule. Past the range, at 120 a second with a 4-second slowdown, the budget alone doesn't recover within 5 seconds in any run (and in some not within 10); with shedding every run recovers within 1 second. It assumes every client follows the policy and the budget is shared by all clients. Service times are illustrative.`,
  rules: [
    "Rule 1: from 5 seconds after the slowdown ends, at least 90% of the real requests arriving in every 1-second window get their answer before their caller gives up.",
    "Rule 2: in no 1-second window does the service receive more than 1.5 times the real requests arriving in it.",
  ],
  takeaways: [
    "A retry after a timeout is more load on a service that's already too slow, and the service can't tell it from a new request.",
    "A queue of work nobody is waiting for keeps the service busy and its goodput at zero, even after the cause is gone.",
    "Backoff with jitter spreads retries out and helps most when its waits are comparable to the outage; it doesn't limit how many retries are sent, so a budget is still needed.",
    "Shedding requests whose caller has given up lets a backlog drain; the budget's cost is errors that come sooner.",
  ],
  replays: [
    {
      args: [
        [
          { label: "at once", ...base, policy: "immediate", budget: false },
          { label: "budget", ...base, policy: "jitter", budget: true },
        ],
        { seeds: [1, 10], slowdowns: [1000, 2000, 4000], rps: [60, 80, 100] },
      ],
    },
  ],
  relatedPatterns: [],
  relatedLessons: [
    {
      topicSlug: "idempotency",
      slug: "charged-twice",
      reason:
        "Retrying is only safe when a repeated request can't repeat its effect, which the idempotency key in that lesson guarantees.",
    },
    {
      topicSlug: "queues",
      slug: "runaway-queue",
      reason:
        "There a full queue rejects uploads, and those clients need this lesson's backoff and retry budget to try again safely.",
    },
  ],
  tags: ["retries", "retry storm", "backoff", "load"],
});
