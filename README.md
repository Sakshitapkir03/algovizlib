# algovizlib

algovizlib teaches algorithm patterns with short animated videos. It covers 103 problems in 20 patterns (two pointers,
sliding window, dynamic programming, graphs, and the rest), and every problem has a video that explains the approach
through a concrete example, not line by line through code. Each video is generated from the algorithm's own trace, so
every pointer, comparison, and table cell on screen is what the real algorithm does on that input, checked by a
validator before it ships. A system design section replays real classes of production incidents in a deterministic
simulation (12 lessons live, more coming). Learners can pause on quick checks, step through their own input, ask an AI
tutor about the step on screen, track progress, and get a review queue of what to revisit.

**Live: [algovizlib.vercel.app](https://algovizlib.vercel.app)**

![Pair with Target Sum: two pointers close in on a price-sorted shelf, with the sum checked at each step](docs/images/demo.gif)

| Patterns                                              | A problem's video                                            |
| ----------------------------------------------------- | ------------------------------------------------------------ |
| ![The pattern grid on /dsa](docs/images/patterns.png) | ![Reverse a Linked List, mid-video](docs/images/problem.png) |

## Features

- **103 animated explanations.** Each is 6–10 scenes, told either through the problem's own story (a staircase, a
  street of houses) or through one analogy for abstract problems (a price-sorted shelf for two pointers). There are 47
  visual primitives, including bars, linked lists, trees, grids, heaps, DP tables, tries, union-find forests, and
  timelines.
- **System design: 12 lessons live, more coming.** Each lesson replays a real class of incident request by request in
  a deterministic, seeded simulation, then replays the fix under the same failures, and checks precise rules over a
  stated range of seeds and settings (or over every interleaving or lost message). Every number on screen comes from
  the simulation, and each fix's honest limits and costs are measured too:
  - "Why was the customer charged twice?" (idempotency keys, checked against every single and double lost message)
  - "Is one server enough?" (a growth story: estimate, measure the bottleneck, only then add a balancer and a server)
  - "One slow server takes everyone down" (least-outstanding routing and health checks)
  - "I posted a comment and it vanished" (replica lag and read-your-writes)
  - "Two edits, one lost" (lost updates and compare-and-set, every interleaving enumerated)
  - "The price changed but users see the old one" (cache invalidation races and versioned invalidation)
  - "Everything fell over when the cache expired" (cache stampedes, single-flight, jittered TTLs)
  - "Retries made the outage worse" (retry storms, backoff with jitter, retry budgets)
  - "One dependency hangs, everything hangs" (timeouts and circuit breakers)
  - "The queue ate all the memory" (bounded queues, Little's law, reject / block / drop-oldest)
  - "One client starves the rest" (per-client token buckets, 429 with Retry-After, limits against capacity)
  - "One celebrity melts a shard" (a growth story: shard by hashing keys, then a hot key, a cache, or copies)

  Each lesson has "Your scenario": learners change the failures, traffic, and safeguards and replay their own
  simulation, checked like the original.

- **A curated catalog.** 20 patterns in four groups, 4–8 problems each with easy, medium, and hard. Statements are
  original, examples are machine-checked, hints are progressive, and the approach stays hidden behind a toggle.
- **Quick checks.** 89 of the 103 DSA videos and all 12 system design lessons pause before a few key steps and ask what
  happens next (220 and 35 questions). Questions come from the trace or the simulation, and a validator recomputes
  every answer, so the right answer is always what the algorithm or the system actually did.
- **An AI tutor ("Ask about this step").** Beside the video, a learner can ask about the moment on screen. The answer is
  grounded in that step's trace or simulation state (the server builds the context; the browser sends only the
  question), with per-user and global daily limits, cached answers for suggested questions, and prompt-injection
  attempts declined before any model call. It's behind a flag and needs a signed-in, verified account.
- **Try your own input.** On 70 problems the learner can type an input (or press Random), and the browser runs the same
  trace, builds and validates a walkthrough, and plays it. No server is involved. Share links encode the input.
- **Progress and a review queue.** Each problem has a status (Not started, Learning, or Done) and videos resume where
  they stopped. `/review` lists what to revisit: missed quick checks, Done problems on spaced intervals (3, 7, 21, 60
  days), unfinished videos, and stale Learning problems.
- **Optional accounts.** Everything works for guests in the browser. Signing in with GitHub or Google syncs progress,
  answers, and the review schedule, and merges the guest data on first sign-in.
- **Narration.** 18 videos have a recorded ElevenLabs voice-over stitched into one track, and the rest use the
  browser's speech synthesis. Captions and a transcript are always available.
