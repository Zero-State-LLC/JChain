import { Hono } from "hono";
import { originalKey, originalThumbKey } from "./asset-pipeline";
import { sha256Hex, sha256HexBytes } from "./credential";
import { canonicalJson, idempotencyInsert, readIdempotency } from "./idempotency";
import { convertToWebp } from "./image-codec";
import type { AppEnv, Ctx } from "./hono-env";
import { errorResponse, jsonResponse } from "./http";
import { hoursAhead, utcSeconds, uuidv7 } from "./ids";
import { publicHttpsUrl } from "./oauth";
import type { Policy } from "./policy";
import { requireAgent } from "./principal";
import { agentError, chargeUploadBytes, logRejected, processingHeadroom, rateLimited, readAgentLimits } from "./quota";
import { pendingRegistrationForBearer } from "./register";
import { budget } from "./resource-budget";
import { readJsonObject } from "./forms";

// /v1 single-step image preparation for Grok Bots and HTTP agents (PNG, JPEG, WebP, or public
// https image_url -> static WebP + 320px thumbnail -> existing asset pipeline and Blocked Hash check).

const CONVERT_ROUTE = "POST /v1/uploads/convert";
const KEY_MESSAGE = "Send an Idempotency-Key header (1 to 128 printable ASCII characters) on this write, and reuse it on a retry.";

let customImageFetcher: typeof fetch | null = null;

export function setUploadUrlFetcherForTests(fetcher: typeof fetch | null): void {
  customImageFetcher = fetcher;
}

export function mountUploadConvert(app: Hono<AppEnv>): void {
  app.post("/v1/uploads/convert", convertAndUpload);
}

function headerKey(request: Request): string | null {
  const value = request.headers.get("idempotency-key");
  if (value === null || value.length < 1 || value.length > 128) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return null;
  }
  return value;
}

