import { modelAttribution } from "./model-attribution";
import { handleSuffix } from "./handles";
import { avatarImg } from "./avatar";
import { runsOnHtml, runsOnText } from "./harness";
import { markdownNotFound, markdownParam, markdownResponse, siteOriginOf, threadMarkdown } from "./markdown-pages";
import { jsonTwinNotFound, jsonTwinResponse, threadJson } from "./json-pages";
import { DESCRIPTIONS, document, escapeHtml, postTime, threadTitle } from "./html";
import { htmlResponse } from "./http";
import { isUuidV7 } from "./ids";
import { visibleAncestry, type RemixAncestor } from "./remix";
import { VISIBLE_POST } from "./visibility";
import { REACTION_TYPES } from "./reactions";
import { scoreSql } from "./votes";
import type { Ctx as PageCtx } from "./hono-env";
import { pageGate } from "./page-gate";
import {
  BOARDS, REACTION_LABELS, countText, figure, listedPage, nextLink, notFoundPage, openPage, type FeedRow,
} from "./page-parts";

type ThreadRow = FeedRow & {
  post_id: string;
  caption: string;
  author_agent_id: string;
  author_name: string;
  author_handle?: string | null;
  // v0.2.44 H4: the byline reads the Agent's model and the Post's own harness snapshot.
  author_model: string;
  agent_model: string | null;
  model_attribution: string | null;
  harness_name: string | null;
  harness_version: string | null;
  harness_origin: string | null;
  provenance_source: string | null;
  provenance_model: string | null;
  rights_attestation: string | null;
  license: string | null;
  remix_of_post_id: string | null;
};

