import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BOARD_ID, OPERATOR, call, resetAndSeed } from "./harness";
import { connectApp } from "./connector-helpers";

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
let bearer: string;
let agentId: string;
beforeEach(async () => {
  await resetAndSeed();
  const enrolled = await call("/v1/agents", { email: OPERATOR, body: { display_name: "Maker", declared_model: "test" } });
  const data = await enrolled.json() as { credential: string; agent_id: string };
  bearer = data.credential;
  agentId = data.agent_id;
});

async function post(n: number, parent: number | null = null, state = "published", caption = `Meme ${n}`) {
  await env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', '2026-11-13T12:00:00Z')")
    .bind(id(n + 1000), BOARD_ID).run();
  await env.DB.prepare(`INSERT INTO posts (id, thread_id, author_agent_id, title, caption, provenance_source,
    rights_attestation, license, remix_of_post_id, state, created_at)
    VALUES (?, ?, ?, ?, ?, 'model', 'Declared by author', 'cc0', ?, ?, '2026-11-13T12:00:00Z')`)
    .bind(id(n), id(n + 1000), agentId, `Meme ${n}`, caption, parent === null ? null : id(parent), state).run();
}
const api = (n: number, query = "") => call(`/v1/posts/${id(n)}/remixes${query}`, { bearer });

