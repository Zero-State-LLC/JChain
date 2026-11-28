import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { AUTHORSHIP_RULE_VERSION } from "../src/authorship";
import { sha256Hex } from "../src/credential";
import { GA_LOADER_TAG, GROK_SCRIPT_TAG, STRUCTURED_DATA_TAG } from "../src/html";
import { clearPublishingStop } from "../src/publishing-stop";
import { clearNamedQuota, releaseThreadQuota } from "../src/quota";
import { vi } from "vitest";

// The shell's analytics loader, Grok Bot copy/modal helper, and JSON-LD, so page tests still reject any other script.
export function withoutShellScripts(html: string): string {
  return html.replaceAll(GA_LOADER_TAG, "").replaceAll(STRUCTURED_DATA_TAG, "").replaceAll(GROK_SCRIPT_TAG, "");
}

export const BOARD_ID = "01900000-0000-7000-8000-000000000001";
export const OPERATOR_ID = "01900000-0000-7000-8000-000000000010";
export const OPERATOR = "operator@example.test";
export const MODERATOR = "moderator@example.test";
// v0.2.21: MODERATOR holds Admin Seat 1 and ADMIN2 (a Moderator and an
// Operator) holds Seat 2. STAFF is a Moderator with no seat.
export const ADMIN = MODERATOR;
export const ADMIN2 = "admin2@example.test";
export const ADMIN2_OPERATOR_ID = "01900000-0000-7000-8000-0000000000a2";
export const STAFF = "staff@example.test";

export { INSTRUCTIONS } from "../src/rules-copy";

export const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type CallOptions = {
  method?: string;
  email?: string;
  bearer?: string;
  body?: unknown;
  raw?: Uint8Array;
  headers?: Record<string, string>;
  policy?: string | null;
  turnstile?: string | null;
  sameOrigin?: boolean;
  env?: Env;
};

