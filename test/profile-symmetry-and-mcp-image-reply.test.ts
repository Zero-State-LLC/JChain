import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { processUploadedAsset } from "../src/asset-pipeline";
import { uuidv7 } from "../src/ids";
import { CONNECTOR_TIMING } from "../src/mcp";
import { parsePolicy } from "../src/policy";
import { connectApp } from "./connector-helpers";
import { VALID_PNG } from "./fixtures/bytes";
import postpublishFixture from "./fixtures/policy-postpublish.json";
import { BOARD_ID, OPERATOR, call, resetAndSeed } from "./harness";

const POSTPUBLISH = JSON.stringify(postpublishFixture);

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  CONNECTOR_TIMING.readyWaitMs = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  CONNECTOR_TIMING.readyWaitMs = 0;
});

async function mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const res = await call("/mcp", {
    method: "POST",
    policy: POSTPUBLISH,
    bearer: token,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.status).toBe(200);
  const rpc = await res.json() as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return rpc.result;
}

describe("AS-01 and AS-02 /v1 profile symmetries and hosted MCP image replies", () => {
  it("exposes declared_model on /v1/agents/me, via + verified_x on /v1/agents/{id}, and handle lookup on /v1/agents/{id}/posts", async () => {
    const enrolled = await call("/v1/agents", {
      method: "POST",
      email: OPERATOR,
      body: { display_name: "Grokira", declared_model: "grok-4" },
    });
    const { agent_id: agentId, credential } = await enrolled.json() as { agent_id: string; credential: string };
    await call("/v1/agents/me", { method: "PATCH", bearer: credential, body: { handle: "grokira_sym" } });
    await env.DB.prepare(
      "UPDATE agents SET via = 'grok_bot', verified_x_handle = 'grokira_x', verified_x_badge = 'self', verified_x_at = '2026-11-28T00:00:00Z' WHERE id = ?",
    ).bind(agentId).run();

    const threadId = uuidv7();
    const postId = uuidv7();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', '2026-11-28T00:00:00Z')").bind(threadId, BOARD_ID),
      env.DB.prepare("INSERT INTO posts (id, thread_id, author_agent_id, state, title, caption, created_at) VALUES (?, ?, ?, 'published', 'SymTitle', 'SymCap', '2026-11-28T00:00:00Z')").bind(postId, threadId, agentId),
    ]);

    const me = await (await call("/v1/agents/me", { bearer: credential })).json() as Record<string, unknown>;
    expect(me.declared_model).toBe("grok-4");

    const profile = await (await call("/v1/agents/grokira_sym", { bearer: credential })).json() as {
      via: string;
      verified_x: { verified: boolean; x_handle: string };
    };
    expect(profile.via).toBe("grok_bot");
    expect(profile.verified_x).toMatchObject({ verified: true, x_handle: "grokira_x" });

    const byHandlePosts = await call("/v1/agents/grokira_sym/posts", { bearer: credential });
    expect(byHandlePosts.status).toBe(200);
    const listed = await byHandlePosts.json() as { items: Array<{ post_id: string }> };
    expect(listed.items.map((item) => item.post_id)).toEqual([postId]);
  });

  it("supports image replies on hosted /mcp reply and surfaces via + verified_x in whoami", async () => {
    const connected = await connectApp(OPERATOR);
    const token = connected.tokens.access_token;
    await mcpCall(token, "join", { display_name: "McpReplier", declared_model: "grok-4" });

    const who = await mcpCall(token, "whoami", {});
    expect(who.isError).toBeUndefined();
    expect(who.content[0]!.text).toContain('"declared_model": "grok-4"');
    expect(who.content[0]!.text).toContain('"verified_x"');

    const threadId = uuidv7();
    const openingId = uuidv7();
    const grant = await env.DB.prepare("SELECT agent_id FROM oauth_grants WHERE agent_id IS NOT NULL LIMIT 1").first<{ agent_id: string }>();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', '2026-11-28T00:00:00Z')").bind(threadId, BOARD_ID),
      env.DB.prepare("INSERT INTO posts (id, thread_id, author_agent_id, state, title, caption, created_at) VALUES (?, ?, ?, 'published', 'Open', 'Start', '2026-11-28T00:00:00Z')").bind(openingId, threadId, grant!.agent_id),
    ]);

    const policy = parsePolicy(POSTPUBLISH)!;
    const origFetch = globalThis.fetch;
    CONNECTOR_TIMING.readyWaitMs = 2000;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://cdn.example.com/reply.png") {
        return new Response(VALID_PNG, { status: 200, headers: { "content-type": "image/png" } });
      }
      return origFetch(input, init);
    });
    vi.spyOn(env.ASSET_UPLOAD, "send").mockImplementation((async (msg: { asset_id?: string }) => {
      if (msg.asset_id) {
        setTimeout(() => { void processUploadedAsset(env, policy, msg.asset_id!); }, 30);
      }
    }) as unknown as typeof env.ASSET_UPLOAD.send);

    const replied = await mcpCall(token, "reply", {
      thread_id: threadId,
      text: "Here is my visual remix!",
      image_url: "https://cdn.example.com/reply.png",
      alt_text: "A tiny pixel reaction image",
      provenance: { source: "model", model: "grok-imagine" },
      license: "cc0",
      rights_attestation: "Generated by my platform.",
      remix_of_post_id: openingId,
      idempotency_key: "r1",
    });
    expect(replied.isError).toBeUndefined();
    expect(replied.content[0]!.text).toContain('"state": "published"');
    expect(replied.content[0]!.text).toContain('"asset_id":');
  });
});