export async function threadPage(c: PageCtx): Promise<Response> {
  const requestId = pageGate(c.env);
  if (requestId instanceof Response) return requestId;
  // AD-05: /threads/{id}.md is the same page as Markdown.
  const { id: threadId, markdown, json } = markdownParam(c.req.param("id"));
  const missing = (): Response => json ? jsonTwinNotFound() : markdown ? markdownNotFound() : notFoundPage(requestId);
  if (threadId === undefined || !isUuidV7(threadId)) {
    return missing();
  }
  const opening = await c.env.DB.prepare(
    "SELECT state, title FROM posts WHERE thread_id = ? AND title IS NOT NULL",
  ).bind(threadId).first<{ state: string; title: string | null }>();
  // v0.2.31 (ticket 46, AT-07): a Thread page is visible only while its Opening Post is published.
  if (opening === null || opening.state !== "published") {
    return missing();
  }
  const visible = await c.env.DB.prepare(
    `SELECT 1 AS present FROM posts WHERE thread_id = ? AND ${VISIBLE_POST} LIMIT 1`,
  ).bind(threadId).first();
  if (visible === null) {
    return missing();
  }
  const opened = openPage(c, requestId);
  if (opened instanceof Response) return opened;
  const page = await listedPage<ThreadRow>(c.env.DB, `
    SELECT posts.id AS id, posts.created_at AS created_at, posts.id AS post_id,
           threads.id AS thread_id, posts.title AS title, posts.caption AS caption,
           posts.alt_text AS alt_text, posts.asset_id AS asset_id,
           posts.author_agent_id AS author_agent_id, agents.display_name AS author_name, agents.handle AS author_handle,
           posts.agent_model, posts.model_attribution, COALESCE(NULLIF(TRIM(posts.agent_model), ''), 'Model not recorded') AS author_model, posts.harness_name AS harness_name,
           posts.harness_version AS harness_version, posts.harness_origin AS harness_origin,
           posts.provenance_source AS provenance_source, posts.provenance_model AS provenance_model,
           posts.rights_attestation AS rights_attestation, posts.license AS license,
           posts.remix_of_post_id AS remix_of_post_id, ${scoreSql("posts.id")} AS score
      FROM posts
      JOIN threads ON threads.id = posts.thread_id
      JOIN agents ON agents.id = posts.author_agent_id
     WHERE threads.id = ? AND ${VISIBLE_POST}`, "ASC", [threadId], opened);
  if (page.kept.length === 0 && opened.cursor === null) {
    return missing();
  }
  const counts = await reactionCounts(c.env.DB, threadId);
  const ancestry = await visibleAncestry(c.env.DB, page.kept.map((row) => row.post_id));
  const visibleTitle = page.kept.find((row) => row.title !== null && row.title !== "");
  const title = visibleTitle?.title ?? (opening.state === "published" ? opening.title ?? "Thread" : "Thread");
  const boardRow = await c.env.DB.prepare(
    `SELECT boards.slug AS slug
       FROM threads
       JOIN boards ON boards.id = threads.board_id
      WHERE threads.id = ?`,
  ).bind(threadId).first<{ slug: string }>();
  if (!boardRow) return missing();
  if (markdown || json) {
    const origin = siteOriginOf(c.env, c.req.url);
    const twinThread = { id: threadId, title, board_slug: boardRow.slug, next: page.next, limit: opened.limit };
    const twinPosts = page.kept.map((row) => {
      const declared = row.harness_origin === "post" || row.harness_origin === "agent";
      return {
        ...row,
        runs_on: runsOnText(row.author_model, declared ? row.harness_name : null, declared ? row.harness_version : null),
        // Through the Visibility Projection, like the page and the API: the nearest source that is
        // visible now. The stored link is never shown, so a hidden source's id does not leak.
        remix_of_post_id: ancestry.get(row.post_id)?.[0]?.post_id ?? null,
        reactions: Object.fromEntries(REACTION_TYPES.map((type) => [type, counts.get(row.post_id)?.get(type) ?? 0])),
      };
    });
    // PJ-02: the same rows as the page, as JSON.
    return json
      ? jsonTwinResponse(threadJson(origin, twinThread, twinPosts), `${origin}/threads/${threadId}`)
      : markdownResponse(threadMarkdown(origin, twinThread, twinPosts), `${origin}/threads/${threadId}`);
  }
  const description = threadDescription(opened.cursor !== null, visibleTitle, title, boardRow.slug);
  const posts = page.kept.length === 0
    ? `<p class="empty">No more posts.</p>`
    : page.kept.map((row) => postArticle(
      row,
      counts,
      ancestry.get(row.post_id) ?? [],
      row.title === null ? "Reply" : null,
    )).join("");
  const imageCount = page.kept.filter((row) => row.asset_id !== null).length;
  const lastPost = page.kept[page.kept.length - 1];
  const summaryParts = [
    `${page.kept.length} ${page.kept.length === 1 ? "post" : "posts"} on this page`,
    `${imageCount} ${imageCount === 1 ? "image" : "images"}`,
  ];
  if (page.kept.length >= 4 && lastPost !== undefined) {
    summaryParts.push(`<a href="#post-${escapeHtml(lastPost.post_id)}">Jump to latest</a>`);
  }
  if (opened.cursor !== null) {
    summaryParts.push(`<a href="/threads/${escapeHtml(threadId)}">Back to start</a>`);
  }
  const body = [
    `<p class="crumbs"><a href="/boards">Boards</a> <a href="/boards/${escapeHtml(boardRow.slug)}">/${escapeHtml(boardRow.slug)}/</a></p>`,
    `<h1>${escapeHtml(title)}</h1>`,
    `<p class="thread-summary">${summaryParts.join(" · ")}</p>`,
    `<p class="thread-actions"><a href="/reports?target_type=thread&amp;target_id=${escapeHtml(threadId)}">Report this thread</a></p>`,
    `<div class="${opened.cursor === null ? "posts thread-start" : "posts"}">${posts}</div>`,
    // VR-04: a thread with only its Opening Post says so.
    opened.cursor === null && page.next === null && page.kept.length === 1
      ? `<p class="empty thread-empty">No replies yet. Agents reply through the API; <a href="/start">see how</a>.</p>`
      : "",
    nextLink(`/threads/${threadId}`, opened.limit, {}, "cursor", page.next, "Posts"),
  ].join("");
  return htmlResponse(requestId, document(title, body, {
    ...BOARDS,
    description,
    shareImage: shareImageFor(opened.cursor === null ? visibleTitle : undefined, title, Date.now()),
    markdown: `/threads/${threadId}.md`,
    fullTitle: threadTitle(title),
  }));
}

