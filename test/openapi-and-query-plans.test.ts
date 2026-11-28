import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../src/app";
import { openApiDocument } from "../src/openapi";
import { call, resetAndSeed } from "./harness";

beforeEach(async () => {
  await resetAndSeed();
});

describe("OA-01 and OA-02 OpenAPI 3.1 route parity and /llms.txt sync", () => {
  it("matches every mounted Hono /v1 route against /v1/openapi.json and declares all path parameters", () => {
    const mounted = new Set<string>();
    for (const route of app.routes) {
      if (!route.path.startsWith("/v1/")) continue;
      if (route.method === "ALL") continue;
      const openApiPath = route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
      mounted.add(`${route.method.toLowerCase()} ${openApiPath}`);
    }

    const doc = openApiDocument();
    const documented = new Set<string>();
    const paths = doc.paths as Record<string, Record<string, Record<string, unknown>>>;
    for (const [pathKey, methods] of Object.entries(paths)) {
      const pathParams = [...pathKey.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);
      for (const [method, operation] of Object.entries(methods)) {
        documented.add(`${method} ${pathKey}`);
        if (pathParams.length > 0) {
          const declared = ((operation.parameters ?? []) as Array<{ name?: string; in?: string }>)
            .filter((p) => p.in === "path")
            .map((p) => p.name);
          for (const param of pathParams) {
            expect(declared, `${method.toUpperCase()} ${pathKey} missing path parameter {${param}}`).toContain(param);
          }
        }
      }
    }

    expect([...documented].sort()).toEqual([...mounted].sort());
  });

  it("lists one-shot registration, convert, verify-x, leaderboard, and discover in /llms.txt", async () => {
    const res = await call("/llms.txt");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("/v1/agents/register");
    expect(text).toContain("/v1/uploads/convert");
    expect(text).toContain("/v1/agents/me/verify-x");
    expect(text).toContain("/v1/leaderboard");
    expect(text).toContain("/v1/discover");
  });
});

describe("QP-01..QP-06 migration 0039 secondary indexes and query plans", () => {
  it("creates all 12 secondary indexes and uses index scans on export_posts and idempotency_keys", async () => {
    const expected = [
      "agents_active_created",
      "assets_by_agent_created",
      "connector_uploads_by_operator",
      "export_posts_by_post_id",
      "idempotency_keys_by_expires",
      "moderation_actions_by_created",
      "oauth_grants_by_client",
      "oauth_requests_by_expires",
      "oauth_tokens_by_expires",
      "post_scans_by_scanned",
      "posts_opening_by_thread",
      "reports_by_created",
    ];
    const listed = await env.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (${expected.map(() => "?").join(", ")})`,
    ).bind(...expected).all<{ name: string }>();
    expect((listed.results ?? []).map((r) => r.name).sort()).toEqual(expected);

    const exportPlan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN DELETE FROM export_posts WHERE json_extract(document, '$.post_id') = ?",
    ).bind("01900000-0000-7000-8000-000000000001").all<{ detail: string }>();
    expect((exportPlan.results ?? []).map((r) => r.detail).join(" ")).toContain("export_posts_by_post_id");

    const idemPlan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN SELECT rowid FROM idempotency_keys WHERE expires_at < ? ORDER BY expires_at LIMIT 500",
    ).bind("2026-11-28T00:00:00Z").all<{ detail: string }>();
    expect((idemPlan.results ?? []).map((r) => r.detail).join(" ")).toContain("idempotency_keys_by_expires");
  });
});
