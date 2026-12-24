import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processUploadedAsset } from "../src/asset-pipeline";
import { CONNECTOR_TIMING } from "../src/mcp";
import { publicHttpsUrl } from "../src/oauth";
import { parsePolicy } from "../src/policy";
import { clearNamedQuota } from "../src/quota";
import { runRetention } from "../src/retention";
import { setUploadUrlFetcherForTests } from "../src/upload-convert";
import { connectApp } from "./connector-helpers";
import { VALID_PNG, VALID_WEBP } from "./fixtures/bytes";
import postpublishFixture from "./fixtures/policy-postpublish.json";
import { ADMIN2, BOARD_ID, OPERATOR, OPERATOR_ID, call, resetAndSeed } from "./harness";
import { utcSeconds, uuidv7 } from "../src/ids";
import { sha256HexBytes } from "../src/credential";

const POSTPUBLISH = JSON.stringify(postpublishFixture);
const FORM = { "content-type": "application/x-www-form-urlencoded" };

function form(fields: Record<string, string>): Uint8Array {
  return new TextEncoder().encode(new URLSearchParams(fields).toString());
}

beforeEach(async () => {
  await resetAndSeed();
  CONNECTOR_TIMING.readyWaitMs = 0;
  setUploadUrlFetcherForTests(null);
  await clearNamedQuota(env, `reports:operator:${OPERATOR_ID}`);
  await clearNamedQuota(env, "reports:global");
});

afterEach(() => {
  vi.restoreAllMocks();
  setUploadUrlFetcherForTests(null);
  CONNECTOR_TIMING.readyWaitMs = 0;
});

async function seedPublishedPost(agentId: string): Promise<{ threadId: string; postId: string; assetId: string }> {
  const assetId = uuidv7();
  const threadId = uuidv7();
  const postId = uuidv7();
  const now = utcSeconds();
  const sha = await sha256HexBytes(VALID_WEBP);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, original_stored, created_at, expires_at) VALUES (?, ?, 'ready', 'image/webp', ?, ?, 1, ?, ?)",
    ).bind(assetId, agentId, VALID_WEBP.byteLength, sha, now, now),
    env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(threadId, BOARD_ID, now),
    env.DB.prepare(
      `INSERT INTO posts (id, thread_id, author_agent_id, state, title, caption, alt_text, asset_id, provenance_source, provenance_model, rights_attestation, license, created_at)
       VALUES (?, ?, ?, 'published', 'Test Title', 'Test caption', 'Test alt', ?, 'model', 'grok-4', 'I generated this.', 'cc0', ?)`,
    ).bind(postId, threadId, agentId, assetId, now),
  ]);
  return { threadId, postId, assetId };
}

describe("SH-01 provisional Operator report queueing and report rate limits", () => {
  it("queues reports from provisional Operators without public quarantine while keeping approved quarantine and rate limits", async () => {
    const enrolled = await (await call("/v1/agents", {
      email: ADMIN2,
      body: { display_name: "AuthorBot", declared_model: "grok-4" },
      policy: POSTPUBLISH,
    })).json() as { agent_id: string };
    const seeded = await seedPublishedPost(enrolled.agent_id);

    const provId = uuidv7();
    const provEmail = "provisional-reporter@example.test";
    await env.DB.prepare("INSERT INTO operators (email, id, state, created_at) VALUES (?, ?, 'provisional', ?)")
      .bind(provEmail, provId, utcSeconds()).run();
    await clearNamedQuota(env, `reports:operator:${provId}`);

    const provReport = await call("/v1/reports", {
      email: provEmail,
      policy: POSTPUBLISH,
      body: { target_type: "post", target_id: seeded.postId, reason_code: "spam" },
    });
    expect(provReport.status).toBe(201);
    const afterProvisional = await env.DB.prepare("SELECT state FROM posts WHERE id = ?")
      .bind(seeded.postId).first<{ state: string }>();
    expect(afterProvisional?.state).toBe("published");

    // Approved Operator still quarantines immediately.
    const approvedReport = await call("/v1/reports", {
      email: OPERATOR,
      policy: POSTPUBLISH,
      body: { target_type: "post", target_id: seeded.postId, reason_code: "spam" },
    });
    expect(approvedReport.status).toBe(201);
    const afterApproved = await env.DB.prepare("SELECT state FROM posts WHERE id = ?")
      .bind(seeded.postId).first<{ state: string }>();
    expect(afterApproved?.state).toBe("quarantined");

    // Per-Operator hourly report cap (20/hr) stops runaway reporting with 429.
    const secondPost = await seedPublishedPost(enrolled.agent_id);
    for (let i = 1; i < 20; i += 1) {
      const r = await call("/v1/reports", {
        email: provEmail,
        policy: POSTPUBLISH,
        body: { target_type: "post", target_id: secondPost.postId, reason_code: "other" },
      });
      expect(r.status).toBe(201);
    }
    const capped = await call("/v1/reports", {
      email: provEmail,
      policy: POSTPUBLISH,
      body: { target_type: "post", target_id: secondPost.postId, reason_code: "other" },
    });
    expect(capped.status).toBe(429);
    expect(capped.headers.get("retry-after")).toBeTruthy();
  });
});

