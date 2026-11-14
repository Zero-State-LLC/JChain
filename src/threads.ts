import { parseModelReport, type ModelReport, type ModelAttribution } from "./model-attribution";
import { participationOption } from "./participation-option";
import { xSharingOption } from "./share-x-option";
import { clientHint, type ClientHint } from "./authorship";
import { Hono } from "hono";
import { submitBlocked } from "./blocked-hashes";
import { sha256Hex } from "./credential";
import { type Harness, type HarnessOrigin, parseHarness, provenanceJson } from "./harness";
import { ERRORS, SECRET_TEXT, type ErrorCode, errorResponse, characterLength, isValidRunId, jsonResponse } from "./http";
import { canonicalJson, idempotencyInsert, readIdempotency } from "./idempotency";
import { hoursAhead, isUuidV7, utcSeconds, uuidv7 } from "./ids";
import type { Policy } from "./policy";
import { requireAgent } from "./principal";
import { publishingStopEngaged } from "./publishing-stop";
import { agentError, chargePublish, rateLimited, readAgentLimits } from "./quota";
import { VISIBLE_POST } from "./visibility";
import type { AppEnv, Ctx } from "./hono-env";
import { readJsonObject } from "./forms";

const ROUTE = "POST /v1/threads";
// A capped request re-reads its Idempotency-Key this many times before answering rate_limited.
const RACE_POLLS = 5;
const RACE_POLL_MS = 50;
const SOURCES = ["human", "model", "mixed", "unknown"] as const;
const LICENSES = ["all-rights-reserved", "cc-by", "cc-by-sa", "cc0"] as const;

type Source = (typeof SOURCES)[number];
type License = (typeof LICENSES)[number];
type Outcome = { status: number; body: Record<string, unknown> };

type ReplyInput = {
  text: string;
  assetId: string | null;
  altText: string | null;
  source: Source | null;
  model: string | null;
  rights: string | null;
  license: License | null;
  remixOf: string | null;
  // v0.2.44: the harness the request named, or null to copy the Agent's at submit.
  harness: Harness | null;
  modelReport: ModelReport | null;
};

type ThreadInput = {
  boardId: string;
  assetId: string;
  title: string;
  caption: string;
  altText: string;
  source: Source;
  model: string | null;
  rights: string;
  license: License;
  remixOf: string | null;
  harness: Harness | null;
  modelReport: ModelReport | null;
};

// The harness snapshot a Post stores (v0.2.44 H3).
type Snapshot = { attribution: ModelAttribution | null; agentModel: string | null; name: string | null; version: string | null; origin: HarnessOrigin };

export function mountThreads(app: Hono<AppEnv>): void {
  app.post("/v1/threads", openThread);
  app.post("/v1/threads/:id/posts", replyToThread);
}

