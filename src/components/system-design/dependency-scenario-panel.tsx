"use client";

import { ArrowLeft, Play, RotateCcw, Shuffle } from "lucide-react";
import { useId, useMemo, useState, useTransition } from "react";

import { LearnView } from "@/components/learn/learn-view";
import { Button } from "@/components/ui/button";
import {
  buildDependencyReplay,
  DEFAULT_DEPENDENCY_CHOICES,
  HANGS,
  PROOF_SEEDS,
  SHARES,
  timeoutLabel,
  TIMEOUTS,
  type DependencyChoices,
} from "@/lib/sim/dependency-scenario";

/**
 * "Your scenario" for "One dependency hangs, everything hangs": the timeout on calls to X, the circuit breaker, how
 * long X hangs, and the share of requests that need X. "Replay" runs the simulation in the browser and plays a replay
 * checked like every video. No progress or tutor; quick check answers are recorded as a walkthrough (never reviews).
 */
export default function DependencyScenarioPanel({
  lessonKey,
  onBack,
}: {
  lessonKey: string;
  onBack: () => void;
}) {
  const [choices, setChoices] = useState<DependencyChoices>(DEFAULT_DEPENDENCY_CHOICES);
  const [built, setBuilt] = useState(() => ({
    result: buildDependencyReplay(DEFAULT_DEPENDENCY_CHOICES),
    run: 0,
  }));
  const [pending, startTransition] = useTransition();
  const id = useId();
  const replay = (next: DependencyChoices) =>
    startTransition(() => setBuilt((b) => ({ result: buildDependencyReplay(next), run: b.run + 1 })));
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
  const set = <K extends keyof DependencyChoices>(key: K, value: DependencyChoices[K]) =>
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
            "timeout",
            "Timeout on calls to X",
            <select
              id={`${id}-timeout`}
              className={selectClass}
              value={choices.timeoutMs ?? "none"}
              onChange={(e) => set("timeoutMs", e.target.value === "none" ? null : Number(e.target.value))}
            >
              {TIMEOUTS.map((ms) => (
                <option key={ms ?? "none"} value={ms ?? "none"}>
                  {ms === null ? "None: wait as long as X takes" : timeoutLabel(ms)}
                </option>
              ))}
            </select>,
          )}
          {field(
            "breaker",
            "Circuit breaker",
            <select
              id={`${id}-breaker`}
              className={selectClass}
              value={choices.breaker ? "on" : "off"}
              onChange={(e) => set("breaker", e.target.value === "on")}
            >
              <option value="off">Off</option>
              <option value="on">On: opens after 5 failures, retries after 2 s</option>
            </select>,
          )}
          {field(
            "hang",
            "X hangs for",
            <select
              id={`${id}-hang`}
              className={selectClass}
              value={choices.hangMs}
              onChange={(e) => set("hangMs", Number(e.target.value))}
            >
              {HANGS.map((ms) => (
                <option key={ms} value={ms}>
                  {ms / 1000} seconds
                </option>
              ))}
            </select>,
          )}
          {field(
            "share",
            "Requests needing X",
            <select
              id={`${id}-share`}
              className={selectClass}
              value={choices.share}
              onChange={(e) => set("share", Number(e.target.value))}
            >
              {SHARES.map((x) => (
                <option key={x} value={x}>
                  {Math.round(x * 100)}%
                </option>
              ))}
            </select>,
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          The rules: from the moment X hangs, at least 90% of product pages that don&apos;t need X are
          answered before the caller gives up (1 second), and from 3 seconds after X recovers, at least 90% of
          requests needing X get their recommendations. They&apos;re checked over seeds {PROOF_SEEDS[0]}–
          {PROOF_SEEDS[1]} at your hang and mix, at 100 requests a second with 8 workers. A breaker can&apos;t
          open without a timeout: a call that hangs never fails. Service times are illustrative.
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
              setChoices(DEFAULT_DEPENDENCY_CHOICES);
              replay(DEFAULT_DEPENDENCY_CHOICES);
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
            {result.summary.pagesOk} of {result.summary.pages} product pages answered ·{" "}
            {result.summary.fallback} pages without recommendations · a rule broken in {result.summary.broken}{" "}
            of {result.summary.runs} runs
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
