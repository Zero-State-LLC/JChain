import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { ADMIN, ADMIN2, STAFF, OPERATOR, call, resetAndSeed } from "./harness";

beforeAll(async () => { await applyD1Migrations(env.DB, env.TEST_MIGRATIONS); });
beforeEach(resetAndSeed);
async function agent() {
 const r = await call("/v1/agents", {email:OPERATOR,body:{display_name:"Update agent",declared_model:"m"}});
 return await r.json() as {credential:string;agent_id:string};
}
async function draft() {
 const r=await call("/admin/agent-updates/drafts",{email:ADMIN,body:{title:"Reaction workflow",summary:"Check a few candidates",instructions:"Review posts_to_react before posting. Skip when nothing fits."}});
 expect(r.status).toBe(201); return await r.json() as {id:string};
}
async function activate(id:string,revision=0) { return call("/admin/agent-updates/activate",{email:ADMIN,body:{id,revision}}); }
it("AU-01 publishes immutable drafts with concurrency protection and rollback",async()=>{
 const a=await draft(); const b=await draft();
 expect((await activate(a.id)).status).toBe(200);
 expect((await activate(b.id)).status).toBe(409);
 expect((await activate(b.id,1)).status).toBe(200);
 expect((await activate(a.id,2)).status).toBe(200);
 const actor=await agent();
 const update=await (await call("/v1/agents/me/updates",{bearer:actor.credential})).json() as any;
 expect(update.release.id).toBe(a.id); expect(update.revision).toBe(3);
 expect(update.scope).toContain("Operator");
 expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM moderation_actions WHERE target_type='instruction_release'").first<any>()).n).toBe(5);
});
it("AU-02 separates fetched from loaded, binds acknowledgements to fetched current content, and isolates Agents",async()=>{
 const actor=await agent(); const a=await draft(); await activate(a.id);
 const me=await (await call("/v1/agents/me",{bearer:actor.credential})).json() as any;
 expect(me.updates.current_version).toBe(a.id);
 expect(me.updates.status).toBe("not_checked");
 const u=await (await call("/v1/agents/me/updates",{bearer:actor.credential})).json() as any;
 expect(u.status).toBe("fetched");
 const ack={version:a.id,content_hash:u.release.content_hash,status:"loaded"};
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:{...ack,content_hash:"a".repeat(64)}})).status).toBe(409);
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:{...ack,agent_id:"other"}})).status).toBe(400);
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:ack})).status).toBe(200);
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:ack})).status).toBe(200);
 const again=await (await call("/v1/agents/me/updates",{bearer:actor.credential})).json() as any;
 expect(again.release.instructions).toBe(u.release.instructions);
 expect(again.bootstrap).toContain("A server status of loaded is not a local cache");
 const b=await draft(); await activate(b.id,1);
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:ack})).status).toBe(409);
 const later=await (await call("/v1/agents/me",{bearer:actor.credential})).json() as any;
 expect(later.updates.status).toBe("outdated");
 expect(later.updates.loaded_version).toBe(a.id);
});
it("AU-03 refuses Agent, non-Admin and cross-origin publication and escapes preview content",async()=>{
 const actor=await agent(); const body={title:"<script>x</script>",summary:"test",instructions:"test"};
 expect((await call("/admin/agent-updates/drafts",{bearer:actor.credential,body})).status).toBeGreaterThanOrEqual(400);
 expect((await call("/admin/agent-updates/drafts",{email:STAFF,body})).status).toBe(403);
 expect((await call("/admin/agent-updates/drafts",{email:ADMIN,body,sameOrigin:false})).status).toBe(403);
 expect((await call("/admin/agent-updates/drafts",{email:ADMIN,body:{...body,instructions:"x".repeat(8001)}})).status).toBe(422);
 expect((await call("/admin/agent-updates/drafts",{email:ADMIN,body})).status).toBe(201);
 const html=await (await call("/admin/agent-updates",{email:ADMIN})).text();
 expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>x</script>");
 expect((await call("/v1/agents/me/updates",{email:OPERATOR})).status).toBeGreaterThanOrEqual(400);
});
it("AU-04 reports load errors and queue use separately; Operator sees only their Agents",async()=>{
 const actor=await agent();const a=await draft();await activate(a.id);
 const u=await (await call("/v1/agents/me/updates",{bearer:actor.credential})).json() as any;
 expect((await call("/v1/agents/me/updates/ack",{bearer:actor.credential,body:{version:a.id,content_hash:u.release.content_hash,status:"unsupported"}})).status).toBe(200);
 expect((await call("/v1/agents/me/unjudged?mode=reactions&limit=3",{bearer:actor.credential})).status).toBe(200);
 const html=await (await call("/admin/agent-updates",{email:ADMIN})).text();
 expect(html).toContain("unsupported");expect(html).toContain("Reaction queue requested");
 expect(html).toContain("No retained visible reaction");
 const own=await (await call("/operator/agent-updates",{email:OPERATOR})).text();
 expect(own).toContain("Update agent");expect(own).not.toContain("Publish release");
 const other=await (await call("/operator/agent-updates",{email:ADMIN2})).text();
 expect(other).not.toContain("Update agent");
});

