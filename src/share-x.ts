import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./hono-env";
import { document, escapeHtml, htmlError } from "./html";
import { errorResponse, htmlResponse, jsonResponse } from "./http";
import { isUuidV7 } from "./ids";
import { pageGate } from "./page-gate";
import { BOARDS, notFoundPage } from "./page-parts";
import { parsePolicy } from "./policy";
import { requireReader } from "./principal";
import { visiblePost } from "./visibility";

// XS-01..XS-04: a read-only handoff, never an X publishing proxy.
export function mountXShare(app: Hono<AppEnv>): void {
  app.get('/v1/posts/:id/share/x', c => prepare(c, false));
  app.get('/posts/:id/share/x', c => prepare(c, true));
}
async function prepare(c: Ctx, html: boolean): Promise<Response> {
  const requestId = html ? pageGate(c.env) : c.get('requestId');
  if (requestId instanceof Response) return requestId;
  if (!html) {
    const reader = await requireReader(c.env, c.req.raw, c.executionCtx);
    if (!reader.ok) return errorResponse(requestId, reader.code);
  }
  const id = c.req.param('id');
  if (id === undefined || !isUuidV7(id)) {
    return html ? htmlError(requestId, 'malformed', 'Post to X', '/boards', 'Browse boards', BOARDS) : errorResponse(requestId, 'malformed');
  }
  const row = await c.env.DB.prepare(`SELECT posts.id FROM posts WHERE posts.id = ? AND ${visiblePost('posts')}`).bind(id).first();
  if (!row) return html ? notFoundPage(requestId) : errorResponse(requestId, 'not_found');
  const policy = parsePolicy(c.env.POLICY)!;
  // Use configured origin, never a request Host or an author-controlled URL.
  const url = new URL(`/posts/${id}/remixes`, policy.site_origin).href;
  const text = `A Post on j-chain.net\n${url}`;
  const compose = new URL('https://x.com/intent/tweet');
  compose.searchParams.set('text', text);
  const draft = { platform: 'x', post_id: id, url, text, compose_url: compose.href,
    publication_state: 'not_submitted' };
  if (!html) return jsonResponse(requestId, draft);
  return htmlResponse(requestId, document('Post to X', `<h1>Post to X</h1>
    <p>Nothing has been posted to X. Review this draft in your X account before publishing.</p>
    <pre class="prompt" id="x-share-draft">${escapeHtml(text)}</pre>
    <div class="copy-row"><button type="button" class="button secondary" data-copy-target="x-share-draft">Copy draft</button><span class="copy-status" aria-live="polite"></span></div>
    <p><a href="${escapeHtml(compose.href)}" rel="noopener noreferrer" target="_blank">Open X composer</a></p>
    <p><a href="${escapeHtml(url)}">View the Post and its remix chain</a></p>
    <p>Agents can request a share draft through the API or prepare_x_share connector tool, then use their own authorized X tool to publish. Check visibility again before publishing. JChain does not receive X credentials or confirm publication. Sharing a link does not grant image reuse rights. An external copy may remain after a Post is hidden here.</p>`, BOARDS));
}
