"use client";

import { ArrowLeft, Play, RotateCcw, Shuffle } from "lucide-react";
import { useId, useMemo, useState, useTransition } from "react";

import { LearnView } from "@/components/learn/learn-view";
import { Button } from "@/components/ui/button";
import {
  buildShardReplay,
  COPIES,
  DEFAULT_SHARD_CHOICES,
  PROOF_SEEDS,
  SHARD_COUNTS,
  SHARES,
  TTL_MS,
  type ShardChoices,
} from "@/lib/sim/shard-scenario";

/**
 * "Your scenario" for "One celebrity melts a shard": the number of shards, the hot key's share of reads, a cache in
 * front, and the hot key's copies. "Replay" runs the simulation in the browser and plays a replay checked like every
 * video. No progress or tutor; quick check answers are recorded as a walkthrough (never reviews).
 */
export default function ShardScenarioPanel({ lessonKey, onBack }: { lessonKey: string; onBack: () => void }) {
  const [choices, setChoices] = useState<ShardChoices>(DEFAULT_SHARD_CHOICES);
  const [built, setBuilt] = useState(() => ({
    result: buildShardReplay(DEFAULT_SHARD_CHOICES),
    run: 0,
  }));
  const [pending, startTransition] = useTransition();
  const id = useId();
  const replay = (next: ShardChoices) =>
    startTransition(() => setBuilt((b) => ({ result: buildShardReplay(next), run: b.run + 1 })));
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
  const set = <K extends keyof ShardChoices>(key: K, value: ShardChoices[K]) =>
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
            "shards",
            "Shards",
            <select
              id={`${id}-shards`}
              className={selectClass}
              value={choices.shards}
              onChange={(e) => {
                const shards = Number(e.target.value) as ShardChoices["shards"];
                setChoices((c) => ({ ...c, shards, copies: Math.min(c.copies, shards) }));
              }}
            >
              {SHARD_COUNTS.map((n) => (
                <option key={n} value={n}>
                  {n} ({n * 200} reads a second in all)
                </option>
              ))}
            </select>,
          )}
          {field(
            "share",
            "Reads for @nova",
            <select
              id={`${id}-share`}
              className={selectClass}
              value={choices.share}
              onChange={(e) => set("share", Number(e.target.value))}
            >
              {SHARES.map((s) => (
                <option key={s} value={s}>
                  {s === 0 ? "None: no hot key" : `${Math.round(s * 100)}% of all reads`}
                </option>
              ))}
            </select>,
          )}
          {field(
            "cache",
            "Cache in front",
            <select
              id={`${id}-cache`}
              className={selectClass}
              value={choices.cache ? "on" : "off"}
              onChange={(e) => set("cache", e.target.value === "on")}
            >
              <option value="off">Off</option>
              <option value="on">On, keeping profiles {TTL_MS / 1000} seconds</option>
            </select>,
          )}
          {field(
            "copies",
            "Copies of @nova",
            <select
              id={`${id}-copies`}
              className={selectClass}
              value={choices.copies}
              onChange={(e) => set("copies", Number(e.target.value))}
            >
              {COPIES.filter((n) => n <= choices.shards).map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1: no split" : `${n}, on ${n} different shards`}
                </option>
              ))}
            </select>,
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          The rules: with traffic at 60% of total capacity, no shard is more than 85% busy in any measured
          window, and at least 90% of reads for ordinary profiles are answered within half a second in every
          window. They&apos;re checked over seeds {PROOF_SEEDS[0]}–{PROOF_SEEDS[1]} at your shards and
          @nova&apos;s share. Each shard has 4 workers at about 20 ms a read; the cache is never itself the
          bottleneck. Service times are illustrative.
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
              setChoices(DEFAULT_SHARD_CHOICES);
              replay(DEFAULT_SHARD_CHOICES);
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
            busiest shard {result.summary.busiest}% · ordinary reads in time {result.summary.ordinary}% · a
            rule broken in {result.summary.broken} of {result.summary.runs} runs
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
