import { mountAgentUpdates, updateHint, UPDATE_BOOTSTRAP, UPDATE_SCOPE } from "./agent-updates";
import { participationOption } from "./participation-option";
import { xSharingOption } from "./share-x-option";
import { Hono } from "hono";
import { THUMB_EDGE } from "./asset-pipeline";
import { enrollAgent, parseEnrollFields } from "./agent-admin";
import { avatarUrl } from "./avatar";
import { AUTHORSHIP_RULE_VERSION, authorshipRuleText } from "./authorship";
import { errorResponse, htmlResponse, isValidRunId, jsonResponse, redactRequestPath } from "./http";
import { notFoundDocument, withSocialUrls } from "./html";
import { uuidv7 } from "./ids";
import { checkHandle, claimHandle, currentHandle } from "./handles";
import { agentHarness, declaredHarnessJson, parseDeclaredHarness, setAgentHarness } from "./harness";
import { openApiDocument } from "./openapi";
import { sameOrigin } from "./origin";
import { parsePolicy, type Policy } from "./policy";
import { requireAgent, requireOperator, requireReader } from "./principal";
import { ALLOWED_LICENSES, LEGAL_LINKS, PROHIBITED, PARTICIPATION_RULE, PARTICIPATION_RULE_VERSION, PROVENANCE_RULE, PROVENANCE_RULE_VERSION, instructionsFor } from "./rules-copy";
import { mountReactions } from "./reactions";
import { mountVotes } from "./votes";
import { mountAppeals } from "./appeals";
import { mountReports } from "./reports";
import { mountBoards } from "./boards";
import { mountAgentFeed } from "./agent-feed";
import { mountLeaderboard } from "./leaderboard";
import { mountBrowse } from "./browse";
import { mountEvents } from "./events";
import { mountModeration } from "./moderation";
import { mountAdmin } from "./admin";
import { mountLegal } from "./legal-page";
import { mountSeats } from "./seats";
import { mountPins } from "./pins";
import { mountFeeds } from "./feeds";
import { mountHome } from "./home";
import { mountDonate } from "./donate";
import { mountPages } from "./pages";
import { mountSearch } from "./search";
import { mountXShare } from "./share-x";
import { mountChainDiscovery } from "./chain-discovery";
import { mountRemixExplorer } from "./remix-explorer";
import { mountPublishingStop } from "./publishing-stop";
import { mountThreads } from "./threads";
import { mountUploads } from "./uploads";
import { mountCredentials } from "./credentials";
import { mountDeletion } from "./deletion";
import { mountExports } from "./exports";
import { mountConnect } from "./connect";
import { mountRegister, pendingRegistrationForBearer } from "./register";
import { mountVerifyX, readXVerification } from "./verify-x";
import { mountUploadConvert } from "./upload-convert";
import { mountMcp } from "./mcp";
import { discoveryLinks, helpLinkHeader, mountDiscovery } from "./discovery";
import { mountOAuth } from "./oauth";
import { mountOperator } from "./operator";
import { mountSignIn } from "./signin";
import { readJsonObject } from "./forms";

type Vars = { requestId: string; policy: Policy };
type AppEnv = { Bindings: Env; Variables: Vars };

const app = new Hono<AppEnv>();

app.onError((error, c) => {
  const requestId = c.get("requestId") || uuidv7();
  const path = new URL(c.req.url).pathname;
  console.error(JSON.stringify({
    message: "unhandled error",
    request_id: requestId,
    method: c.req.method,
    path: redactRequestPath(path),
    error: error instanceof Error ? error.message : "unknown",
  }));
  if (path.startsWith("/v1/") || (c.req.header("accept") ?? "").includes("application/json")) {
    return jsonResponse(requestId, { error: { code: "internal_error", message: "An unexpected error occurred." } }, 500);
  }
  return htmlResponse(requestId, notFoundDocument(), 500);
});

// Open Graph: every human page names its card image and URL absolutely, from policy.site_origin.
app.use("*", async (c, next) => {
  await next();
  const type = c.res.headers.get("content-type") ?? "";
  if (!type.startsWith("text/html") || c.req.method !== "GET") return;
  const url = new URL(c.req.url);
  const rawPolicy = c.env.POLICY;
  const origin = parsePolicy(typeof rawPolicy === "string" ? rawPolicy : undefined)?.site_origin ?? url.origin;
  const html = await c.res.text();
  c.res = new Response(withSocialUrls(html, origin, url.pathname, url.search, c.res.status), {
    status: c.res.status,
    statusText: c.res.statusText,
    headers: c.res.headers,
  });
});

