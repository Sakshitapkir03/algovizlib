import { z } from "zod";

import { EventLoop } from "./events";
import { streams } from "./random";

/**
 * "The queue ate all the memory": an upload service (the producer) puts a thumbnail job on an in-memory queue for
 * every upload; a fixed number of workers (the consumers) in the same process take jobs first come, first served, each
 * taking 75–125% of `serviceMs`. Uploads arrive at `baseRps`, and at `surge.rps` from `surge.fromMs` for
 * `surge.durationMs`. A job's thumbnail is useful only if it's ready within `deadlineMs` of its upload (the upload page
 * waits that long, then shows a placeholder): after that, making it is wasted work.
 *
 * The process holds `baseMb` plus `jobMb` per job in memory (queued or being processed); past `memoryLimitMb` it
 * crashes, losing every job it held, and stays down (the run ends there). With `bound`, the queue holds at most that
 * many jobs, and an upload that finds it full gets the policy: `reject` (the producer gets an error at once and can
 * tell the user or retry later), `block` (the producer holds the upload until there's room; its caller gives up after
 * `uploadTimeoutMs`), or `drop-oldest` (the oldest queued job is removed, its uploader told, and the new one queued).
 *
 * Rule 1 (no crash): memory never passes the limit. Rule 2 (nothing silently lost or late): every job accepted onto
 * the queue is processed within the deadline of its upload, or dropped with its uploader told; none is processed
 * late, none lost in a crash. Rejected uploads and uploads whose caller gave up while blocked were never accepted.
 * Service times and memory are illustrative.
 */

export const queueScenarioSchema = z.object({
  label: z.string().trim().min(1).max(12),
  seed: z.number().int().min(0).max(999_999),
  baseRps: z.number().int().min(1).max(200).default(12),
  surge: z
    .object({
      fromMs: z.number().int().nonnegative(),
      durationMs: z.number().int().min(0).max(120_000),
      rps: z.number().int().min(1).max(400),
    })
    .default({ fromMs: 5000, durationMs: 60_000, rps: 30 }),
  consumers: z.number().int().min(1).max(32).default(4),
  serviceMs: z.number().int().min(10).max(5000).default(200),
  deadlineMs: z.number().int().min(100).max(120_000).default(10_000),
  /** The queue's bound (null: unbounded) and what happens to an upload that finds it full. */
  bound: z.number().int().min(1).max(10_000).nullable(),
  policy: z.enum(["reject", "block", "drop-oldest"]).default("reject"),
  baseMb: z.number().int().min(0).max(4096).default(64),
  jobMb: z.number().int().min(1).max(64).default(1),
  memoryLimitMb: z.number().int().min(16).max(16_384).default(512),
  uploadTimeoutMs: z.number().int().min(100).max(60_000).default(5000),
  /** How long uploads keep arriving after the surge ends (jobs already queued are then processed to the end). */
  afterMs: z.number().int().min(0).max(60_000).default(5000),
  windowMs: z.number().int().min(1000).max(30_000).default(5000),
  /** Uploads to follow: the first at or after `atMs` (with `whenFull`, the first that finds the queue full). */
  follow: z
    .array(
      z.object({
        name: z.string().min(1).max(8),
        atMs: z.number().int().nonnegative(),
        whenFull: z.boolean().default(false),
      }),
    )
    .max(3)
    .default([]),
  record: z.boolean().default(true),
});
export type QueueScenario = z.infer<typeof queueScenarioSchema>;
export type QueueScenarioInput = z.input<typeof queueScenarioSchema>;
export type FullPolicy = QueueScenario["policy"];

/** What happens to an upload that finds the queue full, by policy (unbounded: it's queued anyway). */
export const onFull = (bound: number | null, policy: FullPolicy, queued: number) =>
  bound === null || queued < bound
    ? "queued"
    : policy === "reject"
      ? "rejected"
      : policy === "block"
        ? "blocked"
        : "dropped-oldest";

