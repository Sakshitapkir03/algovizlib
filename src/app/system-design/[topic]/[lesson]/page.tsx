import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { ApproachToggle } from "@/components/catalog/approach-toggle";
import { PageSkeleton } from "@/components/catalog/page-skeleton";
import { PathBreadcrumb } from "@/components/catalog/path-breadcrumb";
import { StatusPicker } from "@/components/catalog/progress-status";
import { RichText } from "@/components/catalog/rich-text";
import { KindBadge } from "@/components/system-design/kind-badge";
import { LessonVideo } from "@/components/system-design/lesson-video";
import {
  getLesson,
  getLessons,
  getLessonStoryboard,
  getPattern,
  getTopic,
  lessonHref,
  lessonKey,
  patternHref,
} from "@/lib/catalog/repository";
import { getLessonQuickChecks } from "@/lib/quickcheck/for-problem";
import { pageMetadata } from "@/lib/seo";
import { runTrace } from "@/lib/traces";
import { readTutorConfig } from "@/lib/tutor/config";

import { loadLesson } from "../../load";

// Fully static; unknown slugs 404 instead of streaming a fallback shell. See /dsa/[pattern]/page.tsx.
export const ensureStatic = "navigation";

export function generateStaticParams() {
  return getLessons().map((l) => ({ topic: l.topicSlug, lesson: l.slug }));
}

export async function generateMetadata({
  params,
}: PageProps<"/system-design/[topic]/[lesson]">): Promise<Metadata> {
  const { topic, lesson: slug } = await params;
  const lesson = getLesson(topic, slug);
  if (!lesson) return {};
  return pageMetadata({
    title: lesson.title,
    description: `${lesson.symptom} An incident replayed message by message in a deterministic simulation, then fixed and replayed again.`,
    path: lessonHref(lesson),
  });
}

export default function LessonPage({ params }: PageProps<"/system-design/[topic]/[lesson]">) {
  return (
    <div className="mx-auto max-w-5xl px-4 py-10 sm:px-6">
      <Suspense fallback={<PageSkeleton label="Loading lesson" />}>
        <LessonContent params={params} />
      </Suspense>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 font-mono text-xs text-muted-foreground">{title.toLowerCase()}</h2>
      {children}
    </section>
  );
}

