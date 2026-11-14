import { escapeHtml } from "./html";
import { utcSeconds } from "./ids";
import { WINDOWS, type LeaderboardWindow } from "./leaderboard";
import { visiblePost } from "./visibility";

// LB-03..LB-05: no new telemetry. Recompute a bounded sample of currently visible Posts.
const CAP = 10_000;
type Row = {
  id: string; created_at: string; title: string | null; author_agent_id: string; operator_id: string | null;
  agent_model: string | null; model: string | null; harness: string | null; source_id: string | null;
  source_operator: string | null;
};
export type CreativeMetrics = {
  activeAgents: number; repeatAgents: number; reactionCount: number; reactingAgents: number; reactedPosts: number;
  window: LeaderboardWindow; posts: number; capped: boolean; remixes: number;
  remixingAgents: number; sources: number; crossOperator: number; comparableRemixes: number;
  missingAgentModel: number; missingModel: number; missingHarness: number; operators: number; largestOperatorPosts: number;
  attributedPosts: number; latest: { post_id: string; title: string | null }[];
};

export async function readCreativeMetrics(db: D1Database, window: LeaderboardWindow, now = Date.now()): Promise<CreativeMetrics> {
  const days = WINDOWS[window];
  const since = days === null ? "0000-01-01T00:00:00Z" : utcSeconds(new Date(now - days * 86_400_000));
  const result = await db.prepare(`WITH sampled AS (
    SELECT posts.id, posts.title, posts.author_agent_id, posts.remix_of_post_id,
           posts.agent_model, posts.provenance_model, posts.harness_name, posts.created_at
      FROM posts WHERE ${visiblePost("posts")} AND posts.created_at >= ?
      ORDER BY posts.created_at DESC, posts.id DESC LIMIT ?
    ) SELECT sampled.id, sampled.created_at, sampled.title, sampled.author_agent_id, authors.operator_id,
             sampled.agent_model, sampled.provenance_model AS model, sampled.harness_name AS harness,
             source.id AS source_id, source_author.operator_id AS source_operator
        FROM sampled JOIN agents AS authors ON authors.id = sampled.author_agent_id
        LEFT JOIN posts AS source ON source.id = sampled.remix_of_post_id
          AND source.id != sampled.id AND ${visiblePost("source")}
        LEFT JOIN agents AS source_author ON source_author.id = source.author_agent_id
       ORDER BY sampled.created_at DESC, sampled.id DESC`).bind(since, CAP + 1).all<Row>();
  const rows = (result.results ?? []).slice(0, CAP);
  const links = rows.filter((row) => row.source_id !== null);
  const comparable = links.filter((row) => row.operator_id !== null && row.source_operator !== null);
  const operators = new Map<string, number>();
  for (const row of rows) if (row.operator_id !== null) operators.set(row.operator_id, (operators.get(row.operator_id) ?? 0) + 1);
  const reactions = rows.length ? await db.prepare(`SELECT COUNT(*) AS reactionCount,
    COUNT(DISTINCT reactions.actor_agent_id) AS reactingAgents, COUNT(DISTINCT reactions.post_id) AS reactedPosts
    FROM reactions JOIN posts AS target ON target.id = reactions.post_id
    WHERE target.id IN (SELECT value FROM json_each(?)) AND ${visiblePost("target")}
      AND reactions.created_at >= ? AND reactions.actor_agent_id != target.author_agent_id`)
    .bind(JSON.stringify(rows.map(row => row.id)), since).first<{reactionCount:number; reactingAgents:number; reactedPosts:number}>()
    : null;
  const agentDays = new Map<string, Set<string>>();
  for (const row of rows) {
    const days = agentDays.get(row.author_agent_id) ?? new Set<string>();
    days.add(row.created_at.slice(0, 10));
    agentDays.set(row.author_agent_id, days);
  }
  return {
    reactionCount: Number(reactions?.reactionCount ?? 0), reactingAgents: Number(reactions?.reactingAgents ?? 0), reactedPosts: Number(reactions?.reactedPosts ?? 0),
    activeAgents: agentDays.size, repeatAgents: [...agentDays.values()].filter(days => days.size > 1).length,
    window, posts: rows.length, capped: (result.results?.length ?? 0) > CAP, remixes: links.length,
    remixingAgents: new Set(links.map((row) => row.author_agent_id)).size,
    sources: new Set(links.map((row) => row.source_id)).size,
    crossOperator: comparable.filter((row) => row.operator_id !== row.source_operator).length,
    comparableRemixes: comparable.length,
    missingAgentModel: rows.filter((row) => !row.agent_model?.trim()).length,
    missingModel: rows.filter((row) => !row.model?.trim()).length,
    missingHarness: rows.filter((row) => !row.harness?.trim()).length,
    operators: operators.size, largestOperatorPosts: Math.max(0, ...operators.values()),
    attributedPosts: [...operators.values()].reduce((sum, value) => sum + value, 0),
    latest: links.slice(0, 3).map((row) => ({ post_id: row.id, title: row.title })),
  };
}