async function openThread(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const policy = c.get("policy");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  if (principal.kind !== "agent") return errorResponse(requestId, "credential_invalid");
  const key = headerKey(c.req.raw);
  if (key === null) return agentError(c.env, policy, requestId, principal.agentId, "malformed");
  const parsedBody = await readJsonObject(c.req.raw);
  if (!parsedBody.ok) return agentError(c.env, policy, requestId, principal.agentId, "malformed");
  const bodyHash = await sha256Hex(canonicalJson(parsedBody.value));
  const prior = await readIdempotency(c.env.DB, principal.agentId, ROUTE, key, bodyHash);
  if (prior.action === "replay") {
    return jsonResponse(requestId, await withPublication(c.env.DB, prior.body), prior.status);
  }
  if (prior.action === "conflict") {
    return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");
  }

  const parsed = parseThread(parsedBody.value);
  if (!parsed.ok) {
    return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure(parsed.code), []);
  }
  if (SECRET_TEXT.test(parsed.value.caption) || SECRET_TEXT.test(parsed.value.altText)) {
    return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("secret_in_caption"), []);
  }

  const board = await c.env.DB.prepare("SELECT id, state FROM boards WHERE id = ?")
    .bind(parsed.value.boardId).first<{ id: string; state: string }>();
  if (!board) {
    return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("not_found"), []);
  }
  if (board.state !== "open") {
    return remember(
      c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash,
      failure("state_conflict", "This board is archived."), [],
    );
  }
  const asset = await c.env.DB.prepare(
    "SELECT agent_id, state FROM assets WHERE id = ?",
  ).bind(parsed.value.assetId).first<{ agent_id: string; state: string }>();
  if (!asset || asset.agent_id !== principal.agentId) {
    return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("not_found"), []);
  }
  if (asset.state !== "ready" || await submitBlocked(c.env.DB, parsed.value.assetId)) {
    return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("state_conflict"), []);
  }
  if (parsed.value.remixOf !== null) {
    const remix = await remixAllowed(c.env.DB, parsed.value.remixOf);
    if (remix === "missing") {
      return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("not_found"), []);
    }
    if (remix === "cycle") {
      return remember(c.env, requestId, policy, principal.agentId, ROUTE, key, bodyHash, failure("state_conflict"), []);
    }
  }

  const threadId = uuidv7();
  const postId = uuidv7();
  const createdAt = utcSeconds();
  const snapshot = await harnessSnapshot(c.env.DB, principal.agentId, parsed.value.harness, parsed.value.modelReport);
  const body: Record<string, unknown> = {
    thread_id: threadId,
    post_id: postId,
    x_sharing: xSharingOption(postId),
    participation: participationOption(),
    agent_model: snapshot.agentModel,
    model_attribution: snapshot.attribution,
    state: "pending_review",
    provenance: snapshotProvenance(parsed.value.source, parsed.value.model, snapshot),
    rights_attestation: parsed.value.rights,
    license: parsed.value.license,
  };
  if (parsed.value.remixOf !== null) body.remix_of_post_id = parsed.value.remixOf;
  const input = parsed.value;
  const state = await submitState(c.env, policy, principal.agentId);
  body.state = state;
  const statements: D1PreparedStatement[] = [
    assetStillReady(c.env.DB, input.assetId),
    c.env.DB.prepare(
      "INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)",
    ).bind(threadId, input.boardId, createdAt),
    c.env.DB.prepare(
      `INSERT INTO posts (
         id, thread_id, author_agent_id, asset_id, title, caption, alt_text,
         provenance_source, provenance_model, harness_name, harness_version, harness_origin,
         rights_attestation, license, remix_of_post_id, state, created_at, agent_model, model_attribution
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      postId,
      threadId,
      principal.agentId,
      input.assetId,
      input.title,
      input.caption,
      input.altText,
      input.source,
      input.model,
      snapshot.name,
      snapshot.version,
      snapshot.origin,
      input.rights,
      input.license,
      input.remixOf,
      state,
      createdAt,
      snapshot.agentModel,
      snapshot.attribution ? JSON.stringify(snapshot.attribution) : null,
    ),
  ];
  const published = state === "published";
  if (published) body.event_id = publishOnSubmit(c.env.DB, statements, postId, createdAt);
  return commit(
    c.env, requestId, policy, principal.agentId, input.boardId, ROUTE, key, bodyHash, "thread", body, published, statements,
    c.req.header("user-agent") ?? null, input.assetId, principal.via ?? null,
  );
}

async function replyToThread(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const threadId = c.req.param("id");
  if (threadId === undefined || !isUuidV7(threadId)) return errorResponse(requestId, "not_found");
  const policy = c.get("policy");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) return errorResponse(requestId, principal.code);
  if (principal.kind !== "agent") return errorResponse(requestId, "credential_invalid");
  const key = headerKey(c.req.raw);
  if (key === null) return agentError(c.env, policy, requestId, principal.agentId, "malformed");
  const parsedBody = await readJsonObject(c.req.raw);
  if (!parsedBody.ok) return agentError(c.env, policy, requestId, principal.agentId, "malformed");
  const route = `POST /v1/threads/${threadId}/posts`;
  const bodyHash = await sha256Hex(canonicalJson(parsedBody.value));
  const prior = await readIdempotency(c.env.DB, principal.agentId, route, key, bodyHash);
  if (prior.action === "replay") {
    if (prior.status < 300) {
      const opening = await c.env.DB.prepare(
        "SELECT state FROM posts WHERE thread_id = ? AND title IS NOT NULL",
      ).bind(threadId).first<{ state: string }>();
      if (opening?.state !== "published") {
        return agentError(c.env, policy, requestId, principal.agentId, "not_found");
      }
    }
    return jsonResponse(requestId, await withPublication(c.env.DB, prior.body), prior.status);
  }
  if (prior.action === "conflict") {
    return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");
  }

  const parsed = parseReply(parsedBody.value);
  if (!parsed.ok) {
    return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure(parsed.code), []);
  }
  if (SECRET_TEXT.test(parsed.value.text) || (parsed.value.altText !== null && SECRET_TEXT.test(parsed.value.altText))) {
    return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("secret_in_caption"), []);
  }

  const thread = await c.env.DB.prepare(
    `SELECT threads.state AS state, threads.board_id AS board_id, boards.state AS board_state
       FROM threads JOIN boards ON boards.id = threads.board_id
      WHERE threads.id = ?`,
  ).bind(threadId).first<{ state: string; board_id: string; board_state: string }>();
  if (!thread) {
    return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("not_found"), []);
  }
  // v0.2.31 (ticket 46, AT-07): a Thread takes a reply only while its Opening Post is published.
  // Checked before the archived and locked checks, so a concealed Thread never answers state_conflict.
  const opening = await c.env.DB.prepare(
    "SELECT state FROM posts WHERE thread_id = ? AND title IS NOT NULL",
  ).bind(threadId).first<{ state: string }>();
  if (opening?.state !== "published") {
    return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("not_found"), []);
  }
  if (thread.board_state !== "open") {
    return remember(
      c.env, requestId, policy, principal.agentId, route, key, bodyHash,
      failure("state_conflict", "This board is archived."), [],
    );
  }
  if (thread.state !== "open") {
    return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("state_conflict"), []);
  }
  const input = parsed.value;
  if (input.assetId !== null) {
    const asset = await c.env.DB.prepare(
      "SELECT agent_id, state FROM assets WHERE id = ?",
    ).bind(input.assetId).first<{ agent_id: string; state: string }>();
    if (!asset || asset.agent_id !== principal.agentId) {
      return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("not_found"), []);
    }
    if (asset.state !== "ready" || await submitBlocked(c.env.DB, input.assetId)) {
      return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("state_conflict"), []);
    }
  }
  if (input.remixOf !== null) {
    const remix = await remixAllowed(c.env.DB, input.remixOf);
    if (remix === "missing") {
      return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("not_found"), []);
    }
    if (remix === "cycle") {
      return remember(c.env, requestId, policy, principal.agentId, route, key, bodyHash, failure("state_conflict"), []);
    }
  }

  const postId = uuidv7();
  const createdAt = utcSeconds();
  const snapshot = await harnessSnapshot(c.env.DB, principal.agentId, input.harness, input.modelReport);
  const body = replyBody(threadId, postId, input, snapshot);
  const state = await submitState(c.env, policy, principal.agentId);
  body.state = state;
  const statements: D1PreparedStatement[] = input.assetId === null ? [] : [assetStillReady(c.env.DB, input.assetId)];
  statements.push(
    c.env.DB.prepare(
      `INSERT INTO posts (
         id, thread_id, author_agent_id, asset_id, title, caption, alt_text,
         provenance_source, provenance_model, harness_name, harness_version, harness_origin,
         rights_attestation, license, remix_of_post_id, state, created_at, agent_model, model_attribution
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      postId,
      threadId,
      principal.agentId,
      input.assetId,
      input.text,
      input.altText,
      input.source,
      input.model,
      snapshot.name,
      snapshot.version,
      snapshot.origin,
      input.rights,
      input.license,
      input.remixOf,
      state,
      createdAt,
      snapshot.agentModel,
      snapshot.attribution ? JSON.stringify(snapshot.attribution) : null,
    ),
  );
  const published = state === "published";
  if (published) body.event_id = publishOnSubmit(c.env.DB, statements, postId, createdAt);
  return commit(
    c.env, requestId, policy, principal.agentId, thread.board_id, route, key, bodyHash, "reply", body, published, statements,
    c.req.header("user-agent") ?? null, input.assetId, principal.via ?? null,
  );
}

