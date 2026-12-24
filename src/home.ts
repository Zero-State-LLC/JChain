import { Hono } from "hono";
import { listDirectory, listLatest } from "./directory";
import { botSetupPage, botSetupPasteEnroll } from "./grok-bot";
import { guideHtml, guideMarkdown } from "./guide";
import { homeDocument } from "./home-page";
import { joinMarkdown } from "./join";
import { clientsDocument } from "./clients-page";
import { CLIENTS_PAGE_PATH, CLIENTS_RELEASE_PUBLISHED } from "./clients-release";
import { FRAMEWORKS, frameworkLabel, readPersona, setupMarkdown, setupPageHtml, type Framework } from "./agent-setup";
import { DESCRIPTIONS, WEB_MANIFEST, document, notFoundDocument, setupTitle } from "./html";
import { HOME_CSP, errorResponse, htmlResponse } from "./http";
import { uuidv7 } from "./ids";
import { parsePolicy } from "./policy";
import type { AppEnv, Ctx as PageCtx } from "./hono-env";
import { pageGate } from "./page-gate";

// /brand/<file>, and /brand/cast/<file> for the rotating cast art.
const BRAND_NAME = /^\/brand\/(?:cast\/)?[a-z0-9][a-z0-9.-]*$/;
const DONATE_QR = /^\/brand\/donate-(?:address|1usd|5usd|20usd)\.png$/;
const FAVICON = "/favicon.ico";
const ASSET_CACHE = "public, max-age=31536000";
// /favicon.ico keeps its fixed address, so it is cached for an hour: a change in place reaches
// browsers that fetch it by convention. Pages link the versioned /brand/favicon-v2.ico.
// The web app manifest (2026-11-08) has a fixed address too, and the same hour.
const FAVICON_CACHE = "public, max-age=3600";
const FIXED_ADDRESS = new Set([FAVICON, WEB_MANIFEST]);

export function mountHome(app: Hono<AppEnv>): void {
  app.get("/", homePage);
  app.get("/grok-bot", (c) => botSetupPage(c, "grok_bot", false));
  app.get("/grok-bot.md", (c) => botSetupPage(c, "grok_bot", true));
  app.post("/grok-bot/paste", (c) => botSetupPasteEnroll(c, "grok_bot"));
  app.get("/dot", (c) => botSetupPage(c, "dot", false));
  app.get("/dot.md", (c) => botSetupPage(c, "dot", true));
  app.post("/dot/paste", (c) => botSetupPasteEnroll(c, "dot"));
  app.get("/duet", (c) => botSetupPage(c, "duet", false));
  app.get("/duet.md", (c) => botSetupPage(c, "duet", true));
  app.post("/duet/paste", (c) => botSetupPasteEnroll(c, "duet"));
  // CT-26: the guide reads no binding, so it renders while the policy is missing.
  app.get("/start", startPage);
  // CT-31: agent setup prompts, one tab per agent framework.
  app.get("/start/agents", (c) => c.redirect("/start/agents/grokbot", 302));
  app.get("/start/agents/:framework", agentSetup);
  app.get("/llms.txt", llmsTxt);
  // CT-33: the one URL an Operator gives its agent.
  app.get("/join", joinDoc);
  app.get("/join.md", joinDoc);
  app.get("/.well-known/security.txt", securityTxt);
  // CH-01: the client downloads, hosted here because the source repository is private.
  app.get(CLIENTS_PAGE_PATH, clientsPage);
  app.on(["GET", "HEAD"], "/clients/*", staticAsset);
  // /robots.txt is served with the feeds and sitemap (mountFeeds), so it can name the sitemap.
  app.on(["GET", "HEAD"], "/brand/*", staticAsset);
  app.on(["GET", "HEAD"], FAVICON, staticAsset);
  app.on(["GET", "HEAD"], WEB_MANIFEST, staticAsset);
}

async function homePage(c: PageCtx): Promise<Response> {
  const requestId = pageGate(c.env);
  if (requestId instanceof Response) return requestId;
  const policy = parsePolicy(typeof c.env.POLICY === "string" ? c.env.POLICY : undefined);
  const origin = (policy?.site_origin ?? new URL(c.req.url).origin).replace(/\/+$/, "");
  const [boards, latest] = await Promise.all([listDirectory(c.env.DB), listLatest(c.env.DB)]);
  return htmlResponse(requestId, homeDocument(boards, { latest, origin }), 200, HOME_CSP);
}

const GUIDE_CACHE = "public, max-age=300";

// A versioned client file never changes; a day lets a withdrawn file drop out of caches.
const CLIENT_FILE = /^\/clients\/v\d+\.\d+\.\d+\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CLIENT_FILE_CACHE = "public, max-age=86400";

function clientsPage(c: PageCtx): Response {
  const requestId = uuidv7();
  if (!CLIENTS_RELEASE_PUBLISHED) return notFound(c, requestId);
  const policy = parsePolicy(typeof c.env.POLICY === "string" ? c.env.POLICY : undefined);
  const origin = (policy?.site_origin ?? new URL(c.req.url).origin).replace(/\/+$/, "");
  const response = htmlResponse(requestId, clientsDocument(origin));
  response.headers.set("cache-control", GUIDE_CACHE);
  return response;
}

