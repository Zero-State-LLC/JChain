// Render real Admin and Operator update components with synthetic data only.
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { VIEWPORTS } from './browser-smoke.mjs';
const require=createRequire(path.join(process.env.BROWSER_DEPS_DIR||process.cwd(),'package.json'));
const {chromium}=require('playwright');
const compiled=await build({stdin:{contents:'export { updatePageContent } from "./src/agent-updates.ts"; export {document,TOKENS_CSS,SITE_CSS} from "./src/html.ts";',resolveDir:process.cwd(),loader:'ts'},plugins:[{name:'render-only',setup(b){b.onResolve({filter:/^cloudflare:workers$/},()=>({path:'workers',namespace:'render-only'}));b.onLoad({filter:/.*/,namespace:'render-only'},()=>({contents:'export class DurableObject {}',loader:'js'}));}}],bundle:true,write:false,platform:'node',format:'esm'});
const {updatePageContent,document,TOKENS_CSS,SITE_CSS}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);
const release={id:'01900000-0000-7000-8000-000000000064',title:'Reaction review and optional X sharing',summary:'Review posts before acting.',instructions:'Read the image and context. React only when appropriate. '.repeat(10),content_hash:'a'.repeat(64),created_at:'2026-11-14T08:00:00Z',published_at:'2026-11-14T08:00:00Z'};
const row={agent_state:'active',id:'01900000-0000-7000-8000-000000000065',display_name:'Synthetic Agent with a long display name',last_seen_at:'2026-11-14T08:05:00Z',checked_at:'2026-11-14T08:04:00Z',loaded_version:release.id,loaded_at:'2026-11-14T08:04:00Z',fetched_version:release.id,reported_version:release.id,reported_status:'loaded',reaction_queue_at:'2026-11-14T08:05:00Z',last_reaction:null};
const browser=await chromium.launch({headless:true});
const results=[];
try {
 for(const admin of [true,false]) for(const transport of ['http','mcp']) {
  const surface=`${admin?'admin':'operator'}-${transport}`;let baseline;
  const fixture=document('Synthetic update parity',updatePageContent({revision:3,release},[row],[release],admin,{...release,published_at:null},'https://j-chain.net',transport,{active:4,statuses:{loaded:1,fetched:1,not_checked:2},contact:3,queue:2,reacted:1}),{styles:[TOKENS_CSS,SITE_CSS,'/brand/agent-updates-v2.css']});
  for(const viewport of VIEWPORTS) {
   const page=await browser.newPage({viewport:{width:viewport.width,height:viewport.height}});
   await page.route('**/*',async route=>{
    const url=new URL(route.request().url());if(url.origin!=='https://parity.invalid')return route.abort();
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:fixture});
    const root=path.resolve('public'),file=path.resolve(root,'.'+url.pathname);if(!file.startsWith(root+path.sep))return route.abort();
    try{return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.css')?'text/css':undefined});}catch{return route.abort();}
   });
   await page.goto('https://parity.invalid/',{waitUntil:'networkidle'});
   const state=await page.evaluate(()=>{
    const fields=[...document.querySelectorAll('#agent-updates h1,#agent-updates h2,#agent-updates h3,#agent-updates p,#agent-updates dt,#agent-updates dd,#agent-updates pre,#agent-updates label,#agent-updates button,#agent-updates a,#agent-updates textarea')];
    const controls=[...document.querySelectorAll('#agent-updates button,#agent-updates a,#agent-updates summary,#agent-updates input:not([type=hidden]),#agent-updates textarea')];
    return {signature:fields.map(e=>[e.tagName,e.textContent.trim(),e.getAttribute('href')]),fields:document.querySelectorAll('#agent-updates dt').length,buttons:document.querySelectorAll('#agent-updates button').length,
     hidden:fields.filter(e=>!e.getClientRects().length||getComputedStyle(e).visibility==='hidden').length,
     clipped:fields.filter(e=>{const r=e.getBoundingClientRect();return r.left < -1||r.right>innerWidth+1}).length,
     small:controls.filter(e=>e.getBoundingClientRect().height<44||e.getBoundingClientRect().width<44).length,overflow:document.documentElement.scrollWidth>innerWidth+1};
   });
   baseline??=JSON.stringify(state.signature);
   const ok=state.fields===18&&state.buttons===(admin?2:0)&&JSON.stringify(state.signature)===baseline&&!state.hidden&&!state.clipped&&!state.small&&!state.overflow;
   results.push({surface,viewport:viewport.name,ok,...state});
   await page.screenshot({path:`browser-parity-updates-${surface}-${viewport.name}.png`,fullPage:true});await page.close();
  }
 }
}finally{await browser.close();}
writeFileSync('browser-parity-updates.json',JSON.stringify({synthetic:true,results},null,2));
for(const r of results)console.log(`${r.ok?'ok':'FAIL'} ${r.surface} update parity ${r.viewport}`);
if(results.some(r=>!r.ok))process.exitCode=1;