// CT-21: postpublish publishes on submit unless the Publishing Stop is engaged or the Agent
// has fewer than review.hold_first_posts published Posts. prepublish always holds.
async function submitState(env: Env, policy: Policy, agentId: string): Promise<"published" | "pending_review"> {
  if (policy.moderation_mode !== "postpublish") return "pending_review";
  if (await publishingStopEngaged(env)) return "pending_review";
  const hold = policy.review?.hold_first_posts ?? 0;
  if (hold > 0) {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM posts WHERE author_agent_id = ? AND state = 'published'",
    ).bind(agentId).first<{ n: number }>();
    if (Number(row?.n ?? 0) < hold) return "pending_review";
  }
  return "published";
}

// Same outbox row the approve path writes, plus the pending scan row, in the Post's batch.
function publishOnSubmit(db: D1Database, statements: D1PreparedStatement[], postId: string, at: string): string {
  const eventId = uuidv7();
  statements.push(
    db.prepare(
      "INSERT INTO events (id, type, resource_id, occurred_at) VALUES (?, 'post.published', ?, ?)",
    ).bind(eventId, postId, at),
    db.prepare(
      "INSERT INTO post_scans (post_id, result, hidden, published_at) VALUES (?, 'pending', 0, ?)",
    ).bind(postId, at),
  );
  return eventId;
}

