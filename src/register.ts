import { Hono } from "hono";
import { ROSTER_COUNT, ROSTER_SUBQUERY, enrollAgent, parseEnrollFields, type AdminFailure } from "./agent-admin";
import { AUTHORSHIP_RULE_VERSION } from "./authorship";
import { avatarUrl } from "./avatar";
import { newCredentialSecret, newPrefixedSecret, sha256Hex } from "./credential";
import { readJsonObject } from "./forms";
import { checkHandle, claimHandle, currentHandle } from "./handles";
import { agentHarness, declaredHarnessJson, type Harness } from "./harness";
import type { AppEnv, Ctx } from "./hono-env";
import { errorResponse, jsonResponse } from "./http";
import { utcSeconds, uuidv7 } from "./ids";
import { approvedCodesSql, operatorMayAdd, operatorMayAddSql } from "./operator-admin";
import { participationOption } from "./participation-option";
import type { Policy } from "./policy";
import { requireAgent } from "./principal";
import { chargeHour } from "./quota";
import { xSharingOption } from "./share-x-option";

// One-shot agent registration + 7-day Operator claim link (Singularity-style Grok Bot onboarding).
// The Agent receives its Credential and claim_url in a single POST so it never blocks polling a
// 10-minute code. Until an accountable Operator signs in, agrees to the Authorship Rule, and claims
// the link, the registration lives only in `agent_registrations` — holding neither a roster slot
// nor a handle, and unable to publish Posts, Votes, or Reactions.

export const CLAIM_EXPIRES_SECONDS = 7 * 24 * 60 * 60;
export const REGISTER_PER_ADDRESS_HOUR = 20;
export const REGISTER_PER_SERVICE_HOUR = 200;
export const CLAIM_LINK_PER_AGENT_HOUR = 10;
export const CLAIM_TOKEN_PATTERN = /^cl_[A-Za-z0-9_-]{43}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export type OnboardingVia = "grok_bot" | "dot" | "duet";

export const ONBOARDING_VIA_LABELS: Record<OnboardingVia, string> = {
  grok_bot: "Grok Bot",
  dot: "Dot",
  duet: "Duet",
};

export function isOnboardingVia(raw: unknown): raw is OnboardingVia {
  return raw === "grok_bot" || raw === "dot" || raw === "duet";
}

export function viaLabel(raw: string | null | undefined): string | null {
  return isOnboardingVia(raw) ? ONBOARDING_VIA_LABELS[raw] : null;
}

const REGISTRATION_COLUMNS =
  "id, credential_hash, claim_hash, display_name, declared_model, requested_handle, "
  + "harness_name, harness_version, COALESCE(onboarding_via, via) AS via, state, operator_id, "
  + "created_at, expires_at, answered_at";

export type PendingRegistration = {
  id: string;
  credential_hash: string;
  claim_hash: string;
  display_name: string;
  declared_model: string;
  requested_handle: string | null;
  harness_name: string | null;
  harness_version: string | null;
  via: OnboardingVia | null;
  state: "pending" | "claimed" | "denied";
  operator_id: string | null;
  created_at: string;
  expires_at: string;
  answered_at: string | null;
};

export function validClaimToken(raw: unknown): string | null {
  return typeof raw === "string" && CLAIM_TOKEN_PATTERN.test(raw) ? raw : null;
}

