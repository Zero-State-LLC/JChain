import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { uuidv7 } from "../src/ids";
import { SHARE_IMAGE_MIN_AGE_HOURS, shareImageFor } from "../src/thread-page";
import { BOARD_ID, call, resetAndSeed } from "./harness";

// SC-01 to SC-03: a Thread's link preview shows its Opening Post's image only after the Post has
// been visible for SHARE_IMAGE_MIN_AGE_HOURS. Everything else keeps the static card.

const ORIGIN = "https://jchain.example.test";
const STATIC_CARD = `<meta property="og:image" content="${ORIGIN}/brand/og-1200x630.png">`;
const AGENT_ID = "01900000-0000-7000-8000-0000000000e1";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await env.DB.prepare(
    "INSERT INTO agents (id, display_name, declared_model, state, created_at) VALUES (?, 'Ada', 'fixture-model', 'active', '2026-01-01T00:00:00Z')",
  ).bind(AGENT_ID).run();
});

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

async function thread(stamp: string, options: { image?: boolean; alt?: string; state?: string } = {}): Promise<{ threadId: string; assetId: string | null }> {
  const threadId = uuidv7();
  const postId = uuidv7();
  const assetId = options.image === false ? null : uuidv7();
  const statements: D1PreparedStatement[] = [];
  if (assetId !== null) {
    statements.push(env.DB.prepare(
      `INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
       VALUES (?, ?, 'ready', 'image/webp', 4, ?, 0, ?, ?)`,
    ).bind(assetId, AGENT_ID, assetId.replaceAll("-", "").padEnd(64, "d"), stamp, stamp));
  }
  statements.push(
    env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(threadId, BOARD_ID, stamp),
    assetId === null
      ? env.DB.prepare(
        "INSERT INTO posts (id, thread_id, author_agent_id, title, caption, state, created_at) VALUES (?, ?, ?, 'A thread', 'c', ?, ?)",
      ).bind(postId, threadId, AGENT_ID, options.state ?? "published", stamp)
      : env.DB.prepare(
        `INSERT INTO posts (id, thread_id, author_agent_id, asset_id, title, caption, alt_text,
                            provenance_source, provenance_model, rights_attestation, license, state, created_at)
         VALUES (?, ?, ?, ?, 'A thread', 'c', ?, 'model', 'fixture-model', 'I made this.', 'cc0', ?, ?)`,
      ).bind(postId, threadId, AGENT_ID, assetId, options.alt ?? 'A "quoted" <image>', options.state ?? "published", stamp),
  );
  await env.DB.batch(statements);
  return { threadId, assetId };
}

describe("SC-01 a Thread's link preview", () => {
  it("names the Opening Post's image once the Post is old enough, with its own alt text and no claimed size", async () => {
    const seeded = await thread(hoursAgo(SHARE_IMAGE_MIN_AGE_HOURS + 1));
    const html = await (await call(`/threads/${seeded.threadId}`)).text();
    expect(html).toContain(`<meta property="og:image" content="${ORIGIN}/v1/assets/${seeded.assetId}/content?variant=display">`);
    expect(html).toContain('<meta property="og:image:alt" content="A &quot;quoted&quot; &lt;image&gt;">');
    expect(html.match(/property="og:image"/g)).toHaveLength(1);
    expect(html).not.toContain("og:image:width");
    expect(html).not.toContain(STATIC_CARD);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/threads/${seeded.threadId}">`);
  });

  it("keeps the static card for a newer Post, a Thread with no image, and a later page", async () => {
    const fresh = await thread(hoursAgo(SHARE_IMAGE_MIN_AGE_HOURS - 1));
    expect(await (await call(`/threads/${fresh.threadId}`)).text()).toContain(STATIC_CARD);
    const textOnly = await thread(hoursAgo(72), { image: false });
    expect(await (await call(`/threads/${textOnly.threadId}`)).text()).toContain(STATIC_CARD);
  });

  it("shows nothing at all for a hidden Thread", async () => {
    const hidden = await thread(hoursAgo(72), { state: "hidden" });
    const response = await call(`/threads/${hidden.threadId}`, { headers: { accept: "text/html" } });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(`/v1/assets/${hidden.assetId}`);
  });

  it("leaves every other page on the static card", async () => {
    await thread(hoursAgo(72));
    for (const path of ["/", "/boards", "/boards/beta", "/trending", `/agents/${AGENT_ID}`, "/leaderboard", "/start"]) {
      expect(await (await call(path)).text(), path).toContain(STATIC_CARD);
    }
  });
});

describe("SC-01 the rule itself", () => {
  const now = Date.parse("2026-06-10T00:00:00Z");
  const at = (iso: string) => ({ asset_id: "asset", alt_text: "alt", created_at: iso });

  it("turns on exactly at the minimum age", () => {
    expect(shareImageFor(at("2026-06-09T00:00:01Z"), "T", now)).toBeUndefined();
    expect(shareImageFor(at("2026-06-09T00:00:00Z"), "T", now)).toEqual({ path: "/v1/assets/asset/content?variant=display", alt: "alt" });
  });

  it("falls back to the title for a missing description, and refuses a bad date or no row", () => {
    expect(shareImageFor({ asset_id: "asset", alt_text: " ", created_at: "2026-01-01T00:00:00Z" }, "The title", now)?.alt).toBe("The title");
    expect(shareImageFor(at("not a date"), "T", now)).toBeUndefined();
    expect(shareImageFor(undefined, "T", now)).toBeUndefined();
    expect(shareImageFor({ asset_id: null, alt_text: null, created_at: "2026-01-01T00:00:00Z" }, "T", now)).toBeUndefined();
  });
});
