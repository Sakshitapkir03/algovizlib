"use client";

import { ArrowLeft, Play, RotateCcw, Shuffle } from "lucide-react";
import { useId, useMemo, useState, useTransition } from "react";

import { LearnView } from "@/components/learn/learn-view";
import { Button } from "@/components/ui/button";
import {
  BURSTS,
  buildLimitReplay,
  CLIENT_COUNTS,
  DEFAULT_LIMIT_CHOICES,
  FACTORS,
  PROOF_SEEDS,
  SHARES,
  TOTAL_RPS,
  type LimitChoices,
} from "@/lib/sim/rate-limit-scenario";

const BURST_LABEL = {
  one: "1 token: no room for clumps",
  1: "1 second of the limit",
  3: "3 seconds of the limit",
} as const;

/**
 * "Your scenario" for "One client starves the rest": the flood's size, the number of clients, and the per-client
 * limits (off, or summing to a share of the API's capacity, with a burst allowance). "Replay" runs the simulation in
 * the browser and plays a replay checked like every video. No progress or tutor; quick check answers are recorded as
 * a walkthrough (never reviews).
 */
export default function LimitScenarioPanel({ lessonKey, onBack }: { lessonKey: string; onBack: () => void }) {
  const [choices, setChoices] = useState<LimitChoices>(DEFAULT_LIMIT_CHOICES);
  const [built, setBuilt] = useState(() => ({
    result: buildLimitReplay(DEFAULT_LIMIT_CHOICES),
    run: 0,
  }));
  const [pending, startTransition] = useTransition();
  const id = useId();
  const replay = (next: LimitChoices) =>
    startTransition(() => setBuilt((b) => ({ result: buildLimitReplay(next), run: b.run + 1 })));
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
  const set = <K extends keyof LimitChoices>(key: K, value: LimitChoices[K]) =>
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
            "factor",
            "C1's flood",
            <select
              id={`${id}-factor`}
              className={selectClass}
              value={choices.factor}
              onChange={(e) => set("factor", Number(e.target.value))}
            >
              {FACTORS.map((f) => (
                <option key={f} value={f}>
                  {f} times its rate
                </option>
              ))}
            </select>,
          )}
          {field(
            "clients",
            "Clients",
            <select
              id={`${id}-clients`}
              className={selectClass}
              value={choices.clients}
              onChange={(e) => set("clients", Number(e.target.value))}
            >
              {CLIENT_COUNTS.map((n) => (
                <option key={n} value={n}>
                  {n} ({TOTAL_RPS / n} requests a second each)
                </option>
              ))}
            </select>,
          )}
          {field(
            "share",
            "Per-client limits",
            <select
              id={`${id}-share`}
              className={selectClass}
              value={choices.share ?? "none"}
              onChange={(e) => set("share", e.target.value === "none" ? null : Number(e.target.value))}
            >
              {SHARES.map((s) => (
                <option key={s ?? "none"} value={s ?? "none"}>
                  {s === null
                    ? "Off: one shared queue"
                    : `On, adding up to ${Math.round(s * 100)}% of capacity`}
                </option>
              ))}
            </select>,
          )}
          {field(
            "burst",
            "Burst allowance",
            <select
              id={`${id}-burst`}
              className={selectClass}
              value={choices.burst}
              disabled={choices.share === null}
              onChange={(e) =>
                set("burst", e.target.value === "one" ? "one" : (Number(e.target.value) as 1 | 3))
              }
            >
              {BURSTS.map((b) => (
                <option key={b} value={b}>
                  {BURST_LABEL[b]}
                </option>
              ))}
            </select>,
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          The rules: while C1 floods (and for 5 seconds after), every other client gets at least 90% of its
          requests answered within a second, a 429 counting as not answered; and no client has more requests
          admitted in any window than its burst plus its rate times the window (checked against limits adding
          up to 80% of capacity when yours are off). They&apos;re checked over seeds {PROOF_SEEDS[0]}–
          {PROOF_SEEDS[1]} at your flood and clients, on one API server that finishes about 200 requests a
          second, with {TOTAL_RPS} a second of normal traffic shared by the clients. Service times are
          illustrative.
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
              setChoices(DEFAULT_LIMIT_CHOICES);
              replay(DEFAULT_LIMIT_CHOICES);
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
            worst other client {result.summary.worst}% answered in time · {result.summary.limited} 429s ·{" "}
            {result.summary.late} too late · a rule broken in {result.summary.broken} of {result.summary.runs}{" "}
            runs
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