/** The process at a moment. */
export type QueueSnapshot = {
  /** Jobs waiting, jobs being processed, uploads the producer holds (block). */
  queued: number;
  working: number;
  blocked: number;
  consumers: number;
  memoryMb: number;
  /** The oldest and newest queued jobs, and how long the oldest has waited since its upload. */
  oldest?: string;
  oldestAgeMs?: number;
  newest?: string;
};

export type JobOutcome = "in-time" | "late" | "rejected" | "dropped" | "lost" | "abandoned";

export type QueueEvent = (
  | { kind: "surge"; t: number; until: number; rps: number }
  | { kind: "calm"; t: number }
  | {
      kind: "upload";
      t: number;
      job: string;
      person: string;
      /** Jobs queued ahead of it when it arrived (before the policy acted). */
      ahead: number;
      decision: "queued" | "rejected" | "blocked" | "dropped-oldest";
      /** drop-oldest: the job removed to make room. */
      dropped?: string;
      /** How long it then waited to start (filled in when known; absent if it never started). */
      waitedMs?: number;
      outcome?: JobOutcome;
    }
  | { kind: "admit"; t: number; job: string; person: string; heldMs: number }
  | { kind: "start"; t: number; job: string; person: string; waitedMs: number }
  | { kind: "done"; t: number; job: string; person: string; totalMs: number; inTime: boolean }
  | { kind: "dropped"; t: number; job: string; person: string; waitedMs: number; by: string }
  | { kind: "abandon"; t: number; job: string; person: string }
  | { kind: "crash"; t: number; lost: number; followedLost: string[] }
) & { state: QueueSnapshot };
type EventBody = QueueEvent extends infer E ? (E extends QueueEvent ? Omit<E, "state"> : never) : never;

export type QueueWindow = {
  index: number;
  fromMs: number;
  /** Uploads arriving, and jobs accepted onto the queue, in this window. */
  uploads: number;
  accepted: number;
  /** Jobs finished in this window: in time, late. */
  inTime: number;
  late: number;
  rejected: number;
  dropped: number;
  abandoned: number;
  /** Jobs lost in a crash in this window. */
  lost: number;
  maxQueue: number;
  maxMemoryMb: number;
  /** The longest wait (upload to start) of a job started in this window. */
  maxWaitMs: number;
  utilization: number;
  /** The window was cut short by a crash. */
  crashed: boolean;
};

export type QueueRun = {
  events: QueueEvent[];
  windows: QueueWindow[];
  /** When the process crashed (none: it didn't), and what it lost. */
  crashAt?: number;
  lost: number;
  uploads: number;
  accepted: number;
  inTime: number;
  late: number;
  rejected: number;
  dropped: number;
  abandoned: number;
  maxQueue: number;
  maxMemoryMb: number;
  maxWaitMs: number;
  /** The longest an upload was held by the producer (block). */
  maxHeldMs: number;
  /** The first late job's finish time (none: none was late). */
  firstLateAt?: number;
};

