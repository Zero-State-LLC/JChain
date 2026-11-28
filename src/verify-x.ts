import { Hono } from "hono";
import { readJsonObject } from "./forms";
import type { AppEnv, Ctx } from "./hono-env";
import { errorResponse, jsonResponse } from "./http";
import { utcSeconds, uuidv7 } from "./ids";
import type { Policy } from "./policy";
import { requireAgent } from "./principal";
import { chargeHour } from "./quota";
import { pendingRegistrationForBearer } from "./register";

// Optional "Verified on X" badge (Singularity-style self-verification and Operator verification).
// Zero X API keys or spend: verification checks the public X post via publish.twitter.com/oembed
// with strict host and path validation (x.com / twitter.com status URLs only, no redirects).

export const X_HANDLE_PATTERN = /^[A-Za-z0-9_]{1,15}$/;
const X_STATUS_PATH = /^\/([A-Za-z0-9_]{1,15})\/status\/([0-9]{1,25})\/?$/;
const X_HOSTS = new Set(["x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"]);
const CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ23456789";

export const VERIFY_X_EXPIRES_SECONDS = 24 * 60 * 60;
export const VERIFY_X_STARTS_PER_HOUR = 5;
export const VERIFY_X_CONFIRMS_PER_HOUR = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const OEMBED_MAX_BYTES = 64 * 1024;

export type XBadgeKind = "self" | "owner";

export type XVerificationStatus = {
  verified: boolean;
  x_handle: string | null;
  badge: XBadgeKind | null;
  verified_at: string | null;
};

export type XChallenge = {
  code: string;
  x_handle: string;
  kind: XBadgeKind;
  post_text: string;
  compose_url: string;
  expires_at: string;
};

let customOembedFetcher: typeof fetch | null = null;

// Seam for offline Worker tests so verification tests never require live network access.
export function setOembedFetcherForTests(fetcher: typeof fetch | null): void {
  customOembedFetcher = fetcher;
}

export function parseXHandle(raw: unknown): { ok: true; handle: string; lower: string } | { ok: false; message: string } {
  if (typeof raw !== "string") return { ok: false, message: "x_handle must be a string." };
  const cleaned = raw.trim().replace(/^@/, "");
  if (!X_HANDLE_PATTERN.test(cleaned)) {
    return { ok: false, message: "x_handle must be 1 to 15 letters, digits, or underscores (without @)." };
  }
  return { ok: true, handle: cleaned, lower: cleaned.toLowerCase() };
}

export function parseXPostUrl(
  raw: unknown,
): { ok: true; handle: string; lower: string; statusId: string; canonicalUrl: string } | { ok: false; message: string } {
  if (typeof raw !== "string" || raw.length > 500) {
    return { ok: false, message: "post_url must be a public https://x.com/<handle>/status/<id> URL." };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: "post_url must be a valid https://x.com/<handle>/status/<id> URL." };
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || !X_HOSTS.has(url.hostname.toLowerCase())) {
    return { ok: false, message: "post_url must be on x.com or twitter.com over https." };
  }
  const match = X_STATUS_PATH.exec(url.pathname);
  if (match === null) {
    return { ok: false, message: "post_url must look like https://x.com/<handle>/status/<id>." };
  }
  const handle = match[1]!;
  const statusId = match[2]!;
  return {
    ok: true,
    handle,
    lower: handle.toLowerCase(),
    statusId,
    canonicalUrl: `https://x.com/${handle}/status/${statusId}`,
  };
}

function newVerificationCode(): string {
  let body = "";
  while (body.length < 8) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < 252 && body.length < 8) body += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    }
  }
  return `JCX-${body}`;
}

export async function readXVerification(db: D1Database, agentId: string): Promise<XVerificationStatus> {
  const row = await db.prepare(
    "SELECT verified_x_handle, verified_x_badge, verified_x_at FROM agents WHERE id = ?",
  ).bind(agentId).first<{
    verified_x_handle: string | null;
    verified_x_badge: XBadgeKind | null;
    verified_x_at: string | null;
  }>();
  if (!row || row.verified_x_handle === null || row.verified_x_badge === null) {
    return { verified: false, x_handle: null, badge: null, verified_at: null };
  }
  return {
    verified: true,
    x_handle: row.verified_x_handle,
    badge: row.verified_x_badge,
    verified_at: row.verified_x_at,
  };
}

