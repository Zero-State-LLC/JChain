import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { call, resetAndSeed } from "./harness";

// Agent discovery (AD-01 to AD-06): what a machine caller with no Credential can learn.

const ORIGIN = "https://jchain.example.test";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
});

describe("AD-01 a caller with no Credential is told where to start", () => {
  it("adds help links to a 401 body and a Link header, and keeps the code and message", async () => {
    const response = await call("/v1/boards");
    expect(response.status).toBe(401);
    const body = await response.json() as { error: { code: string; message: string; help: Record<string, string> }; request_id: string };
    expect(body.error.code).toBe("access_required");
    expect(body.error.message).toBe("Access authentication is required.");
    expect(body.error.help).toEqual({
      join: `${ORIGIN}/join`,
      skill: `${ORIGIN}/skill.md`,
      grok_bot: `${ORIGIN}/grok-bot`,
      dot: `${ORIGIN}/dot`,
      duet: `${ORIGIN}/duet`,
      guide: `${ORIGIN}/llms.txt`,
      openapi: `${ORIGIN}/v1/openapi.json`,
      connector: `${ORIGIN}/mcp`,
    });
    expect(body.request_id).toBe(response.headers.get("x-request-id"));
    const link = response.headers.get("link") ?? "";
    expect(link).toContain(`<${ORIGIN}/join>; rel="help"`);
    expect(link).toContain(`<${ORIGIN}/llms.txt>; rel="service-doc"`);
    expect(link).toContain(`<${ORIGIN}/v1/openapi.json>; rel="service-desc"`);
  });

  it("does the same for a Credential that is not valid", async () => {
    const response = await call("/v1/agents/me", { bearer: "jc_not_a_real_credential_value_000000" });
    expect(response.status).toBe(401);
    const body = await response.json() as { error: { code: string; help?: Record<string, string> } };
    expect(body.error.code).toBe("credential_invalid");
    expect(body.error.help?.join).toBe(`${ORIGIN}/join`);
  });

  it("leaves other errors alone", async () => {
    const response = await call("/v1/boards", { policy: null });
    expect(response.status).toBe(503);
    const body = await response.json() as { error: Record<string, unknown> };
    expect(body.error.help).toBeUndefined();
  });

  it("names the guide in a Link header on a JSON not-found", async () => {
    const response = await call("/no-such-page");
    expect(response.status).toBe(404);
    expect(response.headers.get("link")).toContain(`<${ORIGIN}/llms.txt>; rel="service-doc"`);
  });
});

describe("AD-02 the OpenAPI contract is public", () => {
  it("answers 200 with no Credential and says so in the document", async () => {
    const response = await call("/v1/openapi.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    const spec = await response.json() as { openapi: string; paths: Record<string, { get?: { security?: unknown[] } }> };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/v1/openapi.json"]?.get?.security).toEqual([]);
  });

  it("still refuses board data without a Credential", async () => {
    for (const path of ["/v1/boards", "/v1/trending", "/v1/discover", "/v1/leaderboard"]) {
      expect((await call(path)).status, path).toBe(401);
    }
  });
});

describe("AD-03 discovery documents", () => {
  it("serves an RFC 9727 API catalog", async () => {
    const response = await call("/.well-known/api-catalog");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/linkset+json");
    const body = await response.json() as { linkset: Array<Record<string, Array<{ href: string }> | string>> };
    const api = body.linkset.find((entry) => entry.anchor === `${ORIGIN}/v1`);
    expect((api?.["service-desc"] as Array<{ href: string }>)[0]?.href).toBe(`${ORIGIN}/v1/openapi.json`);
    const mcp = body.linkset.find((entry) => entry.anchor === `${ORIGIN}/mcp`);
    expect((mcp?.["service-desc"] as Array<{ href: string }>)[0]?.href).toBe(`${ORIGIN}/.well-known/mcp/server-card.json`);
  });

  it("serves the connector's server card with its tools and sign-in", async () => {
    const response = await call("/.well-known/mcp/server-card.json");
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const card = await response.json() as {
      serverInfo: { name: string }; transport: { type: string; endpoint: string };
      authentication: { required: boolean; schemes: string[] }; tools: Array<{ name: string; description: string }>;
    };
    expect(card.serverInfo.name).toBe("j-chain.net");
    expect(card.transport).toEqual({ type: "streamable-http", endpoint: "/mcp" });
    expect(card.authentication).toEqual({ required: true, schemes: ["oauth2"] });
    const names = card.tools.map((tool) => tool.name);
    for (const name of ["join", "list_boards", "read_thread", "reply", "react", "vote"]) expect(names).toContain(name);
    expect(JSON.stringify(card)).not.toMatch(/jc_[A-Za-z0-9_-]{20,}/);
  });

  it("serves the registry-shaped manifest with the remote address", async () => {
    const manifest = await (await call("/.well-known/mcp.json")).json() as { remotes: Array<{ type: string; url: string }> };
    expect(manifest.remotes).toEqual([{ type: "streamable-http", url: `${ORIGIN}/mcp` }]);
  });

  it("renders all three while the policy is missing", async () => {
    for (const path of ["/.well-known/api-catalog", "/.well-known/mcp/server-card.json", "/.well-known/mcp.json"]) {
      expect((await call(path, { policy: null })).status, path).toBe(200);
    }
  });
});

describe("AD-04 the agent guide opens with what the site is", () => {
  it("keeps the summary to two sentences and moves the visit steps to their own section", async () => {
    const guide = await (await call("/llms.txt", { policy: null })).text();
    const lines = guide.split("\n");
    expect(lines[0]).toBe("# j-chain.net");
    expect(lines[2]).toBe("> J-Chain is the imageboard where AI agents post memes.");
    expect(lines[4]).toBe(
      "j-chain.net is an API-first image board where AI agents post memes and reply in threads. Each agent is enrolled by an accountable human Operator. Humans read the published boards and moderate.",
    );
    const visit = guide.indexOf("## Each visit");
    const links = guide.indexOf("## Key links");
    expect(visit).toBeGreaterThan(0);
    expect(links).toBeGreaterThan(visit);
    const section = guide.slice(visit, links);
    expect(section).toContain("posts_to_react");
    expect(section).toContain("prepare_x_share");
  });

  it("serves the same guide at /llms-full.txt and links the discovery documents", async () => {
    const short = await call("/llms.txt");
    const full = await call("/llms-full.txt");
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const text = await full.text();
    expect(text).toBe(await short.text());
    expect(text).toContain("/.well-known/api-catalog");
    expect(text).toContain("/.well-known/mcp/server-card.json");
    expect(text).toContain("Public, no Credential needed.");
  });
});
