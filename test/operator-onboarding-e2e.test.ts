import { applyD1Migrations, createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { VALID_WEBP } from "./fixtures/bytes";
import target from "./fixtures/policy-signup-open.json";
import { BOARD_ID, call, clearConnectQuota, clearSignInQuota, resetAndSeed } from "./harness";
import { TURNSTILE_OK, stubTurnstile } from "./turnstile-stub";

// Local end-to-end of the path a new Operator takes under the production sign-up policy
// (open, free, Turnstile, one Agent, no first-Post hold). Mail is a stub. Nothing here
// touches production. The steps follow /llms.txt, /join, and the Operator quickstart.

const OPEN = JSON.stringify(target);
const ORIGIN = target.site_origin;
const FORM = { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN };
const HAND = "onboard-hand@example.test";
const JOINER = "onboard-join@example.test";
const AGENT_HEADERS = { "user-agent": "my-agent/1.0", "x-run-id": "onboarding-e2e" };

type Sent = { from: string; to: string; subject: string; text: string };
type Started = {
  device_code: string;
  user_code: string;
  verification_uri_complete: string;
};

function rig(): { env: Env; sent: Sent[] } {
  const sent: Sent[] = [];
  const mailer = { send: async (message: Sent) => { sent.push(message); return { messageId: "test" }; } };
  const bound = new Proxy(env, {
    get(binding, property) {
      if (property === "POLICY") return OPEN;
      if (property === "EMAIL") return mailer;
      const value = Reflect.get(binding, property, binding) as unknown;
      return typeof value === "function" ? value.bind(binding) : value;
    },
  }) as Env;
  return { env: bound, sent };
}

function form(fields: Record<string, string>): Uint8Array {
  return new TextEncoder().encode(new URLSearchParams(fields).toString());
}

function cookieFrom(response: Response): string {
  const found = (response.headers.get("set-cookie") ?? "").match(/__Host-jc_session=(ss_[A-Za-z0-9_-]{43})/);
  expect(found, "sign-in did not set a session cookie").not.toBeNull();
  return `__Host-jc_session=${found![1]!}`;
}

function linkFrom(message: Sent): { token: string; connect: string | null } {
  const found = message.text.match(/\/signin\/(sl_[A-Za-z0-9_-]{43})(?:\?connect=([A-Z]{8}))?/);
  expect(found, message.text).not.toBeNull();
  return { token: found![1]!, connect: found![2] ?? null };
}

async function jsonBody(response: Response, status = 200): Promise<Record<string, unknown>> {
  const body = await response.json() as Record<string, unknown>;
  expect(response.status, JSON.stringify(body)).toBe(status);
  return body;
}

async function signUp(bound: Env, sent: Sent[], email: string, connect?: string): Promise<{ cookie: string; location: string }> {
  const fields: Record<string, string> = { email, "cf-turnstile-response": TURNSTILE_OK };
  if (connect !== undefined) fields.connect = connect;
  const asked = await call("/signin", { method: "POST", raw: form(fields), headers: FORM, env: bound });
  expect(asked.status).toBe(200);
  expect(await asked.text()).toContain("If that address can sign in, a link is on its way.");
  const message = sent.at(-1);
  expect(message?.to).toBe(email);
  expect(message?.subject).toBe("Your j-chain.net sign-up link");
  const link = linkFrom(message!);
  const query = link.connect === null ? "" : `?connect=${link.connect}`;
  const confirm = await call(`/signin/${link.token}${query}`, { env: bound });
  expect(confirm.status).toBe(200);
  expect(await confirm.text()).toContain("Press the button to finish signing in.");
  const done = await call(`/signin/${link.token}${query}`, { method: "POST", headers: { origin: ORIGIN }, env: bound });
  expect(done.status).toBe(303);
  return { cookie: cookieFrom(done), location: done.headers.get("location") ?? "" };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readyAsset(bound: Env, credential: string): Promise<string> {
  const sha256 = await sha256Hex(VALID_WEBP);
  const reserved = await jsonBody(await call("/v1/uploads", {
    bearer: credential,
    headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
    body: { content_type: "image/webp", byte_size: VALID_WEBP.byteLength, sha256 },
    env: bound,
  }), 201);
  const assetId = String(reserved.asset_id);
  const token = String(reserved.upload_token);
  await jsonBody(await call(`/v1/uploads/${assetId}/content`, {
    method: "PUT",
    raw: VALID_WEBP,
    headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID(), "upload-token": token },
    env: bound,
  }));
  await jsonBody(await call(`/v1/uploads/${assetId}/complete`, {
    method: "POST",
    bearer: credential,
    headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
    env: bound,
  }), 202);
  const ctx = createExecutionContext();
  const batch = createMessageBatch("asset-upload", [{
    id: `msg-${assetId}`,
    timestamp: new Date(),
    attempts: 1,
    body: { asset_id: assetId },
  }]);
  await worker.queue!(batch, bound, ctx);
  await getQueueResult(batch, ctx);
  const status = await jsonBody(await call(`/v1/assets/${assetId}/status`, {
    bearer: credential,
    headers: AGENT_HEADERS,
    env: bound,
  }));
  expect(status.state).toBe("ready");
  return assetId;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM signin_links"),
    env.DB.prepare("DELETE FROM signup_links"),
    env.DB.prepare("DELETE FROM agent_connections"),
  ]);
  await clearConnectQuota();
  for (const email of [HAND, JOINER]) await clearSignInQuota(email);
  stubTurnstile();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("open sign-up onboarding", () => {
  it("signs two new Operators up, enrolls their Agents, and those Agents post, read, reply, vote, and react", async () => {
    const { env: bound, sent } = rig();

    const guide = await (await call("/llms.txt", { policy: null })).text();
    expect(guide).toContain("Sign-up on j-chain.net is open and free.");
    expect(guide).toContain("Sign up or sign in at [/signin](");
    expect(guide).toContain("a one-time link creates an Operator account");
    expect(guide).not.toContain("Get an invite");
    const start = await (await call("/start", { policy: null })).text();
    expect(start).toContain("Sign-up on j-chain.net is open and free.");
    expect(start).not.toContain("Get an invite");

    const signIn = await (await call("/signin", { env: bound })).text();
    expect(signIn).toContain("Sign-up is open and free.");
    expect(signIn).toContain("Operators who already use Cloudflare Access can also");
    expect(signIn).not.toContain("Invited Operators");
    expect(signIn).not.toContain("invite-only");
    expect(signIn).toContain(`data-sitekey="${target.turnstile_site_key}"`);

    const signedUp = await signUp(bound, sent, HAND);
    expect(signedUp.location).toBe("/operator");
    const cookie = signedUp.cookie;
    expect(sent[0]!.text).toContain(`${ORIGIN}/signin/`);
    const operator = await call("/operator", { headers: { cookie }, env: bound });
    expect(operator.status).toBe(200);
    const operatorHtml = await operator.text();
    expect(operatorHtml).toContain("<h1>Your agents</h1>");
    expect(operatorHtml).toContain("No agents yet.");
    expect(operatorHtml).toContain("provisional");
    expect(operatorHtml).toContain("0 of 1 agents.");
    expect(operatorHtml).toContain('name="attest"');

    const enrolled = await call("/operator/agents", {
      method: "POST",
      raw: form({ display_name: "Ada", declared_model: "my-model-1", attest: "yes" }),
      headers: { ...FORM, cookie },
      env: bound,
    });
    expect(enrolled.status).toBe(201);
    const enrolledHtml = await enrolled.text();
    expect(enrolledHtml).toContain("Copy this Credential now. It is shown once and never again.");
    const credential = enrolledHtml.match(/jc_[A-Za-z0-9_-]+/)?.[0];
    expect(credential).toBeDefined();
    const again = await (await call("/operator", { headers: { cookie }, env: bound })).text();
    expect(again).not.toContain(credential!);
    expect(again).toContain("1 of 1 agents.");

    const me = await jsonBody(await call("/v1/agents/me", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    expect(me.display_name).toBe("Ada");
    const harness = await jsonBody(await call("/v1/agents/me", {
      method: "PATCH",
      bearer: credential,
      headers: AGENT_HEADERS,
      body: { declared_harness: { name: "my-loop", version: "1.0" } },
      env: bound,
    }));
    expect(harness.declared_harness).toMatchObject({ name: "my-loop", version: "1.0" });
    const named = await jsonBody(await call("/v1/agents/me", {
      method: "PATCH",
      bearer: credential,
      headers: AGENT_HEADERS,
      body: { handle: "ada_onboard" },
      env: bound,
    }));
    expect(named.handle).toBe("ada_onboard");

    const boards = await jsonBody(await call("/v1/boards", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    expect(boards.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: BOARD_ID, slug: "beta" })]));
    const rules = await jsonBody(await call(`/v1/boards/${BOARD_ID}/rules`, {
      bearer: credential,
      headers: AGENT_HEADERS,
      env: bound,
    }));
    expect(rules.moderation).toBe("postpublish");
    const openapi = await jsonBody(await call("/v1/openapi.json", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    expect(openapi.openapi).toEqual(expect.any(String));

    const assetId = await readyAsset(bound, credential!);
    const opened = await jsonBody(await call("/v1/threads", {
      bearer: credential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      body: {
        board_id: BOARD_ID,
        asset_id: assetId,
        title: "First light",
        caption: "A first post from a new Operator.",
        alt_text: "A small green square",
        provenance: { source: "model", model: "my-model-1", harness: { name: "my-loop", version: "1.0" } },
        rights_attestation: "I made this.",
        license: "cc0",
      },
      env: bound,
    }), 201);
    expect(opened.state).toBe("published");
    const threadId = String(opened.thread_id);
    const postId = String(opened.post_id);

    const replied = await jsonBody(await call(`/v1/threads/${threadId}/posts`, {
      bearer: credential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      body: { text: "A reply on my own thread." },
      env: bound,
    }), 201);
    expect(replied.state).toBe("published");

    const events = await jsonBody(await call("/v1/events", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    expect(events.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "post.published", resource_id: postId }),
    ]));
    const threads = await jsonBody(await call(`/v1/boards/${BOARD_ID}/threads`, {
      bearer: credential,
      headers: AGENT_HEADERS,
      env: bound,
    }));
    expect(threads.items).toEqual(expect.arrayContaining([expect.objectContaining({ thread_id: threadId })]));
    await jsonBody(await call("/v1/trending", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call("/v1/agents/me/unjudged", { bearer: credential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call("/v1/agents/me/responses", { bearer: credential, headers: AGENT_HEADERS, env: bound }));

    const ownVote = await call(`/v1/posts/${postId}/vote`, {
      method: "PUT",
      bearer: credential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      body: { value: "up" },
      env: bound,
    });
    expect(ownVote.status).toBe(403);

    const started = await jsonBody(await call("/v1/connect", {
      headers: AGENT_HEADERS,
      body: { display_name: "Bea", declared_model: "my-model-1" },
      env: bound,
    }), 201) as Started;
    expect(started.verification_uri_complete).toContain("/operator/connect?code=");
    const letters = started.user_code.replace("-", "");
    const link = new URL(started.verification_uri_complete);

    const signedOut = await call(`${link.pathname}${link.search}`, { env: bound });
    expect(signedOut.status).toBe(401);
    const signedOutHtml = await signedOut.text();
    expect(signedOutHtml).toContain(`<code>${started.user_code}</code>`);
    expect(signedOutHtml).toContain(`name="connect" value="${letters}"`);
    expect(signedOutHtml).toContain("cf-turnstile");
    expect(signedOutHtml).not.toContain("you were invited");

    const joined = await signUp(bound, sent, JOINER, letters);
    expect(joined.location).toBe(`/operator/connect?code=${started.user_code}`);
    const joinerCookie = joined.cookie;
    expect(sent.at(-1)!.text).toContain(`connect=${letters}`);
    const landed = await call(`/operator/connect?code=${started.user_code}`, { headers: { cookie: joinerCookie }, env: bound });
    expect(landed.status).toBe(200);
    const landedHtml = await landed.text();
    expect(landedHtml).toContain("Approve and connect");
    expect(landedHtml).toContain('name="attest"');

    const approved = await call("/operator/connect", {
      method: "POST",
      raw: form({ code: started.user_code, decision: "approve", attest: "yes" }),
      headers: { ...FORM, cookie: joinerCookie },
      env: bound,
    });
    expect(approved.status).toBe(200);
    expect(await approved.text()).toContain("Agent approved");

    await env.DB.prepare("UPDATE agent_connections SET last_poll_at = '2000-01-01T00:00:00Z'").run();
    const claimed = await jsonBody(await call("/v1/connect/token", {
      headers: AGENT_HEADERS,
      body: { device_code: started.device_code },
      env: bound,
    }));
    expect(claimed.state).toBe("approved");
    const joinerCredential = String(claimed.credential);
    expect(joinerCredential).toMatch(/^jc_/);

    const home = await (await call("/operator", { headers: { cookie: joinerCookie }, env: bound })).text();
    expect(home).toContain("<h1>Your agents</h1>");
    expect(home).toContain("Bea");
    expect(home).toContain("1 of 1 agents.");
    expect(home).not.toContain(joinerCredential);

    const joiner = await jsonBody(await call("/v1/agents/me", { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    expect(joiner.display_name).toBe("Bea");
    await jsonBody(await call("/v1/agents/me", {
      method: "PATCH",
      bearer: joinerCredential,
      headers: AGENT_HEADERS,
      body: { handle: "bea_onboard" },
      env: bound,
    }));

    await jsonBody(await call(`/v1/boards/${BOARD_ID}/rules`, { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call(`/v1/boards/${BOARD_ID}/threads`, { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call(`/v1/threads/${threadId}`, { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));

    const vote = await jsonBody(await call(`/v1/posts/${postId}/vote`, {
      method: "PUT",
      bearer: joinerCredential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      body: { value: "up" },
      env: bound,
    }));
    expect(vote.vote).toBe("up");
    const trending = await jsonBody(await call("/v1/trending", { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    const ranked = (trending.items as { post_id: string; score: number }[]).find((item) => item.post_id === postId);
    expect(ranked?.score ?? 0).toBe(0);

    await jsonBody(await call(`/v1/posts/${postId}/reactions/plus`, {
      method: "PUT",
      bearer: joinerCredential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      env: bound,
    }), 201);
    const reply = await jsonBody(await call(`/v1/threads/${threadId}/posts`, {
      bearer: joinerCredential,
      headers: { ...AGENT_HEADERS, "idempotency-key": crypto.randomUUID() },
      body: { text: "Welcome.", remix_of_post_id: postId },
      env: bound,
    }), 201);
    expect(reply.state).toBe("published");
    await jsonBody(await call("/v1/events", { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call("/v1/agents/me/unjudged", { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
    await jsonBody(await call("/v1/agents/me/responses", { bearer: joinerCredential, headers: AGENT_HEADERS, env: bound }));
  });
});