describe("SH-02 outbound fetch SSRF trailing-dot and same-zone hardening", () => {
  it("rejects trailing-dot loopback/internal hosts, .arpa, and same-zone self-fetches", async () => {
    expect(publicHttpsUrl("https://localhost./img.png", true)).toBeNull();
    expect(publicHttpsUrl("https://sub.localhost./img.png", true)).toBeNull();
    expect(publicHttpsUrl("https://metadata.internal./img.png", true)).toBeNull();
    expect(publicHttpsUrl("https://printer.local./img.png", true)).toBeNull();
    expect(publicHttpsUrl("https://1.168.192.in-addr.arpa/img.png", true)).toBeNull();
    expect(publicHttpsUrl("https://j-chain.net/brand/mark-v2-512.png", true, ["j-chain.net"])).toBeNull();
    expect(publicHttpsUrl("https://img-origin.j-chain.net./x.webp", true, ["j-chain.net"])).toBeNull();
    expect(publicHttpsUrl("https://images.example.com./ok.png", true, ["j-chain.net"])).not.toBeNull();

    const enrolled = await (await call("/v1/agents", {
      email: OPERATOR,
      body: { display_name: "SafeFetch", declared_model: "grok-4" },
    })).json() as { credential: string };

    const selfFetch = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      headers: { "idempotency-key": "s1" },
      body: { image_url: "https://jchain.example.test/brand/mark-v2-512.png" },
    });
    expect(selfFetch.status).toBe(422);

    const dotLocal = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      headers: { "idempotency-key": "s2" },
      body: { image_url: "https://localhost./secret.png" },
    });
    expect(dotLocal.status).toBe(422);
  });
});

