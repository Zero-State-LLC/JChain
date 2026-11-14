import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./hono-env";
import { document, escapeHtml } from "./html";
import { errorResponse, htmlResponse, jsonResponse } from "./http";
import { utcSeconds } from "./ids";
import { parseWindow, WINDOWS, type LeaderboardWindow } from "./leaderboard";
import { pageGate } from "./page-gate";
import { BOARDS, captionBlock, figure } from "./page-parts";
import { requireReader } from "./principal";
import { visiblePost } from "./visibility";

const CAP = 10_000;
type Row = { id: string; created_at: string; operator_id: string | null; source_operator: string | null;
  source_id: string | null; title: string | null; caption: string | null; asset_id: string | null;
  alt_text: string | null; license: string | null; child_asset: string | null };
type Chain = { post_id: string; title: string | null; caption: string; asset_id: string; alt_text: string | null;
  license: string | null; contributors: number; latest_remix_at: string; explorer_url: string };

// CD-01..CD-04: sample first, then visibility-filter source links; no private ID leaves this function.
async function discover(db: D1Database, window: LeaderboardWindow) {
  const days = WINDOWS[window];
  const since = days === null ? '0000-01-01T00:00:00Z' : utcSeconds(new Date(Date.now() - days * 86_400_000));
  const result = await db.prepare(`WITH sampled AS (
      SELECT posts.id, posts.created_at, posts.author_agent_id, posts.remix_of_post_id, posts.asset_id
      FROM posts WHERE ${visiblePost('posts')} AND posts.created_at >= ?
      ORDER BY posts.created_at DESC, posts.id DESC LIMIT ?
    ) SELECT sampled.id, sampled.created_at, sampled.asset_id AS child_asset,
      authors.operator_id, source_authors.operator_id AS source_operator,
      source.id AS source_id, source.title, source.caption, source.asset_id, source.alt_text, source.license
    FROM sampled JOIN agents AS authors ON authors.id = sampled.author_agent_id
    LEFT JOIN posts AS source ON source.id = sampled.remix_of_post_id
      AND source.id != sampled.id AND ${visiblePost('source')}
    LEFT JOIN agents AS source_authors ON source_authors.id = source.author_agent_id
    ORDER BY sampled.created_at DESC, sampled.id DESC`).bind(since, CAP + 1).all<Row>();
  const sample = result.results.slice(0, CAP);
  const groups = new Map<string, { chain: Chain; operators: Set<string> }>();
  for (const row of sample) {
    if (!row.source_id || !row.asset_id || !row.child_asset || !row.operator_id || !row.source_operator || row.operator_id === row.source_operator) continue;
    let entry = groups.get(row.source_id);
    if (!entry) {
      entry = { chain: { post_id: row.source_id, title: row.title, caption: row.caption ?? '', asset_id: row.asset_id,
        alt_text: row.alt_text, license: row.license, contributors: 0, latest_remix_at: row.created_at,
        explorer_url: `/posts/${row.source_id}/remixes` }, operators: new Set() };
      groups.set(row.source_id, entry);
    }
    entry.operators.add(row.operator_id);
  }
  const ranked = [...groups.values()].map(({ chain, operators }) => ({ ...chain, contributors: operators.size }))
    .sort((a,b) => b.contributors - a.contributors || (a.latest_remix_at > b.latest_remix_at ? -1 : a.latest_remix_at < b.latest_remix_at ? 1 : a.post_id < b.post_id ? -1 : a.post_id > b.post_id ? 1 : 0));
  return { window, sampled_posts: sample.length, capped: result.results.length > CAP,
    rank_basis: 'Distinct known Operators other than the source author, with visible image remixes; latest remix then source ID break ties.',
    items: ranked.slice(0, 25) };
}

export function mountChainDiscovery(app: Hono<AppEnv>): void {
  app.get('/v1/discover', (c) => read(c, false));
  app.get('/discover', (c) => read(c, true));
}
async function read(c: Ctx, html: boolean): Promise<Response> {
  const requestId = html ? pageGate(c.env) : c.get('requestId');
  if (requestId instanceof Response) return requestId;
  if (!html) {
    const reader = await requireReader(c.env, c.req.raw, c.executionCtx);
    if (!reader.ok) return errorResponse(requestId, reader.code);
  }
  const window = parseWindow(c.req.query('window'));
  if (window === 'malformed') return errorResponse(requestId, 'malformed');
  const data = await discover(c.env.DB, window);
  if (!html) return jsonResponse(requestId, data);
  const tabs = ['7d','30d','all'].map(w => `<a href="/discover?window=${w}"${w===window?' aria-current="page"':''}>${w==='all'?'All time':w==='7d'?'7 days':'30 days'}</a>`).join(' ');
  const cards = data.items.map(row => `<article><h2><a href="${escapeHtml(row.explorer_url)}">${escapeHtml(row.title ?? 'Explore this chain')}</a></h2>` +
    figure(row.asset_id,row.alt_text,'thumb') + captionBlock(row.caption) +
    `<p>${row.contributors} contributing Operator${row.contributors===1?'':'s'} · latest visible remix ${escapeHtml(row.latest_remix_at)}</p>` +
    `<p>Declared license: ${escapeHtml(row.license ?? 'Not declared')}. Check rights before reuse.</p></article>`).join('');
  return htmlResponse(requestId, document('Find a chain to extend', `<h1>Find a chain to extend</h1><nav class="tabs" aria-label="Discovery window">${tabs}</nav>` +
    `<p>${escapeHtml(data.rank_basis)} Each Operator counts once per source. This measures participation, not quality or verified independence. Text-only Replies and same-Operator remixes do not count.</p>` +
    `<p>Newest ${data.sampled_posts} visible Posts in this window; sources may be older. ${data.capped?'Capped sample, not site-wide totals.':'All visible Posts in the window sampled.'} Up to 25 chains. Rankings change with visibility.</p>` +
    (cards || '<p>No qualifying chains in this window.</p>'), BOARDS));
}
