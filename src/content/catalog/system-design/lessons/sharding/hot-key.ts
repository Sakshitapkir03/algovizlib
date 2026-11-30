import { defineLesson } from "@/lib/catalog";

/**
 * A social app's profile reads: one database, then 4 shards, each with 4 workers at about 20 ms a read (about 200
 * reads a second). Then @nova goes viral: 25% of 480 reads a second. Ben reads @nova at 8 s and Cara an ordinary
 * profile on the same shard at 12 s; Ana reads @nova through the cache at 12 s.
 */
const base = { seed: 1 };
const celebrity = { ...base, shards: 4 as const, steps: [480, 480], hot: { share: 0.25 } };

export const hotKey = defineLesson({
  slug: "hot-key",
  topicSlug: "sharding",
  title: "One celebrity melts a shard",
  kind: "growth",
  status: "available",
  symptom: "One account went viral, and every profile on its shard stopped loading.",
  order: 0,
  minutes: 7,
  report: `A social app keeps its profiles in one database. As it grows, profile reads slow down, so the team measures, and splits the data across four shards.

It works, until a celebrity's profile goes viral: a quarter of all profile reads are now for @nova. Pages for ordinary users start timing out too, though the four shards together are barely more than half busy.`,
  whatWentWrong: `Sharding spreads keys, not traffic. Each profile lives on one shard, chosen by hashing its key: hash(@nova) is 397, and 397 mod 4 is 1, so every read of @nova goes to shard 1. With 25% of 480 reads a second, shard 1 gets about 210 a second, more than the 200 it can finish, while the other three get about 90 each. Shard 1's queue grows without end, and every other profile that hashes to shard 1, like Cara's, waits behind @nova's reads and times out.`,
  fix: `First, measure: one database saturates at about 200 reads a second. Only then split the data by hashing each key to one of 4 shards. The load spreads evenly, and the measured limit grows about four times, to about 800 a second.

When one key is hot, spread that key:

- **Cache it in front of the shards.** A hit costs no shard work, and shard 1 drops to the others' load. The cost: a cache that isn't told about edits serves the old profile until its entry expires (see "The price changed but users see the old one"), and when the entry expires, the reads that arrive before the refill all go to the shard (see "Everything fell over when the cache expired").
- **Or split the hot key into copies** on several shards, and have each read pick one. The cost is on writes: every edit must update every copy, so one edit becomes four shard writes, and for a moment some copies are newer than others. Two copies aren't enough here: their two shards stay about 75–80% busy.

Not simulated: with plain hash mod N, adding a fifth shard moves about four in five keys to a different shard. **Consistent hashing** places keys and shards on a ring, so adding a shard moves only about 1/N of the keys. **Resharding** moves data to new shards while still serving reads and writes, usually by copying, then switching reads, then switching writes.`,
  proofScope: `The simulation checks both rules over seeds 1–10, 2, 4, and 8 shards, and 10%, 25%, and 40% of reads for one hot key, with traffic at 60% of total capacity for 20 seconds. Each shard has 4 workers at about 20 ms a read (about 200 a second); a read counts as answered within 500 ms. The cache keeps entries 5 seconds and is never itself the bottleneck; copies means one per shard. Service times are illustrative.`,
  rules: [
    "Growth: shards appear only after a scene measures the single database saturated, and a hot-key fix only after a scene measures one shard saturated while the others are not.",
    "Rule 1 (balance): with traffic at 60% of total capacity, no shard is more than 85% busy in any measured window.",
    "Rule 2 (ordinary keys): in every measured window, at least 90% of reads for ordinary keys are answered within 500 ms.",
  ],
  takeaways: [
    "Measure the bottleneck first: shard only when the single database saturates.",
    "Hashing a key mod the shard count spreads keys evenly, but a hot key's traffic all lands on its one shard.",
    "Spread the hot key itself: cache it (and accept stale reads up to the TTL) or split it into copies (and pay on every write).",
    "Plain mod N moves most keys when you add a shard; consistent hashing moves about 1/N.",
  ],
  replays: [
    {
      args: [
        [
          { label: "1 database", ...base, shards: 1, steps: [100, 150, 200, 250] },
          { label: "4 shards", ...base, shards: 4, steps: [400, 600, 800, 900] },
          {
            label: "celebrity",
            ...celebrity,
            follow: [
              { name: "Ben", atMs: 8000, kind: "hot" },
              { name: "Cara", atMs: 12000, kind: "neighbor" },
            ],
          },
          {
            label: "cache",
            ...celebrity,
            cache: { ttlMs: 5000 },
            follow: [{ name: "Ana", atMs: 12000, kind: "hot" }],
          },
          { label: "4 copies", ...celebrity, copies: 4 },
        ],
        { seeds: [1, 10], shards: [2, 4, 8], shares: [0.1, 0.25, 0.4], load: 0.6 },
      ],
    },
  ],
  relatedPatterns: [
    {
      slug: "arrays-hashing",
      reason:
        "Picking a shard is the same move as picking a hash map's bucket: hash the key, then take it mod the number of buckets.",
    },
  ],
  relatedLessons: [
    {
      topicSlug: "estimates",
      slug: "one-server",
      reason: "The same growth rule: measure the bottleneck first, then add only the part that saturated.",
    },
    {
      topicSlug: "caching",
      slug: "stale-price",
      reason:
        "Caching the hot profile without telling the cache about edits serves old profiles until the entry expires.",
    },
    {
      topicSlug: "caching",
      slug: "stampede",
      reason:
        "When the hot key's cache entry expires, every read until the refill goes to its shard at once.",
    },
  ],
  tags: ["sharding", "hot keys", "hashing", "caching"],
});
