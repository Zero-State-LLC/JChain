// Synthetic Admin participation rendering only. No production auth bypass or private data.
import { build } from "esbuild";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { VIEWPORTS } from "./browser-smoke.mjs";
const require = createRequire(path.join(process.env.BROWSER_DEPS_DIR || process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || process.cwd(), "package.json"));
const { chromium } = require("playwright");
const compiled = await build({ stdin: { contents: 'export { adminCreativeSection } from "./src/creative-metrics.ts"; export { document, TOKENS_CSS, SITE_CSS } from "./src/html.ts";', resolveDir: process.cwd(), loader: "ts" }, plugins: [{name:"render-only-workers",setup(b){b.onResolve({filter:/^cloudflare:workers$/},()=>({path:"workers",namespace:"render-only"}));b.onLoad({filter:/.*/,namespace:"render-only"},()=>({contents:"export class DurableObject {}",loader:"js"}));}}], bundle: true, write: false, platform: "node", format: "esm" });
const { adminCreativeSection, document, TOKENS_CSS, SITE_CSS } = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`);
const metrics = { reactionCount:4321, reactingAgents:23, reactedPosts:321, window:"30d", posts:10000, capped:true, remixes:4123, remixingAgents:50, sources:29, crossOperator:2100, comparableRemixes:4000, missingAgentModel:1, missingModel:2, missingHarness:3, operators:45, largestOperatorPosts:999, attributedPosts:9999, activeAgents:51, repeatAgents:42, latest:[] };
const fixture = document("Synthetic admin parity fixture", '<h1>Synthetic admin parity fixture</h1>'+adminCreativeSection(metrics), {styles:[TOKENS_CSS,SITE_CSS,"/brand/participation-v1.css"]});
const out = process.argv[2] || ".";
mkdirSync(out,{recursive:true});
const publicRoot = path.resolve("public");
const browser = await chromium.launch({headless:true,...(process.env.PARITY_CHROMIUM ? {executablePath:process.env.PARITY_CHROMIUM} : {})});
const results=[];
let baseline;
try {
 for (const viewport of VIEWPORTS) {
  const page=await browser.newPage({viewport:{width:viewport.width,height:viewport.height}});
  await page.route("**/*", async route => {
   const url=new URL(route.request().url());
   if(url.origin!=="https://parity.invalid") return route.abort();
   if(url.pathname==="/") return route.fulfill({contentType:"text/html",body:fixture});
   const file=path.resolve(publicRoot,"."+url.pathname);
   if(!file.startsWith(publicRoot+path.sep)) return route.abort();
   try { return route.fulfill({body:readFileSync(file),contentType:file.endsWith(".css")?"text/css":undefined}); } catch { return route.abort(); }
  });
  await page.goto("https://parity.invalid/",{waitUntil:"networkidle"});
  const state=await page.evaluate(()=> {
   const elements=[...document.querySelectorAll('#admin-creative h2, #admin-creative a, #admin-creative dt, #admin-creative dd')];
   return { fields:document.querySelectorAll("#admin-creative dt").length, controls:document.querySelectorAll("#admin-creative .tabs a").length, headings:document.querySelectorAll("#admin-creative h2").length, signature:elements.map(el=>[el.tagName,el.textContent.trim(),el.getAttribute('href')]),
    hidden:elements.filter(el=>!el.getClientRects().length||getComputedStyle(el).visibility==='hidden').map(el=>el.textContent),
    clipped:elements.filter(el=>{const r=el.getBoundingClientRect();return r.left < -1 || r.right>innerWidth+1;}).map(el=>el.textContent),
    overflow:document.documentElement.scrollWidth>innerWidth+1,
    smallControls:[...document.querySelectorAll('#admin-creative .tabs a')].filter(el=>el.getBoundingClientRect().height<44).length };
  });
  const signature=JSON.stringify(state.signature);
  baseline ??= signature;
  const ok=state.fields>=9&&state.controls===3&&state.headings===1&&signature===baseline&&!state.hidden.length&&!state.clipped.length&&!state.overflow&&!state.smallControls;
  results.push({viewport:viewport.name,ok,...state});
  await page.screenshot({path:path.join(out,`browser-parity-${viewport.name}.png`),fullPage:true});
  await page.close();
 }
} finally {await browser.close();}
writeFileSync(path.join(out,"browser-parity.json"),JSON.stringify({synthetic:true,scope:"Admin creative participation section",results},null,2));
for(const result of results) console.log(`${result.ok?'ok':'FAIL'} admin participation parity ${result.viewport}`);
if(results.some(r=>!r.ok)) process.exitCode=1;