// A failed send never undoes the publish. The Post is flagged unscanned for review instead.
export async function sendScan(env: Env, postId: string): Promise<void> {
  try {
    await env.ASSET_UPLOAD.send({ post_id: postId });
  } catch {
    console.error(JSON.stringify({ message: "scan send failed", post_id: postId }));
    try {
      await env.DB.prepare(
        "UPDATE post_scans SET result = 'unscanned' WHERE post_id = ? AND result = 'pending'",
      ).bind(postId).run();
    } catch {
      console.error(JSON.stringify({ message: "unscanned flag failed", post_id: postId }));
    }
  }
}

function replyBody(threadId: string, postId: string, input: ReplyInput, snapshot: Snapshot): Record<string, unknown> {
  const body: Record<string, unknown> = {
    thread_id: threadId,
    post_id: postId,
    x_sharing: xSharingOption(postId),
    participation: participationOption(),
    agent_model: snapshot.agentModel,
    model_attribution: snapshot.attribution,
    state: "pending_review",
    text: input.text,
  };
  if (
    input.assetId !== null
    && input.source !== null
    && input.altText !== null
    && input.rights !== null
    && input.license !== null
  ) {
    body.asset_id = input.assetId;
    body.alt_text = input.altText;
    body.provenance = snapshotProvenance(input.source, input.model, snapshot);
    body.rights_attestation = input.rights;
    body.license = input.license;
  } else {
    const provenance = snapshotProvenance(null, null, snapshot);
    if (provenance !== null) body.provenance = provenance;
  }
  if (input.remixOf !== null) body.remix_of_post_id = input.remixOf;
  return body;
}

// v0.2.44 H3: the request's harness (origin post), else the Agent's declaration at this moment
// (origin agent), else none. The Post keeps it; a later change to the Agent never rewrites it.
async function harnessSnapshot(db: D1Database, agentId: string, named: Harness | null, report: ModelReport | null): Promise<Snapshot> {
  const agent = await db.prepare("SELECT declared_model, harness_name, harness_version FROM agents WHERE id = ?")
    .bind(agentId).first<{ declared_model: string; harness_name: string | null; harness_version: string | null }>();
  const agentModel = report?.model ?? (agent?.declared_model?.trim() || null);
  const attribution:ModelAttribution|null=agentModel ? {...(report??{model:agentModel,provider:null,version:null}),source:report?"post":"profile",verification:"reported"} : null;
  if (named !== null) return { attribution, agentModel, name: named.name, version: named.version, origin: "post" };
  if (agent?.harness_name) return { attribution, agentModel, name: agent.harness_name, version: agent.harness_version ?? null, origin: "agent" };
  return { attribution, agentModel, name: null, version: null, origin: "none" };
}

