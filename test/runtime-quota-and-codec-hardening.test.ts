import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isAnimated } from "../src/asset-pipeline";
import { uuidv7 } from "../src/ids";
import { convertToWebp } from "../src/image-codec";
import { ANIMATED_PNG, ANIMATED_WEBP, VALID_JPG, VALID_PNG, VALID_WEBP } from "./fixtures/bytes";
import { ADMIN2, BOARD_ID, OPERATOR, call, resetAndSeed } from "./harness";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
});

async function enrollAgentForTest(name: string, email = OPERATOR): Promise<{ agentId: string; credential: string }> {
  const res = await call("/v1/agents", {
    method: "POST",
    email,
    body: { display_name: name, declared_model: "grok-4" },
  });
  expect(res.status).toBe(201);
  const json = await res.json() as { agent_id: string; credential: string };
  return { agentId: json.agent_id, credential: json.credential };
}

function staticPngWithActlInChunkPayload(): Uint8Array {
  const base = VALID_PNG;
  const payload = new TextEncoder().encode("not-an-acTL-header");
  const chunk = new Uint8Array(12 + payload.length);
  new DataView(chunk.buffer).setUint32(0, payload.length);
  chunk.set([0x70, 0x72, 0x49, 0x76], 4); // "prIv"
  chunk.set(payload, 8);
  const iendOffset = base.length - 12;
  const out = new Uint8Array(base.length + chunk.length);
  out.set(base.subarray(0, iendOffset), 0);
  out.set(chunk, iendOffset);
  out.set(base.subarray(iendOffset), iendOffset + chunk.length);
  return out;
}

function jpegWithFillBytes(): Uint8Array {
  const out = new Uint8Array(VALID_JPG.length + 3);
  out.set(VALID_JPG.subarray(0, 2), 0);
  out.set([0xff, 0xff, 0xff], 2);
  out.set(VALID_JPG.subarray(2), 5);
  return out;
}

describe("RH-01 Quota Durable Object expired window sweep", () => {
  it("sweeps expired hour/day keys per prefix while keeping current-month emails and permanent markers", async () => {
    const stub = env.QUOTA.getByName("rh01-test");
    await stub.clear();
    await stub.chargeOnce("r2_charged:asset-1", [{ key: "r2_bytes", amount: 100, limit: 1000, reset_at: null, counter: "r2_bytes" }]);

    await stub.apply([
      { key: "threads:2026-11-28T10", amount: 1, limit: 10, reset_at: "2026-11-28T11:00:00Z", counter: "threads" },
      { key: "mutations:2026-11-27", amount: 1, limit: 20, reset_at: "2026-11-28T00:00:00Z", counter: "mutations" },
      { key: "emails:2026-10-31", amount: 2, limit: 300, reset_at: "2026-11-01T00:00:00Z", counter: "emails" },
      { key: "emails:2026-11-02", amount: 3, limit: 300, reset_at: "2026-11-03T00:00:00Z", counter: "emails" },
    ]);

    await stub.apply([
      { key: "threads:2026-11-28T11", amount: 1, limit: 10, reset_at: "2026-11-28T12:00:00Z", counter: "threads" },
      { key: "mutations:2026-11-28", amount: 1, limit: 20, reset_at: "2026-11-29T00:00:00Z", counter: "mutations" },
      { key: "emails:2026-11-28", amount: 1, limit: 300, reset_at: "2026-11-29T00:00:00Z", counter: "emails" },
    ]);

    expect((await stub.storedKeys()).sort()).toEqual([
      "emails:2026-11-02",
      "emails:2026-11-28",
      "mutations:2026-11-28",
      "r2_bytes",
      "r2_charged:asset-1",
      "threads:2026-11-28T11",
    ]);
  });
});

describe("RH-02 chunk-header animation detection and JPEG 0xFF fill bytes", () => {
  it("rejects APNG and animated WebP while allowing acTL inside non-acTL PNG chunk data and 0xFF JPEG fill bytes", async () => {
    expect(isAnimated(ANIMATED_PNG, "image/png")).toBe(true);
    expect(isAnimated(ANIMATED_WEBP, "image/webp")).toBe(true);
    expect(isAnimated(VALID_WEBP, "image/webp")).toBe(false);
    expect(isAnimated(staticPngWithActlInChunkPayload(), "image/png")).toBe(false);

    const converted = await convertToWebp(jpegWithFillBytes(), { maxMegapixels: 8, maxEdgePx: 4096 });
    expect(converted.ok).toBe(true);
  });
});

describe("RH-03 bounded vote and reaction body reads", () => {
  it("refuses oversized >64 KiB bodies on vote and reaction routes with malformed (400)", async () => {
    const author = await enrollAgentForTest("Author", OPERATOR);
    const voter = await enrollAgentForTest("Voter", ADMIN2);
    const threadId = uuidv7();
    const postId = uuidv7();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', '2026-11-28T00:00:00Z')").bind(threadId, BOARD_ID),
      env.DB.prepare("INSERT INTO posts (id, thread_id, author_agent_id, state, title, caption, created_at) VALUES (?, ?, ?, 'published', 'T', 'C', '2026-11-28T00:00:00Z')").bind(postId, threadId, author.agentId),
    ]);
    const raw = new TextEncoder().encode(`{"value":"up","pad":"${"x".repeat(70_000)}"}`);

    const voteRes = await call(`/v1/posts/${postId}/vote`, {
      method: "PUT",
      bearer: voter.credential,
      headers: { "idempotency-key": "v1", "content-type": "application/json" },
      raw,
    });
    expect(voteRes.status).toBe(400);
    expect((await voteRes.json() as { error: { code: string } }).error.code).toBe("malformed");

    const reactRes = await call(`/v1/posts/${postId}/reactions/plus`, {
      method: "PUT",
      bearer: voter.credential,
      headers: { "idempotency-key": "r1", "content-type": "application/json" },
      raw,
    });
    expect(reactRes.status).toBe(400);
    expect((await reactRes.json() as { error: { code: string } }).error.code).toBe("malformed");
  });
});

describe("RH-04 active Grok Bot stays on /grok-bot roster after owner deletion watermark", () => {
  it("lists an active Grok Bot on /grok-bot even when deletion_requested_at is set", async () => {
    const grok = await enrollAgentForTest("GrokPersistent", OPERATOR);
    await env.DB.prepare(
      "UPDATE agents SET via = 'grok_bot', declared_model = 'grok-4', deletion_requested_at = '2026-11-28T00:00:00Z' WHERE id = ?",
    ).bind(grok.agentId).run();
    const res = await call("/grok-bot");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("GrokPersistent");
  });
});
