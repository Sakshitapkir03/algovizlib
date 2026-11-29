"use client";

import { ArrowLeft, Play, RotateCcw, Shuffle } from "lucide-react";
import { useId, useMemo, useState, useTransition } from "react";

import { LearnView } from "@/components/learn/learn-view";
import { Button } from "@/components/ui/button";
import {
  BOUNDS,
  buildQueueReplay,
  CONSUMERS,
  DEFAULT_QUEUE_CHOICES,
  LENGTHS,
  POLICIES,
  PROOF_SEEDS,
  SURGES,
  type QueueChoices,
} from "@/lib/sim/queue-scenario";

const POLICY_LABEL = {
  reject: "Reject: the upload gets an error now",
  block: "Block: the upload waits for room",
  "drop-oldest": "Drop oldest: the oldest job is removed",
} as const;

/**
 * "Your scenario" for "The queue ate all the memory": the surge's rate and length, the workers, the queue's bound, and
 * the full-queue policy. "Replay" runs the simulation in the browser and plays a replay checked like every video. No
 * progress or tutor; quick check answers are recorded as a walkthrough (never reviews).
 */
export default function QueueScenarioPanel({ lessonKey, onBack }: { lessonKey: string; onBack: () => void }) {
  const [choices, setChoices] = useState<QueueChoices>(DEFAULT_QUEUE_CHOICES);
  const [built, setBuilt] = useState(() => ({
    result: buildQueueReplay(DEFAULT_QUEUE_CHOICES),
    run: 0,
  }));
  const [pending, startTransition] = useTransition();
  const id = useId();
  const replay = (next: QueueChoices) =>
    startTransition(() => setBuilt((b) => ({ result: buildQueueReplay(next), run: b.run + 1 })));
  const result = built.result;
  const checks = useMemo(
    () =>
      result.ok
        ? {
            checks: result.checks,
            problemKey: lessonKey,
            source: "walkthrough" as const,
            input: result.input,
          }
        : undefined,
    [result, lessonKey],
  );
  const set = <K extends keyof QueueChoices>(key: K, value: QueueChoices[K]) =>
    setChoices((c) => ({ ...c, [key]: value }));
  const field = (key: string, label: string, control: React.ReactNode) => (
    <div>
      <label htmlFor={`${id}-${key}`} className="text-sm font-medium">
        {label}
      </label>
      {control}
    </div>
  );
  const selectClass = "mt-1 block w-full rounded-md border bg-background px-2.5 py-1.5 text-sm";

  return (
    <div className="space-y-5">
      <form
        className="space-y-5 rounded-xl border p-4 sm:p-5"
        onSubmit={(e) => {
          e.preventDefault();
          replay(choices);
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          {field(
            "surge",
            "Surge",
            <select
              id={`${id}-surge`}
              className={selectClass}
              value={choices.surgeRps}
              onChange={(e) => set("surgeRps", Number(e.target.value))}
            >
              {SURGES.map((rps) => (
                <option key={rps} value={rps}>
                  {rps} uploads a second
                </option>
              ))}
            </select>,
          )}
          {field(
            "length",
            "Surge lasts",
            <select
              id={`${id}-length`}
              className={selectClass}
              value={choices.lengthMs}
              onChange={(e) => set("lengthMs", Number(e.target.value))}
            >
              {LENGTHS.map((ms) => (
                <option key={ms} value={ms}>
                  {ms / 1000} seconds
                </option>
              ))}
            </select>,
          )}
          {field(
            "consumers",
            "Workers",
            <select
              id={`${id}-consumers`}
              className={selectClass}
              value={choices.consumers}
              onChange={(e) => set("consumers", Number(e.target.value))}
            >
              {CONSUMERS.map((n) => (
                <option key={n} value={n}>
                  {n} ({(n * 1000) / 200} jobs a second)
                </option>
              ))}
            </select>,
          )}
          {field(
            "bound",
            "Queue bound",
            <select
              id={`${id}-bound`}
              className={selectClass}
              value={choices.bound ?? "none"}
              onChange={(e) => set("bound", e.target.value === "none" ? null : Number(e.target.value))}
            >
              {BOUNDS.map((b) => (
                <option key={b ?? "none"} value={b ?? "none"}>
                  {b === null ? "None: the queue can grow without limit" : `At most ${b} jobs`}
                </option>
              ))}
            </select>,
          )}
          {field(
            "policy",
            "When the queue is full",
            <select
              id={`${id}-policy`}
              className={selectClass}
              value={choices.policy}
              disabled={choices.bound === null}
              onChange={(e) => set("policy", e.target.value as QueueChoices["policy"])}
            >
              {POLICIES.map((p) => (
                <option key={p} value={p}>
                  {POLICY_LABEL[p]}
                </option>
              ))}
            </select>,
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          The rules: the service never runs out of memory (512 MB, 1 MB a job), and every job accepted onto
          the queue is processed within 10 seconds of its upload or dropped with its uploader told; none is
          late and none lost in a crash. They&apos;re checked over seeds {PROOF_SEEDS[0]}–{PROOF_SEEDS[1]} at
          your surge and workers, with 12 uploads a second otherwise. A held upload&apos;s user gives up after
          5 seconds. Service times and memory are illustrative.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={pending}>
            <Play aria-hidden /> Replay
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              setChoices(DEFAULT_QUEUE_CHOICES);
              replay(DEFAULT_QUEUE_CHOICES);
            }}
          >
            <RotateCcw aria-hidden /> Reset
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              const next = { ...choices, seed: choices.seed + 1 };
              setChoices(next);
              replay(next);
            }}
          >
            <Shuffle aria-hidden /> New timings
          </Button>
          <Button type="button" variant="ghost" onClick={onBack}>
            <ArrowLeft aria-hidden /> Back to the replay
          </Button>
        </div>
      </form>

      <div aria-live="polite">
        {result.ok ? (
          <p className="font-mono text-xs text-muted-foreground">
            <span className="mr-2 rounded-md border border-primary/60 px-1.5 py-0.5 text-primary">
              Your scenario
            </span>
            {result.summary.inTime} thumbnails in time · {result.summary.late} late ·{" "}
            {result.summary.crashed ? `crashed, ${result.summary.lost} lost` : "no crash"} ·{" "}
            {result.summary.turnedAway} turned away · a rule broken in {result.summary.broken} of{" "}
            {result.summary.runs} runs
          </p>
        ) : (
          <p role="alert" className="rounded-lg border border-dashed px-4 py-3 text-sm">
            {result.message}
          </p>
        )}
      </div>

      {result.ok && checks ? (
        <div className="space-y-3">
          {/* Like a DSA walkthrough: no problemKey (no progress, resume, or "Mark as done?") and no tutor. */}
          <LearnView
            key={built.run}
            storyboard={result.storyboard}
            showTakeaway={false}
            askEnabled={false}
            quickChecks={checks}
          />
          <p className="text-xs text-muted-foreground">
            Simulated in your browser with the same engine as the lesson, with plain captions from each step.
            Browser voice only. Your scenario doesn&apos;t change your progress.
          </p>
        </div>
      ) : null}
    </div>
  );
}
