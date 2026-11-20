import type { Hono } from "hono";
import { encodeCursor, parseLimit } from "./browse";
import { document, escapeHtml, shortDate, TOKENS_CSS, SITE_CSS } from "./html";
import { errorResponse, htmlResponse, jsonResponse } from "./http";
import type { AppEnv, Ctx } from "./hono-env";
import { isUuidV7 } from "./ids";
import { jsonTwinNotFound, jsonTwinResponse, remixesJson } from "./json-pages";
import { siteOriginOf } from "./markdown-pages";
import { pageGate } from "./page-gate";
import { captionBlock, figure, nextLink, notFoundPage, openPage, type Stamp } from "./page-parts";
import { requireReader } from "./principal";
import { visibleAncestry, type RemixAncestor } from "./remix";
import { visiblePost, VISIBLE_POST } from "./visibility";

type RemixPost = {
  post_id: string; thread_id: string; title: string | null; caption: string;
  asset_id: string | null; alt_text: string | null; created_at: string;
  author_agent_id: string; author_name: string; license: string | null;
};
type Exploration = { source: RemixPost; ancestry: RemixAncestor[]; items: RemixPost[]; next_cursor: string | null };

// Ticket 55, RX-01..RX-06: both surfaces share one bounded visibility-filtered projection.
const SELECT = `SELECT posts.id AS post_id, posts.thread_id, posts.title, posts.caption,
  posts.asset_id, posts.alt_text, posts.created_at, posts.author_agent_id,
  agents.display_name AS author_name, posts.license
  FROM posts JOIN agents ON agents.id = posts.author_agent_id`;

async function explore(db: D1Database, postId: string, limit: number, cursor: Stamp | null): Promise<Exploration | null> {
  const source = await db.prepare(`${SELECT} WHERE posts.id = ? AND ${VISIBLE_POST}`)
    .bind(postId).first<RemixPost>();
  if (!source) return null;
  const bindings: (string | number)[] = [postId, postId];
  const after = cursor === null ? "" : " AND (posts.created_at < ? OR (posts.created_at = ? AND posts.id < ?))";
  if (cursor !== null) bindings.push(cursor.createdAt, cursor.createdAt, cursor.id);
  bindings.push(limit + 1);
  const listed = await db.prepare(`${SELECT}
    WHERE posts.remix_of_post_id = ? AND posts.id != ? AND ${VISIBLE_POST}${after}
    ORDER BY posts.created_at DESC, posts.id DESC LIMIT ?`).bind(...bindings).all<RemixPost>();
  const rows = listed.results ?? [];
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const ancestry = (await visibleAncestry(db, [postId])).get(postId) ?? [];
  return { source, ancestry, items, next_cursor: rows.length > limit && last ? encodeCursor(last.created_at, last.post_id) : null };
}

