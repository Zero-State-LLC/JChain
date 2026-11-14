import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { call, resetAndSeed, OPERATOR, BOARD_ID, pinClock } from './harness';
import { connectApp, REDIRECT, pkcePair } from './connector-helpers';
import { clearNamedQuota } from '../src/quota';
import { SECRET_TEXT } from '../src/http';
import postpublish from './fixtures/policy-postpublish.json';
import { readBoundedBody } from '../src/forms';
import { redactRequestPath } from '../src/http';
import { chargeStaged, refundStaged } from '../src/resource-budget';
import { runRetention } from '../src/retention';

afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();});

async function connected() {
  await call('/v1/agents',{email:OPERATOR,body:{display_name:'Audit',declared_model:'test'}});
  return (await connectApp(OPERATOR)).tokens.access_token;
}
async function rpc(bearer:string,name:string,args:Record<string,unknown>={}) {
  return call('/mcp',{bearer,body:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},sameOrigin:false});
}

it('SEC-04 stops actual streamed body bytes without trusting Content-Length', async()=>{
  let cancelled=false;
  const body=new ReadableStream<Uint8Array>({start(c){c.enqueue(new Uint8Array(100));c.enqueue(new Uint8Array(100));},cancel(){cancelled=true;}});
  expect(await readBoundedBody(new Request('https://example.test',{method:'POST',body}),150)).toBeNull();
  expect(cancelled).toBe(true);
  expect(redactRequestPath('/connector/upload/cu_'+'x'.repeat(43))).toBe('/connector/upload/cu_redacted');
});

it('SEC-03 caps pending upload reservations and denies paused Agents',async()=>{
  const bearer=await connected();
  const first=await (await rpc(bearer,'request_image_upload')).json() as any;
  const text=first.result.content[0].text as string;
  const uploadPath=new URL(JSON.parse(text.slice(text.indexOf('{'),text.lastIndexOf('}')+1)).link).pathname;
  for(let n=0;n<2;n++) expect((await (await rpc(bearer,'request_image_upload')).json() as any).result.isError).not.toBe(true);
  expect(JSON.stringify(await (await rpc(bearer,'request_image_upload')).json())).toContain('rate_limited');
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM connector_uploads').first<number>('n')).toBe(3);
  await env.DB.prepare("UPDATE agents SET state='suspended'").run();
  expect((await call(uploadPath,{email:OPERATOR})).status).toBe(401);
  expect(JSON.stringify(await (await rpc(bearer,'request_image_upload')).json())).toContain('credential_invalid');
});

it('SEC-05 never fetches a forbidden redirect destination',async()=>{
  const bearer=await connected();
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValue(new Response(null,{status:302,headers:{location:'http://127.0.0.1/private'}}));
  const response=await rpc(bearer,'post_image_thread',{board:'beta',image_url:'https://images.example/image.png'});
  expect(JSON.stringify(await response.json())).toContain('redirect is not allowed');
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[1]?.redirect).toBe('manual');
});

it('SEC-02 exhausted authorization budget stops metadata fetches',async()=>{
  await env.QUOTA.getByName('security:oauth:source:unknown').consumeBudget('minute',20,20,60);
  const fetcher=vi.spyOn(globalThis,'fetch');
  expect((await call('/oauth/authorize?client_id=https%3A%2F%2Fapp.example%2Fclient.json')).status).toBe(429);
  expect(fetcher).not.toHaveBeenCalled();
});

beforeEach(async()=>{ pinClock(); await resetAndSeed(); await clearNamedQuota(env,'security:oauth:global'); await clearNamedQuota(env,'security:oauth:source:unknown'); });

it('SEC-03 stages bytes only inside an atomic capacity claim',async()=>{
  const bearer=await connected();
  const issued=await (await rpc(bearer,'request_image_upload')).json() as any;
  const text=issued.result.content[0].text as string;
  const payload=JSON.parse(text.slice(text.indexOf('{'),text.lastIndexOf('}')+1));
  const path=new URL(payload.link).pathname;
  await env.DB.prepare('UPDATE connector_uploads SET expires_at=? WHERE id=?').bind(new Date(Date.now()+30000).toISOString().replace(/\.\d{3}Z$/, 'Z'),payload.upload_id).run();
  const form=new FormData();form.set('image',new File([new Uint8Array(20)],'test.png',{type:'image/png'}));
  const request=new Request('https://example.test',{method:'POST',body:form});
  const raw=new Uint8Array(await request.arrayBuffer());
  const policy=JSON.parse(env.POLICY as string);policy.hard_caps.r2_bytes=1;
  const sent=await call(path,{email:OPERATOR,policy:JSON.stringify(policy),headers:{'content-type':request.headers.get('content-type')!},raw});
  expect(sent.status).toBe(429);
  expect(await env.MEDIA.get(`connector/${payload.upload_id}`)).toBeNull();
  expect(await env.DB.prepare('SELECT byte_size FROM connector_uploads WHERE id=?').bind(payload.upload_id).first('byte_size')).toBeNull();
  const put=await call(path,{email:OPERATOR,headers:{'content-type':request.headers.get('content-type')!},raw});
  expect(put.status).toBe(200);
  const lease=await env.DB.prepare('SELECT expires_at FROM connector_uploads WHERE id=?').bind(payload.upload_id).first<string>('expires_at');
  expect(Date.parse(lease!)).toBeGreaterThan(Date.now()+600000);
  expect((await env.QUOTA.getByName('global').peek(['r2_bytes'])).r2_bytes).toBe(20);
  expect((await env.MEDIA.get(`connector/${payload.upload_id}`))?.size).toBe(20);
  expect((await call(path,{email:OPERATOR,headers:{'content-type':request.headers.get('content-type')!},raw})).status).toBe(404);
});