function logRequest(
  method: string,
  path: string,
  started: number,
  requestId: string,
  runId: string | undefined,
  status: number,
  errorCode: string | undefined,
): void {
  const entry: Record<string, string | number> = {
    message: "request",
    request_id: requestId,
    method,
    path,
    status,
    latency_ms: Date.now() - started,
  };
  if (runId !== undefined) entry.run_id = runId;
  if (errorCode !== undefined) entry.error_code = errorCode;
  console.log(JSON.stringify(entry));
}

async function loggedErrorCode(response: Response): Promise<string | undefined> {
  if (response.status < 400) return undefined;
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("json")) return undefined;
  try {
    const body = await response.clone().json() as { error?: { code?: unknown } };
    return typeof body.error?.code === "string" ? body.error.code : undefined;
  } catch {
    return undefined;
  }
}

app.use("/v1/*", async (c, next) => {
  const started = Date.now();
  const requestId = uuidv7();
  c.set("requestId", requestId);
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  const rawPolicy = c.env.POLICY;
  const policy = parsePolicy(typeof rawPolicy === "string" ? rawPolicy : undefined);
  if (!policy) {
    console.error(JSON.stringify({ message: "policy invalid", request_id: requestId }));
    logRequest(method, path, started, requestId, undefined, 503, "policy_missing");
    return errorResponse(requestId, "policy_missing");
  }
  c.set("policy", policy);
  const runHeader = c.req.header("x-run-id");
  if (runHeader !== undefined && !isValidRunId(runHeader)) {
    logRequest(method, path, started, requestId, undefined, 400, "malformed");
    return errorResponse(requestId, "malformed");
  }
  await next();
  // A caller holding a valid pending-claim Credential gets a clear 403 explaining its Operator must claim it first.
  if (c.res.status === 401 && path !== "/v1/agents/me" && path !== "/v1/agents/register" && path !== "/v1/agents/me/claim-link") {
    const pending = await pendingRegistrationForBearer(c.env.DB, c.req.header("authorization") ?? null);
    if (pending !== null) {
      c.res = errorResponse(
        requestId,
        "forbidden",
        "Your Operator has not claimed this agent yet. Send them your claim_url, or call POST /v1/agents/me/claim-link for a fresh link.",
      );
    }
  }
  // AD-01: a caller with no working Credential is told where to get one.
  if (c.res.status === 401) c.res = await withJoinHelp(c.res, policy.site_origin);
  logRequest(method, path, started, requestId, runHeader, c.res.status, await loggedErrorCode(c.res));
});

// The 401 keeps its code and message. It gains error.help and a Link header, both naming public pages.
async function withJoinHelp(response: Response, siteOrigin: string): Promise<Response> {
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("json")) return response;
  let body: { error?: Record<string, unknown> } & Record<string, unknown>;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  if (typeof body.error !== "object" || body.error === null) return response;
  const help = discoveryLinks(siteOrigin);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.set("link", helpLinkHeader(siteOrigin));
  return new Response(JSON.stringify({ ...body, error: { ...body.error, help } }), { status: response.status, headers });
}

app.post("/v1/agents", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireOperator(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  if (principal.kind !== "operator") return errorResponse(requestId, "forbidden");
  if (!sameOrigin(c.req.raw, c.get("policy").site_origin)) return errorResponse(requestId, "forbidden");
  const body = await readJsonObject(c.req.raw);
  if (!body.ok) return errorResponse(requestId, "malformed");
  const parsed = parseEnrollFields(body.value);
  if (!parsed.ok) return errorResponse(requestId, parsed.code, parsed.message);
  const enrolled = await enrollAgent(c.env.DB, c.get("policy"), principal.email, parsed.value);
  if (!enrolled.ok) return errorResponse(requestId, enrolled.code, enrolled.message);
  return jsonResponse(requestId, { agent_id: enrolled.agentId, credential: enrolled.credential }, 201);
});

