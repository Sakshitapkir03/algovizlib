"use client";

import { ArrowLeft, Play, RotateCcw, Shuffle } from "lucide-react";
import { useId, useMemo, useState, useTransition } from "react";

import { LearnView } from "@/components/learn/learn-view";
import { Button } from "@/components/ui/button";
import {
  buildRetryReplay,
  DEFAULT_RETRY_CHOICES,
  POLICY_CHOICES,
  POLICY_LABEL,
  PROOF_SEEDS,
  RATES,
  RETRY_COUNTS,
  SLOWDOWNS,
  BASES,
  type RetryChoices,
  type RetryPolicyChoice,
} from "@/lib/sim/retry-scenario";

/**
 * "Your scenario" for "Retries made the outage worse": the retry policy, how many retries, how long the database
 * slowdown lasts, and the traffic. "Replay" runs the simulation in the browser and plays a replay checked like every
 * video. No progress or tutor; quick check answers are recorded as a walkthrough (never reviews).
 */
export default function RetryScenarioPanel({ lessonKey, onBack }: { lessonKey: string; onBack: () => void }) {
  const [choices, setChoices] = useState<RetryChoices>(DEFAULT_RETRY_CHOICES);
  const [built, setBuilt] = useState(() => ({
    result: buildRetryReplay(DEFAULT_RETRY_CHOICES),
    run: 0,
  }));
  const [pending, startTransition] = useTransition();
  const id = useId();
  const replay = (next: RetryChoices) =>
    startTransition(() => setBuilt((b) => ({ result: buildRetryReplay(next), run: b.run + 1 })));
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
  const set = <K extends keyof RetryChoices>(key: K, value: RetryChoices[K]) =>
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
            "policy",
            "Retry policy",
            <select
              id={`${id}-policy`}
              className={selectClass}
              value={choices.policy}
              onChange={(e) => set("policy", e.target.value as RetryPolicyChoice)}
            >
              {POLICY_CHOICES.map((p) => (
                <option key={p} value={p}>
                  {POLICY_LABEL[p]}
                </option>
              ))}
            </select>,
          )}
          {field(
            "backoff",
            "Backoff base",
            <select
              id={`${id}-backoff`}
              className={selectClass}
              value={choices.backoffMs}
              disabled={choices.policy === "immediate"}
              onChange={(e) => set("backoffMs", Number(e.target.value))}
            >
              {BASES.map((ms) => (
                <option key={ms} value={ms}>
                  {ms >= 1000 ? `${ms / 1000} s` : `${ms} ms`} (retry k waits up to base × 2^k)
                </option>
              ))}
            </select>,
          )}
          {field(
            "retries",
            "Retries per request",
            <select
              id={`${id}-retries`}
              className={selectClass}
              value={choices.retries}
              onChange={(e) => set("retries", Number(e.target.value))}
            >
              {RETRY_COUNTS.map((n) => (
                <option key={n} value={n}>
                  {n === 1 ? "1 retry" : `${n} retries`}
                </option>
              ))}
            </select>,
          )}
          {field(
            "slow",
            "Database slowdown (4× slower)",
            <select
              id={`${id}-slow`}
              className={selectClass}
              value={choices.slowMs}
              onChange={(e) => set("slowMs", Number(e.target.value))}
            >
              {SLOWDOWNS.map((ms) => (
                <option key={ms} value={ms}>
                  {ms / 1000} {ms === 1000 ? "second" : "seconds"}
                </option>
              ))}
            </select>,
          )}
          {field(
            "rps",
            "Traffic",
            <select
              id={`${id}-rps`}
              className={selectClass}
              value={choices.rps}
              onChange={(e) => set("rps", Number(e.target.value))}
            >
              {RATES.map((r) => (
                <option key={r} value={r}>
                  {r} requests / s
                </option>
              ))}
            </select>,
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          The rules: from 5 seconds after the slowdown ends, at least 90% of real requests get their answer
          before the caller gives up (1 second), and the service never receives more than 1.5 times the real
          requests in any second. They&apos;re checked over seeds {PROOF_SEEDS[0]}–{PROOF_SEEDS[1]} at your
          slowdown and traffic, with 8 workers. Every client follows the policy, and the budget (retries at
          most 10% of requests) is shared by all of them. Service times are illustrative.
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
              setChoices(DEFAULT_RETRY_CHOICES);
              replay(DEFAULT_RETRY_CHOICES);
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
            {result.summary.answered} of {result.summary.users} users answered · traffic up to{" "}
            {result.summary.maxAmplification}× the real requests · a rule broken in {result.summary.broken} of{" "}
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
