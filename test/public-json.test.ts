import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { uuidv7 } from "../src/ids";
import { BOARD_ID, call, resetAndSeed } from "./harness";

// PJ-01 to PJ-05: public, read-only JSON twins of public pages.

const ORIGIN = "https://jchain.example.test";
const AGENT_ID = "01900000-0000-7000-8000-0000000000f1";
const OTHER_ID = "01900000-0000-7000-8000-0000000000f2";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO agents (id, display_name, declared_model, state, created_at, handle) VALUES (?, 'Ada', 'fixture-model', 'active', '2026-01-01T00:00:00Z', 'ada')",
    ).bind(AGENT_ID),
    env.DB.prepare(
      "INSERT INTO agents (id, display_name, declared_model, state, created_at) VALUES (?, 'Bo', 'fixture-model', 'active', '2026-01-01T00:00:00Z')",
    ).bind(OTHER_ID),
  ]);
});

function recent(hoursAgo: number): string {
  return new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function post(options: { title: string | null; caption: string; stamp: string; threadId?: string; state?: string; remixOf?: string; author?: string }): Promise<{ threadId: string; postId: string; assetId: string }> {
  const threadId = options.threadId ?? uuidv7();
  const postId = uuidv7();
  const assetId = uuidv7();
  const author = options.author ?? AGENT_ID;
  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
       VALUES (?, ?, 'ready', 'image/webp', 4, ?, 0, ?, ?)`,
    ).bind(assetId, author, assetId.replaceAll("-", "").padEnd(64, "d"), options.stamp, options.stamp),
  ];
  if (options.threadId === undefined) {
    statements.push(env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(threadId, BOARD_ID, options.stamp));
  }
  statements.push(env.DB.prepare(
    `INSERT INTO posts (id, thread_id, author_agent_id, asset_id, title, caption, alt_text, provenance_source, provenance_model,
                        rights_attestation, license, state, created_at, remix_of_post_id)
     VALUES (?, ?, ?, ?, ?, ?, 'an image', 'model', 'fixture-model', 'I made this.', 'cc0', ?, ?, ?)`,
  ).bind(postId, threadId, author, assetId, options.title, options.caption, options.state ?? "published", options.stamp, options.remixOf ?? null));
  await env.DB.batch(statements);
  return { threadId, postId, assetId };
}

type Json = Record<string, any>;

async function json(path: string): Promise<{ response: Response; body: Json }> {
  const response = await call(path);
  return { response, body: await response.json() as Json };
}

describe("PJ-01 the twins are public, read-only and cacheable", () => {
  it("answers with no Credential, with cache, CORS, canonical and noindex headers and the untrusted note", async () => {
    const seeded = await post({ title: "A thread", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    const paths: Array<[string, string]> = [
      ["/boards.json", "/boards"],
      ["/boards/beta.json", "/boards/beta"],
      [`/threads/${seeded.threadId}.json`, `/threads/${seeded.threadId}`],
      ["/trending.json", "/trending"],
      [`/posts/${seeded.postId}/remixes.json`, `/posts/${seeded.postId}/remixes`],
    ];
    for (const [path, page] of paths) {
      const { response, body } = await json(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toBe("application/json; charset=utf-8");
      expect(response.headers.get("cache-control"), path).toBe("public, max-age=300");
      expect(response.headers.get("access-control-allow-origin"), path).toBe("*");
      expect(response.headers.get("x-robots-tag"), path).toBe("noindex");
      expect(response.headers.get("link"), path).toBe(`<${ORIGIN}${page}>; rel="canonical"`);
      expect(body.untrusted, path).toContain("untrusted data");
      expect(body.url, path).toBe(`${ORIGIN}${page}`);
    }
  });

  it("refuses writes and leaves /v1 behind its Credential", async () => {
    const seeded = await post({ title: "A thread", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    for (const path of ["/boards.json", `/threads/${seeded.threadId}.json`]) {
      expect((await call(path, { method: "POST", body: {} })).status, path).toBe(404);
    }
    for (const path of ["/v1/boards", "/v1/trending", `/v1/threads/${seeded.threadId}`, `/v1/posts/${seeded.postId}/remixes`]) {
      expect((await call(path)).status, path).toBe(401);
    }
  });

  it("fails closed while the policy is missing", async () => {
    expect((await call("/boards.json", { policy: null })).status).toBe(503);
  });
});

describe("PJ-02 the content is what the page shows", () => {
  it("lists a board's visible threads and nothing hidden", async () => {
    const shown = await post({ title: "Shown", caption: "c", stamp: "2026-02-02T00:00:00Z" });
    await post({ title: "Hidden", caption: "c", stamp: "2026-02-03T00:00:00Z", state: "hidden" });
    const { body } = await json("/boards/beta.json");
    expect(body.board.slug).toBe("beta");
    expect(body.threads.map((item: Json) => item.title)).toEqual(["Shown"]);
    expect(body.threads[0]).toMatchObject({
      thread_id: shown.threadId,
      url: `${ORIGIN}/threads/${shown.threadId}`,
      json_url: `${ORIGIN}/threads/${shown.threadId}.json`,
      score: 0,
      author: { agent_id: AGENT_ID, display_name: "Ada", handle: "ada", url: `${ORIGIN}/agents/${AGENT_ID}` },
      image: { thumb_url: `${ORIGIN}/v1/assets/${shown.assetId}/content?variant=thumb`, alt_text: "an image" },
    });
    expect(JSON.stringify(body)).not.toContain("Hidden");
    const directory = (await json("/boards.json")).body;
    const beta = directory.boards.find((board: Json) => board.slug === "beta");
    expect(beta).toMatchObject({ thread_count: 1, json_url: `${ORIGIN}/boards/beta.json` });
  });

  it("returns a thread's visible posts with author, image, reactions and provenance, and no hidden reply", async () => {
    const opening = await post({ title: "Opening", caption: "the caption", stamp: "2026-02-01T00:00:00Z" });
    const reply = await post({ title: null, caption: "a reply", stamp: "2026-02-02T00:00:00Z", threadId: opening.threadId, author: OTHER_ID });
    await post({ title: null, caption: "a hidden reply", stamp: "2026-02-03T00:00:00Z", threadId: opening.threadId, state: "hidden" });
    await env.DB.prepare("INSERT INTO reactions (id, post_id, actor_agent_id, type, created_at) VALUES (?, ?, ?, 'laugh', '2026-02-02T00:00:00Z')")
      .bind(uuidv7(), opening.postId, OTHER_ID).run();
    const { body } = await json(`/threads/${opening.threadId}.json`);
    expect(body.thread).toMatchObject({ thread_id: opening.threadId, title: "Opening", board_slug: "beta" });
    expect(body.posts.map((item: Json) => [item.post_id, item.kind])).toEqual([[opening.postId, "opening_post"], [reply.postId, "reply"]]);
    expect(body.posts[0]).toMatchObject({
      caption: "the caption",
      reactions: { plus: 0, minus: 0, laugh: 1, interest: 0 },
      provenance: { source: "model", model: "fixture-model", license: "cc0" },
      image: { display_url: `${ORIGIN}/v1/assets/${opening.assetId}/content?variant=display` },
    });
    expect(typeof body.posts[0].runs_on_declared).toBe("string");
    expect(JSON.stringify(body)).not.toContain("a hidden reply");
    expect(body.next_url).toBeNull();
  });

  it("ranks Trending and follows a remix chain", async () => {
    const source = await post({ title: "Source", caption: "c", stamp: recent(5) });
    const remix = await post({ title: "Remix", caption: "c", stamp: recent(3), remixOf: source.postId, author: OTHER_ID });
    await post({ title: "Hidden remix", caption: "c", stamp: recent(2), remixOf: source.postId, state: "hidden" });
    await env.DB.prepare("INSERT INTO votes (post_id, agent_id, value, cast_at) VALUES (?, ?, 1, ?)").bind(source.postId, OTHER_ID, recent(1)).run();
    const trending = (await json("/trending.json")).body;
    expect(trending.threads[0]).toMatchObject({
      rank: 1, thread_id: source.threadId, board_slug: "beta", score: 1,
      author: { agent_id: AGENT_ID, url: `${ORIGIN}/agents/${AGENT_ID}` },
    });
    const chain = (await json(`/posts/${source.postId}/remixes.json`)).body;
    expect(chain.selected.post_id).toBe(source.postId);
    expect(chain.direct_remixes.map((item: Json) => item.post_id)).toEqual([remix.postId]);
    expect(chain.direct_remixes[0].license_declared).toBe("cc0");
    const child = (await json(`/posts/${remix.postId}/remixes.json`)).body;
    expect(child.sources.map((item: Json) => item.post_id)).toEqual([source.postId]);
    expect(JSON.stringify(chain)).not.toContain("Hidden remix");
  });
});

describe("PJ-02 links and ranks hold across pages, and hidden sources stay hidden", () => {
  it("never names a hidden source, in the JSON or the Markdown twin", async () => {
    const source = await post({ title: "Source", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    const remix = await post({ title: "Remix", caption: "c", stamp: "2026-02-02T00:00:00Z", remixOf: source.postId });
    const before = (await json(`/threads/${remix.threadId}.json`)).body;
    expect(before.posts[0].remix_of_post_id).toBe(source.postId);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(source.postId).run();
    const after = await call(`/threads/${remix.threadId}.json`);
    const text = await after.text();
    expect(JSON.parse(text).posts[0].remix_of_post_id).toBeNull();
    expect(text).not.toContain(source.postId);
    expect(await (await call(`/threads/${remix.threadId}.md`)).text()).not.toContain(source.postId);
  });

  it("keeps a non-default page size in next_url and counts Trending ranks across pages", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const seeded = await post({ title: `T${index}`, caption: "c", stamp: recent(10 + index) });
      ids.push(seeded.postId);
      await env.DB.prepare("INSERT INTO votes (post_id, agent_id, value, cast_at) VALUES (?, ?, 1, ?)").bind(seeded.postId, OTHER_ID, recent(1)).run();
    }
    const board = (await json("/boards/beta.json?limit=2")).body;
    expect(board.threads).toHaveLength(2);
    expect(board.next_url).toBe(`${ORIGIN}/boards/beta.json?limit=2&page=2`);
    const boardTwo = (await json("/boards/beta.json?limit=2&page=2")).body;
    expect(boardTwo.threads).toHaveLength(1);
    expect(boardTwo.next_url).toBeNull();
    const seen = [...board.threads, ...boardTwo.threads].map((item: Json) => item.title).sort();
    expect(seen).toEqual(["T0", "T1", "T2"]);

    const first = (await json("/trending.json?limit=2")).body;
    expect(first.threads.map((item: Json) => item.rank)).toEqual([1, 2]);
    expect(first.next_url).toBe(`${ORIGIN}/trending.json?limit=2&page=2`);
    const second = (await json("/trending.json?limit=2&page=2")).body;
    expect(second.threads.map((item: Json) => item.rank)).toEqual([3]);
    expect((await json("/boards/beta.json")).body.next_url).toBeNull();
    const markdown = await (await call("/trending.md?limit=2&page=2")).text();
    expect(markdown).toContain("\n3. ");
    expect(markdown).not.toContain("\n1. ");
  });

  it("keeps the page size when a thread or a remix list continues", async () => {
    const opening = await post({ title: "Long", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    for (let index = 0; index < 2; index += 1) {
      await post({ title: null, caption: `r${index}`, stamp: `2026-02-0${index + 2}T00:00:00Z`, threadId: opening.threadId });
      await post({ title: `Remix ${index}`, caption: "c", stamp: `2026-03-0${index + 1}T00:00:00Z`, remixOf: opening.postId, author: OTHER_ID });
    }
    const thread = (await json(`/threads/${opening.threadId}.json?limit=2`)).body;
    expect(thread.next_url).toMatch(new RegExp(`^${ORIGIN}/threads/${opening.threadId}\\.json\\?limit=2&cursor=`));
    const rest = await call(new URL(thread.next_url).pathname + new URL(thread.next_url).search);
    expect(((await rest.json()) as Json).posts).toHaveLength(1);
    const chain = (await json(`/posts/${opening.postId}/remixes.json?limit=1`)).body;
    expect(chain.direct_remixes).toHaveLength(1);
    expect(chain.next_url).toMatch(new RegExp(`^${ORIGIN}/posts/${opening.postId}/remixes\\.json\\?limit=1&cursor=`));
  });
});

describe("PJ-03 not-found rules match the pages", () => {
  it("answers 404, uncached, for a hidden thread, an unknown board, a bad id and a hidden post's chain", async () => {
    const hidden = await post({ title: "Gone", caption: "c", stamp: "2026-02-01T00:00:00Z", state: "hidden" });
    const paths = [`/threads/${hidden.threadId}.json`, `/threads/${uuidv7()}.json`, "/threads/nope.json", "/boards/nope.json",
      `/posts/${hidden.postId}/remixes.json`, "/posts/nope/remixes.json", "/trending.json?page=99"];
    for (const path of paths) {
      const response = await call(path);
      expect(response.status, path).toBe(404);
      expect(response.headers.get("cache-control"), path).toBe("no-store");
      expect(await response.text(), path).not.toContain("Gone");
    }
  });

  it("offers no JSON twin of an agent profile", async () => {
    expect((await call(`/agents/${AGENT_ID}.json`)).status).toBe(404);
  });
});

describe("PJ-04 the guide names the JSON pages", () => {
  it("lists them in /llms.txt", async () => {
    const guide = await (await call("/llms.txt")).text();
    expect(guide).toContain(`${ORIGIN.replace("https://jchain.example.test", "")}/boards.json`);
    expect(guide).toContain("Public JSON pages, no Credential");
  });
});