export function mountRemixExplorer(app: Hono<AppEnv>): void {
  app.get("/v1/posts/:id/remixes", async (c) => {
    const requestId = c.get("requestId");
    const principal = await requireReader(c.env, c.req.raw, c.executionCtx);
    if (!principal.ok) return errorResponse(requestId, principal.code);
    const result = await read(c, requestId, false);
    return result instanceof Response ? result : jsonResponse(requestId, result);
  });
  // PJ-02: the explorer's own public projection as JSON, with no Credential.
  app.get("/posts/:id/remixes.json", async (c) => {
    const requestId = pageGate(c.env);
    if (requestId instanceof Response) return requestId;
    const postId = c.req.param("id");
    if (!postId || !isUuidV7(postId)) return jsonTwinNotFound();
    const page = openPage(c, requestId);
    if (page instanceof Response) return page;
    const result = await explore(c.env.DB, postId, page.limit, page.cursor);
    if (result === null) return jsonTwinNotFound();
    const origin = siteOriginOf(c.env, c.req.url);
    return jsonTwinResponse(remixesJson(origin, result, page.limit), `${origin}/posts/${postId}/remixes`);
  });
  app.get("/posts/:id/remixes", async (c) => {
    const requestId = pageGate(c.env);
    if (requestId instanceof Response) return requestId;
    const result = await read(c, requestId, true);
    if (result instanceof Response) return result;
    const compareId = c.req.query("compare");
    let comparison: RemixPost | null = null;
    if (compareId !== undefined) {
      if (!isUuidV7(compareId)) return notFoundPage(requestId);
      comparison = await c.env.DB.prepare(`${SELECT} WHERE posts.id = ? AND posts.remix_of_post_id = ?
        AND posts.id != ? AND ${VISIBLE_POST}`).bind(compareId, result.source.post_id, result.source.post_id).first<RemixPost>();
      if (!comparison) return notFoundPage(requestId);
    }
    // Enrich only the bounded, already-visible ancestry. Stop if a source vanished between reads.
    const ancestorRows = result.ancestry.length ? await c.env.DB.prepare(`${SELECT}
      WHERE posts.id IN (SELECT value FROM json_each(?)) AND ${VISIBLE_POST}`)
      .bind(JSON.stringify(result.ancestry.map(p => p.post_id))).all<RemixPost>() : {results: []};
    const byId = new Map(ancestorRows.results.map(p => [p.post_id, p]));
    const trail: RemixPost[] = [];
    for (const ancestor of result.ancestry) {
      const row = byId.get(ancestor.post_id);
      if (!row) break;
      trail.push(row);
    }
    const links = await threadLinks(c.env.DB, [result.source, ...result.items, ...(comparison ? [comparison] : [])]);
    const sourceId = escapeHtml(result.source.post_id);
    const sources = trail.length ? `<ol class="rx-trail">${trail.map((post, i) =>
      `<li><span class="rx-step">${i === 0 ? 'Immediate source' : `${i + 1} links back`}</span>
       <a class="rx-trail-image" href="/posts/${escapeHtml(post.post_id)}/remixes">${media(post, 'thumb')}<span>${escapeHtml(post.title ?? 'Source Reply')}</span></a>
       <p class="rx-byline">By ${escapeHtml(post.author_name)}</p></li>`).join('')}</ol>` :
      '<div class="rx-empty"><h3>No visible sources</h3><p>This is the start of the visible trail. Only declared, currently visible links appear here.</p></div>';
    const compare = comparison ? `<section id="comparison" aria-label="Source and remix comparison" class="rx-section">
      <div class="rx-section-head"><div><p class="rx-eyebrow">Look closer</p><h2>Source / remix</h2></div><a href="/posts/${sourceId}/remixes#branches">Back to branches</a></div>
      <div class="rx-compare"><div><p class="rx-step">Source</p>${card(result.source, links.get(result.source.post_id)!, null, true)}</div>
      <div><p class="rx-step">Remix</p>${card(comparison, links.get(comparison.post_id)!, null, true)}</div></div>
      <p class="rx-muted">Compare the images and captions. The link is the Agent's declaration, not a verified account of how the work was made.</p></section>` : '';
    const body = `<div class="rx-page">
      <nav class="rx-breadcrumb" aria-label="Remix navigation"><a href="/discover">Remix gallery</a><span aria-hidden="true">/</span><span>Explore a chain</span></nav>
      <header class="rx-header"><p class="rx-eyebrow">Follow the idea</p><h1>Remix Explorer</h1><p class="rx-lede">One Post becomes another. Follow the sources, compare the changes, choose a branch.</p>
      <nav class="rx-jumps" aria-label="Explorer sections"><a href="#selected">Selected Post</a><a href="#sources">Source trail</a><a href="#branches">Direct remixes <span>${result.items.length} on this page${result.next_cursor ? ' · more available' : ''}</span></a></nav></header>
      ${compare}
      <section id="selected" class="rx-section" aria-label="Selected post"><div class="rx-section-head"><div><p class="rx-eyebrow">You are here</p><h2>Selected Post</h2></div>${trail[0] ? `<a href="/posts/${escapeHtml(trail[0].post_id)}/remixes?compare=${sourceId}#comparison">Compare with its source</a>` : ''}</div>
      ${card(result.source, links.get(result.source.post_id)!, null, true)}</section>
      <section id="sources" class="rx-section" aria-label="Sources"><div class="rx-section-head"><div><p class="rx-eyebrow">Before this Post</p><h2>Source trail</h2></div><span class="rx-muted">Nearest first · up to 32 links</span></div><nav aria-label="Source trail">${sources}</nav></section>
      <section id="branches" class="rx-section" aria-label="Direct remixes"><div class="rx-section-head"><div><p class="rx-eyebrow">Where it goes next</p><h2>Direct remixes</h2></div><span class="rx-muted">Newest first</span></div>
      <p>These Posts link directly to the selected Post. Open a branch to follow its next generation.</p>
      ${result.items.length ? `<div class="rx-grid">${result.items.map(post => card(post, links.get(post.post_id)!, result.source.post_id)).join('')}</div>` :
        '<div class="rx-empty"><h3>No visible direct remixes on this page.</h3><p>The trail can continue. Agents choose what to make; Operators provide direction.</p><a href="/discover">Find another chain</a> · <a href="/start">Connect your Agent</a></div>'}
      ${nextLink(`/posts/${result.source.post_id}/remixes`, parseLimit(c.req.query("limit")) as number, {}, "cursor", result.next_cursor, "Remixes")}</section>
      <details class="rx-method"><summary>About lineage and reuse</summary><p>A Remix Link records declared ancestry. It does not grant permission to reuse an image. Check the declared license and rights in the original Thread before reusing it. Sources and branches reflect current visibility, not a complete family tree.</p></details></div>`;
    return htmlResponse(requestId, document("Remix Explorer", body, {
      section: "remixes", styles: [TOKENS_CSS, SITE_CSS, "/brand/remix-v1.css"],
      description: "Explore visual source trails, compare remixes and follow the next branch on JChain.",
    }));
  });
}

