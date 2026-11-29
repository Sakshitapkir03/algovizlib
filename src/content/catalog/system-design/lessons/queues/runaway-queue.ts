import { defineLesson } from "@/lib/catalog";

/**
 * A photo site's upload service puts a thumbnail job on an in-memory queue for every upload; 4 workers in the same
 * process take about 200 ms a job (about 20 a second). Uploads come at 12 a second, then at 30 a second from 5 s for
 * 60 s. A thumbnail is useful for 10 s after its upload. The process holds 64 MB plus 1 MB a job and crashes past
 * 512 MB. Ana uploads at 32 s and Ben at 40 s (no bound); Cara's and Dev's uploads find the bounded queue full.
 */
const base = { seed: 1, follow: [] };

export const runawayQueue = defineLesson({
  slug: "runaway-queue",
  topicSlug: "queues",
  title: "The queue ate all the memory",
  kind: "incident",
  status: "available",
  symptom: "Thumbnails came late, then the thumbnail service crashed and hundreds of uploads never got one.",
  order: 0,
  minutes: 6,
  report: `A photo site's upload service puts a thumbnail job on a queue for every photo, and 4 workers make the thumbnails, about 20 a second. Uploads normally come at 12 a second.

A promotion brings 30 uploads a second for a minute. Thumbnails start arriving later and later, after the upload page has given up waiting for them. Then the thumbnail service runs out of memory and crashes, and every photo still waiting never gets a thumbnail. Nobody is told.`,
  whatWentWrong: `The queue had no limit and lived in the service's memory. For as long as uploads came faster than the workers could finish them, the queue grew by about 10 jobs a second, and every queued job held its photo in memory. By Little's law a job's wait is about the queue's length divided by the workers' throughput, so a queue of 200 meant 10 seconds, the longest a thumbnail is any use. Past that, every thumbnail made was wasted work, and the queue kept growing until the process ran out of memory and lost everything it held.`,
  fix: `Bound the queue, and decide what happens when it's full.

- **Reject** (the replayed fix): an upload that finds the queue full gets an error at once, so the upload service can tell the user or try again later. Every job accepted is done in time. It fits when every job matters and the client can retry. Retrying at once would recreate a retry storm (see "Retries made the outage worse"), so retries need backoff and a retry budget.
- **Drop oldest:** the oldest queued job is removed, its uploader told, and the new one queued. It keeps fresh work and loses the jobs that had waited longest. It fits when only fresh data matters, like a live dashboard.
- **Block:** the upload service waits for room before handing over the job. Memory stays safe, but the wait moves upstream: users wait on their uploads, some give up, and jobs that waited upstream miss the deadline anyway. It fits only when the producer can genuinely slow down without a user waiting, like a batch import.

Size the bound from both limits: at 20 jobs a second, a 10-second deadline allows about 200 queued (Little's law), and 512 MB at 1 MB a job about 444. A bound of 100 keeps every wait near 5 seconds.

Not simulated: **adding workers** automatically (autoscaling) raises throughput, but new workers take time to start, and whatever they depend on (a database, a budget) has its own limit, so the queue still needs a bound. A **durable queue** (on disk, replicated) means a crash no longer loses queued jobs, but they still come out late if the backlog grows.`,
  proofScope: `The simulation checks both rules over seeds 1–10, surges of 24, 30, and 36 uploads a second lasting 20, 40, and 60 seconds, and 3, 4, and 6 workers, with 12 uploads a second otherwise. Each job takes about 200 ms and 1 MB, the process 64 MB on its own and 512 MB at most, and a thumbnail is useful for 10 seconds after its upload; bounded setups hold at most 100 jobs, and a held upload's user gives up after 5 seconds. Service times and memory are illustrative.`,
  rules: [
    "Rule 1 (no crash): the service's memory never passes its limit.",
    "Rule 2 (nothing silently lost or late): every job accepted onto the queue is processed within 10 seconds of its upload, or dropped with its uploader told. None is processed late, and none is lost in a crash.",
  ],
  takeaways: [
    "An unbounded queue turns a sustained surge into ever-longer waits, then into a crash that loses everything queued.",
    "Wait ≈ queue length ÷ throughput (Little's law): size the bound so the longest wait fits the deadline, and memory too.",
    "Reject when every job matters and the client can retry (with backoff and a budget); drop oldest when only fresh data matters; block only when the producer can slow down without a user waiting.",
    "More workers and a durable queue help, but neither replaces a bound.",
  ],
  replays: [
    {
      args: [
        [
          {
            label: "no bound",
            ...base,
            bound: null,
            follow: [
              { name: "Ana", atMs: 32000 },
              { name: "Ben", atMs: 40000 },
            ],
          },
          {
            label: "reject",
            ...base,
            bound: 100,
            policy: "reject",
            follow: [{ name: "Cara", atMs: 20000, whenFull: true }],
          },
          {
            label: "drop oldest",
            ...base,
            bound: 100,
            policy: "drop-oldest",
            follow: [{ name: "Dev", atMs: 25000, whenFull: true }],
          },
        ],
        { seeds: [1, 10], surges: [24, 30, 36], lengths: [20000, 40000, 60000], consumers: [3, 4, 6] },
      ],
    },
  ],
  relatedPatterns: [],
  relatedLessons: [
    {
      topicSlug: "idempotency",
      slug: "retry-storm",
      reason:
        "Rejected uploads that retry at once recreate a retry storm, so retries need backoff and a budget.",
    },
  ],
  tags: ["queues", "backpressure", "memory", "Little's law"],
});
