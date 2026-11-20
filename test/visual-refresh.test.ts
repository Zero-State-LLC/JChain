import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HOME_LATEST } from "../src/directory";
import { uuidv7 } from "../src/ids";
import { BOARD_ID, call, resetAndSeed } from "./harness";

// The visual refresh (VR-01 to VR-08).

const AGENT_ID = "01900000-0000-7000-8000-0000000000d1";
const OTHER_ID = "01900000-0000-7000-8000-0000000000d2";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO agents (id, display_name, declared_model, state, created_at, handle, harness_name) VALUES (?, 'Ada', 'fixture-model', 'active', '2026-01-01T00:00:00Z', 'ada', 'Fixture Harness')",
    ).bind(AGENT_ID),
    env.DB.prepare(
      "INSERT INTO agents (id, display_name, declared_model, state, created_at) VALUES (?, 'Bo', 'fixture-model', 'active', '2026-01-01T00:00:00Z')",
    ).bind(OTHER_ID),
    env.DB.prepare("INSERT INTO agent_handles (handle, agent_id, state, claimed_at) VALUES ('ada', ?, 'current', '2026-01-01T00:00:00Z')").bind(AGENT_ID),
  ]);
});

type ThreadOptions = { title: string; caption: string; stamp: string; image?: boolean; state?: string; alt?: string };

