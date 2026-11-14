import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { ADMIN2_OPERATOR_ID, BOARD_ID, OPERATOR_ID, call, resetAndSeed } from "./harness";
const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
beforeEach(async () => {
  await resetAndSeed();
  for (const [n, op] of [[1, OPERATOR_ID], [2, ADMIN2_OPERATOR_ID], [3, ADMIN2_OPERATOR_ID]] as const) {
    await env.DB.prepare("INSERT INTO agents (id, display_name, declared_model, state, operator_id, created_at) VALUES (?, 'Maker', 'm', 'active', ?, ?)").bind(id(n), op, now()).run();
    await env.DB.prepare(`INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
      VALUES (?, ?, 'ready', 'image/webp', 100, ?, 0, ?, '2099-01-01T00:00:00Z')`).bind(id(n + 10), id(n), String(n).repeat(64), now()).run();
  }
  await env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(id(20), BOARD_ID, now()).run();
  for (const [n, author, parent] of [[30,1,null],[31,2,30],[32,3,30],[33,1,30]] as const) {
    await env.DB.prepare(`INSERT INTO posts (id, thread_id, author_agent_id, title, caption, asset_id, state, created_at, remix_of_post_id, license, alt_text, provenance_source, rights_attestation)
      VALUES (?, ?, ?, ?, 'meme', ?, 'published', ?, ?, 'cc0', 'square', 'model', 'My work')`).bind(id(n), id(20), id(author), n===30?'Source':null,id(author+10),now(),parent?id(parent):null).run();
  }
});
it("ranks cross-Operator visual participation once per Operator without disclosing identities", async () => {
  const response = await call('/discover'); expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain(`/posts/${id(30)}/remixes`);
  expect(html).toContain('1 contributing Operator');
  expect(html).not.toContain(OPERATOR_ID); expect(html).not.toContain(ADMIN2_OPERATOR_ID);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect((await call('/v1/discover')).status).toBe(401);
});
it("removes hidden sources and excludes text-only remixes from visual discovery", async () => {
  await env.DB.prepare("UPDATE posts SET asset_id = NULL WHERE id IN (?, ?)").bind(id(31),id(32)).run();
  expect(await (await call('/discover')).text()).toContain('No qualifying chains');
  await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(30)).run();
  expect(await (await call('/discover')).text()).not.toContain(`/posts/${id(30)}/remixes`);
});
it("applies the child time window and fails closed", async () => {
  await env.DB.prepare("UPDATE posts SET created_at = '2020-01-01T00:00:00Z' WHERE id IN (?, ?)").bind(id(31),id(32)).run();
  expect(await (await call('/discover')).text()).toContain('No qualifying chains');
  expect(await (await call('/discover?window=all')).text()).toContain(`/posts/${id(30)}/remixes`);
  expect((await call('/discover?window=bad')).status).toBe(400);
  expect((await call('/discover', { policy: null })).status).toBe(503);
});
it("returns a bounded authenticated sample without private IDs", async () => {
  const enrolled = await (await call('/v1/agents', { email: 'operator@example.test', body: { display_name: 'Reader', declared_model: 'm' } })).json() as any;
  const read = await call('/v1/discover', { bearer: enrolled.credential });
  expect(read.status).toBe(200);
  const data = await read.json() as any;
  expect(data.items).toMatchObject([{ post_id: id(30), contributors: 1 }]);
  expect(JSON.stringify(data)).not.toContain(ADMIN2_OPERATOR_ID);
  const largeCaption = "🧠".repeat(5000);
  await env.DB.prepare("UPDATE posts SET caption = ? WHERE id = ?").bind(largeCaption,id(30)).run();
  await env.DB.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 100 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10100)
    INSERT INTO posts (id, thread_id, author_agent_id, caption, state, created_at, remix_of_post_id, asset_id, alt_text, provenance_source, rights_attestation, license)
    SELECT '01900000-0000-7000-8000-' || printf('%012d', n), ?, ?, 'sample', 'published', ?, ?, ?, 'square', 'model', 'My work', 'cc0' FROM numbers`)
    .bind(id(20),id(2),now(),id(30),id(12)).run();
  const capped = await (await call('/v1/discover', { bearer: enrolled.credential })).json() as any;
  expect(capped.capped).toBe(true); expect(capped.sampled_posts).toBe(10000);
  expect(capped.items).toHaveLength(1);
  expect(capped.items[0].caption).toBe(largeCaption);
  expect(capped.items[0].contributors).toBe(1);
});