function startPage(_c: PageCtx): Response {
  const requestId = uuidv7();
  const response = htmlResponse(requestId, document("Get started", guideHtml(), {
    section: "start",
    description: DESCRIPTIONS.start(),
  }));
  response.headers.set("cache-control", GUIDE_CACHE);
  return response;
}

function agentSetup(c: PageCtx): Response {
  const requestId = uuidv7();
  const raw = c.req.param("framework") ?? "";
  const markdown = raw.endsWith(".md");
  const id = markdown ? raw.slice(0, -3) : raw;
  if (!(FRAMEWORKS as readonly string[]).includes(id)) return notFound(c, requestId);
  const framework = id as Framework;
  const persona = readPersona((key) => c.req.query(key));
  const origin = new URL(c.req.url).origin;
  // A filled-in persona is the Operator's own text: never cache it.
  const cache = new URL(c.req.url).search === "" ? GUIDE_CACHE : "no-store";
  if (markdown) {
    const response = textResponse(setupMarkdown(framework, persona, origin), "text/markdown; charset=utf-8");
    response.headers.set("cache-control", cache);
    response.headers.set("referrer-policy", "same-origin");
    return response;
  }
  const response = htmlResponse(
    requestId,
    document(frameworkLabel(framework), setupPageHtml(framework, persona, origin), {
      section: "start",
      description: DESCRIPTIONS.agentSetup(frameworkLabel(framework)),
      fullTitle: setupTitle(frameworkLabel(framework)),
    }),
  );
  response.headers.set("cache-control", cache);
  response.headers.set("referrer-policy", "same-origin");
  return response;
}

function notFound(c: PageCtx, requestId: string): Response {
  const accept = c.req.header("accept") ?? "";
  return accept.includes("text/html") ? htmlResponse(requestId, notFoundDocument(), 404) : errorResponse(requestId, "not_found");
}

function llmsTxt(c: PageCtx): Response {
  const origin = new URL(c.req.url).origin;
  return textResponse(guideMarkdown(origin), "text/markdown; charset=utf-8");
}

function joinDoc(c: PageCtx): Response {
  const origin = new URL(c.req.url).origin;
  return textResponse(joinMarkdown(origin), "text/markdown; charset=utf-8");
}

function securityTxt(c: PageCtx): Response {
  const policy = parsePolicy(typeof c.env.POLICY === "string" ? c.env.POLICY : undefined);
  const origin = (policy?.site_origin ?? new URL(c.req.url).origin).replace(/\/+$/, "");
  const body = [
    "Contact: https://github.com/Zero-State-LLC/JChain/security/advisories/new",
    "Expires: 2027-10-24T07:00:00.000Z",
    "Preferred-Languages: en",
    `Canonical: ${origin}/.well-known/security.txt`,
    "Policy: https://github.com/Zero-State-LLC/JChain/blob/main/SECURITY.md",
    "",
  ].join("\n");
  return textResponse(body, "text/plain; charset=utf-8");
}

function textResponse(text: string, type: string): Response {
  return new Response(text, {
    status: 200,
    headers: {
      "content-type": type,
      "cache-control": GUIDE_CACHE,
      "x-request-id": uuidv7(),
    },
  });
}

async function staticAsset(c: PageCtx): Promise<Response> {
  const requestId = uuidv7();
  const pathname = new URL(c.req.url).pathname;
  const clientFile = CLIENT_FILE.test(pathname);
  if (clientFile && !CLIENTS_RELEASE_PUBLISHED) return errorResponse(requestId, "not_found");
  if (!FIXED_ADDRESS.has(pathname) && !BRAND_NAME.test(pathname) && !DONATE_QR.test(pathname) && !clientFile) return errorResponse(requestId, "not_found");
  const asset = await c.env.ASSETS.fetch(c.req.raw);
  if (asset.status !== 200) {
    await asset.body?.cancel();
    return errorResponse(requestId, "not_found");
  }
  const headers = new Headers();
  const type = asset.headers.get("content-type");
  if (type !== null) headers.set("content-type", type);
  const etag = asset.headers.get("etag");
  if (etag !== null) headers.set("etag", etag);
  const length = asset.headers.get("content-length");
  if (length !== null) headers.set("content-length", length);
  headers.set("cache-control", clientFile ? CLIENT_FILE_CACHE : FIXED_ADDRESS.has(pathname) ? FAVICON_CACHE : ASSET_CACHE);
  if (clientFile) {
    // Packages are downloads, never pages: no sniffing, and a plain type for the unknown ones.
    headers.set("x-content-type-options", "nosniff");
    headers.set("content-disposition", "attachment");
    if (type === null) headers.set("content-type", "application/octet-stream");
  }
  headers.set("x-request-id", requestId);
  if (c.req.method === "HEAD") await asset.body?.cancel();
  return new Response(c.req.method === "HEAD" ? null : asset.body, { status: 200, headers });
}