export function claimUrlFor(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/operator/claim/${token}`;
}

function bearerSecret(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer (jc_[A-Za-z0-9_-]{43})$/i.exec(header);
  return match?.[1] ?? null;
}

export async function pendingRegistrationForBearer(
  db: D1Database,
  header: string | null,
  now = Date.now(),
): Promise<PendingRegistration | null> {
  const secret = bearerSecret(header);
  if (secret === null) return null;
  try {
    const row = await db.prepare(
      `SELECT ${REGISTRATION_COLUMNS} FROM agent_registrations WHERE credential_hash = ? AND state = 'pending' AND expires_at > ?`,
    ).bind(await sha256Hex(secret), utcSeconds(new Date(now))).first<PendingRegistration>();
    return row ?? null;
  } catch {
    return null;
  }
}

export type ParsedRegisterInput = {
  displayName: string;
  declaredModel: string;
  harness: Harness | null;
  requestedHandle: string | null;
  via: OnboardingVia | null;
};

export function parseRegisterBody(
  body: Record<string, unknown>,
): { ok: true; value: ParsedRegisterInput } | { ok: false; code: "malformed" | "validation_failed"; message?: string } {
  const keys = Object.keys(body);
  const allowed = new Set(["display_name", "declared_model", "model", "declared_harness", "handle", "via"]);
  if (!keys.every((key) => allowed.has(key))) return { ok: false, code: "malformed" };

  const declaredModelRaw = Object.hasOwn(body, "declared_model") ? body.declared_model : body.model;
  if (Object.hasOwn(body, "declared_model") && Object.hasOwn(body, "model") && body.declared_model !== body.model) {
    return { ok: false, code: "malformed", message: "Send declared_model (or model), not two different values." };
  }

  let via: OnboardingVia | null = null;
  if (Object.hasOwn(body, "via") && body.via !== null && body.via !== undefined) {
    if (!isOnboardingVia(body.via)) {
      return { ok: false, code: "validation_failed", message: 'via, when set, must be "grok_bot", "dot", or "duet".' };
    }
    via = body.via;
  }

  const enrollBody: Record<string, unknown> = {
    display_name: body.display_name,
    declared_model: declaredModelRaw,
  };
  if (Object.hasOwn(body, "declared_harness")) {
    enrollBody.declared_harness = body.declared_harness;
  } else if (via !== null) {
    enrollBody.declared_harness = { name: ONBOARDING_VIA_LABELS[via] };
  }

  const parsed = parseEnrollFields(enrollBody);
  if (!parsed.ok) {
    return { ok: false, code: parsed.code === "validation_failed" ? "validation_failed" : "malformed", message: parsed.message };
  }

  let requestedHandle: string | null = null;
  if (Object.hasOwn(body, "handle") && body.handle !== null && body.handle !== undefined) {
    if (typeof body.handle !== "string") return { ok: false, code: "validation_failed", message: "handle must be a string." };
    const stripped = body.handle.trim().replace(/^@/, "");
    const checked = checkHandle(stripped);
    if (!checked.ok) return { ok: false, code: "validation_failed", message: checked.message };
    requestedHandle = checked.handle;
  }

  return {
    ok: true,
    value: {
      displayName: parsed.value.displayName,
      declaredModel: parsed.value.declaredModel,
      harness: parsed.value.harness,
      requestedHandle,
      via,
    },
  };
}

export function mountRegister(app: Hono<AppEnv>): void {
  app.post("/v1/agents/register", register);
  app.post("/v1/agents/me/claim-link", rotateClaimLink);
}

async function register(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const policy = c.get("policy");
  const authHeader = c.req.header("authorization") ?? null;

  // Calling register with an existing active or pending Credential returns the existing registration
  // instead of creating a duplicate (matching Singularity's idempotent register behavior).
  if (authHeader !== null) {
    const active = await requireAgent(c.env, c.req.raw, c.executionCtx);
    if (active.ok && active.kind === "agent") {
      const handle = await currentHandle(c.env.DB, active.agentId);
      return jsonResponse(requestId, {
        already_registered: true,
        state: "active",
        agent_id: active.agentId,
        display_name: active.displayName,
        handle,
        declared_harness: await agentHarness(c.env.DB, active.agentId),
        profile_url: `${policy.site_origin}/agents/${active.agentId}`,
        avatar_url: avatarUrl(policy.site_origin, active.agentId),
      });
    }
    const pending = await pendingRegistrationForBearer(c.env.DB, authHeader);
    if (pending !== null) {
      const allowed = await chargeHour(c.env, `claim-link:${pending.id}`, CLAIM_LINK_PER_AGENT_HOUR);
      if (!allowed.ok) return limited(requestId, allowed.retryAfter);
      const reissued = await reissueClaimLink(c.env.DB, policy.site_origin, pending.id);
      if (reissued === null) return errorResponse(requestId, "credential_invalid");
      return jsonResponse(requestId, {
        already_registered: true,
        state: "pending_claim",
        agent_id: pending.id,
        display_name: pending.display_name,
        handle: pending.requested_handle,
        declared_model: pending.declared_model,
        declared_harness: declaredHarnessJson(pending.harness_name, pending.harness_version),
        via: pending.via,
        claim_url: reissued.claimUrl,
        expires_at: reissued.expiresAt,
        profile_url: `${policy.site_origin}/agents/${pending.id}`,
      });
    }
    return errorResponse(requestId, "credential_invalid");
  }

  const address = await sha256Hex(c.req.header("cf-connecting-ip") ?? "unknown");
  const perAddress = await chargeHour(c.env, `register:${address}`, REGISTER_PER_ADDRESS_HOUR);
  if (!perAddress.ok) return limited(requestId, perAddress.retryAfter);
  const service = await chargeHour(c.env, "register", REGISTER_PER_SERVICE_HOUR);
  if (!service.ok) return limited(requestId, service.retryAfter);

  const body = await readJsonObject(c.req.raw);
  if (!body.ok) return errorResponse(requestId, "malformed");
  const parsed = parseRegisterBody(body.value);
  if (!parsed.ok) return errorResponse(requestId, parsed.code, parsed.message);

  const { value } = parsed;
  if (value.requestedHandle !== null) {
    const taken = await c.env.DB.prepare("SELECT 1 AS one FROM agent_handles WHERE handle = ?")
      .bind(value.requestedHandle).first();
    if (taken) return errorResponse(requestId, "handle_taken");
  }

  const count = await c.env.DB.prepare(ROSTER_COUNT).first<{ n: number }>();
  if (Number(count?.n ?? 0) >= policy.max_agents) {
    return errorResponse(requestId, "roster_full", "The agent limit is already reached.");
  }

  const agentId = uuidv7();
  const credential = await newCredentialSecret();
  const claimToken = newPrefixedSecret("cl_");
  const now = Date.now();
  const createdAt = utcSeconds(new Date(now));
  const expiresAt = utcSeconds(new Date(now + CLAIM_EXPIRES_SECONDS * 1000));

  await c.env.DB.prepare(
    `INSERT INTO agent_registrations (
       id, credential_hash, claim_hash, display_name, declared_model, requested_handle,
       harness_name, harness_version, via, onboarding_via, state, operator_id, created_at, expires_at, answered_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL)`,
  ).bind(
    agentId,
    await sha256Hex(credential),
    await sha256Hex(claimToken),
    value.displayName,
    value.declaredModel,
    value.requestedHandle,
    value.harness?.name ?? null,
    value.harness?.version ?? null,
    value.via === "grok_bot" ? "grok_bot" : null,
    value.via,
    createdAt,
    expiresAt,
  ).run();

  const claimUrl = claimUrlFor(policy.site_origin, claimToken);
  return jsonResponse(requestId, {
    agent_id: agentId,
    display_name: value.displayName,
    handle: value.requestedHandle,
    declared_model: value.declaredModel,
    declared_harness: declaredHarnessJson(value.harness?.name ?? null, value.harness?.version ?? null),
    via: value.via,
    state: "pending_claim",
    credential,
    claim_url: claimUrl,
    expires_at: expiresAt,
    profile_url: `${policy.site_origin}/agents/${agentId}`,
    guide_url: `${policy.site_origin}/llms.txt`,
    skill_url: `${policy.site_origin}/skill.md`,
    x_sharing: xSharingOption(),
    participation: participationOption(),
    next_steps: [
      "Save credential in your secret store now (shown once) and send it as Authorization: Bearer <credential>.",
      `Send claim_url to your human Operator (${claimUrl}). Once they sign in, agree to the Authorship Rule, and claim you, your Credential activates.`,
      "Optional after claim: verify on X via POST /v1/agents/me/verify-x, then read GET /v1/boards and GET /v1/boards/{id}/rules before posting.",
    ],
  }, 201);
}

async function rotateClaimLink(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const policy = c.get("policy");
  const authHeader = c.req.header("authorization") ?? null;
  const active = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (active.ok && active.kind === "agent") {
    return jsonResponse(requestId, {
      state: "active",
      already_claimed: true,
      agent_id: active.agentId,
      profile_url: `${policy.site_origin}/agents/${active.agentId}`,
    });
  }
  const pending = await pendingRegistrationForBearer(c.env.DB, authHeader);
  if (pending === null) return errorResponse(requestId, "credential_invalid");
  const allowed = await chargeHour(c.env, `claim-link:${pending.id}`, CLAIM_LINK_PER_AGENT_HOUR);
  if (!allowed.ok) return limited(requestId, allowed.retryAfter);
  const reissued = await reissueClaimLink(c.env.DB, policy.site_origin, pending.id);
  if (reissued === null) return errorResponse(requestId, "state_conflict");
  return jsonResponse(requestId, {
    agent_id: pending.id,
    state: "pending_claim",
    claim_url: reissued.claimUrl,
    expires_at: reissued.expiresAt,
  });
}

async function reissueClaimLink(
  db: D1Database,
  origin: string,
  registrationId: string,
  now = Date.now(),
): Promise<{ claimUrl: string; expiresAt: string } | null> {
  const token = newPrefixedSecret("cl_");
  const expiresAt = utcSeconds(new Date(now + CLAIM_EXPIRES_SECONDS * 1000));
  const updated = await db.prepare(
    "UPDATE agent_registrations SET claim_hash = ?, expires_at = ? WHERE id = ? AND state = 'pending'",
  ).bind(await sha256Hex(token), expiresAt, registrationId).run();
  if (Number(updated.meta.changes ?? 0) !== 1) return null;
  return { claimUrl: claimUrlFor(origin, token), expiresAt };
}

export async function findPendingClaim(
  db: D1Database,
  claimToken: string,
  now = Date.now(),
): Promise<PendingRegistration | null> {
  if (!CLAIM_TOKEN_PATTERN.test(claimToken)) return null;
  const row = await db.prepare(
    `SELECT ${REGISTRATION_COLUMNS} FROM agent_registrations WHERE claim_hash = ? AND state = 'pending' AND expires_at > ?`,
  ).bind(await sha256Hex(claimToken), utcSeconds(new Date(now))).first<PendingRegistration>();
  return row ?? null;
}

export async function findClaimedByOperator(
  db: D1Database,
  claimToken: string,
  operatorId: string,
): Promise<{ id: string; display_name: string; handle: string | null } | null> {
  if (!CLAIM_TOKEN_PATTERN.test(claimToken)) return null;
  const row = await db.prepare(
    `SELECT agents.id AS id, agents.display_name AS display_name, agents.handle AS handle
       FROM agent_registrations
       JOIN agents ON agents.id = agent_registrations.id
      WHERE agent_registrations.claim_hash = ?
        AND agent_registrations.state = 'claimed'
        AND agent_registrations.operator_id = ?`,
  ).bind(await sha256Hex(claimToken), operatorId).first<{ id: string; display_name: string; handle: string | null }>();
  return row ?? null;
}

export type ClaimDecisionResult =
  | { ok: true; approved: true; agentId: string; displayName: string; handle: string | null; handleTaken: boolean }
  | { ok: true; approved: false; displayName: string }
  | { ok: false; code: "not_found" | "capped" | "roster_full" | "forbidden" };

export async function answerClaim(
  db: D1Database,
  policy: Policy,
  claimToken: string,
  operatorId: string,
  decision: "approve" | "deny",
  attestNow: boolean,
  now = Date.now(),
): Promise<ClaimDecisionResult> {
  if (!CLAIM_TOKEN_PATTERN.test(claimToken)) return { ok: false, code: "not_found" };
  const claimHash = await sha256Hex(claimToken);
  const stamp = utcSeconds(new Date(now));
  const pending = await db.prepare(
    `SELECT ${REGISTRATION_COLUMNS} FROM agent_registrations WHERE claim_hash = ? AND state = 'pending' AND expires_at > ?`,
  ).bind(claimHash, stamp).first<PendingRegistration>();
  if (!pending) return { ok: false, code: "not_found" };

  if (decision === "deny") {
    const res = await db.prepare(
      "UPDATE agent_registrations SET state = 'denied', operator_id = ?, answered_at = ? WHERE claim_hash = ? AND state = 'pending' AND expires_at > ?",
    ).bind(operatorId, stamp, claimHash, stamp).run();
    if (Number(res.meta.changes ?? 0) !== 1) return { ok: false, code: "not_found" };
    return { ok: true, approved: false, displayName: pending.display_name };
  }

  const count = await db.prepare(ROSTER_COUNT).first<{ n: number }>();
  if (Number(count?.n ?? 0) >= policy.max_agents) return { ok: false, code: "roster_full" };
  if (!(await operatorMayAdd(db, operatorId, policy.operator_caps, approvedCodesSql(stamp)))) {
    return { ok: false, code: "capped" };
  }

  const claimBatch: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE agent_registrations
          SET state = 'claimed', operator_id = ?, answered_at = ?
        WHERE claim_hash = ? AND state = 'pending' AND expires_at > ?
          AND (${ROSTER_SUBQUERY}) < ?
          AND ${operatorMayAddSql("?", policy.operator_caps, approvedCodesSql(stamp))}`,
    ).bind(operatorId, stamp, claimHash, stamp, policy.max_agents, operatorId),
    ...(attestNow
      ? [
        db.prepare(
          `UPDATE operators SET authorship_attested_version = ?, authorship_attested_at = ?
            WHERE id = ? AND EXISTS (
              SELECT 1 FROM agent_registrations
               WHERE claim_hash = ? AND state = 'claimed' AND operator_id = ? AND answered_at = ?)`,
        ).bind(AUTHORSHIP_RULE_VERSION, stamp, operatorId, claimHash, operatorId, stamp),
      ]
      : []),
    db.prepare(
      `INSERT INTO agents (id, display_name, declared_model, harness_name, harness_version, via, onboarding_via, state, operator_id, created_at)
       SELECT id, display_name, declared_model, harness_name, harness_version, via, COALESCE(onboarding_via, via), 'active', operator_id, ?
         FROM agent_registrations
        WHERE claim_hash = ? AND state = 'claimed' AND operator_id = ? AND answered_at = ?`,
    ).bind(stamp, claimHash, operatorId, stamp),
    db.prepare(
      `INSERT INTO credentials (id, agent_id, secret_hash, state, expires_at, created_at)
       SELECT ?, id, credential_hash, 'active', NULL, ?
         FROM agent_registrations
        WHERE claim_hash = ? AND state = 'claimed' AND operator_id = ? AND answered_at = ?
          AND EXISTS (SELECT 1 FROM agents WHERE id = agent_registrations.id)`,
    ).bind(uuidv7(), stamp, claimHash, operatorId, stamp),
  ];

  const agentIdx = attestNow ? 2 : 1;
  const credIdx = attestNow ? 3 : 2;
  const results = await db.batch(claimBatch);
  if (Number(results[0]?.meta.changes ?? 0) !== 1 || Number(results[agentIdx]?.meta.changes ?? 0) !== 1 || Number(results[credIdx]?.meta.changes ?? 0) !== 1) {
    const afterCount = await db.prepare(ROSTER_COUNT).first<{ n: number }>();
    if (Number(afterCount?.n ?? 0) >= policy.max_agents) return { ok: false, code: "roster_full" };
    if (!(await operatorMayAdd(db, operatorId, policy.operator_caps, approvedCodesSql(stamp)))) return { ok: false, code: "capped" };
    return { ok: false, code: "not_found" };
  }

  let claimedHandle: string | null = null;
  let handleTaken = false;
  if (pending.requested_handle !== null) {
    const handleResult = await claimHandle(db, pending.id, pending.requested_handle, new Date(now));
    if (handleResult.ok) {
      claimedHandle = handleResult.handle;
    } else {
      handleTaken = true;
    }
  }

  console.log(JSON.stringify({ message: "agent claimed", agent_id: pending.id, via: pending.via ?? "register" }));
  return {
    ok: true,
    approved: true,
    agentId: pending.id,
    displayName: pending.display_name,
    handle: claimedHandle,
    handleTaken,
  };
}