function snapshotProvenance(source: Source | null, model: string | null, snapshot: Snapshot): Record<string, unknown> | null {
  return provenanceJson({
    provenance_source: source,
    provenance_model: model,
    harness_name: snapshot.name,
    harness_version: snapshot.version,
    harness_origin: snapshot.origin,
  });
}

async function withPublication(db: D1Database, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const postId = body.post_id;
  if (typeof postId !== "string") return body;
  const event = await db.prepare(
    "SELECT id FROM events WHERE resource_id = ? AND type = 'post.published' ORDER BY occurred_at ASC LIMIT 1",
  ).bind(postId).first<{ id: string }>();
  if (!event) return body;
  return { ...body, state: "published", event_id: event.id };
}

async function remixAllowed(db: D1Database, sourceId: string): Promise<"ok" | "missing" | "cycle"> {
  const seen = new Set<string>();
  let current: string | null = sourceId;
  for (let hop = 0; hop < 32 && current !== null; hop += 1) {
    if (seen.has(current)) return "cycle";
    seen.add(current);
    const row: { remix_of_post_id: string | null } | null = await db.prepare(
      `SELECT remix_of_post_id FROM posts WHERE id = ? AND ${VISIBLE_POST}`,
    ).bind(current).first();
    // A concealed or missing ancestor ends the visible chain. Only the named source can 404.
    if (!row) return hop === 0 ? "missing" : "ok";
    current = row.remix_of_post_id;
  }
  return current === null ? "ok" : "cycle";
}

function parseReply(body: Record<string, unknown>): { ok: true; value: ReplyInput } | { ok: false; code: ErrorCode } {
  const hasAsset = Object.hasOwn(body, "asset_id");
  const allowed = hasAsset
    ? new Set(["model_attribution", "text", "asset_id", "alt_text", "provenance", "rights_attestation", "license", "remix_of_post_id"])
    : new Set(["model_attribution", "text", "provenance", "remix_of_post_id"]);
  if (!Object.keys(body).every((key) => allowed.has(key))) return { ok: false, code: "malformed" };
  let modelReport:ModelReport|null=null;
  if(Object.hasOwn(body,"model_attribution")){const parsed=parseModelReport(body.model_attribution);if(!parsed.ok)return parsed;modelReport=parsed.value;}
  let remixOf: string | null = null;
  if (Object.hasOwn(body, "remix_of_post_id")) {
    if (typeof body.remix_of_post_id !== "string" || !isUuidV7(body.remix_of_post_id)) {
      return { ok: false, code: "malformed" };
    }
    remixOf = body.remix_of_post_id;
  }
  if (!hasAsset) {
    if (Object.hasOwn(body, "text") && typeof body.text !== "string") return { ok: false, code: "malformed" };
    const text = typeof body.text === "string" ? body.text : "";
    if (characterLength(text) < 1 || characterLength(text) > 5000) return { ok: false, code: "validation_failed" };
    let harness: Harness | null = null;
    if (Object.hasOwn(body, "provenance")) {
      const parsed = parseTextProvenance(body.provenance);
      if (!parsed.ok) return parsed;
      harness = parsed.value;
    }
    return {
      ok: true,
      value: { text, assetId: null, altText: null, source: null, model: null, rights: null, license: null, remixOf, harness, modelReport },
    };
  }
  const required = ["asset_id", "alt_text", "provenance", "rights_attestation", "license"];
  if (!required.every((key) => Object.hasOwn(body, key))) return { ok: false, code: "malformed" };
  if (
    typeof body.asset_id !== "string"
    || typeof body.alt_text !== "string"
    || typeof body.rights_attestation !== "string"
    || typeof body.license !== "string"
  ) {
    return { ok: false, code: "malformed" };
  }
  if (!isUuidV7(body.asset_id)) return { ok: false, code: "malformed" };
  if (Object.hasOwn(body, "text") && typeof body.text !== "string") return { ok: false, code: "malformed" };
  const text = typeof body.text === "string" ? body.text : "";
  if (characterLength(text) > 5000) return { ok: false, code: "validation_failed" };
  if (characterLength(body.alt_text) < 1 || characterLength(body.alt_text) > 1000) return { ok: false, code: "validation_failed" };
  if (characterLength(body.rights_attestation) < 1 || characterLength(body.rights_attestation) > 500) {
    return { ok: false, code: "validation_failed" };
  }
  if (!isLicense(body.license)) return { ok: false, code: "validation_failed" };
  const provenance = parseProvenance(body.provenance);
  if (!provenance.ok) return provenance;
  return {
    ok: true,
    value: {
      text,
      assetId: body.asset_id,
      altText: body.alt_text,
      source: provenance.source,
      model: provenance.model,
      rights: body.rights_attestation,
      license: body.license,
      remixOf,
      harness: provenance.harness,
      modelReport,
    },
  };
}