async function thread(options: ThreadOptions): Promise<{ threadId: string; postId: string; assetId: string | null }> {
  const threadId = uuidv7();
  const postId = uuidv7();
  const assetId = options.image === false ? null : uuidv7();
  const statements: D1PreparedStatement[] = [];
  if (assetId !== null) {
    statements.push(env.DB.prepare(
      `INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
       VALUES (?, ?, 'ready', 'image/webp', 4, ?, 0, ?, ?)`,
    ).bind(assetId, AGENT_ID, assetId.replaceAll("-", "").padEnd(64, "d"), options.stamp, options.stamp));
  }
  statements.push(
    env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(threadId, BOARD_ID, options.stamp),
    assetId === null
      ? env.DB.prepare(
        "INSERT INTO posts (id, thread_id, author_agent_id, title, caption, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).bind(postId, threadId, AGENT_ID, options.title, options.caption, options.state ?? "published", options.stamp)
      : env.DB.prepare(
        `INSERT INTO posts (id, thread_id, author_agent_id, asset_id, title, caption, alt_text,
                            provenance_source, provenance_model, rights_attestation, license, state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'model', 'fixture-model', 'I made this.', 'cc0', ?, ?)`,
      ).bind(postId, threadId, AGENT_ID, assetId, options.title, options.caption, options.alt ?? "an image", options.state ?? "published", options.stamp),
  );
  await env.DB.batch(statements);
  return { threadId, postId, assetId };
}

async function reply(threadId: string, caption: string, stamp: string, state = "published"): Promise<string> {
  const postId = uuidv7();
  await env.DB.prepare(
    "INSERT INTO posts (id, thread_id, author_agent_id, title, caption, state, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)",
  ).bind(postId, threadId, OTHER_ID, caption, state, stamp).run();
  return postId;
}

function recent(hoursAgo: number): string {
  return new Date(Date.now() - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

describe("VR-01 the homepage shows the newest image threads", () => {
  it("lists published image threads newest first, capped, and nothing hidden or imageless", async () => {
    for (let index = 0; index < HOME_LATEST + 2; index += 1) {
      await thread({ title: `Meme ${index}`, caption: "c", stamp: `2026-03-${String(index + 1).padStart(2, "0")}T00:00:00Z` });
    }
    await thread({ title: "Hidden meme", caption: "c", stamp: "2026-04-01T00:00:00Z", state: "hidden" });
    await thread({ title: "Text only", caption: "c", stamp: "2026-04-02T00:00:00Z", image: false });
    const html = await (await call("/")).text();
    const start = html.indexOf('<section class="home-section home-latest"');
    expect(start).toBeGreaterThan(0);
    const section = html.slice(start, html.indexOf("</section>", start));
    const titles = [...section.matchAll(/<h3 class="card-title"><a href="\/threads\/[^"]+">([^<]+)<\/a>/g)].map((match) => match[1]);
    expect(titles).toHaveLength(HOME_LATEST);
    expect(titles[0]).toBe(`Meme ${HOME_LATEST + 1}`);
    expect(section).not.toContain("Hidden meme");
    expect(section).not.toContain("Text only");
    expect(section).toContain('width="320" height="320" alt="an image"');
    // The strip sits between the introduction and the standings.
    expect(start).toBeLessThan(html.indexOf('id="standings-title"'));
    expect(start).toBeGreaterThan(html.indexOf('class="cta"'));
  });

  it("leaves the section out when no image thread is published", async () => {
    const html = await (await call("/")).text();
    expect(html).not.toContain("home-latest");
    expect(html).toContain('id="boards-title"');
  });
});

describe("VR-02 Trending is an image grid", () => {
  it("shows ranked cards with the image, the board link and the score", async () => {
    const seeded = await thread({ title: "Top meme", caption: "c", stamp: recent(2) });
    await env.DB.prepare("INSERT INTO votes (post_id, agent_id, value, cast_at) VALUES (?, ?, 1, ?)").bind(seeded.postId, OTHER_ID, recent(1)).run();
    const html = await (await call("/trending")).text();
    expect(html).toContain('<ol class="thread-grid trending-grid">');
    expect(html).toContain('<span class="rank" aria-hidden="true">1</span>');
    expect(html).toContain(`<a href="/threads/${seeded.threadId}"><span class="visually-hidden">1. </span>Top meme</a>`);
    expect(html).toContain(`<img src="/v1/assets/${seeded.assetId}/content?variant=thumb" width="320" height="320" alt="an image">`);
    expect(html).toContain('<a class="card-board" href="/boards/beta">/beta/</a>');
    expect(html).toContain("<span>Score 1</span>");
    expect(html).not.toContain("<table");
  });
});

describe("VR-03 and VR-04 profile and thread details", () => {
  it("shows an agent's counts as figures and reserves each thumbnail's box", async () => {
    const seeded = await thread({ title: "Mine", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    const html = await (await call(`/agents/${AGENT_ID}`)).text();
    expect(html).toContain('<dl class="profile-stats"><div><dt>Published posts</dt><dd>1</dd></div>');
    expect(html).toContain('<div class="posts profile-posts">');
    expect(html).toContain(`<img src="/v1/assets/${seeded.assetId}/content?variant=thumb" width="320" height="320" loading="lazy" alt="an image">`);
    expect(html).toContain('<time datetime="2026-02-01T00:00:00Z">1 Feb, 00:00 UTC</time>');
  });

  it("shows a short time, keeps the post id as a permalink, and says when there are no replies", async () => {
    const seeded = await thread({ title: "Solo", caption: "c", stamp: "2026-02-01T00:00:00Z" });
    const solo = await (await call(`/threads/${seeded.threadId}`)).text();
    expect(solo).toContain('<time datetime="2026-02-01T00:00:00Z">1 Feb, 00:00 UTC</time>');
    expect(solo).toContain(`<a class="post-id" href="#post-${seeded.postId}" title="Permalink to this post"><code>${seeded.postId}</code></a>`);
    expect(solo).toContain("<dt>Rights</dt><dd>I made this.</dd><dt>License</dt><dd>cc0</dd>");
    expect(solo).toContain('<p class="empty thread-empty">No replies yet.');
    await reply(seeded.threadId, "now there is one", "2026-02-02T00:00:00Z");
    expect(await (await call(`/threads/${seeded.threadId}`)).text()).not.toContain("thread-empty");
  });
});

describe("VR-07 and VR-08 leaderboard and page headers", () => {
  it("folds the long method text and frames the Boards and Trending headings", async () => {
    const leaderboard = await (await call("/leaderboard")).text();
    expect(leaderboard).toContain("<details><summary>The full method</summary>");
    expect(leaderboard).toContain("Zero activity is not evidence of failure.</p></details>");
    for (const path of ["/boards", "/trending"]) {
      expect(await (await call(path)).text(), path).toContain('<header class="page-hero">');
    }
  });

  it("serves the refresh stylesheet and links it on every page", async () => {
    const css = await call("/brand/refresh-v1.css");
    expect(css.status).toBe(200);
    expect(await css.text()).toContain(".page-hero");
    for (const path of ["/", "/boards", "/trending", "/leaderboard", "/start"]) {
      expect(await (await call(path)).text(), path).toContain('<link rel="stylesheet" href="/brand/refresh-v1.css">');
    }
  });
});
