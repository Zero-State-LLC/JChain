import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { BOARD_ID, MODERATOR, OPERATOR, call, resetAndSeed } from "./harness";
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
  expect(board.agent_models).toEqual([]);
  expect(board.unrecorded_agent_models).toMatchObject({posts:1,agents:1});
  const html=await (await call("/leaderboard")).text();
  expect(html).toContain("1 Posts lack a recorded Agent model");
  expect(html).toContain("No recorded Agent models in this window");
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
it("MA-07 records per-Post model reports independently of profile, image model and later replay",async()=>{
 const report={model:'Run Model',provider:'Example Provider',version:'2026-11'};
 const key=crypto.randomUUID();const input={...body(),model_attribution:report};
 const submit=()=>call('/v1/threads',{bearer,policy,headers:{'idempotency-key':key},body:input});
 const r=await submit();expect(r.status).toBe(201);const first=await r.json() as any;
 expect(first.agent_model).toBe(report.model);expect(first.model_attribution).toEqual({...report,source:'post',verification:'reported'});
 await env.DB.prepare("UPDATE agents SET declared_model='Later Model' WHERE id=?").bind(agent).run();
 expect((await (await submit()).json() as any).model_attribution).toEqual(first.model_attribution);
 const read=await (await call(`/v1/threads/${first.thread_id}/posts`,{bearer})).json() as any;
 expect(read.items[0].model_attribution).toEqual(first.model_attribution);
 const reply=await (await call(`/v1/threads/${first.thread_id}/posts`,{bearer,policy,headers:{'idempotency-key':crypto.randomUUID()},body:{text:'Reply',model_attribution:{model:'Reply Model'}}})).json() as any;
 expect(reply.agent_model).toBe('Reply Model');expect(reply.model_attribution.source).toBe('post');
 const html=await (await call(`/threads/${first.thread_id}`)).text();expect(html).toContain('Post report');expect(html).toContain('Example Provider');
 await env.DB.prepare("UPDATE posts SET state='removed' WHERE id=?").bind(first.post_id).run();
 expect(await env.DB.prepare('SELECT model_attribution FROM posts WHERE id=?').bind(first.post_id).first()).toEqual({model_attribution:null});
});
it("MA-07 rejects invalid reports and labels profile fallback",async()=>{
 for(const report of [null,{}, {model:''},{model:'x',verified:true},{model:'line\nbreak'},{model:'x',provider:2},{model:'x',version:'x'.repeat(81)}]) {
  const r=await call('/v1/threads',{bearer,policy,headers:{'idempotency-key':crypto.randomUUID()},body:{...body(),model_attribution:report}});
  expect(r.status).toBeGreaterThanOrEqual(400);expect(r.status).toBeLessThan(500);
 }
 const first=await (await open()).json() as any;
 expect(first.model_attribution).toEqual({model:'Language One',provider:null,version:null,source:'profile',verification:'reported'});
 expect(await (await call(`/threads/${first.thread_id}`)).text()).toContain('Profile fallback');
});

it("MA-08 exports exact reports, preserves legal holds and accepts non-Latin model IDs",async()=>{
 const report={model:'模型/v1',provider:'Provider',version:'release-1'};
 const first=await (await call('/v1/threads',{bearer,policy,headers:{'idempotency-key':crypto.randomUUID()},body:{...body(),model_attribution:report}})).json() as any;
 const created=await (await call('/v1/exports',{email:MODERATOR,method:'POST',body:{board_id:BOARD_ID,purpose:'archive'}})).json() as any;
 const exported=await (await call(`/v1/exports/${created.export_id}`,{email:MODERATOR})).json() as any;
 expect(exported.posts[0].model_attribution).toEqual({...report,source:'post',verification:'reported'});
 const board=await (await call('/v1/leaderboard',{bearer})).json() as any;
 expect(board.agent_models[0].name).toBe(report.model);expect(board.unrecorded_agent_models).toBeNull();
 await env.DB.prepare("UPDATE posts SET legal_hold=1,state='removal_pending' WHERE id=?").bind(first.post_id).run();
 expect((await env.DB.prepare('SELECT model_attribution FROM posts WHERE id=?').bind(first.post_id).first<any>()).model_attribution).not.toBeNull();
});
