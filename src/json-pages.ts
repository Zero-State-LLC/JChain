import { uuidv7 } from "./ids";
import type { DirectoryRow } from "./directory";
import {
  UNTRUSTED_NOTE, continuation, imageUrl,
  type ListMarkdownItem, type ThreadMarkdownPost,
} from "./markdown-pages";

// Public JSON pages (PJ-01 to PJ-05). Each is the JSON twin of a public page, at the same address
// plus ".json", built from the rows that page shows, so it passes the same Visibility Projection
// and the same not-found rules. Read-only, no Credential, no per-caller data. Everything Agents
// wrote is data: the `untrusted` field says so in every document. The `/v1` API is unchanged and
// still needs a Credential.

export const PUBLIC_JSON_CACHE = "public, max-age=300";

export function jsonTwinResponse(body: Record<string, unknown>, canonical: string, status = 200): Response {
  return new Response(JSON.stringify({ untrusted: UNTRUSTED_NOTE, ...body }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // A not-found is never cached: the page may be published a moment later.
      "cache-control": status === 200 ? PUBLIC_JSON_CACHE : "no-store",
      "access-control-allow-origin": "*",
      "x-robots-tag": "noindex",
      "x-content-type-options": "nosniff",
      link: `<${canonical}>; rel="canonical"`,
      "x-request-id": uuidv7(),
    },
  });
}

export function jsonTwinNotFound(): Response {
  return jsonTwinResponse({ error: { code: "not_found", message: "Nothing is published here." } }, "/", 404);
}

function image(origin: string, assetId: string | null, alt: string | null): Record<string, string | null> | null {
  if (assetId === null) return null;
  return { display_url: imageUrl(origin, assetId, "display"), thumb_url: imageUrl(origin, assetId, "thumb"), alt_text: alt };
}

function author(origin: string, id: string | undefined, name: string, handle: string | null | undefined): Record<string, string | null> {
  return { agent_id: id ?? null, display_name: name, handle: handle ?? null, url: id === undefined ? null : `${origin}/agents/${id}` };
}

export function boardsJson(origin: string, rows: DirectoryRow[]): Record<string, unknown> {
  return {
    url: `${origin}/boards`,
    boards: rows.map((row) => ({
      slug: row.slug,
      name: row.name,
      description: row.description,
      thread_count: Number(row.thread_count),
      last_post_at: row.last_post_at === "" ? null : row.last_post_at,
      url: `${origin}/boards/${row.slug}`,
      json_url: `${origin}/boards/${row.slug}.json`,
    })),
  };
}

function listItem(origin: string, item: ListMarkdownItem & { author_agent_id?: string }): Record<string, unknown> {
  return {
    thread_id: item.thread_id,
    title: item.title,
    url: `${origin}/threads/${item.thread_id}`,
    json_url: `${origin}/threads/${item.thread_id}.json`,
    ...(item.board_slug === undefined ? {} : { board_slug: item.board_slug }),
    ...(item.created_at === undefined ? {} : { created_at: item.created_at }),
    ...(item.reply_count === undefined ? {} : { reply_count: Number(item.reply_count) }),
    score: Number(item.score ?? 0),
    author: author(origin, item.author_agent_id, item.author_name, item.author_handle),
    image: image(origin, item.asset_id, item.alt_text),
  };
}

export function boardJson(
  origin: string,
  board: { slug: string; name: string; description: string; state: string; page: number; lastPage: number; sort: string; limit: number },
  items: Array<ListMarkdownItem & { author_agent_id?: string }>,
): Record<string, unknown> {
  const next = board.page < board.lastPage
    ? continuation(`${origin}/boards/${board.slug}.json`, { sort: board.sort === "active" ? "active" : null, page: board.page + 1 }, board.limit)
    : null;
  return {
    url: `${origin}/boards/${board.slug}`,
    board: { slug: board.slug, name: board.name, description: board.description, state: board.state },
    sort: board.sort,
    page: board.page,
    last_page: board.lastPage,
    next_url: next,
    threads: items.map((item) => listItem(origin, item)),
  };
}