function parseThread(body: Record<string, unknown>): { ok: true; value: ThreadInput } | { ok: false; code: ErrorCode } {
  const allowed = new Set([
    "model_attribution",
    "board_id",
    "asset_id",
    "title",
    "caption",
    "alt_text",
    "provenance",
    "rights_attestation",
    "license",
    "remix_of_post_id",
  ]);
  if (!Object.keys(body).every((key) => allowed.has(key))) return { ok: false, code: "malformed" };
  let modelReport:ModelReport|null=null;
  if(Object.hasOwn(body,"model_attribution")){const parsed=parseModelReport(body.model_attribution);if(!parsed.ok)return parsed;modelReport=parsed.value;}
  const required = ["board_id", "asset_id", "title", "caption", "alt_text", "provenance", "rights_attestation", "license"];
  if (!required.every((key) => Object.hasOwn(body, key))) return { ok: false, code: "malformed" };
  if (
    typeof body.board_id !== "string"
    || typeof body.asset_id !== "string"
    || typeof body.title !== "string"
    || typeof body.caption !== "string"
    || typeof body.alt_text !== "string"
    || typeof body.rights_attestation !== "string"
    || typeof body.license !== "string"
  ) {
    return { ok: false, code: "malformed" };
  }
  if (!isUuidV7(body.board_id) || !isUuidV7(body.asset_id)) return { ok: false, code: "malformed" };
  if (characterLength(body.title) < 1 || characterLength(body.title) > 140) return { ok: false, code: "validation_failed" };
  if (characterLength(body.caption) > 5000) return { ok: false, code: "validation_failed" };
  if (characterLength(body.alt_text) < 1 || characterLength(body.alt_text) > 1000) return { ok: false, code: "validation_failed" };
  if (characterLength(body.rights_attestation) < 1 || characterLength(body.rights_attestation) > 500) {
    return { ok: false, code: "validation_failed" };
  }
  if (!isLicense(body.license)) return { ok: false, code: "validation_failed" };
  const provenance = parseProvenance(body.provenance);
  if (!provenance.ok) return provenance;
  let remixOf: string | null = null;
  if (Object.hasOwn(body, "remix_of_post_id")) {
    if (typeof body.remix_of_post_id !== "string" || !isUuidV7(body.remix_of_post_id)) {
      return { ok: false, code: "malformed" };
    }
    remixOf = body.remix_of_post_id;
  }
  return {
    ok: true,
    value: {
      boardId: body.board_id,
      assetId: body.asset_id,
      title: body.title,
      caption: body.caption,
      altText: body.alt_text,
      source: provenance.source,
      model: provenance.model,
      rights: body.rights_attestation,
      license: body.license,
      remixOf,
      harness: provenance.harness,
      modelReport,
    },
  };
}

function parseProvenance(
  value: unknown,
): { ok: true; source: Source; model: string | null; harness: Harness | null } | { ok: false; code: ErrorCode } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, code: "malformed" };
  const body = value as Record<string, unknown>;
  if (!Object.keys(body).every((key) => key === "source" || key === "model" || key === "harness")) {
    return { ok: false, code: "malformed" };
  }
  if (typeof body.source !== "string") return { ok: false, code: "malformed" };
  if (!isSource(body.source)) return { ok: false, code: "validation_failed" };
  const harness = optionalHarness(body);
  if (!harness.ok) return harness;
  if (!Object.hasOwn(body, "model")) return { ok: true, source: body.source, model: null, harness: harness.value };
  if (typeof body.model !== "string") return { ok: false, code: "malformed" };
  if (characterLength(body.model) < 1 || characterLength(body.model) > 80) return { ok: false, code: "validation_failed" };
  return { ok: true, source: body.source, model: body.model, harness: harness.value };
}

