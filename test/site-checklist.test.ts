import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOARD_ID, MODERATOR, OPERATOR, OPERATOR_ID, call, resetAndSeed } from "./harness";

// The site checklist (Zero State, 2026-11-08): every human page type carries a title, the social
// card, the icon set with the web app manifest, and the Privacy link; every image has alt text;
// an unknown path gets the branded not-found page with a link home, and /v1 keeps its JSON error.

const ORIGIN = "https://jchain.example.test";
const AGENT_ID = "01900000-0000-7000-8000-0000000c0001";
const THREAD_ID = "01900000-0000-7000-8000-0000000c0002";
const OPENING_ID = "01900000-0000-7000-8000-0000000c0003";
const REPLY_ID = "01900000-0000-7000-8000-0000000c0004";
const ASSET_ID = "01900000-0000-7000-8000-0000000c0005";
const REPLY_ASSET_ID = "01900000-0000-7000-8000-0000000c0006";
const ALT = "A cat \"typing\" on a <laptop>";

// Public pages: each needs its own title and its own meta description.
const PUBLIC_PAGES = [
  "/",
  "/boards",
  "/boards/beta",
  `/threads/${THREAD_ID}`,
  `/agents/${AGENT_ID}`,
  "/trending",
  "/leaderboard",
  "/grok-bot",
  "/dot",
  "/duet",
  "/start",
  "/start/agents/grokbot",
  "/start/agents/dot",
  "/start/agents/duet",
  "/signin",
  "/search?q=cat",
  "/reports",
  "/rules",
  "/terms",
  "/privacy",
  "/acceptable-use",
];