- **Accessible and responsive.** Keyboard shortcuts, reduced motion, light and dark themes, text that stays readable
  in the player at phone width, and no axe violations on the main pages.

## Architecture at a glance

```
catalog problem ──► trace ──► storyboard ──► validator ──► Remotion player (in the browser)
```

A trace is a deterministic, instrumented solution that records every decision. A storyboard is typed data: scenes
with narration and visual elements, which bind to trace steps and take their values from them. The validator checks
the arithmetic, every pointer, and every structure against the trace. Storyboards were written by hand or generated
offline by a model; either way the same checks decide what ships. Catalog pages are statically prerendered, and
session, progress, and the review queue load in the browser.

Details, decisions, and the data model are in [docs/DESIGN.md](docs/DESIGN.md). The full working reference is
[CLAUDE.md](CLAUDE.md), covering conventions, how to add a pattern, problem, primitive, or video, and the roadmap.

## Tech stack

Next.js 16 (App Router, Cache Components) · React 19 · TypeScript (strict) · Tailwind CSS v4 · shadcn/ui · Remotion
Player · Zustand · Zod · Auth.js v5 · Prisma 7 + Postgres (Neon) · Vitest · Playwright + axe (browser checks) ·
ElevenLabs and ffmpeg (offline narration) · Vercel AI SDK (offline generation, and the optional tutor) · Vercel

## Testing

`pnpm test` runs **2,865 tests in 55 files** in one to two minutes, with no network access. Among them:

- **321 catalog examples** are checked against 103 independent reference solutions (test-only code), using each
  problem's judge.
- **103 traces** are checked against the reference answers on every example that fits on screen.
- **103 storyboards** pass the schema and the trace validator, and mutated copies must fail.
- **852 scenes** are laid out at phone width. Values must fit their cards, pointers must not overlap, and nothing may
  run into the bottom panel. Literal font sizes are forbidden in the video code.
- **220 quick-check questions** are validated against their traces, and every word must be on screen.
- **70 "Try your own input" specs** run on seeded random inputs. Each must match the reference answer and build a
  walkthrough that validates and fits.
- **The system design simulations:** event order, seeding, and exact replays; each lesson's rules broken without the
  fix and holding with it over its stated range (or every interleaving or lost message); each fix's limits and costs;
  quick checks with mutations that the validator must catch; validator mutations; every "Your scenario" combination
  (over 1,100 across the lessons) built, validated, and fitted to a phone; and pins that adding a lesson leaves every
  existing video and trace byte-identical.
- Auth, rate limits, account linking, progress merging, the review queue, the tutor's grounding and limits, and the
  narration pipeline. Postgres integration tests run against a local database.

Browser checks drive the built app at 375 px and 1280 px in both themes with axe. They run Chrome muted with a silent
speech fake, so nothing plays aloud. Lighthouse on the home, pattern, and problem pages scores 100 for accessibility,
best practices, and SEO on mobile and desktop.

## Running it locally

Requirements: Node.js 20+ and pnpm (`corepack enable pnpm`). Postgres is only needed for accounts.

```bash
pnpm install
pnpm dev            # http://localhost:3000
```

Guests never touch the database, so this is enough to browse every page and play every video. To try accounts:

```bash
brew install postgresql@16 && brew services start postgresql@16
createdb algovizlib_dev && createdb algovizlib_test
cp .env.example .env.local    # set DATABASE_URL, DATABASE_URL_TEST, and AUTH_SECRET (npx auth secret)
pnpm db:migrate
```

Locally, email and password sign-in is on, and verification links are printed to the server console. GitHub and
Google buttons appear once their `AUTH_*_ID` and `_SECRET` are set.

| Command                         | What it does                                                |
| ------------------------------- | ----------------------------------------------------------- |
| `pnpm dev` / `build` / `start`  | Develop, build (static prerender), serve the build          |
| `pnpm lint` / `typecheck`       | ESLint; route types + `tsc`                                 |
| `pnpm test`                     | The Vitest suite                                            |
| `pnpm db:migrate` / `db:deploy` | Create and apply migrations (dev) / apply them (production) |
| `pnpm generate:storyboards`     | Offline: generate and validate storyboards with a model     |
| `pnpm generate:narration`       | Offline: voice scenes with ElevenLabs and stitch tracks     |

The offline tools need their own keys in `.env.local` (see `.env.example`), and the app never calls them.

## Notes

- Problem statements, examples, and hints are original. Well-known titles link to their originals.
- Remotion is free for individuals and small teams; companies of 4+ people need a
  [company license](https://remotion.dev/license).
- Narration comes from the ElevenLabs free plan, which requires attribution (the footer credits it) and doesn't include
  a commercial license.