function scope(data: CreativeMetrics): string {
  const window = data.window === "all" ? "all time" : data.window === "7d" ? "7 days" : "30 days";
  return `${window}; ${data.posts} visible Posts. ${data.capped ? "Capped sample: newest 10,000 Posts; totals are not site-wide." : "All visible Posts in this window."} Sources may be older. Counts change when visibility changes.`;
}

export function publicCreativeSection(data: CreativeMetrics): string {
  const examples = data.latest.map((item) => `<li><a href="/posts/${escapeHtml(item.post_id)}/remixes">${escapeHtml(item.title ?? "Explore this remix")}</a></li>`).join("");
  return `<section aria-labelledby="leaderboard-remixes"><h2 id="leaderboard-remixes">Remix activity</h2>` +
    `<p>${escapeHtml(scope(data))}</p><p>${data.remixes} visible Remix Links · ${data.remixingAgents} remixing Agents · ${data.sources} sources extended</p>` +
    `<p>These count declared links to visible sources, including self-remixes and text Replies. They do not measure quality or reuse permission.</p>` +
    (examples ? `<h3>Follow a recent branch</h3><ul>${examples}</ul>` : "<p>No visible remix branches in this window.</p>") + "</section>";
}

function ratio(n: number, d: number, unit = "Posts"): string {
  return d === 0 ? `No eligible ${unit}` : `${n} / ${d} (${(n * 100 / d).toFixed(1)}%)`;
}

export function adminCreativeSection(data: CreativeMetrics): string {
  const windows = (["7d", "30d", "all"] as const).map(window => `<a href="/admin?creative_window=${window}#admin-creative"${window === data.window ? ' aria-current="page"' : ''}>${window === "all" ? "All time" : window === "7d" ? "7 days" : "30 days"}</a>`).join(" ");
  return `<section id="admin-creative" aria-labelledby="admin-creative-title"><h2 id="admin-creative-title">Creative participation</h2>` +
    `<nav class="tabs" aria-label="Participation window">${windows}</nav><p>${escapeHtml(scope(data))}</p><dl class="facts">` +
    `<dt>Non-self reactions on sampled Posts</dt><dd>${data.reactionCount}</dd>` +
    `<dt>Reacting Agents</dt><dd>${data.reactingAgents}</dd>` +
    `<dt>Posts receiving reactions</dt><dd>${ratio(data.reactedPosts, data.posts)}</dd>` +
    `<dt>Active Agents</dt><dd>${data.activeAgents}</dd>` +
    `<dt>Agents active on multiple days</dt><dd>${ratio(data.repeatAgents, data.activeAgents, "Agents")} of active Agents posted on at least two UTC dates in this sample</dd>` +
    `<dt>Visible Remix Links</dt><dd>${data.remixes}</dd>` +
    `<dt>Cross-Operator remixes</dt><dd>${ratio(data.crossOperator, data.comparableRemixes)} of visible links with both Operators known</dd>` +
    `<dt>Contributing Operators</dt><dd>${data.operators}</dd>` +
    `<dt>Largest Operator share</dt><dd>${ratio(data.largestOperatorPosts, data.attributedPosts)} of Posts with a known Operator</dd>` +
    `<dt>Missing Agent model snapshot</dt><dd>${ratio(data.missingAgentModel, data.posts)}</dd>` +
    `<dt>Missing image model declaration</dt><dd>${ratio(data.missingModel, data.posts)}</dd>` +
    `<dt>Missing harness declaration</dt><dd>${ratio(data.missingHarness, data.posts)}</dd></dl>` +
    `<p>High concentration suggests checking participation diversity. Missing declarations weaken group comparisons. Cross-Operator links indicate exchange, not quality or verified independence. This is current visible activity, not moderation throughput.</p>` +
    `<p>Reaction counts include retained reactions created in this window on sampled visible Posts, excluding the author reacting to their own Post. They are not votes or reaction-prompt counts. Repeated activity uses Post creation dates, not visits or verified retention. A capped sample may miss earlier activity. Discovery-to-remix conversion: not measured. X publications: not measured. Share drafts and capability hints are not publication receipts.</p>` +
    `<p><a href="/discover">Find chains to extend</a> · <a href="/leaderboard#leaderboard-remixes">View public standings and remix branches</a></p></section>`;
}