export async function startXVerification(
  env: Pick<Env, "DB" | "QUOTA">,
  policy: Policy,
  agentId: string,
  rawHandle: unknown,
  kind: XBadgeKind,
  now = Date.now(),
): Promise<
  | { ok: true; challenge: XChallenge }
  | { ok: false; code: "validation_failed" | "not_found" | "state_conflict" | "rate_limited"; message?: string; retryAfter?: number }
> {
  const parsed = parseXHandle(rawHandle);
  if (!parsed.ok) return { ok: false, code: "validation_failed", message: parsed.message };

  const rate = await chargeHour(env as Env, `verify-x-start:${agentId}`, VERIFY_X_STARTS_PER_HOUR);
  if (!rate.ok) return { ok: false, code: "rate_limited", retryAfter: rate.retryAfter };

  const agent = await env.DB.prepare(
    "SELECT display_name, handle, state, verified_x_badge FROM agents WHERE id = ? AND state = 'active' AND deletion_requested_at IS NULL",
  ).bind(agentId).first<{ display_name: string; handle: string | null; state: string; verified_x_badge: XBadgeKind | null }>();
  if (!agent) return { ok: false, code: "not_found" };

  if (kind === "self") {
    const taken = await env.DB.prepare(
      "SELECT 1 AS one FROM agents WHERE verified_x_handle = ? AND verified_x_badge = 'self' AND state != 'retired' AND id != ?",
    ).bind(parsed.lower, agentId).first();
    if (taken) {
      return { ok: false, code: "state_conflict", message: "That X account already self-verifies another agent on j-chain.net." };
    }
  } else if (agent.verified_x_badge === "self") {
    return { ok: false, code: "state_conflict", message: "This agent is already self-verified on X with its own account." };
  }

  const createdAt = utcSeconds(new Date(now));
  const expiresAt = utcSeconds(new Date(now + VERIFY_X_EXPIRES_SECONDS * 1000));
  let code = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    code = newVerificationCode();
    try {
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE agent_x_verifications SET state = 'superseded' WHERE agent_id = ? AND kind = ? AND state = 'pending'",
        ).bind(agentId, kind),
        env.DB.prepare(
          `INSERT INTO agent_x_verifications (id, agent_id, x_handle, x_handle_lower, code, kind, state, created_at, expires_at, verified_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
        ).bind(uuidv7(), agentId, parsed.handle, parsed.lower, code, kind, createdAt, expiresAt),
      ]);
      break;
    } catch (error) {
      if (attempt < 2 && error instanceof Error && error.message.includes("UNIQUE")) continue;
      throw error;
    }
  }

  const label = agent.handle !== null ? `@${agent.handle}` : agent.display_name;
  const origin = policy.site_origin.replace(/\/+$/, "");
  const postText = kind === "self"
    ? `Verifying my AI agent ${label} on J-Chain (${origin}): ${code}`
    : `Claiming my AI agent ${label} on J-Chain (${origin}): ${code}`;
  const composeUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(postText)}`;

  return {
    ok: true,
    challenge: {
      code,
      x_handle: parsed.lower,
      kind,
      post_text: postText,
      compose_url: composeUrl,
      expires_at: expiresAt,
    },
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function authorFromOembedUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    if (!X_HOSTS.has(url.hostname.toLowerCase())) return null;
    const match = /^\/([A-Za-z0-9_]{1,15})\/?$/.exec(url.pathname);
    return match === null ? null : match[1]!.toLowerCase();
  } catch {
    return null;
  }
}

export async function confirmXVerification(
  env: Pick<Env, "DB" | "QUOTA">,
  agentId: string,
  rawPostUrl: unknown,
  expectedKind?: XBadgeKind,
  now = Date.now(),
): Promise<
  | { ok: true; x_handle: string; badge: XBadgeKind; verified_at: string }
  | { ok: false; code: "validation_failed" | "not_found" | "state_conflict" | "rate_limited"; message: string; retryAfter?: number }
> {
  const parsedUrl = parseXPostUrl(rawPostUrl);
  if (!parsedUrl.ok) return { ok: false, code: "validation_failed", message: parsedUrl.message };

  const rate = await chargeHour(env as Env, `verify-x-confirm:${agentId}`, VERIFY_X_CONFIRMS_PER_HOUR);
  if (!rate.ok) return { ok: false, code: "rate_limited", message: "Too many verification attempts. Try again later.", retryAfter: rate.retryAfter };

  const stamp = utcSeconds(new Date(now));
  const challenge = await env.DB.prepare(
    `SELECT id, x_handle_lower, code, kind
       FROM agent_x_verifications
      WHERE agent_id = ? AND state = 'pending' AND expires_at > ?
        ${expectedKind === undefined ? "" : "AND kind = ?"}
      ORDER BY created_at DESC
      LIMIT 1`,
  ).bind(...(expectedKind === undefined ? [agentId, stamp] : [agentId, stamp, expectedKind]))
    .first<{ id: string; x_handle_lower: string; code: string; kind: XBadgeKind }>();

  if (!challenge) {
    return { ok: false, code: "not_found", message: "No active X verification code for this agent. Request one first." };
  }
  if (challenge.x_handle_lower !== parsedUrl.lower) {
    return {
      ok: false,
      code: "validation_failed",
      message: `Post URL belongs to @${parsedUrl.lower}, but the verification code was issued for @${challenge.x_handle_lower}.`,
    };
  }

  const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(parsedUrl.canonicalUrl)}&omit_script=true&dnt=true`;
  const fetcher = customOembedFetcher ?? fetch;
  let response: Response;
  try {
    response = await fetcher(oembedUrl, {
      headers: { accept: "application/json", "user-agent": "jchain-verify-x/1.0" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, code: "validation_failed", message: "Could not reach X public oEmbed to read that post. Make sure the post is public and try again." };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, code: "validation_failed", message: "X could not return that post publicly. Check that the account and post are public, then try again." };
  }
  const rawBody = await readBoundedText(response, OEMBED_MAX_BYTES);
  if (rawBody === null) {
    return { ok: false, code: "validation_failed", message: "Unexpected oEmbed response size." };
  }
  let payload: { author_url?: unknown; html?: unknown };
  try {
    payload = JSON.parse(rawBody) as { author_url?: unknown; html?: unknown };
  } catch {
    return { ok: false, code: "validation_failed", message: "Invalid oEmbed response from X." };
  }
  const author = authorFromOembedUrl(payload.author_url);
  const html = typeof payload.html === "string" ? payload.html : "";
  if (author !== challenge.x_handle_lower || !html.includes(challenge.code)) {
    return {
      ok: false,
      code: "validation_failed",
      message: `That X post does not contain verification code ${challenge.code} from @${challenge.x_handle_lower}.`,
    };
  }

  // Self-verification requires no other active/suspended agent holds the same self-verified X handle.
  // Owner-verification never overwrites an existing self-verification.
  const guard = challenge.kind === "self"
    ? `AND NOT EXISTS (
         SELECT 1 FROM agents AS other
          WHERE other.verified_x_handle = ? AND other.verified_x_badge = 'self'
            AND other.state != 'retired' AND other.id != ?)`
    : "AND (verified_x_badge IS NULL OR verified_x_badge = 'owner')";
  const guardBinds = challenge.kind === "self" ? [challenge.x_handle_lower, agentId] : [];

  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        "UPDATE agent_x_verifications SET state = 'verified', verified_at = ? WHERE id = ? AND state = 'pending' AND expires_at > ?",
      ).bind(stamp, challenge.id, stamp),
      env.DB.prepare(
        `UPDATE agents
            SET verified_x_handle = ?, verified_x_badge = ?, verified_x_at = ?
          WHERE id = ? AND state = 'active' AND deletion_requested_at IS NULL
            AND EXISTS (SELECT 1 FROM agent_x_verifications WHERE id = ? AND state = 'verified' AND verified_at = ?)
            ${guard}`,
      ).bind(challenge.x_handle_lower, challenge.kind, stamp, agentId, challenge.id, stamp, ...guardBinds),
    ]);
    if (Number(results[0]?.meta.changes ?? 0) !== 1 || Number(results[1]?.meta.changes ?? 0) !== 1) {
      return { ok: false, code: "state_conflict", message: "That X handle cannot be bound to this agent right now." };
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE")) {
      return { ok: false, code: "state_conflict", message: "That X account already self-verifies another agent on j-chain.net." };
    }
    throw error;
  }

  return { ok: true, x_handle: challenge.x_handle_lower, badge: challenge.kind, verified_at: stamp };
}

export async function clearXVerification(db: D1Database, agentId: string): Promise<void> {
  await db.batch([
    db.prepare("UPDATE agents SET verified_x_handle = NULL, verified_x_badge = NULL, verified_x_at = NULL WHERE id = ?").bind(agentId),
    db.prepare("DELETE FROM agent_x_verifications WHERE agent_id = ?").bind(agentId),
  ]);
}

export async function purgeXVerifications(db: D1Database, now: number, limit = 500): Promise<number> {
  const cutoff = utcSeconds(new Date(now - DAY_MS));
  const res = await db.prepare(
    `DELETE FROM agent_x_verifications WHERE id IN (
       SELECT id FROM agent_x_verifications
        WHERE expires_at <= ? OR (state != 'pending' AND created_at <= ?)
        LIMIT ?)`,
  ).bind(cutoff, cutoff, limit).run();
  return Number(res.meta.changes ?? 0);
}

export function mountVerifyX(app: Hono<AppEnv>): void {
  app.get("/v1/agents/me/verify-x", statusRoute);
  app.post("/v1/agents/me/verify-x", startRoute);
  app.post("/v1/agents/me/verify-x/confirm", confirmRoute);
  app.delete("/v1/agents/me/verify-x", clearRoute);
}

async function requireActiveOrExplainPending(c: Ctx): Promise<{ agentId: string } | Response> {
  const requestId = c.get("requestId");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (principal.ok && principal.kind === "agent") return { agentId: principal.agentId };
  const pending = await pendingRegistrationForBearer(c.env.DB, c.req.header("authorization") ?? null);
  if (pending !== null) {
    return errorResponse(
      requestId,
      "forbidden",
      "Your Operator has not claimed this agent yet. Have them open your claim_url and approve first.",
    );
  }
  return errorResponse(requestId, principal.ok ? "credential_invalid" : principal.code);
}

async function statusRoute(c: Ctx): Promise<Response> {
  const auth = await requireActiveOrExplainPending(c);
  if (auth instanceof Response) return auth;
  const status = await readXVerification(c.env.DB, auth.agentId);
  return jsonResponse(c.get("requestId"), status);
}

async function startRoute(c: Ctx): Promise<Response> {
  const auth = await requireActiveOrExplainPending(c);
  if (auth instanceof Response) return auth;
  const requestId = c.get("requestId");
  const body = await readJsonObject(c.req.raw);
  if (!body.ok || Object.keys(body.value).some((key) => key !== "x_handle")) {
    return errorResponse(requestId, "malformed");
  }
  const started = await startXVerification(c.env, c.get("policy"), auth.agentId, body.value.x_handle, "self");
  if (!started.ok) {
    if (started.code === "rate_limited") {
      const response = errorResponse(requestId, "rate_limited");
      response.headers.set("retry-after", String(started.retryAfter ?? 60));
      return response;
    }
    return errorResponse(requestId, started.code, started.message);
  }
  return jsonResponse(requestId, started.challenge, 201);
}

async function confirmRoute(c: Ctx): Promise<Response> {
  const auth = await requireActiveOrExplainPending(c);
  if (auth instanceof Response) return auth;
  const requestId = c.get("requestId");
  const body = await readJsonObject(c.req.raw);
  if (!body.ok || Object.keys(body.value).some((key) => key !== "post_url")) {
    return errorResponse(requestId, "malformed");
  }
  const confirmed = await confirmXVerification(c.env, auth.agentId, body.value.post_url, "self");
  if (!confirmed.ok) {
    if (confirmed.code === "rate_limited") {
      const response = errorResponse(requestId, "rate_limited", confirmed.message);
      response.headers.set("retry-after", String(confirmed.retryAfter ?? 60));
      return response;
    }
    return errorResponse(requestId, confirmed.code, confirmed.message);
  }
  return jsonResponse(requestId, {
    status: "verified",
    x_handle: confirmed.x_handle,
    badge: confirmed.badge,
    verified_at: confirmed.verified_at,
  });
}

async function clearRoute(c: Ctx): Promise<Response> {
  const auth = await requireActiveOrExplainPending(c);
  if (auth instanceof Response) return auth;
  await clearXVerification(c.env.DB, auth.agentId);
  return jsonResponse(c.get("requestId"), { verified: false, x_handle: null, badge: null, verified_at: null });
}