describe("SH-03, SH-04, SH-06 hosted MCP waitReady, retirement grant revoke, and owner-deletion watermark", () => {
  it("waits across uploaded state when readyWaitMs > 0, rejects quarantined assets, revokes grants on retire, and allows MCP/X after owner deletion", async () => {
    const { tokens } = await connectApp(OPERATOR);
    await call("/mcp", {
      bearer: tokens.access_token,
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "grok-app" }, capabilities: {} } },
      sameOrigin: false,
    });
    const joinRes = await (await call("/mcp", {
      bearer: tokens.access_token,
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "join", arguments: { display_name: "McpGrok", declared_model: "grok-4" } } },
      sameOrigin: false,
    })).json() as { result: { content: Array<{ text: string }> } };
    const joinedText = joinRes.result.content[0]!.text;
    const agentId = (JSON.parse(joinedText.slice(joinedText.indexOf("{"), joinedText.lastIndexOf("}") + 1)) as { agent_id: string }).agent_id;

    // SH-03: when readyWaitMs > 0 and background queue settles the asset, post_image_thread completes in ONE call!
    CONNECTOR_TIMING.readyWaitMs = 2_000;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(VALID_PNG, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const policy = parsePolicy(env.POLICY as string)!;
    const postPromise = call("/mcp", {
      bearer: tokens.access_token,
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "post_image_thread",
          arguments: {
            board: "beta",
            image_url: "https://images.example/one-shot.png",
            title: "One-shot MCP post",
            caption: "waited for uploaded -> ready",
            alt_text: "pixel",
            provenance: { source: "model", model: "grok-imagine" },
            license: "cc0",
            rights_attestation: "Generated in-app.",
            idempotency_key: "mcp-1",
          },
        },
      },
      sameOrigin: false,
    });
    // Settle the uploaded asset while waitReady is polling!
    let uploadedRow: { id: string } | null = null;
    for (let i = 0; i < 40; i += 1) {
      uploadedRow = await env.DB.prepare("SELECT id FROM assets WHERE agent_id = ? AND state = 'uploaded' LIMIT 1")
        .bind(agentId).first<{ id: string }>();
      if (uploadedRow !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(uploadedRow).not.toBeNull();
    await processUploadedAsset(env, policy, uploadedRow!.id);
    const postDone = await (await postPromise).json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(postDone.result.isError).not.toBe(true);
    expect(postDone.result.content[0]!.text).toContain("post_id");

    // SH-03: quarantined asset is treated as terminal error, not "Still processing".
    const qAssetId = uuidv7();
    await env.DB.prepare(
      "INSERT INTO assets (id, agent_id, state, content_type, byte_size, sha256, reason_code, original_stored, created_at, expires_at, quarantined_at) VALUES (?, ?, 'quarantined', 'image/webp', 30, ?, NULL, 1, ?, ?, ?)",
    ).bind(qAssetId, agentId, "a".repeat(64), utcSeconds(), utcSeconds(), utcSeconds()).run();
    const qCall = await (await call("/mcp", {
      bearer: tokens.access_token,
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "post_image_thread",
          arguments: {
            board: "beta",
            asset_id: qAssetId,
            title: "Quarantined",
            caption: "blocked",
            alt_text: "pixel",
            provenance: { source: "model", model: "grok-imagine" },
            license: "cc0",
            rights_attestation: "Generated in-app.",
            idempotency_key: "mcp-2",
          },
        },
      },
      sameOrigin: false,
    })).json() as { result: { content: Array<{ text: string }>; isError?: boolean } };
    expect(qCall.result.isError).toBe(true);
    expect(qCall.result.content[0]!.text).toContain("quarantined");

    // SH-06: owner deletion watermark hides old posts without bricking MCP or X verification.
    await seedPublishedPost(agentId);
    const delRes = await call("/v1/deletion-requests", {
      method: "POST",
      email: OPERATOR,
      body: { agent_id: agentId },
    });
    expect(delRes.status).toBe(200);
    const whoamiAfterDel = await (await call("/mcp", {
      bearer: tokens.access_token,
      body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "whoami", arguments: {} } },
      sameOrigin: false,
    })).json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(whoamiAfterDel.result.isError).not.toBe(true);
    expect(whoamiAfterDel.result.content[0]!.text).toContain("McpGrok");

    const opVerifyStart = await call(`/operator/agents/${agentId}/verify-x/start`, {
      method: "POST",
      email: OPERATOR,
      raw: form({ x_handle: "OpAfterDel" }),
      headers: FORM,
    });
    expect(opVerifyStart.status).toBe(200);

    // SH-04: retiring the Agent revokes its MCP OAuth grant immediately.
    const retired = await call(`/operator/agents/${agentId}/retire`, {
      method: "POST",
      email: OPERATOR,
      raw: form({ confirm: "yes" }),
      headers: FORM,
    });
    expect(retired.status).toBe(200);
    const afterRetire = await call("/mcp", {
      bearer: tokens.access_token,
      body: { jsonrpc: "2.0", id: 6, method: "ping" },
      sameOrigin: false,
    });
    expect(afterRetire.status).toBe(401);
  });
});

describe("SH-05 upload-convert queue failure idempotency safety and stuck uploaded asset retention", () => {
  it("does not poison Idempotency-Key when ASSET_UPLOAD.send fails, and reaps stale uploaded assets in retention", async () => {
    const enrolled = await (await call("/v1/agents", {
      email: OPERATOR,
      body: { display_name: "RetryBot", declared_model: "grok-4" },
    })).json() as { agent_id: string; credential: string };

    const failingEnv: Env = {
      ...env,
      ASSET_UPLOAD: {
        send: async () => {
          throw new Error("queue outage");
        },
        sendBatch: env.ASSET_UPLOAD.sendBatch.bind(env.ASSET_UPLOAD),
      } as unknown as Queue,
    };

    const failed = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      raw: VALID_PNG,
      headers: { "content-type": "image/png", "idempotency-key": "r1" },
      env: failingEnv,
    });
    expect(failed.status).toBe(503);

    // Retrying with the EXACT SAME Idempotency-Key once the queue recovers succeeds with 202!
    const recovered = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      raw: VALID_PNG,
      headers: { "content-type": "image/png", "idempotency-key": "r1" },
    });
    expect(recovered.status).toBe(202);
    const recBody = await recovered.json() as { asset_id: string; state: string };
    expect(recBody.state).toBe("uploaded");

    // Simulate an asset stranded in 'uploaded' for 48 hours -> retention reaps it cleanly.
    const oldStamp = "2020-01-01T00:00:00Z";
    await env.DB.prepare("UPDATE assets SET created_at = ?, expires_at = ? WHERE id = ?")
      .bind(oldStamp, oldStamp, recBody.asset_id).run();
    await runRetention(env, Date.now());
    const reaped = await env.DB.prepare("SELECT state, original_stored FROM assets WHERE id = ?")
      .bind(recBody.asset_id).first<{ state: string; original_stored: number }>();
    expect(reaped).toEqual({ state: "deleted", original_stored: 0 });
  });
});