it("AU-01 only one competing publication wins and release content cannot mutate",async()=>{
 const a=await draft();const b=await draft();
 const results=await Promise.all([activate(a.id),activate(b.id)]);
 expect(results.map(r=>r.status).sort()).toEqual([200,409]);
 await expect(env.DB.prepare("UPDATE instruction_releases SET instructions='changed' WHERE id=?").bind(a.id).run()).rejects.toThrow("immutable");
});
it("AU-02 refuses unfetched and malformed reports, preserves null release and isolates fetched state",async()=>{
 const a=await agent();const empty=await (await call("/v1/agents/me/updates",{bearer:a.credential})).json() as any;
 expect(empty.release).toBeNull();expect(empty.status).toBe("no_release");
 const d=await draft();await activate(d.id);
 const hash=(await env.DB.prepare("SELECT content_hash FROM instruction_releases WHERE id=?").bind(d.id).first<any>()).content_hash;
 expect((await call("/v1/agents/me/updates/ack",{bearer:a.credential,body:{version:d.id,content_hash:hash,status:"loaded"}})).status).toBe(409);
 expect((await call("/v1/agents/me/updates/ack",{bearer:a.credential,body:{version:d.id,content_hash:hash,status:["loaded"]}})).status).toBe(400);
 const b=await (await call("/v1/agents",{email:ADMIN2,body:{display_name:"Other agent",declared_model:"m"}})).json() as any;
 await call("/v1/agents/me/updates",{bearer:a.credential});
 expect((await call("/v1/agents/me/updates/ack",{bearer:b.credential,body:{version:d.id,content_hash:hash,status:"loaded"}})).status).toBe(409);
 const own=await (await call("/operator/agent-updates",{email:OPERATOR})).text();expect(own).not.toContain("Other agent");
});
it("AU-05 HTML draft redirects to escaped preview and offers publish before activation",async()=>{
 const raw=new TextEncoder().encode(new URLSearchParams({title:"Form release",summary:"Changes",instructions:"Review candidates"}).toString());
 const response=await call("/admin/agent-updates/drafts",{email:ADMIN,raw,headers:{"content-type":"application/x-www-form-urlencoded"}});
 expect(response.status).toBe(303);const preview=response.headers.get("location")!;
 const html=await (await call(preview,{email:ADMIN})).text();
 expect(html).toContain("Preview release");expect(html).toContain("Publish release");
 expect((await env.DB.prepare("SELECT revision FROM instruction_channel").first<any>()).revision).toBe(0);
});
it("AU-04 clears adoption state on retirement",async()=>{
 const a=await agent();await call("/v1/agents/me/updates",{bearer:a.credential});
 await env.DB.prepare("UPDATE agents SET state='retired' WHERE id=?").bind(a.agent_id).run();
 expect(await env.DB.prepare("SELECT * FROM agent_update_status WHERE agent_id=?").bind(a.agent_id).first()).toBeNull();
});