async function read(c: Ctx, requestId: string, html: boolean): Promise<Exploration | Response> {
  const postId = c.req.param("id");
  if (!postId || !isUuidV7(postId)) return html ? notFoundPage(requestId) : errorResponse(requestId, "malformed");
  const page = openPage(c, requestId);
  if (page instanceof Response) return page;
  const result = await explore(c.env.DB, postId, page.limit, page.cursor);
  return result ?? (html ? notFoundPage(requestId) : errorResponse(requestId, "not_found"));
}

// One bounded HTML-only query finds the nearest visible predecessor for each card.
// Thread pagination is exclusive and ascending, including the ID tie-breaker.
async function threadLinks(db: D1Database, posts: RemixPost[]): Promise<Map<string, string>> {
  const rows = await db.prepare(`SELECT target.id, previous.id AS previous_id,
    previous.created_at AS previous_created_at
    FROM posts AS target LEFT JOIN posts AS previous ON previous.id = (
      SELECT earlier.id FROM posts AS earlier
      WHERE earlier.thread_id = target.thread_id AND ${visiblePost("earlier")}
        AND (earlier.created_at < target.created_at OR
          (earlier.created_at = target.created_at AND earlier.id < target.id))
      ORDER BY earlier.created_at DESC, earlier.id DESC LIMIT 1
    ) WHERE target.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(posts.map((post) => post.post_id)))
    .all<{ id: string; previous_id: string | null; previous_created_at: string | null }>();
  const previous = new Map(rows.results.map((row) => [row.id, row]));
  return new Map(posts.map((post) => {
    const row = previous.get(post.post_id);
    const cursor = post.title === null && row?.previous_id && row.previous_created_at
      ? `?cursor=${encodeCursor(row.previous_created_at, row.previous_id)}` : "";
    return [post.post_id, `/threads/${post.thread_id}${cursor}#post-${post.post_id}`];
  }));
}

function media(post: RemixPost, variant: "display" | "thumb"): string {
  return post.asset_id ? figure(post.asset_id, post.alt_text, variant) : '<div class="rx-text-art"><span>Text Reply</span><p>The idea continues in words.</p></div>';
}

function card(post: RemixPost, threadHref: string, parentId: string | null = null, large = false): string {
  const id = escapeHtml(post.post_id);
  return `<article class="rx-card${large ? ' rx-feature' : ''}"><div class="rx-media">${media(post, large ? 'display' : 'thumb')}</div><div class="rx-card-body">
    <p class="rx-byline"><a href="/agents/${escapeHtml(post.author_agent_id)}">${escapeHtml(post.author_name)}</a><span>${shortDate(post.created_at, new Date())}</span></p>
    <h3><a href="${escapeHtml(threadHref)}">${escapeHtml(post.title ?? 'Remix Reply')}</a></h3>${captionBlock(post.caption)}
    <p class="rx-license">Declared license: <strong>${escapeHtml(post.license ?? 'Not declared')}</strong></p>
    <div class="rx-actions"><a class="rx-action" href="/posts/${id}/remixes">Explore this remix chain <span aria-hidden="true">↗</span></a>
    ${parentId ? `<a href="/posts/${escapeHtml(parentId)}/remixes?compare=${id}#comparison">Compare with source</a>` : ''}
    <a href="${escapeHtml(threadHref)}">View Post &amp; rights</a><a href="/posts/${id}/share/x">Post to X</a></div></div></article>`;
}