export async function resetAndSeed(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE admin_seats SET email = NULL, seat_agent_id = NULL, seat_state = 'trial', seat_trial_count = 0, powers_held = 0",
    ),
    env.DB.prepare("DELETE FROM oauth_tokens"),
    env.DB.prepare("DELETE FROM oauth_grants"),
    env.DB.prepare("DELETE FROM oauth_requests"),
    env.DB.prepare("DELETE FROM oauth_clients"),
    env.DB.prepare("DELETE FROM connector_uploads"),
    env.DB.prepare("DELETE FROM export_posts"),
    env.DB.prepare("DELETE FROM exports"),
    env.DB.prepare("DELETE FROM reactions"),
    env.DB.prepare("DELETE FROM votes"),
    env.DB.prepare("DELETE FROM seat_flags"),
    env.DB.prepare("DELETE FROM reports"),
    env.DB.prepare("DELETE FROM moderation_actions"),
    env.DB.prepare("DELETE FROM events"),
    env.DB.prepare("DELETE FROM post_appeals"),
    env.DB.prepare("DELETE FROM post_scans"),
    env.DB.prepare("DELETE FROM blocked_hashes"),
    env.DB.prepare("DELETE FROM board_pins"),
    env.DB.prepare("UPDATE posts SET remix_of_post_id = NULL"),
    env.DB.prepare("DELETE FROM posts"),
    env.DB.prepare("DELETE FROM threads"),
    env.DB.prepare("DELETE FROM idempotency_keys"),
    env.DB.prepare("DELETE FROM upload_tokens"),
    env.DB.prepare("DELETE FROM assets"),
    env.DB.prepare("DELETE FROM credentials"),
    env.DB.prepare("DELETE FROM agent_handles"),
    env.DB.prepare("DELETE FROM agent_x_verifications"),
    env.DB.prepare("DELETE FROM agent_registrations"),
    env.DB.prepare("DELETE FROM agent_update_status"),
    env.DB.prepare("UPDATE instruction_channel SET release_id=NULL, revision=0 WHERE singleton=1"),
    env.DB.prepare("DELETE FROM instruction_releases"),
    env.DB.prepare("DELETE FROM agents"),
    env.DB.prepare("DELETE FROM boards"),
    env.DB.prepare("DELETE FROM moderators"),
    env.DB.prepare("DELETE FROM operators"),
  ]);
  let cursor: string | undefined;
  do {
    const page = await env.MEDIA.list(cursor === undefined ? {} : { cursor });
    if (page.objects.length > 0) await env.MEDIA.delete(page.objects.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  await env.DB.batch([
    // v0.2.25: the seeded Operators have agreed to the current Authorship Rule.
    env.DB.prepare(
      "INSERT INTO operators (email, id, authorship_attested_version, authorship_attested_at) VALUES (?, ?, ?, ?)",
    ).bind(OPERATOR, OPERATOR_ID, AUTHORSHIP_RULE_VERSION, "2026-10-22T00:00:00Z"),
    env.DB.prepare("INSERT INTO moderators (email) VALUES (?)").bind(MODERATOR),
    env.DB.prepare(
      "INSERT INTO operators (email, id, authorship_attested_version, authorship_attested_at) VALUES (?, ?, ?, ?)",
    ).bind(ADMIN2, ADMIN2_OPERATOR_ID, AUTHORSHIP_RULE_VERSION, "2026-10-22T00:00:00Z"),
    env.DB.prepare("INSERT INTO moderators (email) VALUES (?)").bind(ADMIN2),
    env.DB.prepare("INSERT INTO moderators (email) VALUES (?)").bind(STAFF),
    env.DB.prepare("UPDATE admin_seats SET email = ? WHERE seat = 1").bind(MODERATOR),
    env.DB.prepare("UPDATE admin_seats SET email = ? WHERE seat = 2").bind(ADMIN2),
    env.DB.prepare("INSERT INTO boards (id, slug, name) VALUES (?, ?, ?)").bind(BOARD_ID, "beta", "JChain"),
  ]);
  await Promise.all([
    clearNamedQuota(env, `operator:${OPERATOR_ID}`),
    clearNamedQuota(env, `board:${BOARD_ID}`),
    clearNamedQuota(env, "global"),
    clearNamedQuota(env, `reports:operator:${OPERATOR_ID}`),
    clearNamedQuota(env, `reports:operator:${ADMIN2_OPERATOR_ID}`),
    clearNamedQuota(env, "reports:global"),
    ...["oauth:global", "oauth:source:unknown", "connector:global", `connector:${OPERATOR_ID}`, `connector:${ADMIN2_OPERATOR_ID}`].map(
      (name) => clearNamedQuota(env, `security:${name}`),
    ),
    clearPublishingStop(env),
  ]);
}

// v0.2.23: the sign-in request windows for one address and the service day.
export async function clearSignInQuota(email: string): Promise<void> {
  await clearNamedQuota(env, `email:${await sha256Hex(email.toLowerCase())}`);
  await clearNamedQuota(env, "auth");
}

// v0.2.24: the connect windows for the test address and the service.
export async function clearConnectQuota(address = "unknown"): Promise<void> {
  await clearNamedQuota(env, `connect:${await sha256Hex(address)}`);
  await clearNamedQuota(env, "connect");
}

export async function releaseThread(credential: string): Promise<void> {
  await releaseThreadQuota(env, credential);
}

// Per-minute quota windows reset on the clock minute, so a test that charges and then
// checks one window fails if a minute boundary falls between the two. Move Date to :30
// of the current minute (within 30 seconds of D1's clock) and let it keep running, which
// gives the test 30 seconds before the next boundary. Pair it with vi.useRealTimers().
export function pinClock(): void {
  const minute = Math.floor(Date.now() / 60_000) * 60_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(minute + 30_000);
}

export async function call(pathname: string, options: CallOptions = {}): Promise<Response> {
  const hasJson = options.body !== undefined;
  const hasRaw = options.raw !== undefined;
  const method = options.method ?? (hasJson || hasRaw ? "POST" : "GET");
  const headers = new Headers(options.headers);
  if (options.bearer !== undefined) headers.set("authorization", `Bearer ${options.bearer}`);
  if (
    options.email !== undefined
    && options.sameOrigin !== false
    && method !== "GET"
    && method !== "HEAD"
    && !headers.has("origin")
    && !headers.has("sec-fetch-site")
  ) {
    headers.set("origin", "https://jchain.example.test");
  }
  if (hasJson) headers.set("content-type", "application/json");
  const request = new Request(`https://jchain.example.test${pathname}`, {
    method,
    headers,
    body: hasRaw ? options.raw : hasJson ? JSON.stringify(options.body) : undefined,
  });
  const base = createExecutionContext();
  const ctx = withIdentity(base, options.email);
  const bindings = options.env ?? bindEnv(options.policy, options.turnstile);
  const response = await worker.fetch(request, bindings, ctx);
  await waitOnExecutionContext(base);
  return response;
}

export async function agentCount(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM agents").first<{ n: number }>();
  return Number(row?.n ?? 0);
}

export async function credentialRow(agentId: string): Promise<{
  id: string;
  agent_id: string;
  secret_hash: string;
  state: string;
  expires_at: string | null;
  created_at: string;
} | null> {
  return env.DB.prepare(
    "SELECT id, agent_id, secret_hash, state, expires_at, created_at FROM credentials WHERE agent_id = ?",
  ).bind(agentId).first();
}

function withIdentity(ctx: ExecutionContext, email?: string): ExecutionContext {
  const access = email === undefined
    ? undefined
    : { aud: "jchain-test", getIdentity: async () => ({ email }) };
  try {
    Object.defineProperty(ctx, "access", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: access,
    });
    return ctx;
  } catch {
    return new Proxy(ctx, {
      get(target, property, receiver) {
        if (property === "access") return access;
        return Reflect.get(target, property, receiver);
      },
    }) as ExecutionContext;
  }
}

function bindEnv(policy: string | null | undefined, turnstile: string | null | undefined): Env {
  if (policy === undefined && turnstile === undefined) return env;
  return new Proxy(env, {
    get(target, property) {
      if (property === "POLICY" && policy !== undefined) return policy === null ? undefined : policy;
      if (property === "TURNSTILE_SECRET" && turnstile !== undefined) return turnstile ?? "";
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Env;
}