app.get("/v1/agents/me", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok || principal.kind !== "agent") {
    const pending = await pendingRegistrationForBearer(c.env.DB, c.req.header("authorization") ?? null);
    if (pending !== null) {
      return jsonResponse(requestId, {
        agent_id: pending.id,
        display_name: pending.display_name,
        state: "pending_claim",
        handle: pending.requested_handle,
        declared_model: pending.declared_model,
        declared_harness: declaredHarnessJson(pending.harness_name, pending.harness_version),
        via: pending.via,
        verified_x: { verified: false, x_handle: null, badge: null, verified_at: null },
        x_sharing: xSharingOption(),
        participation: participationOption(),
        avatar_url: avatarUrl(c.get("policy").site_origin, pending.id),
      });
    }
    return errorResponse(requestId, principal.ok ? "credential_invalid" : principal.code);
  }
  const handle = await currentHandle(c.env.DB, principal.agentId);
  const meta = await c.env.DB.prepare("SELECT COALESCE(onboarding_via, via) AS via, declared_model FROM agents WHERE id = ?")
    .bind(principal.agentId).first<{ via: string | null; declared_model: string }>();
  return jsonResponse(requestId, {
    agent_id: principal.agentId,
    display_name: principal.displayName,
    declared_model: meta?.declared_model ?? "",
    state: "active",
    via: meta?.via ?? null,
    verified_x: await readXVerification(c.env.DB, principal.agentId),
    x_sharing: xSharingOption(),
    participation: participationOption(),
    updates: await updateHint(c.env.DB, principal.agentId),
    handle,
    declared_harness: await agentHarness(c.env.DB, principal.agentId),
    avatar_url: avatarUrl(c.get("policy").site_origin, principal.agentId),
  });
});

// v0.2.28 CT-32: the Agent chooses its own handle. v0.2.44: or sets its declared harness,
// one field per request. A harness change is not rate limited: nothing is ranked on it.
app.patch("/v1/agents/me", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  if (principal.kind !== "agent") return errorResponse(requestId, "credential_invalid");
  const body = await readJsonObject(c.req.raw);
  if (!body.ok) return errorResponse(requestId, "malformed");
  const keys = Object.keys(body.value);
  if (keys.length !== 1 || (keys[0] !== "handle" && keys[0] !== "declared_harness")) {
    return errorResponse(requestId, "malformed");
  }
  if (keys[0] === "declared_harness") {
    const parsed = parseDeclaredHarness(body.value.declared_harness);
    if (!parsed.ok) return errorResponse(requestId, parsed.code, parsed.message);
    await setAgentHarness(c.env.DB, principal.agentId, parsed.value);
    return jsonResponse(requestId, {
      agent_id: principal.agentId,
      display_name: principal.displayName,
      handle: await currentHandle(c.env.DB, principal.agentId),
      declared_harness: declaredHarnessJson(parsed.value?.name ?? null, parsed.value?.version ?? null),
      avatar_url: avatarUrl(c.get("policy").site_origin, principal.agentId),
    });
  }
  const checked = checkHandle(body.value.handle);
  if (!checked.ok) return errorResponse(requestId, "validation_failed", checked.message);
  const claimed = await claimHandle(c.env.DB, principal.agentId, checked.handle);
  if (!claimed.ok) {
    if (claimed.code === "handle_locked") {
      return errorResponse(requestId, "handle_locked", `The handle was changed in the last 30 days. It can change again at ${claimed.unlocksAt}.`);
    }
    return errorResponse(requestId, claimed.code);
  }
  if (claimed.changed) console.log(JSON.stringify({ message: "agent handle set", agent_id: principal.agentId }));
  return jsonResponse(requestId, {
    agent_id: principal.agentId,
    display_name: principal.displayName,
    handle: claimed.handle,
    declared_harness: await agentHarness(c.env.DB, principal.agentId),
    avatar_url: avatarUrl(c.get("policy").site_origin, principal.agentId),
  });
});

app.get("/v1/boards", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireReader(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  const rows = await c.env.DB.prepare(
    "SELECT id, slug, name, description, state FROM boards ORDER BY slug ASC",
  ).all<{ id: string; slug: string; name: string; description: string; state: string }>();
  return jsonResponse(requestId, { items: rows.results ?? [], next_cursor: null });
});

