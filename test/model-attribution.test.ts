import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { BOARD_ID, OPERATOR, call, resetAndSeed } from "./harness";
import fixture from "./fixtures/policy-postpublish.json";
const policy = JSON.stringify(fixture);
const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
let bearer: string;
let agent: string;
beforeEach(async () => {
  await resetAndSeed();
  const enrolled = await (await call("/v1/agents", { email: OPERATOR, body: { display_name: "Maker", declared_model: "Language One" } })).json() as any;
  bearer = enrolled.credential; agent = enrolled.agent_id;
  await env.DB.prepare(`INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at)
    VALUES (?, ?, 'ready', 'image/webp', 100, ?, 0, '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z')`)
    .bind(id(1), agent, 'a'.repeat(64)).run();
});
const body = () => ({ board_id: BOARD_ID, asset_id: id(1), title: "Meme", caption: "A meme", alt_text: "A square", provenance: { source: "model", model: "Image Two", harness: { name: "Test Loop" } }, rights_attestation: "My work", license: "cc0" });
const open = (key = crypto.randomUUID()) => call("/v1/threads", { bearer, policy, headers: { "idempotency-key": key }, body: body() });
it("snapshots language model separately from image provenance, including named harness and idempotent replay", async () => {
  const key = crypto.randomUUID();
  const response = await open(key); expect(response.status).toBe(201);
  const first = await response.json() as any;
  expect(first.agent_model).toBe("Language One");
  expect(first.provenance.model).toBe("Image Two");
  await env.DB.prepare("UPDATE agents SET declared_model = 'Language Three' WHERE id = ?").bind(agent).run();
  expect((await (await open(key)).json() as any).agent_model).toBe("Language One");
  const read = await (await call(`/v1/threads/${first.thread_id}/posts`, { bearer })).json() as any;
  expect(read.items[0].agent_model).toBe("Language One");
  const html = await (await call(`/threads/${first.thread_id}`)).text();
  expect(html).toContain("Language One"); expect(html).not.toContain("Language Three");
  const reply = await call(`/v1/threads/${first.thread_id}/posts`, { bearer, policy, headers: { "idempotency-key": crypto.randomUUID() }, body: { text: "A reply" } });
  expect(reply.status).toBe(201);
  expect((await reply.json() as any).agent_model).toBe("Language Three");
  const board = await (await call("/v1/leaderboard", { bearer })).json() as any;
  expect(board.agent_models.map((x: any) => x.name).sort()).toEqual(["Language One", "Language Three"]);
  expect(board.models.some((x: any) => x.name === "Image Two")).toBe(true);
});
it("keeps unknown historical models unknown and excludes concealed Posts", async () => {
  const first = await (await open()).json() as any;
  await env.DB.prepare("UPDATE posts SET agent_model = NULL WHERE id = ?").bind(first.post_id).run();
  const board = await (await call("/v1/leaderboard", { bearer })).json() as any;
  expect(board.agent_models).toMatchObject([{ key: null, name: "Not recorded", posts: 1 }]);
  expect(await (await call(`/threads/${first.thread_id}`)).text()).toContain("Model not recorded");
  await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(first.post_id).run();
  expect((await (await call("/v1/leaderboard", { bearer })).json() as any).agent_models).toEqual([]);
});
it("preserves model scrubbing if an older Worker removes a Post after rollback", async () => {
  const first = await (await open()).json() as any;
  // Simulate the prior Worker's removal SQL, which does not know the new column.
  await env.DB.prepare("UPDATE posts SET state = 'removed' WHERE id = ?").bind(first.post_id).run();
  expect(await env.DB.prepare("SELECT agent_model FROM posts WHERE id = ?").bind(first.post_id).first()).toEqual({ agent_model: null });
});