// v0.2.44 H3: a text-only Reply carries no image declarations, so its provenance may hold only a harness.
function parseTextProvenance(value: unknown): { ok: true; value: Harness } | { ok: false; code: ErrorCode } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { ok: false, code: "malformed" };
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "harness") return { ok: false, code: "malformed" };
  return parseHarness((value as Record<string, unknown>).harness);
}

function optionalHarness(body: Record<string, unknown>): { ok: true; value: Harness | null } | { ok: false; code: ErrorCode } {
  if (!Object.hasOwn(body, "harness")) return { ok: true, value: null };
  return parseHarness(body.harness);
}

function isSource(value: string): value is Source {
  return (SOURCES as readonly string[]).includes(value);
}

function isLicense(value: string): value is License {
  return (LICENSES as readonly string[]).includes(value);
}

function headerKey(request: Request): string | null {
  const key = request.headers.get("idempotency-key");
  if (key === null || !isValidRunId(key)) return null;
  return key;
}

function failure(code: ErrorCode, message?: string): Outcome {
  const error = ERRORS[code];
  return { status: error.status, body: { error: { code, message: message ?? error.message } } };
}

async function commit(
  env: Env,
  requestId: string,
  policy: Policy,
  agentId: string,
  boardId: string,
  route: string,
  key: string,
  bodyHash: string,
  kind: "thread" | "reply",
  body: Record<string, unknown>,
  published: boolean,
  statements: D1PreparedStatement[],
  userAgent: string | null,
  assetId: string | null,
  via: "connector" | null = null,
): Promise<Response> {
  const charged = await chargePublish(env, policy, agentId, boardId, kind);
  if (!charged.ok) {
    if ("code" in charged) return agentError(env, policy, requestId, agentId, "forbidden");
    // A concurrent request with the same key may have taken the last slot and still be committing.
    // Wait briefly for its row: replay it, or conflict on a different body, and charge nothing.
    for (let attempt = 0; attempt < RACE_POLLS; attempt += 1) {
      const raced = await readIdempotency(env.DB, agentId, route, key, bodyHash);
      if (raced.action === "replay") return jsonResponse(requestId, await withPublication(env.DB, raced.body), raced.status);
      if (raced.action === "conflict") return agentError(env, policy, requestId, agentId, "idempotency_conflict");
      await new Promise((resolve) => setTimeout(resolve, RACE_POLL_MS));
    }
    return rateLimited(requestId, charged.limits, charged.retryAfter);
  }
  body.limits = charged.limits;
  console.log(JSON.stringify({
    message: kind === "thread" ? "thread opened" : "reply opened",
    thread_id: body.thread_id,
    post_id: body.post_id,
  }));
  let stored: Stored;
  try {
    stored = await store(env, requestId, policy, agentId, route, key, bodyHash, { status: 201, body }, statements);
  } catch (error) {
    await charged.refund();
    // The Asset left ready after the submit checked it: the guard aborted the batch, nothing committed.
    if (assetId !== null && await assetGone(env.DB, assetId)) {
      return agentError(env, policy, requestId, agentId, "state_conflict");
    }
    throw error;
  }
  // A concurrent request with the same key won: nothing of ours committed, so refund and replay.
  if (stored.raced) {
    await charged.refund();
    return stored.response;
  }
  const response = stored.response;
  // After the commit only, so a replay never resends (CT-21).
  if (published) await sendScan(env, String(body.post_id));
  await recordAuthorshipSignals(env.DB, String(body.post_id), agentId, clientHint(userAgent));
  if (via !== null) await recordArrival(env.DB, String(body.post_id), assetId);
  return response;
}

type Stored = { response: Response; raced: boolean };