async function LessonContent({ params }: { params: PageProps<"/system-design/[topic]/[lesson]">["params"] }) {
  const { topic: topicSlug, lesson: slug } = await params;
  const { topic, lesson } = loadLesson(topicSlug, slug);
  const storyboard = getLessonStoryboard(lesson);
  const key = lessonKey(lesson);
  const trace = storyboard?.trace ? runTrace(storyboard.trace.problem, storyboard.trace.args) : undefined;
  const summary = trace?.steps.at(-1)?.sim;
  const proof = summary?.proof;
  const relatedLessons = lesson.relatedLessons.flatMap(({ topicSlug, slug: s, reason }) => {
    const other = getLesson(topicSlug, s);
    return other ? [{ other, reason }] : [];
  });
  const related = lesson.relatedPatterns.flatMap(({ slug: s, reason }) => {
    const pattern = getPattern(s);
    return pattern ? [{ pattern, reason }] : [];
  });

  return (
    <>
      <PathBreadcrumb
        segments={[
          { label: "system-design", href: "/system-design" },
          { label: topic.slug, href: `/system-design#${topic.slug}` },
          { label: lesson.slug, href: lessonHref(lesson) },
        ]}
      />
      <header className="mt-4 grid gap-4 md:grid-cols-[1fr_auto] md:items-start">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">{lesson.title}</h1>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <KindBadge kind={lesson.kind} />
            <span className="font-mono text-[11px] text-muted-foreground">
              {getTopic(lesson.topicSlug)?.name} · {lesson.minutes} min
            </span>
          </div>
        </div>
        <StatusPicker problem={{ patternSlug: lesson.topicSlug, slug: lesson.slug }} />
      </header>

      <div className="mt-8 space-y-10">
        <Section title="The report">
          <RichText text={lesson.report} className="space-y-3 leading-relaxed" />
        </Section>

        <Section title="Replay">
          {storyboard ? (
            <div className="space-y-3">
              <LessonVideo
                storyboard={storyboard}
                lessonKey={key}
                kind={lesson.kind}
                askEnabled={readTutorConfig().enabled}
                quickChecks={getLessonQuickChecks(lesson)}
              />
              <p className="font-mono text-[11px] text-muted-foreground">
                space play/pause · ←/→ seek 5s · shift+←/→ change scene · f fullscreen
              </p>
            </div>
          ) : (
            <p className="rounded-xl border border-dashed px-5 py-6 text-sm text-muted-foreground">
              The replay for this lesson is coming soon.
            </p>
          )}
        </Section>

        <Section title="What went wrong">
          <ApproachToggle problemKey={key} label="what went wrong and the fix">
            <RichText text={lesson.whatWentWrong} className="space-y-3 leading-relaxed" />
            <h3 className="pt-2 font-mono text-xs text-muted-foreground">the fix</h3>
            <RichText text={lesson.fix} className="space-y-3 leading-relaxed" />
          </ApproachToggle>
        </Section>

        <Section title="What the simulation checked">
          <div className="space-y-3 rounded-xl border p-4 text-sm">
            <ul className="space-y-1">
              {lesson.rules.map((rule) => (
                <li key={rule} className="flex gap-2">
                  <span aria-hidden className="text-muted-foreground">
                    -
                  </span>
                  {rule}
                </li>
              ))}
            </ul>
            {proof ? (
              <p className="font-mono text-xs">
                With the fix: {proof.runs} runs ({proof.singles} with one lost message, {proof.pairs} with
                two) ·{" "}
                <span className={proof.doubleCharges === 0 ? "text-foreground" : ""}>
                  {proof.doubleCharges === 0 ? "✓" : "✕"} {proof.doubleCharges} double charges
                </span>
              </p>
            ) : summary?.ruleProof ? (
              <p className="font-mono text-xs">
                Rule 1 over seeds {summary.ruleProof.seeds[0]}–{summary.ruleProof.seeds[1]} × slowdowns{" "}
                {summary.ruleProof.factors.map((f) => (f >= 50 ? "hanging" : `${f}×`)).join(", ")} at{" "}
                {summary.ruleProof.rps} req/s, both servers at {summary.ruleProof.workers} workers (the
                guarantee needs equal servers): broken in {summary.ruleProof.baseline} of{" "}
                {summary.ruleProof.runs} runs before the fix, {summary.ruleProof.fixed === 0 ? "✓" : "✕"}{" "}
                {summary.ruleProof.fixed} of {summary.ruleProof.runs} with it
              </p>
            ) : summary?.stampedeProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.stampedeProof.seeds[0]}–{summary.stampedeProof.seeds[1]} ×{" "}
                {summary.stampedeProof.rps.join(", ")} pages a second ×{" "}
                {summary.stampedeProof.keys.join(", ")} keys, one app node: rule 1 · rule 2 broken in{" "}
                {summary.stampedeProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.stampedeProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.stampedeProof.fixed === 0 ? "✓" : "✕"} (needs one app node or coordinated
                single-flight, a fetch that succeeds, and jittered TTLs)
              </p>
            ) : summary?.shardProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.shardProof.seeds[0]}–{summary.shardProof.seeds[1]} ×{" "}
                {summary.shardProof.shards.join(", ")} shards × hot-key shares of{" "}
                {summary.shardProof.shares.map((x) => `${Math.round(x * 100)}%`).join(", ")}: rule 1 · rule 2
                broken in{" "}
                {summary.shardProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.shardProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.shardProof.fixed === 0 ? "✓" : "✕"} (traffic at{" "}
                {Math.round(summary.shardProof.load * 100)}% of capacity; each shard about{" "}
                {summary.shardProof.perShard} reads a second)
              </p>
            ) : summary?.limitProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.limitProof.seeds[0]}–{summary.limitProof.seeds[1]} × floods of{" "}
                {summary.limitProof.factors.map((f) => `${f}×`).join(", ")} ×{" "}
                {summary.limitProof.clients.join(", ")} clients: rule 1 · rule 2 broken in{" "}
                {summary.limitProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.limitProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.limitProof.fixed === 0 ? "✓" : "✕"} (one server; limits sum to{" "}
                {Math.round(summary.limitProof.share * 100)}% of its {summary.limitProof.capacity} requests a
                second)
              </p>
            ) : summary?.queueProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.queueProof.seeds[0]}–{summary.queueProof.seeds[1]} × surges of{" "}
                {summary.queueProof.surges.join(", ")} uploads a second ×{" "}
                {summary.queueProof.lengths.map((ms) => `${ms / 1000} s`).join(", ")} ×{" "}
                {summary.queueProof.consumers.join(", ")} workers: rule 1 · rule 2 broken in{" "}
                {summary.queueProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.queueProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.queueProof.fixed === 0 ? "✓" : "✕"} (a bound of {summary.queueProof.bound} jobs; a
                thumbnail is useful for {summary.queueProof.deadlineMs / 1000} s after its upload)
              </p>
            ) : summary?.dependencyProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.dependencyProof.seeds[0]}–{summary.dependencyProof.seeds[1]} × hangs of{" "}
                {summary.dependencyProof.hangs.map((ms) => `${ms / 1000} s`).join(", ")} ×{" "}
                {summary.dependencyProof.shares.map((x) => `${Math.round(x * 100)}%`).join(", ")} needing X,{" "}
                {summary.dependencyProof.rps} requests a second, {summary.dependencyProof.workers} workers:
                rule 1 · rule 2 broken in{" "}
                {summary.dependencyProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.dependencyProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.dependencyProof.fixed === 0 ? "✓" : "✕"} (a {summary.dependencyProof.timeoutMs} ms
                timeout; the breaker opens after {summary.dependencyProof.breakerFailures} failures in a row)
              </p>
            ) : summary?.retryProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.retryProof.seeds[0]}–{summary.retryProof.seeds[1]} × slowdowns of{" "}
                {summary.retryProof.slowdowns.map((ms) => `${ms / 1000} s`).join(", ")} ×{" "}
                {summary.retryProof.rps.join(", ")} requests a second, {summary.retryProof.workers} workers:
                rule 1 · rule 2 broken in{" "}
                {summary.retryProof.setups
                  .map((x) => `${x.rule1} · ${x.rule2} of ${summary.retryProof!.runs} (${x.name})`)
                  .join(", ")}{" "}
                {summary.retryProof.fixed === 0 ? "✓" : "✕"} (assumes every client follows the policy and the
                budget is shared by all of them)
              </p>
            ) : summary?.cacheProof ? (
              <p className="font-mono text-xs">
                Every interleaving of one writer and{" "}
                {[...new Set(summary.cacheProof.cases.map((c) => c.readers))].join(" or ")} readers, from a
                warm and a cold cache, plus a read after everything: a later read saw the old price in{" "}
                {(["none", "delete", "versioned"] as const)
                  .map((inv) => {
                    const c = summary.cacheProof!.cases.filter((x) => x.invalidation === inv);
                    const n = c.reduce((t, x) => t + x.violating, 0);
                    const all = c.reduce((t, x) => t + x.schedules, 0);
                    return `${n} of ${all} ${inv === "none" ? "with no invalidation" : inv === "delete" ? "with delete after write" : "with versioned invalidation"}`;
                  })
                  .join(", ")}{" "}
                {summary.cacheProof.fixed === 0 ? "✓" : "✕"} (needs the conditional store to be atomic and the
                version marker to outlive any read)
              </p>
            ) : summary?.interleavingProof ? (
              <p className="font-mono text-xs">
                Every interleaving of{" "}
                {summary.interleavingProof.cases.map((c) => `${c.editors} editors'`).join(" and of ")} reads
                and writes:{" "}
                {summary.interleavingProof.cases
                  .map((c) => `${c.blind.lost} of ${c.blind.schedules}`)
                  .join(" and ")}{" "}
                lose an edit with blind writes, {summary.interleavingProof.fixed === 0 ? "✓" : "✕"}{" "}
                {summary.interleavingProof.cases
                  .map((c) => `${c.cas.lost} of ${c.cas.schedules}`)
                  .join(" and ")}{" "}
                with compare-and-set, retries included (needs one database comparing and writing atomically,
                and retries until the write applies)
              </p>
            ) : summary?.readProof ? (
              <p className="font-mono text-xs">
                Over seeds {summary.readProof.seeds[0]}–{summary.readProof.seeds[1]} × mean lags{" "}
                {summary.readProof.lags.join(", ")} ms ×{" "}
                {summary.readProof.spikes
                  .map((on) =>
                    on
                      ? `a ${summary.readProof!.spike.durationMs / 1000} s spike to ${summary.readProof!.spike.lagMs / 1000} s`
                      : "no spike",
                  )
                  .join(" / ")}{" "}
                × reloads {summary.readProof.readAfter.join(", ")} ms after writing: a user saw an older
                version than their own write in {summary.readProof.baseline} of {summary.readProof.runs} runs
                reading the replica, {summary.readProof.fixed === 0 ? "✓" : "✕"} {summary.readProof.fixed} of{" "}
                {summary.readProof.runs} with read-your-writes (needs one primary, the token on every read,
                and no failover)
              </p>
            ) : summary?.load ? (
              <p className="font-mono text-xs">
                Measured: {summary.metrics.map((m) => `${m.label} ${m.value}`).join(" · ")}
              </p>
            ) : null}
            <RichText text={lesson.proofScope} className="space-y-3 leading-relaxed text-muted-foreground" />
          </div>
        </Section>

        <Section title="Takeaways">
          <ul className="space-y-2 text-sm">
            {lesson.takeaways.map((t) => (
              <li key={t} className="flex gap-2">
                <span aria-hidden className="text-primary">
                  ▸
                </span>
                {t}
              </li>
            ))}
          </ul>
        </Section>

        {relatedLessons.length > 0 && (
          <Section title="Related lessons">
            <ul className="space-y-2">
              {relatedLessons.map(({ other, reason }) => (
                <li key={lessonKey(other)} className="text-sm">
                  <Link
                    href={lessonHref(other)}
                    prefetch={true}
                    className="rounded-md border px-2.5 py-1 font-mono text-xs hover:bg-muted/50"
                  >
                    {other.title}
                  </Link>{" "}
                  <span className="text-muted-foreground">{reason}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {related.length > 0 && (
          <Section title="Related DSA patterns">
            <ul className="space-y-2">
              {related.map(({ pattern, reason }) => (
                <li key={pattern.slug} className="text-sm">
                  <Link
                    href={patternHref(pattern)}
                    prefetch={true}
                    className="rounded-md border px-2.5 py-1 font-mono text-xs hover:bg-muted/50"
                  >
                    {pattern.name}
                  </Link>{" "}
                  <span className="text-muted-foreground">{reason}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>

      <nav aria-label="System design" className="mt-14 border-t pt-6">
        <Link
          href="/system-design"
          className="glow-box inline-block rounded-lg border px-4 py-3 text-sm hover:bg-muted/40"
        >
          <span className="block font-mono text-[11px] text-muted-foreground">back to</span>
          All system design lessons
        </Link>
      </nav>
    </>
  );
}