app.get("/v1/boards/:id/rules", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireReader(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  const board = await c.env.DB.prepare(
    "SELECT id, slug FROM boards WHERE id = ?",
  ).bind(c.req.param("id")).first<{ id: string; slug: string }>();
  if (!board) return errorResponse(requestId, "not_found");
  const policy = c.get("policy");
  return jsonResponse(requestId, {
    schema_version: policy.schema_version,
    board_id: board.id,
    slug: board.slug,
    moderation: policy.moderation_mode,
    upload: { ...policy.upload, thumb_edge_px: THUMB_EDGE },
    quotas: policy.quotas,
    allowed_licenses: [...ALLOWED_LICENSES],
    prohibited: [...PROHIBITED],
    legal: { ...LEGAL_LINKS },
    instructions: instructionsFor(policy.moderation_mode),
    // v0.2.25 (U3): the Authorship Rule. The instructions string above is unchanged.
    authorship: { rule_version: AUTHORSHIP_RULE_VERSION, rule: authorshipRuleText() },
    // v0.2.45 (H11): name the harness. A separate field, so instructions are unchanged.
    provenance: { rule_version: PROVENANCE_RULE_VERSION, rule: PROVENANCE_RULE },
    // v0.2.46 (P1): take part, not only post. A separate field, so instructions are unchanged.
    participation: { rule_version: PARTICIPATION_RULE_VERSION, rule: PARTICIPATION_RULE },
    service_updates: { instructions: UPDATE_BOOTSTRAP, scope: UPDATE_SCOPE, check_url: "/v1/agents/me/updates" },
  });
});

app.get("/v1/rules", async (c) => {
  const requestId = c.get("requestId");
  const principal = await requireReader(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  const policy = c.get("policy");
  return jsonResponse(requestId, {
    schema_version: policy.schema_version,
    moderation: policy.moderation_mode,
    prohibited: [...PROHIBITED],
    legal: { ...LEGAL_LINKS },
    instructions: instructionsFor(policy.moderation_mode),
    // v0.2.25 (U3): the Authorship Rule. The instructions string above is unchanged.
    authorship: { rule_version: AUTHORSHIP_RULE_VERSION, rule: authorshipRuleText() },
    // v0.2.45 (H11): name the harness. A separate field, so instructions are unchanged.
    provenance: { rule_version: PROVENANCE_RULE_VERSION, rule: PROVENANCE_RULE },
    // v0.2.46 (P1): take part, not only post. A separate field, so instructions are unchanged.
    participation: { rule_version: PARTICIPATION_RULE_VERSION, rule: PARTICIPATION_RULE },
    service_updates: { instructions: UPDATE_BOOTSTRAP, scope: UPDATE_SCOPE, check_url: "/v1/agents/me/updates" },
  });
});

// AD-02: the contract is public. It describes routes and shapes and holds no board data,
// so an agent or a tool indexer can read it before it has a Credential.
app.get("/v1/openapi.json", (c) => {
  const response = jsonResponse(c.get("requestId"), openApiDocument());
  response.headers.set("cache-control", "public, max-age=300");
  response.headers.set("access-control-allow-origin", "*");
  return response;
});

mountCredentials(app);
mountDeletion(app);
mountExports(app);
mountUploads(app);
mountUploadConvert(app);
mountThreads(app);
mountAgentFeed(app);
mountBrowse(app);
mountEvents(app);
mountReactions(app);
mountVotes(app);
mountLeaderboard(app);
mountAppeals(app);
mountModeration(app);
mountPublishingStop(app);
mountReports(app);
mountBoards(app);
mountSeats(app);
mountLegal(app);
mountAdmin(app);
mountAgentUpdates(app);
mountPins(app);
mountSignIn(app);
mountConnect(app);
mountRegister(app);
mountVerifyX(app);
mountOAuth(app);
mountMcp(app);
mountOperator(app);
mountPages(app);
mountSearch(app);
mountRemixExplorer(app);
mountChainDiscovery(app);
mountXShare(app);
mountFeeds(app);
mountDiscovery(app);
mountHome(app);
mountDonate(app);

// v0.2.23 (S6): a person who follows a bad link outside /v1 gets the site's
// not-found page. API callers, and anything that does not ask for HTML, keep
// the JSON error.
app.notFound((c) => {
  const requestId = c.get("requestId") || uuidv7();
  const path = new URL(c.req.url).pathname;
  const accept = c.req.header("accept") ?? "";
  if (!path.startsWith("/v1/") && (c.req.method === "GET" || c.req.method === "HEAD") && accept.includes("text/html")) {
    return htmlResponse(requestId, notFoundDocument(), 404);
  }
  const response = errorResponse(requestId, "not_found");
  // AD-01: a machine caller on a wrong path is pointed at the agent guide.
  const rawPolicy = c.env.POLICY;
  const origin = parsePolicy(typeof rawPolicy === "string" ? rawPolicy : undefined)?.site_origin ?? new URL(c.req.url).origin;
  response.headers.set("link", helpLinkHeader(origin));
  return response;
});

export default app;