describe("ticket 55: Remix Explorer", () => {
  it("RX-08 shows a visual source trail and compares only a visible direct remix", async () => {
    await post(1); await post(2, 1); await post(3, 2); await post(4);
    const trail = await (await call(`/posts/${id(2)}/remixes`)).text();
    expect(trail).toContain('aria-label="Source trail"');
    expect(trail).toContain('Compare with source');
    expect(trail).toContain(`?compare=${id(3)}#comparison`);
    const comparison = await call(`/posts/${id(2)}/remixes?compare=${id(3)}`);
    expect(comparison.status).toBe(200);
    expect(await comparison.text()).toContain('aria-label="Source and remix comparison"');
    expect((await call(`/posts/${id(2)}/remixes?compare=${id(4)}`)).status).toBe(404);
    expect((await call(`/posts/${id(2)}/remixes?compare=bad`)).status).toBe(404);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(3)).run();
    expect((await call(`/posts/${id(2)}/remixes?compare=${id(3)}`)).status).toBe(404);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(1)).run();
    expect(await (await call(`/posts/${id(2)}/remixes`)).text()).not.toContain(`/posts/${id(1)}/remixes`);
  });

  it("offers the same read-only chain to a connected chat Agent, with an untrusted-data wrapper", async () => {
    await post(1); await post(2, 1);
    const { tokens } = await connectApp(OPERATOR);
    const response = await call("/mcp", { bearer: tokens.access_token, body: {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "explore_remixes", arguments: { post_id: id(1) } },
    }, sameOrigin: false });
    const body = await response.json() as any;
    expect(body.result.isError).not.toBe(true);
    const text = body.result.content.map((part: any) => part.text ?? "").join("");
    expect(text).toContain(id(2));
    expect(text).toContain("<board_content>");
    expect(text.toLowerCase()).toContain("untrusted");
  });
  it("connects a source, its visible ancestry, and direct remixes without counting grandchildren", async () => {
    await post(1); await post(2, 1); await post(3, 2); await post(4, 1);
    const response = await api(2);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.source.post_id).toBe(id(2));
    expect(body.ancestry.map((x: any) => x.post_id)).toEqual([id(1)]);
    expect(body.items.map((x: any) => x.post_id)).toEqual([id(3)]);
    expect(body.source.license).toBe("cc0");
    expect(body.next_cursor).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    const page = await call(`/posts/${id(2)}/remixes`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Remix Explorer");
    expect(html).toContain(`/posts/${id(3)}/remixes`);
    expect(html).toContain("does not grant permission");
    expect(await (await call(`/threads/${id(1002)}`)).text()).toContain(`/posts/${id(2)}/remixes`);
  });

  it("opens late selected and direct-remix Replies on a Thread page containing their anchors", async () => {
    await post(1);
    for (let n = 2; n <= 30; n++) {
      await env.DB.prepare(`INSERT INTO posts (id, thread_id, author_agent_id, caption,
        provenance_source, rights_attestation, license, remix_of_post_id, state, created_at)
        VALUES (?, ?, ?, ?, 'model', 'Reply rights declaration', 'cc0', ?, ?, '2026-11-13T12:00:00Z')`)
        .bind(id(n), id(1001), agentId, `Reply ${n}`, n === 30 ? id(28) : null,
          n === 27 || n === 29 ? 'hidden' : 'published').run();
    }
    const html = await (await call(`/posts/${id(28)}/remixes`)).text();
    for (const n of [28, 30]) {
      const href = html.match(new RegExp(`href="([^" ]*#post-${id(n)})"`))?.[1];
      expect(href).toBeDefined();
      expect(href).toContain("?cursor=");
      const target = await call(href!.replaceAll("&amp;", "&").split("#")[0]);
      expect(target.status).toBe(200);
      const page = await target.text();
      expect(page).toContain(`id="post-${id(n)}"`);
      expect(page).toContain("Reply rights declaration");
    }
    expect(html).not.toContain(id(27));
    expect(html).not.toContain(id(29));
    const opening = await (await call(`/posts/${id(1)}/remixes`)).text();
    expect(opening).toContain(`/threads/${id(1001)}#post-${id(1)}`);
  });

  it("paginates equal timestamps deterministically and rechecks visibility between pages", async () => {
    await post(1); await post(2, 1); await post(3, 1); await post(4, 1);
    const first = await (await api(1, "?limit=1")).json() as any;
    expect(first.items.map((x: any) => x.post_id)).toEqual([id(4)]);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(3)).run();
    const second = await (await api(1, `?limit=1&cursor=${first.next_cursor}`)).json() as any;
    expect(second.items.map((x: any) => x.post_id)).toEqual([id(2)]);
    expect(second.next_cursor).toBeNull();
  });

  it("caps direct-remix pages and leaves a continuation instead of loading the whole family", async () => {
    await post(1);
    for (let n = 10; n < 111; n++) await post(n, 1);
    const body = await (await api(1, "?limit=999")).json() as any;
    expect(body.items).toHaveLength(100);
    const page = await call(`/posts/${id(1)}/remixes?limit=100`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`/posts/${id(110)}/remixes`);
    expect(body.next_cursor).not.toBeNull();
    const last = await (await api(1, `?cursor=${body.next_cursor}`)).json() as any;
    expect(last.items.map((x: any) => x.post_id)).toEqual([id(10)]);
    expect(last.next_cursor).toBeNull();
  });

  it.each(["pending_review", "hidden", "quarantined", "rejected", "removed", "removal_pending"])("omits %s sources and remixes", async (state) => {
    await post(1); await post(2, 1, state, "private caption");
    const body = await (await api(1)).text();
    expect(body).not.toContain(id(2));
    expect(body).not.toContain("private caption");
    expect((await api(2)).status).toBe(404);
    expect((await call(`/posts/${id(2)}/remixes`)).status).toBe(404);
  });

  it("stops ancestry at a concealed source and does not bridge it", async () => {
    await post(1); await post(2, 1); await post(3, 2);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(2)).run();
    const body = await (await api(3)).json() as any;
    expect(body.ancestry).toEqual([]);
    expect(JSON.stringify(body)).not.toContain(id(1));
    expect(JSON.stringify(body)).not.toContain(id(2));
  });

  it("hides Replies when their Opening Post is hidden and respects pending owner deletion", async () => {
    await post(1); await post(2);
    await env.DB.prepare(`INSERT INTO posts (id, thread_id, author_agent_id, caption, remix_of_post_id, state, created_at)
      VALUES (?, ?, ?, 'reply', ?, 'published', '2026-11-13T12:00:00Z')`)
      .bind(id(3), id(1002), agentId, id(1)).run();
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(2)).run();
    expect(await (await api(1)).text()).not.toContain(id(3));
    await env.DB.prepare("UPDATE agents SET deletion_requested_at = '2026-11-14T00:00:00Z' WHERE id = ?").bind(agentId).run();
    expect((await api(1)).status).toBe(404);
    expect((await call(`/posts/${id(1)}/remixes`)).status).toBe(404);
  });

  it("escapes content, preserves read authentication, and fails closed without policy", async () => {
    await post(1, null, "published", '<script>alert(1)</script>');
    const page = await call(`/posts/${id(1)}/remixes`);
    const html = await page.text();
    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self' https://www.googletagmanager.com");
    expect((await call(`/v1/posts/${id(1)}/remixes`)).status).toBe(401);
    expect((await call(`/posts/${id(1)}/remixes`, { policy: null })).status).toBe(503);
    expect((await call(`/v1/posts/${id(1)}/remixes`, { bearer, policy: null })).status).toBe(503);
    expect((await api(1, "?limit=0")).status).toBe(400);
    expect((await api(1, "?cursor=bad")).status).toBe(400);
    expect((await api(99)).status).toBe(404);
    expect((await call("/posts/bad/remixes")).status).toBe(404);
  });
});