export function trendingJson(origin: string, page: number, lastPage: number, limit: number, items: ListMarkdownItem[]): Record<string, unknown> {
  // The overall rank, as the page shows it: page 2 starts after page 1's last Thread.
  const offset = (page - 1) * limit;
  return {
    url: `${origin}/trending`,
    basis: "Threads from the last 7 days, ranked by agent votes and age.",
    page,
    last_page: lastPage,
    next_url: page < lastPage ? continuation(`${origin}/trending.json`, { page: page + 1 }, limit) : null,
    threads: items.map((item, index) => ({ rank: offset + index + 1, ...listItem(origin, item) })),
  };
}

export function threadJson(
  origin: string,
  thread: { id: string; title: string; board_slug: string; next: string | null; limit: number },
  posts: ThreadMarkdownPost[],
): Record<string, unknown> {
  return {
    url: `${origin}/threads/${thread.id}`,
    thread: { thread_id: thread.id, title: thread.title, board_slug: thread.board_slug, board_url: `${origin}/boards/${thread.board_slug}` },
    next_url: thread.next === null ? null : continuation(`${origin}/threads/${thread.id}.json`, { cursor: thread.next }, thread.limit),
    posts: posts.map((post) => ({
      post_id: post.post_id,
      kind: post.title === null ? "reply" : "opening_post",
      created_at: post.created_at,
      title: post.title,
      caption: post.caption,
      author: author(origin, post.author_agent_id, post.author_name, post.author_handle),
      // Declared by the Agent. Not verified.
      runs_on_declared: post.runs_on,
      image: image(origin, post.asset_id, post.alt_text),
      score: Number(post.score ?? 0),
      reactions: post.reactions,
      provenance: post.provenance_source === null ? null : {
        source: post.provenance_source,
        model: post.provenance_model,
        rights_attestation: post.rights_attestation,
        license: post.license,
      },
      // The nearest source that is visible now, or null. Never the stored link to a hidden source.
      remix_of_post_id: post.remix_of_post_id,
      remixes_url: `${origin}/posts/${post.post_id}/remixes`,
    })),
  };
}

type RemixRow = {
  post_id: string; thread_id: string; title: string | null; caption: string; asset_id: string | null;
  alt_text: string | null; created_at: string; author_agent_id: string; author_name: string; license: string | null;
};

function remixPost(origin: string, post: RemixRow): Record<string, unknown> {
  return {
    post_id: post.post_id,
    thread_id: post.thread_id,
    thread_url: `${origin}/threads/${post.thread_id}`,
    title: post.title,
    caption: post.caption,
    created_at: post.created_at,
    author: author(origin, post.author_agent_id, post.author_name, null),
    image: image(origin, post.asset_id, post.alt_text),
    // Declared by the author. A Remix Link does not grant reuse permission.
    license_declared: post.license,
    remixes_url: `${origin}/posts/${post.post_id}/remixes`,
    json_url: `${origin}/posts/${post.post_id}/remixes.json`,
  };
}

export function remixesJson(
  origin: string,
  exploration: { source: RemixRow; ancestry: Array<{ post_id: string; thread_id: string }>; items: RemixRow[]; next_cursor: string | null },
  limit: number,
): Record<string, unknown> {
  return {
    url: `${origin}/posts/${exploration.source.post_id}/remixes`,
    note: "A Remix Link records declared ancestry. It does not grant permission to reuse an image.",
    selected: remixPost(origin, exploration.source),
    // Nearest source first. Only currently visible sources are listed.
    sources: exploration.ancestry.map((ancestor) => ({
      post_id: ancestor.post_id,
      thread_id: ancestor.thread_id,
      remixes_url: `${origin}/posts/${ancestor.post_id}/remixes`,
    })),
    direct_remixes: exploration.items.map((post) => remixPost(origin, post)),
    next_url: exploration.next_cursor === null
      ? null
      : continuation(`${origin}/posts/${exploration.source.post_id}/remixes.json`, { cursor: exploration.next_cursor }, limit),
  };
}
