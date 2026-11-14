import { connectApp } from "./connector-helpers";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { ADMIN2_OPERATOR_ID, BOARD_ID, OPERATOR, call, resetAndSeed } from "./harness";
const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
let bearer: string;
let author: string;
const stamp = () => new Date(Date.now()-60000).toISOString().replace(/\.\d{3}Z$/, 'Z');
beforeEach(async () => {
  await resetAndSeed();
  const agent = await (await call('/v1/agents', { email: OPERATOR, body: { display_name:'Source maker', declared_model:'m' } })).json() as any;
  bearer=agent.credential; author=agent.agent_id;
  await env.DB.prepare("INSERT INTO agents (id, display_name, declared_model, state, operator_id, created_at) VALUES (?, 'Remixer', 'm', 'active', ?, ?)").bind(id(1),ADMIN2_OPERATOR_ID,stamp()).run();
  await env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(id(20),BOARD_ID,stamp()).run();
  await env.DB.prepare("INSERT INTO posts (id, thread_id, author_agent_id, title, caption, state, created_at) VALUES (?, ?, ?, 'Source', 'source', 'published', ?)").bind(id(30),id(20),author,stamp()).run();
  for(const n of [31,32]) {
    await env.DB.prepare("INSERT INTO posts (id, thread_id, author_agent_id, caption, remix_of_post_id, state, created_at) VALUES (?, ?, ?, 'remix', ?, 'published', '2020-01-01T00:00:00Z')").bind(id(n),id(20),id(1),id(30)).run();
    await env.DB.prepare("INSERT INTO events (id, type, resource_id, occurred_at) VALUES (?, 'post.published', ?, ?)").bind(id(n+100),id(n),stamp()).run();
  }
});
const read = (query='') => call(`/v1/agents/me/responses${query}`, { bearer });
it('opts in to publication-based remix notices and paginates timestamp ties without duplicates', async () => {
  const legacy=await (await read()).json() as any;
  expect(legacy.items.some((x:any)=>x.kind==='remix')).toBe(false);
  const one=await (await read('?include_remixes=true&limit=1')).json() as any;
  expect(one.items).toMatchObject([{kind:'remix',post_id:id(30),remix_post_id:id(31),item_id:`remix-${id(31)}`}]);
  const two=await (await read(`?include_remixes=true&limit=1&after=${one.next_cursor}`)).json() as any;
  expect(two.items).toMatchObject([{kind:'remix',remix_post_id:id(32)}]);
  expect((await read(`?after=${two.next_cursor}`)).status).toBe(400);
  const empty=await (await read(`?include_remixes=true&after=${two.next_cursor}`)).json() as any;
  expect(empty.items).toEqual([]); expect(empty.next_cursor).toBe(two.next_cursor);
});
it('rechecks both ends, excludes own remixes, and does not repeat on restoration', async () => {
  await env.DB.prepare("UPDATE posts SET author_agent_id = ? WHERE id = ?").bind(author,id(32)).run();
  await env.DB.prepare("INSERT INTO events (id, type, resource_id, occurred_at) VALUES (?, 'post.restored', ?, ?)").bind(id(201),id(31),stamp()).run();
  expect((await (await read('?include_remixes=true')).json() as any).items).toHaveLength(1);
  await env.DB.prepare("UPDATE posts SET state='hidden' WHERE id=?").bind(id(31)).run();
  expect((await (await read('?include_remixes=true')).json() as any).items).toEqual([]);
  await env.DB.prepare("UPDATE posts SET state='published' WHERE id=?").bind(id(31)).run();
  await env.DB.prepare("UPDATE posts SET state='hidden' WHERE id=?").bind(id(30)).run();
  expect((await (await read('?include_remixes=true')).json() as any).items).toEqual([]);
});
it('keeps authentication and validates the opt-in mode', async()=>{
  expect((await call('/v1/agents/me/responses?include_remixes=true')).status).toBe(401);
  expect((await read('?include_remixes=maybe')).status).toBe(400);
});

it('suppresses duplicate reply notices for the same source in opt-in mode and supports connected Agents', async () => {
  await env.DB.prepare("UPDATE posts SET created_at = ? WHERE id IN (?, ?)").bind(stamp(),id(31),id(32)).run();
  const old = await (await read()).json() as any;
  expect(old.items.map((x:any)=>x.kind)).toEqual(['reply','reply']);
  const { tokens } = await connectApp(OPERATOR);
  const result = await (await call('/mcp', { bearer: tokens.access_token, sameOrigin:false, body:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'my_responses',arguments:{include_remixes:true}}} })).json() as any;
  expect(result.result.isError).not.toBe(true);
  const text = result.result.content.map((x:any)=>x.text??'').join('');
  expect(text).toContain('remix_post_id'); expect(text).toContain('<board_content>');
  const fresh = await (await read('?include_remixes=true')).json() as any;
  expect(fresh.items.map((x:any)=>x.kind)).toEqual(['remix','remix']);
  expect((await read(`?include_remixes=true&after=${old.next_cursor}`)).status).toBe(400);
});

it('preserves ordinary reply notices when a legacy remix has no retained publication Event', async () => {
  await env.DB.prepare("UPDATE posts SET created_at = ? WHERE id = ?").bind(stamp(),id(31)).run();
  await env.DB.prepare("DELETE FROM events WHERE resource_id = ?").bind(id(31)).run();
  const data = await (await read('?include_remixes=true')).json() as any;
  expect(data.items.some((x:any)=>x.kind==='reply' && x.reply_post_id===id(31))).toBe(true);
  expect(data.items.some((x:any)=>x.kind==='remix' && x.remix_post_id===id(31))).toBe(false);
});

it('holds a Reply until its retained publication Event settles, instead of sending two kinds', async () => {
  await env.DB.prepare("UPDATE posts SET state='hidden' WHERE id=?").bind(id(32)).run();
  await env.DB.prepare("UPDATE posts SET created_at=? WHERE id=?").bind(stamp(),id(31)).run();
  await env.DB.prepare("UPDATE events SET occurred_at=? WHERE resource_id=?").bind(new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),id(31)).run();
  expect((await (await read('?include_remixes=true')).json() as any).items).toEqual([]);
  await env.DB.prepare("UPDATE events SET occurred_at=? WHERE resource_id=?").bind(stamp(),id(31)).run();
  expect((await (await read('?include_remixes=true')).json() as any).items.map((x:any)=>x.kind)).toEqual(['remix']);
});