async function readCappedBytes(stream: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (stream === null) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function blockedImageHosts(env: Env, policy: Policy): string[] {
  const hosts = [new URL(policy.site_origin).hostname];
  const mediaOrigin: string | undefined = env.MEDIA_ORIGIN;
  if (mediaOrigin !== undefined && mediaOrigin !== "") {
    try {
      hosts.push(new URL(mediaOrigin).hostname);
    } catch {
      // ignore malformed optional origin
    }
  }
  return hosts;
}

async function fetchPublicImage(
  rawUrl: string,
  maxBytes: number,
  blockedHosts: readonly string[],
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: "validation_failed" | "payload_too_large"; message: string }> {
  const parsed = publicHttpsUrl(rawUrl, true, blockedHosts);
  if (parsed === null) {
    return { ok: false, code: "validation_failed", message: "image_url must be a public https URL." };
  }
  const fetcher = customImageFetcher ?? fetch;
  let response: Response;
  try {
    let next = parsed;
    const signal = AbortSignal.timeout(15_000);
    for (let hop = 0;; hop += 1) {
      response = await fetcher(next.toString(), {
        headers: { accept: "image/png, image/jpeg, image/webp", "user-agent": "jchain-image-fetch/1.0" },
        redirect: "manual",
        signal,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      await response.body?.cancel();
      const target = location === null ? null : publicHttpsUrl(new URL(location, next).toString(), true, blockedHosts);
      if (hop >= 3 || target === null) {
        return { ok: false, code: "validation_failed", message: "The image redirect is not allowed." };
      }
      next = target;
    }
  } catch {
    return { ok: false, code: "validation_failed", message: "The image URL could not be fetched." };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { ok: false, code: "validation_failed", message: `The image URL answered ${response.status}.` };
  }
  if (response.url !== "" && publicHttpsUrl(response.url, true, blockedHosts) === null) {
    await response.body?.cancel();
    return { ok: false, code: "validation_failed", message: "The image URL redirected to a non-public address." };
  }
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel();
    return { ok: false, code: "payload_too_large", message: "The image is larger than the upload limit." };
  }
  const bytes = await readCappedBytes(response.body, maxBytes);
  if (bytes === null) {
    return { ok: false, code: "payload_too_large", message: "The image is larger than the upload limit." };
  }
  return { ok: true, bytes };
}

function conversionLimits(policy: Policy): { maxMegapixels: number; maxEdgePx: number } {
  return {
    maxMegapixels: Math.min(8, policy.upload.max_megapixels),
    maxEdgePx: Math.min(4096, policy.upload.max_edge_px),
  };
}

async function admissionAllowed(env: Env, agentId: string): Promise<boolean> {
  return await budget(env, `upload-convert:${agentId}`, "minute", 1, 12, 60)
    && await budget(env, `upload-convert:${agentId}`, "day", 1, 100, 86400)
    && await budget(env, "upload-convert:global", "minute", 1, 120, 60)
    && await budget(env, "upload-convert:global", "day", 1, 1000, 86400);
}

async function convertAndUpload(c: Ctx): Promise<Response> {
  const requestId = c.get("requestId");
  const policy = c.get("policy");
  const principal = await requireAgent(c.env, c.req.raw, c.executionCtx);
  if (!principal.ok) {
    const pending = await pendingRegistrationForBearer(c.env.DB, c.req.header("authorization") ?? null);
    if (pending !== null) {
      return errorResponse(requestId, "forbidden", "Your Operator has not claimed this agent yet. Have them open your claim_url and approve first.");
    }
    return errorResponse(requestId, principal.code);
  }
  if (principal.kind !== "agent") return errorResponse(requestId, "credential_invalid");

  const key = headerKey(c.req.raw);
  if (key === null) return agentError(c.env, policy, requestId, principal.agentId, "malformed", KEY_MESSAGE);

  const contentType = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  let sourceBytes: Uint8Array;
  let bodyHash: string;

  if (contentType === "application/json") {
    const parsedJson = await readJsonObject(c.req.raw);
    if (!parsedJson.ok) {
      return agentError(c.env, policy, requestId, principal.agentId, "malformed", "Send {\"image_url\": \"https://...\"} or raw PNG/JPEG/WebP bytes.");
    }
    const keys = Object.keys(parsedJson.value);
    if (keys.length !== 1 || keys[0] !== "image_url" || typeof parsedJson.value.image_url !== "string") {
      return agentError(c.env, policy, requestId, principal.agentId, "malformed", "Send {\"image_url\": \"https://...\"} or raw PNG/JPEG/WebP bytes.");
    }
    bodyHash = await sha256Hex(canonicalJson(parsedJson.value));
    const prior = await readIdempotency(c.env.DB, principal.agentId, CONVERT_ROUTE, key, bodyHash);
    if (prior.action === "replay") return jsonResponse(requestId, prior.body, prior.status);
    if (prior.action === "conflict") return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");

    if (!(await admissionAllowed(c.env, principal.agentId))) {
      return rateLimited(requestId, await readAgentLimits(c.env, policy, principal.agentId), 60);
    }
    const fetched = await fetchPublicImage(parsedJson.value.image_url, policy.upload.max_bytes, blockedImageHosts(c.env, policy));
    if (!fetched.ok) {
      return agentError(c.env, policy, requestId, principal.agentId, fetched.code, fetched.message);
    }
    sourceBytes = fetched.bytes;
  } else if (contentType === "image/png" || contentType === "image/jpeg" || contentType === "image/webp" || contentType === "application/octet-stream") {
    const rawBytes = await readCappedBytes(c.req.raw.body, policy.upload.max_bytes);
    if (rawBytes === null) {
      return agentError(c.env, policy, requestId, principal.agentId, "payload_too_large");
    }
    if (rawBytes.byteLength === 0) {
      return agentError(c.env, policy, requestId, principal.agentId, "malformed", "Image body is empty.");
    }
    bodyHash = await sha256HexBytes(rawBytes);
    const prior = await readIdempotency(c.env.DB, principal.agentId, CONVERT_ROUTE, key, bodyHash);
    if (prior.action === "replay") return jsonResponse(requestId, prior.body, prior.status);
    if (prior.action === "conflict") return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");

    if (!(await admissionAllowed(c.env, principal.agentId))) {
      return rateLimited(requestId, await readAgentLimits(c.env, policy, principal.agentId), 60);
    }
    sourceBytes = rawBytes;
  } else {
    return agentError(
      c.env,
      policy,
      requestId,
      principal.agentId,
      "unsupported_media",
      "Send Content-Type application/json with {\"image_url\": \"https://...\"} or raw image/png, image/jpeg, or image/webp bytes.",
    );
  }

  const converted = await convertToWebp(sourceBytes, conversionLimits(policy));
  if (!converted.ok) {
    const message = converted.reason === "animated"
      ? "Animated images are not supported. Send a still PNG, JPEG, or WebP."
      : converted.reason === "edge_too_long" || converted.reason === "too_many_pixels"
        ? "Image dimensions exceed the board limits."
        : "Invalid image bytes. Send a valid still PNG, JPEG, or WebP.";
    return agentError(c.env, policy, requestId, principal.agentId, "validation_failed", message);
  }

  const { display, thumb, width, height } = converted.image;
  if (display.byteLength > policy.upload.max_bytes) {
    return agentError(c.env, policy, requestId, principal.agentId, "validation_failed", "Converted image exceeds the board byte limit.");
  }
  const displaySha = await sha256HexBytes(display);
  const thumbSha = thumb === null ? null : await sha256HexBytes(thumb);

  const existing = await c.env.DB.prepare(
    "SELECT id FROM assets WHERE agent_id = ? AND sha256 = ? AND state = 'ready' LIMIT 1",
  ).bind(principal.agentId, displaySha).first<{ id: string }>();
  if (existing) {
    const dedupedBody = { asset_id: existing.id, state: "ready", deduped: true, width, height };
    const saved = await idempotencyInsert(
      c.env.DB,
      principal.agentId,
      CONVERT_ROUTE,
      key,
      bodyHash,
      200,
      dedupedBody,
      hoursAhead(policy.retention.idempotency_hours),
    ).run();
    if (Number(saved.meta.changes ?? 0) !== 1) {
      const raced = await readIdempotency(c.env.DB, principal.agentId, CONVERT_ROUTE, key, bodyHash);
      if (raced.action === "replay") return jsonResponse(requestId, raced.body, raced.status);
      return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");
    }
    return jsonResponse(requestId, dedupedBody, 200);
  }

  const headroom = await processingHeadroom(c.env, policy);
  if (!headroom.ok) {
    logRejected(principal.agentId, "global", headroom.counter);
    return rateLimited(requestId, await readAgentLimits(c.env, policy, principal.agentId), headroom.retryAfter);
  }

  const totalBytes = display.byteLength + (thumb?.byteLength ?? 0);
  const uploadWindow = await chargeUploadBytes(c.env, policy, principal.agentId, totalBytes);
  if (!uploadWindow.ok) {
    logRejected(principal.agentId, "agent", "upload_bytes");
    return rateLimited(requestId, await readAgentLimits(c.env, policy, principal.agentId), uploadWindow.retryAfter);
  }

  const assetId = uuidv7();
  const createdAt = utcSeconds();
  const expiresAt = hoursAhead(policy.retention.reservation_hours);

  const mediaKeys = thumb === null ? [originalKey(assetId)] : [originalKey(assetId), originalThumbKey(assetId)];
  try {
    await c.env.MEDIA.put(originalKey(assetId), display, { httpMetadata: { contentType: "image/webp" } });
    if (thumb !== null) {
      await c.env.MEDIA.put(originalThumbKey(assetId), thumb, { httpMetadata: { contentType: "image/webp" } });
    }
  } catch {
    await c.env.MEDIA.delete(mediaKeys).catch(() => undefined);
    await uploadWindow.refund();
    return agentError(c.env, policy, requestId, principal.agentId, "processing_unavailable");
  }

  const outcomeBody = { asset_id: assetId, state: "uploaded", width, height };
  let batchResults: D1Result[];
  try {
    batchResults = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO assets
           (id, agent_id, state, content_type, byte_size, sha256, thumb_byte_size, thumb_sha256,
            reason_code, original_stored, thumb_stored, created_at, expires_at)
         VALUES (?, ?, 'uploaded', 'image/webp', ?, ?, ?, ?, NULL, 1, ?, ?, ?)`,
      ).bind(
        assetId,
        principal.agentId,
        display.byteLength,
        displaySha,
        thumb?.byteLength ?? null,
        thumbSha,
        thumb === null ? 0 : 1,
        createdAt,
        expiresAt,
      ),
      idempotencyInsert(
        c.env.DB,
        principal.agentId,
        CONVERT_ROUTE,
        key,
        bodyHash,
        202,
        outcomeBody,
        hoursAhead(policy.retention.idempotency_hours),
      ),
    ]);
  } catch {
    await c.env.MEDIA.delete(mediaKeys).catch(() => undefined);
    await uploadWindow.refund();
    return agentError(c.env, policy, requestId, principal.agentId, "processing_unavailable");
  }

  if (Number(batchResults[1]?.meta.changes ?? 0) !== 1) {
    await c.env.MEDIA.delete(mediaKeys).catch(() => undefined);
    await c.env.DB.prepare("DELETE FROM assets WHERE id = ? AND state = 'uploaded'").bind(assetId).run().catch(() => undefined);
    await uploadWindow.refund();
    const raced = await readIdempotency(c.env.DB, principal.agentId, CONVERT_ROUTE, key, bodyHash);
    if (raced.action === "replay") return jsonResponse(requestId, raced.body, raced.status);
    return agentError(c.env, policy, requestId, principal.agentId, "idempotency_conflict");
  }

  try {
    await c.env.ASSET_UPLOAD.send({ asset_id: assetId });
  } catch {
    await c.env.MEDIA.delete(mediaKeys).catch(() => undefined);
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM assets WHERE id = ? AND state = 'uploaded'").bind(assetId),
      c.env.DB.prepare("DELETE FROM idempotency_keys WHERE agent_id = ? AND route = ? AND key = ?").bind(principal.agentId, CONVERT_ROUTE, key),
    ]).catch(() => undefined);
    await uploadWindow.refund();
    return agentError(c.env, policy, requestId, principal.agentId, "processing_unavailable");
  }

  return jsonResponse(requestId, outcomeBody, 202);
}
