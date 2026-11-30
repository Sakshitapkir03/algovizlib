import type { TraceStep } from "./types";

/**
 * One trace step as a line of plain text: its index (and KEY), kind, pointers, and every piece of state it carries
 * (equation and tone, highlights, structures), then its note. The storyboard prompt lists every step this way, and
 * the tutor ("Ask about this step") grounds its answers in the same text, so both read a step exactly alike.
 */
export function describeStep(step: TraceStep, index: number): string {
  const parts = [`#${index}${step.key ? " KEY" : ""} ${step.kind}`];
  const pointers = Object.entries(step.pointers);
  parts.push(`pointers: ${pointers.length ? pointers.map(([k, v]) => `${k}=${v}`).join(", ") : "none"}`);
  if (step.equation) {
    const e = step.equation;
    parts.push(
      `equation: ${e.terms.length > 1 ? `${e.terms.join(` ${e.operator} `)} = ${e.result}` : e.result}${e.comparison ? ` ${e.comparison.op} ${e.comparison.target}` : ""}${e.tone ? ` (tone: ${e.tone})` : ""}`,
    );
  }
  for (const state of ["active", "rejected", "found"] as const) {
    if (step[state]?.length) parts.push(`${state}: [${step[state]!.join(", ")}]`);
  }
  if (step.fill) parts.push(`container: bars ${step.fill.from}–${step.fill.to} filled to ${step.fill.level}`);
  if (step.water) parts.push(`water: [${step.water.join(", ")}]`);
  if (step.values) parts.push(`array: [${step.values.join(", ")}]`);
  if (step.moves) parts.push(`moves: ${step.moves.map((m) => `${m.from}→${m.to}`).join(", ")}`);
  if (step.empty) parts.push(`empty slots: [${step.empty.join(", ")}]`);
  if (step.final) parts.push(`final positions: [${step.final.join(", ")}]`);
  else if (step.sorted) parts.push(`sorted: ${step.sorted.from}–${step.sorted.to}`);
  if (step.held) parts.push(`holding ${step.held.value} above slot ${step.held.index}`);
  if (step.range)
    parts.push(
      `range: ${step.range.from}–${step.range.to}${step.depth !== undefined ? ` (level ${step.depth})` : ""}`,
    );
  if (step.segments)
    parts.push(
      `groups: ${step.segments.map((g) => (g.from === g.to ? g.from : `${g.from}–${g.to}`)).join(" | ")}`,
    );
  if (step.splitTree)
    parts.push(
      `split tree: ${step.splitTree.map((level) => level.map((g) => `[${g.join(",")}]`).join(" ")).join(" / ")}`,
    );
  if (step.buffer)
    parts.push(
      `buffer from ${step.buffer.from}: [${step.buffer.values.map((v) => v ?? "_").join(", ")}]${step.buffer.taken !== undefined ? ` (just wrote slot ${step.buffer.taken})` : ""}`,
    );
  if (step.pivot !== undefined)
    parts.push(
      `pivot at ${step.pivot}${step.boundary !== undefined ? `, boundary before ${step.boundary}` : ""}`,
    );
  if (step.heapSize !== undefined) parts.push(`heap size: ${step.heapSize}`);
  if (step.compare) parts.push(`comparing parent ${step.compare[0]} with child ${step.compare[1]}`);
  if (step.counter)
    parts.push(
      `count: ${step.counter.value}${step.counter.delta !== undefined ? ` (+${step.counter.delta})` : ""}`,
    );
  if (step.window)
    parts.push(
      `window: ${step.window.to < step.window.from ? "empty" : `${step.window.from}–${step.window.to}`}${step.window.value !== undefined ? ` (value ${step.window.value})` : ""}`,
    );
  if (step.freq)
    parts.push(
      `counts: ${step.freq.entries.map((e) => `${e.key}:${e.count}${e.need !== undefined ? `/${e.need}` : ""}`).join(" ")}${step.freq.active !== undefined ? ` (changed: ${step.freq.active})` : ""}`,
    );
  if (step.deque)
    parts.push(
      `deque (front→back positions): [${step.deque.indices.join(", ")}]${step.deque.poppedBack?.length ? `, removed from back: [${step.deque.poppedBack.join(", ")}]` : ""}${step.deque.poppedFront?.length ? `, removed from front: [${step.deque.poppedFront.join(", ")}]` : ""}, output: [${step.deque.output.join(", ")}]`,
    );
  if (step.search) {
    const s = step.search;
    parts.push(
      `search range: ${s.to < s.from ? `empty (the gap before ${s.from})` : `${s.from}–${s.to}`}${s.mid !== undefined ? `, mid ${s.mid}` : ""}${s.sorted ? `, sorted half ${s.sorted.from}–${s.sorted.to}` : ""}`,
    );
  }
  if (step.answers) {
    const a = step.answers;
    parts.push(
      `candidate answers ${a.min}–${a.max}: ruled out below ${a.low}, known to work from ${a.high}${a.mid !== undefined ? `, tested ${a.mid}` : ""}`,
    );
  }
  if (step.cuts)
    parts.push(`cuts: first list after ${step.cuts.first}, second list after ${step.cuts.second}`);
  if (step.counts)
    parts.push(
      `tally: ${step.counts.keys.map((k, i) => `${k}:${step.counts!.counts[i]}`).join(" ")}${step.counts.active !== undefined ? ` (changed: ${step.counts.keys[step.counts.active]})` : ""}`,
    );
  if (step.links) {
    // Each lane left to right, following slots: "#4 dummy → #0 …".
    const lanes = new Map<number, typeof step.links.nodes>();
    for (const node of [...step.links.nodes].sort((a, b) => a.slot - b.slot))
      lanes.set(node.lane, [...(lanes.get(node.lane) ?? []), node]);
    parts.push(
      `lanes: ${[...lanes.entries()]
        .sort(([a], [b]) => a - b)
        .map(
          ([lane, nodes]) =>
            `${lane}: ${nodes.map((n) => `#${n.id}(${n.value})→${n.next === null ? "null" : `#${n.next}`}${n.prev !== undefined ? ` ←${n.prev === null ? "null" : `#${n.prev}`}` : ""}`).join(" ")}`,
        )
        .join(" ; ")}`,
    );
    if (step.links.rewired?.length)
      parts.push(
        `rewired: ${step.links.rewired.map((r) => `#${r.node} ${r.from === null ? "null" : `#${r.from}`}⇒${r.to === null ? "null" : `#${r.to}`}`).join(", ")}`,
      );
  }
  if (step.heap) parts.push(`heap: [${step.heap.join(", ")}]`);
  if (step.tree) {
    const w = step.tree;
    const ids = (list: readonly number[] | undefined) => `[${(list ?? []).join(", ")}]`;
    const walk = [
      w.current !== undefined ? `running: #${w.current}` : "",
      w.nullVisit ? `visiting #${w.nullVisit.parent}'s missing ${w.nullVisit.side} child` : "",
      `open path: ${ids(w.path)}`,
      `finished: ${ids(w.done)}`,
      w.skipped?.length ? `skipped: ${ids(w.skipped)}` : "",
      w.returned ? `hands ${w.returned.value} up to #${w.returned.to} (from its ${w.returned.side})` : "",
      w.results?.length ? `returned: ${w.results.map((r) => `#${r.node}=${r.value}`).join(" ")}` : "",
      w.badges?.length ? `carried: ${w.badges.map((b) => `#${b.node} ${b.text}`).join(", ")}` : "",
      w.repeats?.length ? `repeated calls: [${w.repeats.join(", ")}]` : "",
    ];
    parts.push(walk.filter(Boolean).join("; "));
  }
  if (step.race) {
    const r = step.race;
    const at = (id: number | null) => (id === null ? "null" : `#${id}`);
    parts.push(
      [
        `race phase ${r.phase}`,
        ...r.moves.map(
          (m) =>
            `${m.pointer} ${[m.from, ...m.path, m.to].map(at).join("→")} (+${m.hops})${m.blocked !== undefined ? ` refused ${at(m.blocked)}` : ""}`,
        ),
        r.meet !== undefined ? `met at ${at(r.meet)}` : "",
        r.entry !== undefined ? `loop starts at ${at(r.entry)}` : "",
        r.loop ? `loop link ${at(r.loop.from)}→${at(r.loop.to)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.trie) {
    const tr = step.trie;
    const word = (id: number) => {
      let out = "";
      for (
        let n = tr.nodes.find((m) => m.id === id);
        n && n.parent !== null;
        n = tr.nodes.find((m) => m.id === n!.parent)
      )
        out = n.letter + out;
      return out || "root";
    };
    parts.push(
      [
        `trie: ${
          tr.nodes
            .filter((n) => n.parent !== null)
            .map(
              (n) =>
                `#${n.id} "${word(n.id)}"${n.end ? " (word end)" : ""}${n.note ? ` note ${n.note}` : ""}`,
            )
            .join(", ") || "empty"
        }`,
        `path to "${word(tr.path.at(-1)!)}"`,
        tr.created?.length ? `created ${tr.created.map(word).join(", ")}` : "",
        tr.missing ? `no child ${tr.missing.letter} under "${word(tr.missing.parent)}"` : "",
        tr.branches?.length ? `also trying ${tr.branches.map(word).join(", ")}` : "",
        tr.hits?.length ? `word ends at ${tr.hits.map(word).join(", ")}` : "",
        tr.pruned?.length ? `removed ${tr.pruned.length} node(s)` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.network) {
    const g = step.network;
    const name = (id: number) => g.nodes.find((n) => n.id === id)?.label ?? `#${id}`;
    parts.push(
      [
        `graph: ${g.nodes.map((n) => `${n.label}${n.state !== "idle" ? ` ${n.state}` : ""}${n.badge ? ` (${n.badge})` : ""}`).join(", ")}`,
        `edges ${
          g.edges
            .map(
              (e) =>
                `${name(e.from)}${g.directed ? "→" : "–"}${name(e.to)}${e.weight !== undefined ? ` w${e.weight}` : ""}${e.state !== "idle" ? ` ${e.state}` : ""}`,
            )
            .join(", ") || "none"
        }`,
      ].join("; "),
    );
  }
  if (step.forest) {
    const f = step.forest;
    const name = (i: number) => f.labels[i];
    parts.push(
      [
        `union-find parents: ${f.labels.map((l, i) => (f.parents[i] === i ? `${l} root${f.sizes ? ` (size ${f.sizes[i]})` : ""}` : `${l}→${name(f.parents[i])}`)).join(", ")}`,
        ...(f.finds ?? []).map((x) => `find ${x.path.map(name).join("→")}`),
        ...(f.compressed ?? []).map((c) => `compressed ${name(c.node)}: ${name(c.from)}→${name(c.to)}`),
        f.union ? `union: root ${name(f.union.child)} now points at ${name(f.union.parent)}` : "",
        f.same !== undefined ? `already joined under root ${name(f.same)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.bits) {
    const b = step.bits;
    const bin = (v: number) =>
      Array.from({ length: b.width }, (_, k) => (v >> (b.width - 1 - k)) & 1).join("");
    parts.push(
      `bits (${b.width}${b.bitLabels ? `, bits mean ${b.bitLabels.join(" ")}` : ""}): ${b.rows
        .map(
          (r) =>
            `${r.rule ? "── " : ""}${r.op ? `${r.op} ` : ""}${r.name} ${bin(r.value)} (${r.value})${r.changed?.length ? ` changed bits ${r.changed.join(",")}` : ""}${r.from ? ` slid ${r.from.shift > 0 ? "left" : "right"} from ${bin(r.from.value)}` : ""}`,
        )
        .join("; ")}`,
    );
  }
  if (step.timeline) {
    const tl = step.timeline;
    parts.push(
      [
        `timeline: ${tl.bars.map((b) => `#${b.id} [${b.start}, ${b.end}] lane ${b.lane}${b.fromLane !== undefined ? ` (from lane ${b.fromLane})` : ""} ${b.state}`).join("; ")}`,
        tl.overlap ? `overlap ${tl.overlap.start}–${tl.overlap.end}` : "",
        tl.grow ? `#${tl.grow.id} grew from [${tl.grow.start}, ${tl.grow.end}]` : "",
        tl.sweep ? `marker at ${tl.sweep.at} "${tl.sweep.label}"` : "",
      ]
        .filter(Boolean)
        .join(" | "),
    );
  }
  if (step.prefix)
    for (const row of step.prefix)
      parts.push(
        [
          `${row.name} (${row.direction}, ${row.op}): [${row.values.map((v) => (v === null ? "·" : v)).join(", ")}]`,
          row.current !== undefined ? `built cell ${row.current}` : "",
          row.reads?.length ? `reads cells ${row.reads.join(", ")}` : "",
          ...(row.spans ?? []).map(
            (sp) =>
              `span cells ${sp.from}→${sp.to} (${sp.to > sp.from ? `items ${sp.from}…${sp.to - 1}` : "no items"}) = ${sp.value}`,
          ),
        ]
          .filter(Boolean)
          .join("; "),
      );
  if (step.prefixGrid) {
    const g = step.prefixGrid;
    const rect = (r: { r1: number; c1: number; r2: number; c2: number }) =>
      `rows ${r.r1}–${r.r2} × cols ${r.c1}–${r.c2}`;
    parts.push(
      [
        `prefix grid: ${g.prefix.map((row) => `[${row.map((v) => (v === null ? "·" : v)).join(" ")}]`).join(" ")}`,
        g.current ? `current cell [${g.current.join(",")}]` : "",
        ...g.rects.map((r) => `${r.sign} ${rect(r)}`),
        g.found ? `found ${rect(g.found)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.choice)
    parts.push(
      `greedy choice: took "${step.choice.chosen}"${step.choice.rejected ? `, turned down "${step.choice.rejected}"` : ""}`,
    );
  if (step.reach) {
    const r = step.reach;
    parts.push(
      [
        r.to >= r.from
          ? `covers ${r.from}–${r.to}${r.value !== undefined ? ` (${r.value})` : ""}`
          : "covers nothing (just cut)",
        r.jump ? `jump ${r.jump.from}→${r.jump.to} "${r.jump.label}"` : "",
        r.pieces?.length ? `closed pieces: ${r.pieces.map((p) => `${p.from}–${p.to}`).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.map) {
    const m = step.map;
    parts.push(
      [
        `${m.kind}: ${m.entries.map((e) => (e.value !== undefined ? `${e.key}→${e.value}` : e.key)).join(", ") || "empty"}`,
        m.lookup ? `looked up ${m.lookup.key}: ${m.lookup.found ? "found" : "not found"}` : "",
        m.inserted ? `added ${m.inserted}` : "",
        m.updated ? `changed ${m.updated.key} (was ${m.updated.from})` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.explore) {
    const x = step.explore;
    const ids = (list?: readonly number[]) => `[${(list ?? []).join(", ")}]`;
    parts.push(
      [
        `search: at #${x.current}, path ${ids(x.path)}, reached ${x.reached.length} nodes`,
        x.undone !== undefined ? `stepped back from #${x.undone}` : "",
        x.dead.length ? `dead ends ${ids(x.dead)}` : "",
        x.solutions.length ? `solutions ${ids(x.solutions)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.partial) {
    const p = step.partial;
    parts.push(
      `building [${p.items.join(", ")}]${p.added ? ` (+${p.added})` : ""}${p.removed ? ` (took back ${p.removed})` : ""}; found ${p.found.length ? p.found.join(" ") : "none"}`,
    );
  }
  if (step.op) parts.push(`call #${step.op.current}${step.op.returned ? " (returned)" : " (running)"}`);
  if (step.sim) {
    const s = step.sim;
    const current = s.rows.find((r) => r.id === s.current);
    parts.push(
      [
        `replay ${s.run} "${s.runLabel}" at t=${s.t} ms`,
        current
          ? current.kind === "message"
            ? `this step: message ${current.id} "${current.label}" ${current.from}→${current.to} (${current.status})`
            : `this step: note ${current.id} on ${current.lane} "${current.text}"`
          : "",
        s.decision ? `decision: ${s.decision.actor} ${s.decision.choice}` : "",
        `components: ${s.nodes.map((n) => `${n.id} ${n.state}${n.badge ? ` (${n.badge})` : ""}`).join(", ")}`,
        s.tokens.length
          ? `messages on links: ${s.tokens.map((t) => `"${t.label}" ${t.from}→${t.to} ${t.status}`).join(", ")}`
          : "",
        `tables: ${s.tables.map((t) => `${t.id} [${t.rows.map((r) => `${r.cells.join(" ")}${r.mark ? ` (${r.mark})` : ""}`).join("; ") || "empty"}]`).join(", ")}`,
        `metrics: ${s.metrics.map((m) => `${m.id}=${m.value}${m.delta ? ` (+${m.delta})` : ""}`).join(", ")}`,
        s.violations.length ? `rules broken: ${s.violations.join("; ")}` : "",
        s.load?.sweep
          ? `measured at each ${s.load.sweep.setting}${s.load.current !== undefined ? ` (this step: ${s.load.windows[s.load.current].group})` : ""}: ${s.load.windows.map((w) => `${w.group} ${w.label} ${s.load!.sweep!.unit}: ${w.served} of ${w.offered} ${s.load!.sweep!.counted} ${s.load!.sweep!.hit}`).join("; ")}`
          : s.load && s.load.current !== undefined
            ? (() => {
                const w = s.load.windows[s.load.current];
                return `measured window "${w.label}" (${w.group}): offered ${w.offered}/s, served ${w.served}/s, p95 ${w.p95} ms, p99 ${w.p99} ms, errors ${w.errors}, utilization ${w.utilization.map((u) => `${u.id} ${Math.round(u.value * 100)}%`).join(", ")}, saturated ${w.saturated.length ? w.saturated.join(", ") : "none"}`;
              })()
            : s.load
              ? `measured windows: ${s.load.windows.map((w) => `${w.group} ${w.label}/s→${w.served}/s p99 ${w.p99} ms${w.saturated.length ? " (saturated)" : ""}`).join("; ")}`
              : "",
        s.topology ? `components present: ${s.topology.nodes.map((n) => n.id).join(", ")}` : "",
        s.route
          ? `routing ${s.route.request} (${s.route.policy}): in progress ${s.route.outstanding.map((o) => `${o.id} ${o.n}`).join(", ")}; chose ${s.route.chosen}`
          : "",
        s.health
          ? `health: ${s.health.map((h) => `${h.id} ${h.healthy ? "healthy" : "unhealthy"}`).join(", ")}`
          : "",
        s.read
          ? `read by ${s.read.user}${s.read.fix ? " (read-your-writes on)" : ""}: token v${s.read.token}, replica at v${s.read.replicaAt} when the app decided, served by the ${s.read.store}, returned v${s.read.returned}${s.read.returned < s.read.token ? " (older than the user's own write)" : ""}`
          : "",
        s.edit
          ? s.edit.op === "read"
            ? `${s.edit.editor} reads version ${s.edit.expected}: ${s.edit.read}`
            : `${s.edit.editor} writes ${s.edit.local} (computed from version ${s.edit.expected}, value ${s.edit.read}; ${s.edit.cas ? "compare-and-set" : "blind"}); the row was at version ${s.edit.rowVersion}; ${s.edit.outcome}${s.edit.overwrote.length ? `, overwriting ${s.edit.overwrote.join(", ")}'s edit` : ""}; row now ${s.edit.after}`
          : "",
        s.cacheOp
          ? `${s.cacheOp.actor} ${s.cacheOp.op}${s.cacheOp.hit !== undefined ? (s.cacheOp.hit ? " (hit)" : " (miss)") : ""}${s.cacheOp.price !== undefined ? ` $${s.cacheOp.price}` : ""}${s.cacheOp.version !== undefined ? ` v${s.cacheOp.version}` : ""}${s.cacheOp.outcome ? ` → ${s.cacheOp.outcome}` : ""}; cache before: ${s.cacheOp.entryBefore ? `$${s.cacheOp.entryBefore.price} v${s.cacheOp.entryBefore.version}` : "no entry"}${s.cacheOp.knownBefore !== undefined ? `, newest known v${s.cacheOp.knownBefore}` : ""}; database $${s.cacheOp.db.price} v${s.cacheOp.db.version}; ${s.cacheOp.versioned ? "versioned stores" : "plain stores"}`
          : "",
        s.stampede
          ? s.stampede.event === "deploy"
            ? `keys expire at: ${(s.stampede.expires ?? []).map((x) => `${x.key} ${x.at} ms`).join(", ")}`
            : `${s.stampede.request} misses ${s.stampede.key} and ${s.stampede.action === "wait" ? "waits for the fetch already running" : "queries the database"} (single-flight ${s.stampede.singleFlight ? "on" : "off"}; fetches of this key already sent: ${s.stampede.inflightNode} from this node, ${s.stampede.inflightAll} in all)`
          : "",
        s.queueJob
          ? `${s.queueJob.person}'s upload ${s.queueJob.job} arrives with ${s.queueJob.ahead} jobs queued ahead of it (queue ${s.queueJob.bound === null ? "with no limit" : `bounded at ${s.queueJob.bound}, policy when full: ${s.queueJob.policy}`}); ${s.queueJob.decision === "queued" ? "it is queued" : s.queueJob.decision === "rejected" ? "it is rejected and the upload service told at once" : s.queueJob.decision === "blocked" ? "the upload service holds it until there's room" : `the oldest queued job ${s.queueJob.dropped} is dropped and it is queued`}; ${s.queueJob.consumers} workers at about ${s.queueJob.serviceMs} ms a job; deadline ${s.queueJob.deadlineMs} ms after upload${s.queueJob.oldest ? `; oldest queued job ${s.queueJob.oldest}` : ""}`
          : "",
        s.queuePolicies
          ? `each full-queue policy at a bound of ${s.queuePolicies.bound} on the same surge: ${s.queuePolicies.costs.map((c) => `${c.name}: ${c.crashed ? `crashed, ${c.lost} lost` : "no crash"}, ${c.late} late, ${c.rejected} rejected, ${c.dropped} dropped, ${c.abandoned} uploads given up, ${c.inTime} in time`).join("; ")}`
          : "",
        s.queueSizing
          ? `bound sizes with ${s.queueSizing.policy} over ${s.queueSizing.runs} seeds (the deadline allows about ${s.queueSizing.deadlineCap} queued at ${s.queueSizing.throughput} jobs/s, memory about ${s.queueSizing.memoryCap}): ${s.queueSizing.cases.map((c) => `bound ${c.bound} (${c.memoryMb} MB) broke a rule in ${c.broken}, crashed in ${c.crashed}`).join("; ")}`
          : "",
        s.queueProof
          ? `rules checked over seeds ${s.queueProof.seeds[0]}–${s.queueProof.seeds[1]} × surges ${s.queueProof.surges.join("/")} uploads/s × ${s.queueProof.lengths.join("/")} ms × ${s.queueProof.consumers.join("/")} workers: ${s.queueProof.setups.map((x) => `${x.name}: crashed in ${x.rule1}, lost or late jobs in ${x.rule2} of ${s.queueProof!.runs}`).join("; ")}`
          : "",
        s.shardRead
          ? `${s.shardRead.person} reads ${s.shardRead.key} (${s.shardRead.hot ? "the hot key" : "an ordinary key"}); hash ${s.shardRead.hash}, ${s.shardRead.hash} mod ${s.shardRead.shards} = home shard ${s.shardRead.home}${s.shardRead.copies > 1 && s.shardRead.hot ? `; ${s.shardRead.copies} copies, this read picked copy ${s.shardRead.copy}, on shard ${(s.shardRead.home + s.shardRead.copy) % s.shardRead.shards}` : ""}${s.shardRead.cache ? `; cache TTL ${s.shardRead.cache.ttlMs} ms, ${s.shardRead.cache.expiresAt === undefined ? "no entry yet" : `entry stored at ${s.shardRead.cache.storedAt} ms, expires at ${s.shardRead.cache.expiresAt} ms`}` : ""}; ${s.shardRead.ahead} reads waiting on its shard; workers ${s.shardRead.busy}/${s.shardRead.workers} busy`
          : "",
        s.shardLoad
          ? `shard utilization this window: ${s.shardLoad.shards.map((x) => `${x.id} ${Math.round(x.utilization * 100)}%${x.saturated ? " (saturated)" : ""}`).join(", ")}${s.shardLoad.hot ? `; hot key ${s.shardLoad.hot.key} (hash ${s.shardLoad.hot.hash}) gets ${Math.round(s.shardLoad.hot.share * 100)}% of reads` : ""}`
          : "",
        s.shardFixes
          ? `each hot-key fix at ${s.shardFixes.rps} reads/s with ${Math.round(s.shardFixes.share * 100)}% hot on ${s.shardFixes.shards} shards: ${s.shardFixes.setups.map((x) => `${x.name}: busiest ${x.busiest} ${Math.round(x.utilization * 100)}%, ordinary reads in time ${Math.round(x.ordinary * 100)}%`).join("; ")}; cache cost: ${s.shardFixes.cacheCost.staleHits} of ${s.shardFixes.cacheCost.hits} hits stale (TTL ${s.shardFixes.cacheCost.ttlMs} ms, not told about edits), ${s.shardFixes.cacheCost.expiryMisses} misses over ${s.shardFixes.cacheCost.expiries} expiries; copies cost: ${s.shardFixes.copiesCost.writesPerEdit} shard writes per edit, up to ${s.shardFixes.copiesCost.maxUpdateMs} ms to reach every copy, ${s.shardFixes.copiesCost.oldCopyReads} reads of an old copy`
          : "",
        s.shardProof
          ? `rules checked over seeds ${s.shardProof.seeds[0]}–${s.shardProof.seeds[1]} × ${s.shardProof.shards.join("/")} shards × hot shares ${s.shardProof.shares.map((x) => `${Math.round(x * 100)}%`).join("/")} at ${Math.round(s.shardProof.load * 100)}% of capacity: ${s.shardProof.setups.map((x) => `${x.name}: rule 1 broken in ${x.rule1}, rule 2 in ${x.rule2} of ${s.shardProof!.runs}`).join("; ")}`
          : "",
        s.limitRequest
          ? `${s.limitRequest.person === s.limitRequest.request || s.limitRequest.person === s.limitRequest.client ? s.limitRequest.client : `${s.limitRequest.person} (${s.limitRequest.client})`} sends ${s.limitRequest.request}${s.limitRequest.flooding ? ` while ${s.limitRequest.client} floods` : ""}; ${s.limitRequest.limit ? `per-client limit ${s.limitRequest.limit.rps} requests/s, burst ${s.limitRequest.limit.burst}; ${s.limitRequest.client}'s bucket holds ${((s.limitRequest.tokensMilli ?? 0) / 1000).toFixed(3)} tokens; ${s.limitRequest.decision === "admitted" ? "it takes a token and is queued" : `429 with Retry-After ${s.limitRequest.retryAfterMs} ms`}` : "no rate limits; it is queued"}; ${s.limitRequest.ahead} requests waiting ahead of it (${s.limitRequest.aheadFlood} from ${s.limitRequest.floodClient}${s.limitRequest.client === s.limitRequest.floodClient ? "" : `, ${s.limitRequest.aheadOwn} from ${s.limitRequest.client}`}); workers ${s.limitRequest.busy}/${s.limitRequest.workers} busy`
          : "",
        s.limitBurst
          ? `a batch of ${s.limitBurst.size} requests at once from ${s.limitBurst.client}, limit ${s.limitBurst.rps}/s: ${s.limitBurst.cases.map((c) => `burst ${c.burst}: ${c.batchLimited} of the batch limited, ${c.otherLimited} other requests limited`).join("; ")}`
          : "",
        s.limitSizing
          ? `limits summing to shares of capacity (${s.limitSizing.capacity} requests/s, ${s.limitSizing.clients} clients) over ${s.limitSizing.runs} seeds: ${s.limitSizing.cases.map((c) => `${Math.round(c.share * 100)}% (${c.rps}/s each): a well-behaved client under 90% in ${c.flood} runs while one floods, admitted requests under 90% in ${c.allAtLimit} when every client uses its whole limit`).join("; ")}`
          : "",
        s.limitProof
          ? `rules checked over seeds ${s.limitProof.seeds[0]}–${s.limitProof.seeds[1]} × floods ${s.limitProof.factors.join("/")}× × ${s.limitProof.clients.join("/")} clients (${s.limitProof.totalRps} requests/s normal in all, one server finishing ${s.limitProof.capacity}/s, limits summing to ${Math.round(s.limitProof.share * 100)}% of it): ${s.limitProof.setups.map((x) => `${x.name}: rule 1 broken in ${x.rule1}, rule 2 in ${x.rule2} of ${s.limitProof!.runs}`).join("; ")}`
          : "",
        s.dependency
          ? `${s.dependency.event === "arrive" ? `${s.dependency.person}'s request ${s.dependency.request} arrives (${s.dependency.needsX ? "needs X" : "doesn't need X"}) with ${s.dependency.ahead} requests ahead of it` : s.dependency.event === "call" ? `${s.dependency.person}'s call to X ${s.dependency.reaches ? (s.dependency.trial ? "goes through as the breaker's trial" : "goes through to X") : "fails fast with the fallback (no recommendations)"}` : `the circuit breaker turns ${s.dependency.to}${s.dependency.request ? ` (${s.dependency.request})` : ""}`}; workers ${s.dependency.service.busy}/${s.dependency.service.workers} busy, ${s.dependency.service.onX} waiting on X, ${s.dependency.service.queue} queued; X ${s.dependency.service.hanging ? "hanging" : "healthy"}; call timeout ${s.dependency.timeoutMs === null ? "none" : `${s.dependency.timeoutMs} ms`}; ${s.dependency.breaker.on ? `breaker: ${s.dependency.breaker.failures} failures in a row of ${s.dependency.breaker.threshold}, ${s.dependency.breaker.openedAt === null ? "not open" : `opened at ${s.dependency.breaker.openedAt} ms`}, cooldown ${s.dependency.breaker.cooldownMs} ms${s.dependency.breaker.trial ? ", a trial call out" : ""}` : "no breaker"}`
          : "",
        s.dependencyLimit
          ? `the timeout's limit over ${s.dependencyLimit.runs} seeds with a ${s.dependencyLimit.hangMs} ms hang: ${s.dependencyLimit.cases.map((c) => `${c.label}: product pages fell short in ${c.broken}`).join("; ")}; ${s.dependencyLimit.fallback} of ${s.dependencyLimit.needsX} pages needing X went out without recommendations`
          : "",
        s.dependencyProof
          ? `rules checked over seeds ${s.dependencyProof.seeds[0]}–${s.dependencyProof.seeds[1]} × hangs ${s.dependencyProof.hangs.join("/")} ms × ${s.dependencyProof.shares.map((x) => `${Math.round(x * 100)}%`).join("/")} needing X: ${s.dependencyProof.setups.map((x) => `${x.name}: isolation rule broken in ${x.rule1}, recovery rule in ${x.rule2} of ${s.dependencyProof!.runs}`).join("; ")}`
          : "",
        s.retry
          ? `${s.retry.user}'s client (${s.retry.policy === "immediate" ? "retries at once" : s.retry.policy === "backoff" ? `exponential backoff from ${s.retry.backoffMs} ms` : `backoff with jitter from ${s.retry.backoffMs} ms`}${s.retry.budget ? ", retry budget" : ", no retry budget"}; gives up after ${s.retry.timeoutMs} ms): ${
              s.retry.event === "send"
                ? `sends ${s.retry.request}, ${s.retry.attempt ? `retry ${s.retry.attempt}` : "the original request"}, with ${s.retry.ahead} requests ahead of it in the queue, ${s.retry.workers} workers, about ${s.retry.serviceMs} ms per request now`
                : s.retry.event === "give-up"
                  ? `gives up on ${s.retry.request}, which stays in the queue`
                  : s.retry.event === "wait"
                    ? `waits ${s.retry.waitMs} ms (at most ${s.retry.maxMs} ms) before retry ${s.retry.retry}`
                    : s.retry.event === "refused"
                      ? `retry ${s.retry.retry} refused by the budget, so the user gets an error now`
                      : `${s.retry.request} ${s.retry.outcome === "answered" ? "answered in time" : s.retry.outcome === "shed" ? "dropped by the service unworked" : "finished after the caller gave up (wasted)"}`
            }`
          : "",
        s.retryCost
          ? `the budget's cost: ${s.retryCost.refused} of ${s.retryCost.users} users refused a retry; ${s.retryCost.wouldHave} of the ${s.retryCost.failed} who failed would have been answered without a budget; errors after ${s.retryCost.failAfterMs} ms on average (${s.retryCost.baseline.failAfterMs} ms retrying at once); ${s.retryCost.answered} answered (${s.retryCost.baseline.answered} retrying at once)`
          : "",
        s.retryProof
          ? `rules checked over seeds ${s.retryProof.seeds[0]}–${s.retryProof.seeds[1]} × slowdowns ${s.retryProof.slowdowns.join("/")} ms × ${s.retryProof.rps.join("/")} requests/s: ${s.retryProof.setups.map((x) => `${x.name}: recovery rule broken in ${x.rule1}, traffic rule in ${x.rule2} of ${s.retryProof!.runs}`).join("; ")}`
          : "",
        s.stampedeProof
          ? `rules checked over seeds ${s.stampedeProof.seeds[0]}–${s.stampedeProof.seeds[1]} × ${s.stampedeProof.rps.join("/")} pages/s × ${s.stampedeProof.keys.join("/")} keys: ${s.stampedeProof.setups.map((x) => `${x.name}: rule 1 broken in ${x.rule1}, rule 2 in ${x.rule2} of ${s.stampedeProof!.runs}`).join("; ")}`
          : "",
        s.cacheProof
          ? `every interleaving enumerated: ${s.cacheProof.cases.map((c) => `${c.invalidation}, ${c.readers} reader${c.readers > 1 ? "s" : ""}, ${c.warm ? "warm" : "cold"} cache: ${c.violating} of ${c.schedules} let a later read see the old price`).join("; ")}`
          : "",
        s.interleavingProof
          ? `every interleaving enumerated: ${s.interleavingProof.cases.map((c) => `${c.editors} editors: blind ${c.blind.lost} of ${c.blind.schedules} lose an edit, compare-and-set ${c.cas.lost} of ${c.cas.schedules}`).join("; ")}`
          : "",
        s.readProof
          ? `rule checked over seeds ${s.readProof.seeds[0]}–${s.readProof.seeds[1]} × mean lags ${s.readProof.lags.join(", ")} ms × ${s.readProof.spikes.map((on) => (on ? `a ${s.readProof!.spike.durationMs} ms spike to ${s.readProof!.spike.lagMs} ms` : "no spike")).join(" / ")} × reloads ${s.readProof.readAfter.join(", ")} ms after writing: broken in ${s.readProof.baseline} of ${s.readProof.runs} runs before the fix, ${s.readProof.fixed} after`
          : "",
        s.ruleProof
          ? `rule checked over seeds ${s.ruleProof.seeds[0]}–${s.ruleProof.seeds[1]} × slowdowns ${s.ruleProof.factors.join(", ")}× at ${s.ruleProof.rps} req/s with ${s.ruleProof.workers} workers per server: broken in ${s.ruleProof.baseline} of ${s.ruleProof.runs} runs before the fix, ${s.ruleProof.fixed} after`
          : "",
        s.proof
          ? `proof: ${s.proof.runs} runs (${s.proof.singles} single, ${s.proof.pairs} paired lost messages), ${s.proof.doubleCharges} double charges`
          : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.secondPile) {
    const p = step.secondPile;
    parts.push(
      `second stack (bottom→top): [${p.items.map((i) => i.label).join(", ")}]${p.popped?.length ? `; popped ${p.popped.map((i) => i.label).join(", ")}` : ""}${p.pushed ? `; pushed ${p.pushed}` : ""}`,
    );
  }
  if (step.pile) {
    const p = step.pile;
    parts.push(
      [
        `stack (bottom→top): [${p.items.map((i) => i.label).join(", ")}]${p.order ? ` (${p.order})` : ""}`,
        p.popped?.length ? `popped ${p.popped.map((i) => i.label).join(", ")}` : "",
        p.pushed ? `pushed ${p.pushed}` : "",
        p.links?.length ? `resolved ${p.links.map((l) => `${l.from}→${l.to} "${l.label}"`).join(", ")}` : "",
        p.text ? `${p.text.label}: "${p.text.value}"` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.table) {
    const t = step.table;
    const at = (c: readonly number[]) => `[${c.join(",")}]`;
    parts.push(
      [
        `table: ${t.cells.map((row) => row.map((v) => (v === null ? "_" : v)).join(" ")).join(" / ")}`,
        t.current ? `computing ${at(t.current)}` : "",
        t.reads?.length ? `reads ${t.reads.map((r) => `${r.label} ${at(r.at)}`).join(", ")}` : "",
        t.choice ? `wins: ${t.choice}` : "",
        t.answer ? `answer cell ${at(t.answer)}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.climb)
    parts.push(
      `climber on step ${step.climb.at}${step.climb.hops?.length ? `, hops ${step.climb.hops.map((h) => `${h.from}→${h.to}`).join(" ")}` : ""}`,
    );
  if (step.houses)
    parts.push(
      `street: ${step.houses.current !== undefined ? `deciding house ${step.houses.current}, ` : ""}take [${step.houses.taken.join(", ")}], skip [${step.houses.skipped.join(", ")}]`,
    );
  if (step.heaps)
    parts.push(
      step.heaps
        .map(
          (h, k) =>
            `heap ${k + 1} (${h.kind}${h.capacity !== undefined ? `, capacity ${h.capacity}` : ""}): [${h.items.map((i) => i.label).join(", ")}]${h.pushed ? `, pushed ${h.pushed.label}` : ""}${h.popped ? `, popped ${h.popped.label}` : ""}${h.swaps?.length ? `, ${h.swaps.length} swap${h.swaps.length === 1 ? "" : "s"}` : ""}`,
        )
        .join(" ; "),
    );
  if (step.cells) parts.push(`cells: ${JSON.stringify(step.cells)}`);
  if (step.bfs) {
    const b = step.bfs;
    const ids = (list: readonly number[] | undefined) => `[${(list ?? []).join(", ")}]`;
    parts.push(
      [
        b.current !== undefined ? `processing: #${b.current}` : "",
        `seen: ${ids(b.visited)}`,
        b.levels?.length ? `levels: ${b.levels.map((l) => `#${l.id}=${l.level}`).join(" ")}` : "",
        b.checks?.length
          ? `checks: ${b.checks.map((c) => `${c.to !== undefined ? `#${c.to}` : `off-grid ${JSON.stringify(c.dir)}`} ${c.result}`).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("; "),
    );
  }
  if (step.queue) {
    const q = step.queue;
    parts.push(
      `queue (front→back): ${q.items.map((i) => `${i.label}@${i.level}`).join(" ") || "empty"}${q.dequeued ? ` | took ${q.dequeued.label}` : ""}${q.enqueued?.length ? ` | added ${q.enqueued.length}` : ""}`,
    );
  }
  if (step.stack)
    parts.push(
      `stack (bottom→top): ${
        step.stack
          .map(
            (f) =>
              `${f.label}${f.waiting ? ` waits ${f.waiting}` : ""}${f.returns !== undefined ? ` returns ${f.returns}` : ""}`,
          )
          .join(" | ") || "empty"
      }`,
    );
  return `${parts.join(" | ")}\n   ${step.note}`;
}