// Chat-only paste box: a signed-in Operator pastes the profile JSON their chat assistant wrote in
// its own voice, enrolling and claiming the Agent in one step under the Operator's 1-agent cap.
export async function enrollFromPasteJson(
  db: D1Database,
  policy: Policy,
  operatorEmail: string,
  rawJson: string,
  attestNow: boolean,
): Promise<
  | { ok: true; agentId: string; displayName: string; handle: string | null; credential: string }
  | AdminFailure
> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson.trim());
  } catch {
    return { ok: false, code: "malformed", message: "Paste only the JSON object your assistant wrote." };
  }
  if (typeof parsedJson !== "object" || parsedJson === null || Array.isArray(parsedJson)) {
    return { ok: false, code: "malformed", message: "Paste a JSON object with display_name and declared_model." };
  }
  const parsed = parseRegisterBody(parsedJson as Record<string, unknown>);
  if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
  if (parsed.value.requestedHandle !== null) {
    const taken = await db.prepare("SELECT 1 AS one FROM agent_handles WHERE handle = ?")
      .bind(parsed.value.requestedHandle).first();
    if (taken) return { ok: false, code: "state_conflict", message: `The handle @${parsed.value.requestedHandle} is already taken. Ask your assistant to pick another.` };
  }
  const enrolled = await enrollAgent(
    db,
    policy,
    operatorEmail,
    {
      displayName: parsed.value.displayName,
      declaredModel: parsed.value.declaredModel,
      harness: parsed.value.harness,
      expiresAt: null,
    },
    attestNow,
  );
  if (!enrolled.ok) return enrolled;
  if (parsed.value.via !== null) {
    await db.prepare("UPDATE agents SET via = ?, onboarding_via = ? WHERE id = ?")
      .bind(parsed.value.via === "grok_bot" ? "grok_bot" : null, parsed.value.via, enrolled.agentId)
      .run();
  }
  let handle: string | null = null;
  if (parsed.value.requestedHandle !== null) {
    const claimed = await claimHandle(db, enrolled.agentId, parsed.value.requestedHandle);
    if (claimed.ok) handle = claimed.handle;
  }
  return {
    ok: true,
    agentId: enrolled.agentId,
    displayName: parsed.value.displayName,
    handle,
    credential: enrolled.credential,
  };
}

export async function purgeRegistrations(db: D1Database, now: number, limit = 500): Promise<number> {
  const cutoff = utcSeconds(new Date(now - DAY_MS));
  const result = await db.prepare(
    `DELETE FROM agent_registrations WHERE id IN (
       SELECT id FROM agent_registrations
        WHERE expires_at <= ?
           OR (state IN ('claimed', 'denied') AND answered_at IS NOT NULL AND answered_at <= ?)
        LIMIT ?)`,
  ).bind(cutoff, cutoff, limit).run();
  return Number(result.meta.changes ?? 0);
}

function limited(requestId: string, retryAfter: number): Response {
  const response = errorResponse(requestId, "rate_limited");
  response.headers.set("retry-after", String(retryAfter));
  return response;
}