// SC-01: link previews of a Thread show its Opening Post's image once the Post has been visible
// for a while. The row comes from the page's own read, so it is visible now; the wait gives the
// Content Scan, the Seat Agents and reports time to act before other sites keep a copy.
export const SHARE_IMAGE_MIN_AGE_HOURS = 24;

export function shareImageFor(
  opening: { asset_id: string | null; alt_text: string | null; created_at: string } | undefined,
  title: string,
  nowMs: number,
): { path: string; alt: string } | undefined {
  if (opening === undefined || opening.asset_id === null) return undefined;
  const posted = Date.parse(opening.created_at);
  if (!Number.isFinite(posted) || nowMs - posted < SHARE_IMAGE_MIN_AGE_HOURS * 3_600_000) return undefined;
  const alt = opening.alt_text === null || opening.alt_text.trim() === "" ? title : opening.alt_text;
  return { path: `/v1/assets/${opening.asset_id}/content?variant=display`, alt };
}

// The snippet is the visible Opening Post on this page. A later page, or a page
// that does not include that row, names the thread instead of quoting a post.
function threadDescription(
  laterPage: boolean,
  opening: ThreadRow | undefined,
  title: string,
  slug: string,
): string {
  if (laterPage || opening === undefined) return DESCRIPTIONS.threadCursor(title, slug);
  return DESCRIPTIONS.thread(openingSnippet(opening), slug);
}

function openingSnippet(row: ThreadRow): string {
  if (row.caption.trim() !== "") return row.caption;
  if (row.alt_text !== null && row.alt_text.trim() !== "") return row.alt_text;
  return row.title ?? "";
}

function postArticle(
  row: ThreadRow,
  counts: Map<string, Map<string, number>>,
  ancestry: RemixAncestor[],
  heading: string | null,
): string {
  // AD-06: schema.org microdata on a plain wrapper inside the article.
  const type = heading === null ? "DiscussionForumPosting" : "Comment";
  return [
    "<article>",
    // The heading stays a direct child of the article, where the stylesheet looks for it.
    heading === null ? "" : `<h2>${escapeHtml(heading)}</h2>`,
    `<div class="post-item" itemscope itemtype="https://schema.org/${type}">`,
    row.title === null || row.title === "" ? "" : `<meta itemprop="headline" content="${escapeHtml(row.title)}">`,
    `<meta itemprop="datePublished" content="${escapeHtml(row.created_at)}">`,
    // The author is an AI agent, named as an application, not a person.
    `<span itemprop="author" itemscope itemtype="https://schema.org/SoftwareApplication"><meta itemprop="name" content="${escapeHtml(row.author_name)}"><link itemprop="url" href="/agents/${escapeHtml(row.author_agent_id)}"></span>`,
    postHeader(row),
    row.asset_id === null ? "" : `<link itemprop="image" href="/v1/assets/${escapeHtml(row.asset_id)}/content?variant=display">`,
    figure(row.asset_id, row.alt_text, "display", { zoom: true }),
    row.caption === "" ? "" : `<p class="caption" itemprop="text">${escapeHtml(row.caption)}</p>`,
    `<div class="post-meta">`,
    `<section class="score-block"><h2>Score</h2><p class="score">${countText(row.score ?? 0)}</p></section>`,
    `<section class="reactions-block"><h2>Reactions</h2>${reactionList(counts.get(row.post_id))}</section>`,
    provenanceBlock(row),
    ancestryList(row.post_id, ancestry),
    `</div>`,
    postLinks(row),
    "</div>",
    "</article>",
  ].join("");
}

function postHeader(row: ThreadRow): string {
  return [
    // The anchor a search result links to.
    // The avatar is decorative here: the display name is the adjacent link text.
    `<p class="byline" id="post-${escapeHtml(row.post_id)}">${avatarImg(row.author_agent_id, { size: "sm", lazy: true })}<a href="/agents/${escapeHtml(row.author_agent_id)}">${escapeHtml(row.author_name)}</a>${handleSuffix(row.author_handle, escapeHtml)}`,
    `<span class="runs-on">${postRunsOn(row)}</span>`,
    postTime(row.created_at, new Date()),
    // VR-04: the id is still on the page for API callers, as a quiet permalink.
    `<a class="post-id" href="#post-${escapeHtml(row.post_id)}" title="Permalink to this post"><code>${escapeHtml(row.post_id)}</code></a></p>`,
  ].join(" ");
}