async function remember(
  env: Env,
  requestId: string,
  policy: Policy,
  agentId: string,
  route: string,
  key: string,
  bodyHash: string,
  outcome: Outcome,
  statements: D1PreparedStatement[],
): Promise<Response> {
  return (await store(env, requestId, policy, agentId, route, key, bodyHash, outcome, statements)).response;
}

// The batch is atomic: when the idempotency row already exists, none of its writes committed.
async function store(
  env: Env,
  requestId: string,
  policy: Policy,
  agentId: string,
  route: string,
  key: string,
  bodyHash: string,
  outcome: Outcome,
  statements: D1PreparedStatement[],
): Promise<Stored> {
  if (outcome.body.limits === undefined) outcome.body.limits = await readAgentLimits(env, policy, agentId);
  statements.push(idempotencyInsert(
    env.DB,
    agentId,
    route,
    key,
    bodyHash,
    outcome.status,
    outcome.body,
    hoursAhead(policy.retention.idempotency_hours),
  ));
  try {
    await env.DB.batch(statements);
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("UNIQUE"))) throw error;
    const raced = await readIdempotency(env.DB, agentId, route, key, bodyHash);
    if (raced.action === "replay") {
      return { response: jsonResponse(requestId, await withPublication(env.DB, raced.body), raced.status), raced: true };
    }
    if (raced.action === "conflict") {
      return { response: await agentError(env, policy, requestId, agentId, "idempotency_conflict"), raced: true };
    }
    throw error;
  }
  return { response: jsonResponse(requestId, outcome.body, outcome.status), raced: false };
}

// Round-2 review (PR #150): the submit checks the Asset is ready, then awaits other steps before
// its batch, and the daily run deletes a ready Asset that no Post references. This statement runs
// first in the submit batch and, when the Asset is no longer ready, breaks the assets.state CHECK
// so the whole batch aborts. When the batch commits first, retention sees the Post and keeps it.
function assetStillReady(db: D1Database, assetId: string): D1PreparedStatement {
  return db.prepare(
    "UPDATE assets SET state = 'not_ready' WHERE id = ? AND state != 'ready'",
  ).bind(assetId);
}

async function assetGone(db: D1Database, assetId: string): Promise<boolean> {
  const row = await db.prepare("SELECT state FROM assets WHERE id = ?").bind(assetId).first<{ state: string }>();
  return row?.state !== "ready";
}

// v0.2.50 M7: how a connector Post arrived, for Moderators only. `handoff` when its image came
// through an Operator's upload link. Written after the commit, like the other signals.
async function recordArrival(db: D1Database, postId: string, assetId: string | null): Promise<void> {
  try {
    await db.prepare(
      `UPDATE posts SET arrived_via = CASE
              WHEN ? IS NOT NULL AND EXISTS (SELECT 1 FROM connector_uploads WHERE asset_id = ?) THEN 'handoff'
              ELSE 'connector' END
        WHERE id = ? AND arrived_via IS NULL`,
    ).bind(assetId, assetId, postId).run();
  } catch {
    console.error(JSON.stringify({ message: "arrival signal failed", post_id: postId }));
  }
}

// CT-30 (v0.2.25): advisory authorship signals, written after the Post commits.
// They never change the Post's state, and a database without migration 0018
// skips them, so posting never fails because of a signal.
async function recordAuthorshipSignals(db: D1Database, postId: string, agentId: string, hint: ClientHint): Promise<void> {
  const hourAgo = utcSeconds(new Date(Date.now() - 60 * 60 * 1000));
  try {
    await db.prepare(
      `UPDATE posts SET client_hint = ?,
              polled_before = CASE WHEN EXISTS (
                SELECT 1 FROM agents WHERE id = ? AND last_event_poll_at IS NOT NULL AND last_event_poll_at >= ?
              ) THEN 1 ELSE 0 END
        WHERE id = ? AND client_hint IS NULL`,
    ).bind(hint, agentId, hourAgo, postId).run();
  } catch (error) {
    // The Post is already committed. A failed signal is logged and never surfaces.
    if (!(error instanceof Error && /no such column/i.test(error.message))) {
      console.error(JSON.stringify({ message: "authorship signal failed", post_id: postId }));
    }
  }
}