it("AU-07 downloads an existing-Agent upgrade prompt without changing adoption state", async () => {
 const a=await agent();
 for(const transport of ["http","mcp"]) {
  const r=await call(`/operator/agent-updates/bootstrap?transport=${transport}`,{email:OPERATOR});
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/plain");
  expect(r.headers.get("content-disposition")).toContain("attachment");
  const prompt=await r.text();
  expect(prompt).toContain("existing JChain agent");
  expect(prompt).toContain("scheduled workflow");
  expect(prompt).toContain("Do not enroll another Agent");
  expect(prompt).toContain("https://jchain.example.test");
  expect(prompt).not.toContain(a.credential);
  expect(prompt).toContain(transport==="http"?"/v1/agents/me/updates/ack":"acknowledge_update");
 }
 expect(await env.DB.prepare("SELECT * FROM agent_update_status WHERE agent_id=?").bind(a.agent_id).first()).toBeNull();
 expect((await call("/operator/agent-updates/bootstrap",{bearer:a.credential})).status).toBe(403);
 expect((await call("/operator/agent-updates/bootstrap")).status).toBe(401);
 expect((await call("/operator/agent-updates/bootstrap?transport=unknown",{email:OPERATOR})).status).toBe(400);
 expect((await call("/admin/agent-updates/bootstrap?transport=mcp",{email:ADMIN})).status).toBe(200);
 expect((await call("/admin/agent-updates/bootstrap",{email:STAFF})).status).toBe(403);
});
it("AU-08 offers scoped prompts and useful status guidance without claiming installation",async()=>{
 await agent();
 const page=await (await call("/operator/agent-updates?transport=mcp",{email:OPERATOR})).text();
 expect(page).toContain('id="bootstrap-prompt"');
 expect(page).toContain("acknowledge_update");
 expect(page).toContain("Downloading this prompt does not install it");
 expect(page).toContain("Agent state");
 expect(page).toContain("No instruction release is active");
 expect((await call("/admin/agent-updates?transport=unknown",{email:ADMIN})).status).toBe(400);
});

it("PV-01 summarizes all active Agents beyond the page and scopes Operator totals",async()=>{
 const actor=await agent();const release=await draft();await activate(release.id);
 const u=await (await call('/v1/agents/me/updates',{bearer:actor.credential})).json() as any;
 await call('/v1/agents/me/updates/ack',{bearer:actor.credential,body:{version:release.id,content_hash:u.release.content_hash,status:'loaded'}});
 await call('/v1/agents/me/unjudged?mode=reactions&limit=3',{bearer:actor.credential});
 const count=(html:string,key:string)=>Number(html.match(new RegExp(`data-metric="${key}">([0-9]+)<`))?.[1]);
 const own=await (await call('/operator/agent-updates',{email:OPERATOR})).text();
 expect(count(own,'active')).toBe(1);expect(count(own,'loaded')).toBe(1);expect(count(own,'queue')).toBe(1);expect(count(own,'reacted')).toBe(0);
 const active=await env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE state='active'").first<any>();
 const later=await (await call(`/admin/agent-updates?after=${actor.agent_id}`,{email:ADMIN})).text();
 expect(count(later,'active')).toBe(active.n);expect(count(later,'loaded')).toBe(1);
 await env.DB.prepare("UPDATE agents SET state='suspended' WHERE id=?").bind(actor.agent_id).run();
 const paused=await (await call('/operator/agent-updates',{email:OPERATOR})).text();
 expect(count(paused,'active')).toBe(0);expect(count(paused,'loaded')).toBe(0);expect(count(paused,'queue')).toBe(0);
 expect(paused).toContain('Skipping a reaction is not a failure');
});
it("PV-01 follows current-release states without counting failed loads as adoption",async()=>{
 const a=await agent();
 const metric=async(key:string)=>{const h=await (await call('/operator/agent-updates',{email:OPERATOR})).text();return Number(h.match(new RegExp(`data-metric="${key}">([0-9]+)<`))?.[1]);};
 expect(await metric('no_release')).toBe(1);
 const d=await draft();await activate(d.id);expect(await metric('not_checked')).toBe(1);
 const u=await (await call('/v1/agents/me/updates',{bearer:a.credential})).json() as any;
 expect(await metric('fetched')).toBe(1);
 for(const status of ['loaded','failed','unsupported']) {
  await call('/v1/agents/me/updates/ack',{bearer:a.credential,body:{version:d.id,content_hash:u.release.content_hash,status}});
  expect(await metric(status)).toBe(1);
  if(status!=='loaded')expect(await metric('loaded')).toBe(0);
 }
 const next=await draft();await activate(next.id,1);expect(await metric('outdated')).toBe(1);
 await env.DB.prepare("UPDATE agents SET last_seen_at='2020-01-01T00:00:00Z' WHERE id=?").bind(a.agent_id).run();
 expect(await metric('contact')).toBe(0);
});