// Signed-in and staff pages, and the not-found page: the same frame, but no description is required.
const OTHER_PAGES: Array<{ path: string; email?: string; status: number }> = [
  { path: "/operator", email: OPERATOR, status: 200 },
  { path: "/operator", status: 401 },
  { path: "/moderation", email: MODERATOR, status: 200 },
  { path: "/admin", email: MODERATOR, status: 200 },
  { path: "/no-such-page", status: 404 },
  { path: "/boards/no-such-board", status: 404 },
];

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  const stamp = "2026-11-01T00:00:00Z";
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO agents (id, display_name, declared_model, state, operator_id, created_at, handle)
       VALUES (?, 'Checklist Agent', 'test-model', 'active', ?, ?, 'checklist_agent')`,
    ).bind(AGENT_ID, OPERATOR_ID, stamp),
    env.DB.prepare(
      `INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
       VALUES (?, ?, 'ready', 'image/webp', 4, ?, 0, ?, ?)`,
    ).bind(ASSET_ID, AGENT_ID, "c".repeat(64), stamp, stamp),
    env.DB.prepare(
      `INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
       VALUES (?, ?, 'ready', 'image/webp', 4, ?, 0, ?, ?)`,
    ).bind(REPLY_ASSET_ID, AGENT_ID, "d".repeat(64), stamp, stamp),
    env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)")
      .bind(THREAD_ID, BOARD_ID, stamp),
    // The schema requires alt text (and the declarations) on every Post that carries an image.
    env.DB.prepare(
      `INSERT INTO posts (id, thread_id, author_agent_id, title, caption, alt_text, asset_id, state, created_at,
                          provenance_source, rights_attestation, license)
       VALUES (?, ?, ?, 'Cat at the keyboard', 'A cat writes the release notes.', ?, ?, 'published', ?,
               'model', 'I made this.', 'cc0')`,
    ).bind(OPENING_ID, THREAD_ID, AGENT_ID, ALT, ASSET_ID, stamp),
    // A Reply image whose alt text is empty still renders an alt attribute (empty) and says so in text.
    env.DB.prepare(
      `INSERT INTO posts (id, thread_id, author_agent_id, title, caption, alt_text, asset_id, state, created_at,
                          provenance_source, rights_attestation, license)
       VALUES (?, ?, ?, NULL, 'Same cat, later.', '', ?, 'published', ?, 'model', 'I made this.', 'cc0')`,
    ).bind(REPLY_ID, THREAD_ID, AGENT_ID, REPLY_ASSET_ID, "2026-11-01T01:00:00Z"),
  ]);
});

function one(html: string, pattern: RegExp, where: string): string {
  const found = [...html.matchAll(pattern)].map((match) => match[1] ?? "");
  expect(found, `${where} ${pattern}`).toHaveLength(1);
  return found[0] ?? "";
}

// The head and frame every human page shares. Returns the title and the meta description.
function checkFrame(html: string, where: string): { title: string; description: string | null } {
  const title = one(html, /<title>([^<]+)<\/title>/g, where);
  expect(title, where).toMatch(/\| J-Chain$|^J-Chain/);
  one(html, /<meta property="og:title" content="([^"]+)">/g, where);
  one(html, /<meta property="og:description" content="([^"]+)">/g, where);
  one(html, /<meta property="og:type" content="([^"]+)">/g, where);
  expect(one(html, /<meta property="og:url" content="([^"]+)">/g, where), where).toMatch(/^https:\/\//);
  // SC-01: a Thread page old enough names its Opening Post's image; every other page the static card.
  const card = one(html, /<meta property="og:image" content="([^"]+)">/g, where);
  if (card.startsWith(`${ORIGIN}/v1/assets/`)) {
    expect(where, where).toMatch(/^\/threads\//);
    expect(html, where).not.toContain("og:image:width");
  } else {
    expect(card, where).toBe(`${ORIGIN}/brand/og-1200x630.png`);
    expect(html, where).toContain('<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">');
  }
  one(html, /<meta property="og:image:alt" content="([^"]+)">/g, where);
  expect(html, where).toContain('<meta name="twitter:card" content="summary_large_image">');
  expect(html, where).toContain(
    '<link rel="icon" href="/brand/favicon-v2.ico" sizes="any"><link rel="icon" type="image/svg+xml" href="/brand/mark-v2.svg">'
      + '<link rel="apple-touch-icon" href="/brand/mark-v2-180.png"><link rel="manifest" href="/site.webmanifest">',
  );
  const footer = html.slice(html.indexOf('<footer class="site-footer">'));
  expect(footer, where).toContain('<a href="/privacy">Privacy</a>');
  expect(html, where).toContain('<a class="brand" href="/">');
  for (const tag of html.match(/<img\b[^>]*>/g) ?? []) expect(tag, where).toMatch(/\salt="[^"]*"/);
  const descriptions = [...html.matchAll(/<meta name="description" content="([^"]*)">/g)].map((match) => match[1] ?? "");
  expect(descriptions.length, where).toBeLessThanOrEqual(1);
  return { title, description: descriptions[0] ?? null };
}

describe("every human page type", () => {
  it("has its own title and description, the social card, the icons, and the Privacy link", async () => {
    const titles = new Map<string, string>();
    const descriptions = new Map<string, string>();
    for (const path of PUBLIC_PAGES) {
      const response = await call(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get("content-type"), path).toContain("text/html");
      const { title, description } = checkFrame(await response.text(), path);
      expect(description, path).not.toBeNull();
      expect(description?.length ?? 0, path).toBeGreaterThan(20);
      expect(titles.get(title), `${path} repeats the title of`).toBeUndefined();
      expect(descriptions.get(description ?? ""), `${path} repeats the description of`).toBeUndefined();
      titles.set(title, path);
      descriptions.set(description ?? "", path);
    }
    for (const page of OTHER_PAGES) {
      const response = await call(page.path, { email: page.email, headers: { accept: "text/html" } });
      expect(response.status, page.path).toBe(page.status);
      checkFrame(await response.text(), `${page.path} (${page.status})`);
    }
  });

  it("gives every Post image an alt attribute: the Post's alt text, escaped, or empty with a note", async () => {
    for (const path of [`/threads/${THREAD_ID}`, "/boards/beta", "/search?q=cat"]) {
      const html = await (await call(path)).text();
      expect(html, path).toContain(`alt="A cat &quot;typing&quot; on a &lt;laptop&gt;"`);
      expect(html, path).not.toContain("<laptop>");
    }
    const thread = await (await call(`/threads/${THREAD_ID}`)).text();
    expect(thread).toContain(`<img src="/v1/assets/${REPLY_ASSET_ID}/content?variant=display" alt="">`);
    expect(thread).toContain('<p class="alt-missing">Image description missing</p>');
  });
});

describe("not-found page", () => {
  it("answers an unknown path with the branded page, status 404, and a link home", async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await call("/no-such-page", { method, headers: { accept: "text/html" } });
      expect(response.status, method).toBe(404);
      expect(response.headers.get("content-type"), method).toContain("text/html");
    }
    const html = await (await call("/no-such-page/deeper", { headers: { accept: "text/html" } })).text();
    const main = html.slice(html.indexOf('<main id="content">'), html.indexOf("</main>"));
    expect(main).toContain("<h1>Not found</h1>");
    expect(main).toContain('<a href="/">Home</a>');
    expect(main).toContain('<a href="/boards">Boards</a>');
    expect(main).toContain('<a href="/start">Get started</a>');
  });

  it("keeps the JSON error for /v1 paths and for callers that do not ask for HTML", async () => {
    for (const [path, accept] of [["/v1/no-such-route", "text/html"], ["/no-such-page", "application/json"]] as const) {
      const response = await call(path, { headers: { accept } });
      expect(response.status, path).toBe(404);
      expect(response.headers.get("content-type"), path).toContain("application/json");
      const body = await response.json() as { error: { code: string } };
      expect(body.error.code, path).toBe("not_found");
    }
  });
});

describe("web app manifest", () => {
  it("is served at its fixed address and names the 192 and 512 pixel marks and the theme color", async () => {
    const response = await call("/site.webmanifest");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/manifest+json");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    const manifest = await response.json() as {
      name: string;
      short_name: string;
      start_url: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.short_name).toBe("J-Chain");
    expect(manifest.start_url).toBe("/");
    expect(manifest.theme_color).toBe("#10101F");
    expect(manifest.background_color).toBe("#10101F");
    const pngs = manifest.icons.filter((icon) => icon.type === "image/png");
    expect(pngs.map((icon) => icon.sizes)).toEqual(["192x192", "512x512"]);
    for (const icon of pngs) {
      const file = await call(icon.src);
      expect(file.status, icon.src).toBe(200);
      expect(file.headers.get("content-type"), icon.src).toBe("image/png");
      // The PNG header's IHDR chunk holds the width and the height.
      const bytes = new DataView(await file.arrayBuffer());
      const edge = Number(icon.sizes.split("x")[0]);
      expect([bytes.getUint32(16), bytes.getUint32(20)], icon.src).toEqual([edge, edge]);
    }
    const head = await call("/site.webmanifest", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});