export function simulateQueue(input: QueueScenarioInput): QueueRun {
  const s = queueScenarioSchema.parse(input);
  const surgeEnd = s.surge.fromMs + s.surge.durationMs;
  const arrivalsEnd = surgeEnd + s.afterMs;
  const loop = new EventLoop(arrivalsEnd + 3_600_000, 10_000_000);
  const rng = streams(s.seed);
  const events: QueueEvent[] = [];
  const windows: (Omit<QueueWindow, "index" | "fromMs" | "utilization"> & { busyArea: number })[] = [];
  const windowOf = (t: number) => {
    const i = Math.floor(t / s.windowMs);
    while (windows.length <= i)
      windows.push({
        uploads: 0,
        accepted: 0,
        inTime: 0,
        late: 0,
        rejected: 0,
        dropped: 0,
        abandoned: 0,
        lost: 0,
        maxQueue: 0,
        maxMemoryMb: 0,
        maxWaitMs: 0,
        busyArea: 0,
        crashed: false,
      });
    return windows[i];
  };
  type Job = {
    id: string;
    person: string;
    followed: boolean;
    uploadedAt: number;
    upload?: Extract<QueueEvent, { kind: "upload" }>;
  };
  const queue: Job[] = [];
  const blocked: Job[] = [];
  const working = new Set<Job>();
  let crashed = false;
  let last = 0;
  const run: QueueRun = {
    events,
    windows: [],
    lost: 0,
    uploads: 0,
    accepted: 0,
    inTime: 0,
    late: 0,
    rejected: 0,
    dropped: 0,
    abandoned: 0,
    maxQueue: 0,
    maxMemoryMb: s.baseMb,
    maxWaitMs: 0,
    maxHeldMs: 0,
  };
  const memory = () => s.baseMb + s.jobMb * (queue.length + working.size);
  const snapshot = (): QueueSnapshot => ({
    queued: queue.length,
    working: working.size,
    blocked: blocked.length,
    consumers: s.consumers,
    memoryMb: memory(),
    ...(queue.length > 0 && {
      oldest: queue[0].id,
      oldestAgeMs: loop.now - queue[0].uploadedAt,
      newest: queue.at(-1)!.id,
    }),
  });
  const log = <E extends EventBody>(e: E, followed = true) => {
    if (!s.record || !followed) return undefined;
    const full = { ...e, state: snapshot() } as unknown as QueueEvent;
    events.push(full);
    return full;
  };
  const advance = () => {
    for (let t = last; t < loop.now;) {
      const end = Math.min(loop.now, (Math.floor(t / s.windowMs) + 1) * s.windowMs);
      windowOf(t).busyArea += working.size * (end - t);
      t = end;
    }
    last = Math.max(last, loop.now);
  };
  const note = () => {
    const w = windowOf(loop.now);
    w.maxQueue = Math.max(w.maxQueue, queue.length);
    w.maxMemoryMb = Math.max(w.maxMemoryMb, memory());
    run.maxQueue = Math.max(run.maxQueue, queue.length);
    run.maxMemoryMb = Math.max(run.maxMemoryMb, memory());
  };
  const settle = (j: Job, outcome: JobOutcome) => {
    if (j.upload) j.upload.outcome = outcome;
  };

  if (s.surge.durationMs > 0) {
    loop.after(
      s.surge.fromMs,
      () => !crashed && log({ kind: "surge", t: loop.now, until: surgeEnd, rps: s.surge.rps }),
    );
    loop.after(surgeEnd, () => !crashed && log({ kind: "calm", t: loop.now }));
  }

  const crash = () => {
    advance();
    crashed = true;
    const held = [...queue, ...working];
    run.crashAt = loop.now;
    run.lost = held.length;
    const w = windowOf(loop.now);
    w.lost += held.length;
    w.crashed = true;
    for (const j of held) settle(j, "lost");
    for (const j of blocked) settle(j, "abandoned");
    log({
      kind: "crash",
      t: loop.now,
      lost: held.length,
      followedLost: held.filter((j) => j.followed).map((j) => j.person),
    });
    queue.length = 0;
    working.clear();
    blocked.length = 0;
  };

  /** Accept a job onto the queue (a crash if memory runs out). */
  const enqueue = (j: Job) => {
    queue.push(j);
    run.accepted++;
    windowOf(loop.now).accepted++;
    note();
    if (memory() > s.memoryLimitMb) return crash();
    startNext();
  };

  const startNext = () => {
    while (!crashed && working.size < s.consumers && queue.length > 0) {
      const j = queue.shift()!;
      advance();
      working.add(j);
      const waitedMs = loop.now - j.uploadedAt;
      if (j.upload) j.upload.waitedMs = waitedMs;
      run.maxWaitMs = Math.max(run.maxWaitMs, waitedMs);
      const w = windowOf(loop.now);
      w.maxWaitMs = Math.max(w.maxWaitMs, waitedMs);
      log({ kind: "start", t: loop.now, job: j.id, person: j.person, waitedMs }, j.followed);
      const takes = Math.max(1, Math.round(s.serviceMs * (0.75 + 0.5 * rng("work")())));
      loop.after(takes, () => {
        if (crashed) return;
        advance();
        working.delete(j);
        const totalMs = loop.now - j.uploadedAt;
        const inTime = totalMs <= s.deadlineMs;
        const fw = windowOf(loop.now);
        if (inTime) {
          run.inTime++;
          fw.inTime++;
        } else {
          run.late++;
          fw.late++;
          run.firstLateAt ??= loop.now;
        }
        settle(j, inTime ? "in-time" : "late");
        log({ kind: "done", t: loop.now, job: j.id, person: j.person, totalMs, inTime }, j.followed);
        startNext();
      });
      // Room in the queue: the producer hands over the oldest upload it was holding.
      admitBlocked();
    }
  };

  const admitBlocked = () => {
    while (!crashed && s.bound !== null && blocked.length > 0 && queue.length < s.bound) {
      const j = blocked.shift()!;
      const heldMs = loop.now - j.uploadedAt;
      run.maxHeldMs = Math.max(run.maxHeldMs, heldMs);
      log({ kind: "admit", t: loop.now, job: j.id, person: j.person, heldMs }, j.followed);
      enqueue(j);
    }
  };

  let nextId = 1;
  const pending = s.follow.map((f) => ({ ...f, done: false }));
  let nextAt = 0;
  const rate = (t: number) => (t >= s.surge.fromMs && t < surgeEnd ? s.surge.rps : s.baseRps);
  const schedule = () => {
    // A continuous clock (only each scheduled moment is rounded); the rate is the one in force at the last arrival.
    nextAt += (-Math.log(1 - rng("arrivals")()) / rate(nextAt)) * 1000;
    const at = Math.round(nextAt);
    if (at < arrivalsEnd) loop.after(Math.max(0, at - loop.now), arrive);
  };
  const arrive = () => {
    if (crashed) return;
    const id = `J${nextId++}`;
    const decision = onFull(s.bound, s.policy, queue.length);
    const who = pending.find((f) => !f.done && loop.now >= f.atMs && (!f.whenFull || decision !== "queued"));
    if (who) who.done = true;
    const j: Job = { id, person: who?.name ?? id, followed: !!who, uploadedAt: loop.now };
    run.uploads++;
    windowOf(loop.now).uploads++;
    const oldest = queue[0];
    const upload = log(
      {
        kind: "upload",
        t: loop.now,
        job: id,
        person: j.person,
        ahead: queue.length,
        decision,
        ...(decision === "dropped-oldest" && { dropped: oldest.id }),
      },
      j.followed,
    );
    if (upload?.kind === "upload") j.upload = upload;
    if (decision === "rejected") {
      run.rejected++;
      windowOf(loop.now).rejected++;
      settle(j, "rejected");
    } else if (decision === "blocked") {
      blocked.push(j);
      loop.after(s.uploadTimeoutMs, () => {
        if (crashed) return;
        const at = blocked.indexOf(j);
        if (at < 0) return;
        blocked.splice(at, 1);
        run.abandoned++;
        windowOf(loop.now).abandoned++;
        settle(j, "abandoned");
        log({ kind: "abandon", t: loop.now, job: id, person: j.person }, j.followed);
      });
    } else {
      if (decision === "dropped-oldest") {
        queue.shift();
        run.dropped++;
        windowOf(loop.now).dropped++;
        settle(oldest, "dropped");
        log(
          {
            kind: "dropped",
            t: loop.now,
            job: oldest.id,
            person: oldest.person,
            waitedMs: loop.now - oldest.uploadedAt,
            by: id,
          },
          oldest.followed,
        );
      }
      enqueue(j);
    }
    if (!crashed) schedule();
  };
  schedule();
  loop.run();
  advance();

  const end = run.crashAt ?? loop.now;
  run.windows = windows.map((w, i) => {
    const { busyArea, ...rest } = w;
    const span = Math.max(1, Math.min(s.windowMs, end - i * s.windowMs));
    return {
      index: i,
      fromMs: i * s.windowMs,
      ...rest,
      utilization: Math.round((busyArea / (s.consumers * span)) * 100) / 100,
    };
  });
  return run;
}

/** Rule 1 over a run: the process never ran out of memory. */
export const noCrash = (r: QueueRun) => r.crashAt === undefined;
/** Rule 2 over a run: every accepted job was processed in time or dropped with its uploader told. */
export const nothingLostOrLate = (r: QueueRun) => r.lost === 0 && r.late === 0;