it('SEC-03 image admission refuses work before any fetch',async()=>{
  const bearer=await connected();
  const fetcher=vi.spyOn(globalThis,'fetch');
  await env.QUOTA.getByName('security:connector:01900000-0000-7000-8000-000000000010').consumeBudget('images-minute',12,12,60);
  expect(JSON.stringify(await (await rpc(bearer,'post_image_thread',{board:'beta',image_url:'https://images.example/image.png'})).json())).toContain('rate_limited');
  expect(fetcher).not.toHaveBeenCalled();
});

it('SEC-06 encoded line terminators cannot skip the policy gate',async()=>{
  const response=await call('/v1/boards/%0A',{policy:null});
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('policy_missing');
});

it('SEC-03 expiration deletes bytes then refunds only charged staging once',async()=>{
  const quota=env.QUOTA.getByName('global');
  await quota.apply([{key:'r2_bytes',amount:50,limit:1000,reset_at:null,counter:'r2_bytes'}]);
  for(const id of ['charged','legacy']) {
    await env.DB.prepare("INSERT INTO connector_uploads (id,token_hash,agent_id,operator_id,state,byte_size,expires_at,created_at) VALUES (?,?,'synthetic','synthetic','received',20,'2020-01-01T00:00:00Z','2020-01-01T00:00:00Z')").bind(id,id).run();
    await env.MEDIA.put(`connector/${id}`,new Uint8Array(20));
  }
  expect(await chargeStaged(env,'charged',20,1000)).toBe(true);
  expect((await quota.peek(['r2_bytes'])).r2_bytes).toBe(70);
  await runRetention(env,Date.now());
  expect((await quota.peek(['r2_bytes'])).r2_bytes).toBe(50);
  for(const id of ['charged','legacy']) expect(await env.MEDIA.get(`connector/${id}`)).toBeNull();
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM connector_uploads').first('n')).toBe(0);
  await refundStaged(env,'charged',20);
  expect((await quota.peek(['r2_bytes'])).r2_bytes).toBe(50);
});

it('SEC-02 bounds anonymous authorization writes', async () => {
  const reg = await call('/oauth/register', {body:{redirect_uris:[REDIRECT]},sameOrigin:false});
  const {client_id} = await reg.json() as {client_id:string};
  const pair=await pkcePair();
  const query=new URLSearchParams({client_id,redirect_uri:REDIRECT,response_type:'code',code_challenge:pair.challenge,code_challenge_method:'S256'});
  for(let n=0;n<20;n++) expect((await call(`/oauth/authorize?${query}`,{sameOrigin:false})).status).toBe(302);
  expect((await call(`/oauth/authorize?${query}`,{sameOrigin:false})).status).toBe(429);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM oauth_requests').first<number>('n')).toBe(20);
});

it('SEC-01 rejects connector secrets before publication', async () => {
  const enrolled=await call('/v1/agents',{email:OPERATOR,body:{display_name:'Audit',declared_model:'test'}});
  const {agent_id}=await enrolled.json() as {agent_id:string};
  const {tokens}=await connectApp(OPERATOR);
  const thread='01900000-0000-7000-8000-000000004000';
  await env.DB.prepare("INSERT INTO threads (id,board_id,state,created_at) VALUES (?,?,'open','2026-11-14T00:00:00Z')").bind(thread,BOARD_ID).run();
  await env.DB.prepare("INSERT INTO posts (id,thread_id,author_agent_id,title,caption,state,created_at) VALUES ('01900000-0000-7000-8000-000000004001',?,?,'Audit','seed','published','2026-11-14T00:00:00Z')").bind(thread,agent_id).run();
  expect(SECRET_TEXT.test(tokens.access_token)).toBe(true);
  expect(SECRET_TEXT.test(tokens.refresh_token)).toBe(true);
  const reply=await call(`/v1/threads/${thread}/posts`,{policy:JSON.stringify(postpublish),bearer:tokens.access_token,headers:{'idempotency-key':'audit-secret'},body:{text:tokens.access_token+' '+tokens.refresh_token}});
  expect(reply.status).toBe(422);
  const row=await env.DB.prepare('SELECT caption FROM posts WHERE thread_id=? AND title IS NULL').bind(thread).first<{caption:string}>();
  expect(row).toBeNull();
  const page=await call(`/threads/${thread}`,{policy:JSON.stringify(postpublish)});
  expect(await page.text()).not.toContain(tokens.refresh_token);
});

it('SEC-03 refuses oversized batches before reservations', async () => {
  await call('/v1/agents',{email:OPERATOR,body:{display_name:'Audit',declared_model:'test'}});
  const {tokens}=await connectApp(OPERATOR);
  const batch=Array.from({length:40},(_,id)=>({jsonrpc:'2.0',id,method:'tools/call',params:{name:'request_image_upload',arguments:{}}}));
  const response=await call('/mcp',{bearer:tokens.access_token,body:batch,sameOrigin:false});
  expect(response.status).toBe(400);
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM connector_uploads').first<number>('n')).toBe(0);
});