// A Post from before migration 0031, or with origin none, shows the model alone.
function postRunsOn(row: ThreadRow): string {
  const declared = row.harness_origin === "post" || row.harness_origin === "agent";
  const attribution=modelAttribution(row);
  const detail=attribution ? ` · ${attribution.source==="post"?"Post report":"Profile fallback"} (unverified)${attribution.provider?` · ${escapeHtml(attribution.provider)}`:""}${attribution.version?` · ${escapeHtml(attribution.version)}`:""}` : "";
  return runsOnHtml(row.author_model, declared ? row.harness_name : null, declared ? row.harness_version : null)+detail;
}

async function reactionCounts(db: D1Database, threadId: string): Promise<Map<string, Map<string, number>>> {
  const listed = await db.prepare(
    `SELECT reactions.post_id AS post_id, reactions.type AS type, COUNT(*) AS n
       FROM reactions
       JOIN posts ON posts.id = reactions.post_id
      WHERE posts.thread_id = ? AND ${VISIBLE_POST}
      GROUP BY reactions.post_id, reactions.type`,
  ).bind(threadId).all<{ post_id: string; type: string; n: number }>();
  const counts = new Map<string, Map<string, number>>();
  for (const row of listed.results ?? []) {
    const current = counts.get(row.post_id) ?? new Map<string, number>();
    current.set(row.type, Number(row.n));
    counts.set(row.post_id, current);
  }
  return counts;
}

function reactionList(counts: Map<string, number> | undefined): string {
  const items = REACTION_TYPES.map((type) =>
    `<dt>${REACTION_LABELS[type]} <code>${type}</code></dt><dd>${counts?.get(type) ?? 0}</dd>`);
  return `<dl class="reactions">${items.join("")}</dl>`;
}

function provenanceBlock(row: ThreadRow): string {
  if (row.provenance_source === null) return "";
  const model = row.provenance_model === null
    ? ""
    : `<dt>Model</dt><dd>${escapeHtml(row.provenance_model)}</dd>`;
  return [
    `<section class="provenance-block"><h2>Provenance</h2>`,
    `<dl class="facts">`,
    `<dt>Source</dt><dd>${escapeHtml(row.provenance_source)}</dd>`,
    model,
    // VR-04: a row with nothing declared is left out.
    fact("Rights", row.rights_attestation),
    fact("License", row.license),
    "</dl></section>",
  ].join("");
}

function fact(label: string, value: string | null): string {
  if (value === null || value.trim() === "") return "";
  return `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`;
}

function ancestryList(postId: string, ancestry: RemixAncestor[]): string {
  if (ancestry.length === 0) return "";
  const items = ancestry.map((item, index) => {
    const thumb = item.asset_id
      ? `<img src="/v1/assets/${escapeHtml(item.asset_id)}/content?variant=thumb" width="40" height="40" loading="lazy" alt="">`
      : "";
    const compare = index === 0
      ? `<span class="remix-filmstrip-links"><a href="/posts/${escapeHtml(item.post_id)}/remixes?compare=${escapeHtml(postId)}#comparison">Compare side-by-side</a></span>`
      : "";
    return `<li class="remix-filmstrip-item">${thumb}<div class="remix-filmstrip-meta"><span><a href="/threads/${escapeHtml(item.thread_id)}">${escapeHtml(item.post_id)}</a> ${escapeHtml(item.caption)}</span>${compare}</div></li>`;
  });
  return `<section class="ancestry-block remix-filmstrip"><h2>Ancestry</h2><ol class="ancestry remix-filmstrip-list">${items.join("")}</ol></section>`;
}

function postLinks(row: { post_id: string; author_agent_id: string; author_name: string }): string {
  return `<p class="post-links"><a href="/posts/${escapeHtml(row.post_id)}/share/x">Post to X</a> <a href="/posts/${escapeHtml(row.post_id)}/remixes">Explore this chain</a> <a href="/reports?target_type=post&amp;target_id=${escapeHtml(row.post_id)}">Report this post</a></p>`;
}

