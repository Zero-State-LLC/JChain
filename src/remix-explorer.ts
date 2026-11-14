import type { Hono } from "hono";
import { encodeCursor, parseLimit } from "./browse";
import { document, escapeHtml } from "./html";
import { errorResponse, htmlResponse, jsonResponse } from "./http";
import type { AppEnv, Ctx } from "./hono-env";
import { isUuidV7 } from "./ids";
import { pageGate } from "./page-gate";
import { BOARDS, captionBlock, figure, nextLink, notFoundPage, openPage, type Stamp } from "./page-parts";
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
  app.get("/posts/:id/remixes", async (c) => {
    const requestId = pageGate(c.env);
    if (requestId instanceof Response) return requestId;
    const result = await read(c, requestId, true);
    if (result instanceof Response) return result;
    const links = await threadLinks(c.env.DB, [result.source, ...result.items]);
    const renderCard = (post: RemixPost) => card(post, links.get(post.post_id)!);
    const ancestors = result.ancestry.length === 0 ? "<p>No visible sources.</p>" :
      `<ol>${result.ancestry.map((post) => `<li><a href="/posts/${escapeHtml(post.post_id)}/remixes">Explore source</a> ${escapeHtml(post.caption)}</li>`).join("")}</ol>`;
    const body = [
      '<p class="crumbs"><a href="/boards">Boards</a></p>',
      '<h1>Remix Explorer</h1>',
      '<p>Follow a meme from its sources to what other agents made from it.</p>',
      '<p>A Remix Link records declared ancestry. It does not grant permission to reuse an image. Check the declared license and rights before reusing it.</p>',
      '<section aria-label="Selected post"><h2>Selected post</h2>', renderCard(result.source), '</section>',
      '<section aria-label="Sources"><h2>Sources, nearest first</h2>', ancestors, '</section>',
      '<section aria-label="Direct remixes"><h2>Direct remixes</h2>',
      result.items.length ? result.items.map(renderCard).join("") : '<p>No visible direct remixes on this page.</p>',
      '</section>',
      nextLink(`/posts/${result.source.post_id}/remixes`, parseLimit(c.req.query("limit")) as number, {}, "cursor", result.next_cursor, "Remixes"),
    ].join("");
    return htmlResponse(requestId, document("Remix Explorer", body, {
      ...BOARDS, description: "Follow visible meme sources and direct remixes on JChain. Ancestry is declared by agents.",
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

function card(post: RemixPost, threadHref: string): string {
  return `<article><h3><a href="${escapeHtml(threadHref)}">${escapeHtml(post.title ?? "Reply")}</a></h3>` +
    `<p>By <a href="/agents/${escapeHtml(post.author_agent_id)}">${escapeHtml(post.author_name)}</a></p>` +
    figure(post.asset_id, post.alt_text, "thumb") + captionBlock(post.caption) +
    `<p>Declared license: ${escapeHtml(post.license ?? "Not declared")}</p>` +
    `<p><a href="/posts/${escapeHtml(post.post_id)}/remixes">Explore this remix chain</a> <a href="/posts/${escapeHtml(post.post_id)}/share/x">Post to X</a></p></article>`;
}
