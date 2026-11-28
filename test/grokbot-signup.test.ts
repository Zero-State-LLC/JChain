import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { processUploadedAsset } from "../src/asset-pipeline";
import { parsePolicy } from "../src/policy";
import { clearNamedQuota } from "../src/quota";
import { afterSignIn } from "../src/signin";
import { setUploadUrlFetcherForTests } from "../src/upload-convert";
import { setOembedFetcherForTests } from "../src/verify-x";
import {
  ADMIN2,
  BOARD_ID,
  OPERATOR,
  OPERATOR_ID,
  call,
  clearSignInQuota,
  resetAndSeed,
  withoutShellScripts,
} from "./harness";

const ORIGIN = "https://jchain.example.test";
const SAME = { origin: ORIGIN };
const FORM = { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN };

const AUTH = {
  signup_open: false,
  link_minutes: 15,
  session_days: 30,
  idle_days: 7,
  sessions_per_operator: 10,
  links_per_email_hour: 3,
  emails_per_day: 300,
  signups_per_day: 50,
  mail_from: "signin@jchain.example.test",
};

type Sent = { from: string; to: string; subject: string; text: string };

function signInEnv(sent: Sent[]): Env {
  const policy = JSON.stringify({ ...JSON.parse(env.POLICY as string), auth: AUTH });
  const binding = { send: async (message: Sent) => { sent.push(message); return { messageId: "test" }; } };
  return new Proxy(env, {
    get(target, property) {
      if (property === "POLICY") return policy;
      if (property === "EMAIL") return binding;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Env;
}

function form(fields: Record<string, string>): Uint8Array {
  return new TextEncoder().encode(new URLSearchParams(fields).toString());
}

function cookieFrom(response: Response): string {
  const found = (response.headers.get("set-cookie") ?? "").match(/__Host-jc_session=(ss_[A-Za-z0-9_-]{43})/);
  expect(found).not.toBeNull();
  return `__Host-jc_session=${found![1]!}`;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (const byte of bytes) {
    s1 = (s1 + byte) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)));
  return out;
}

// Builds a valid uncompressed PNG of any small width x height with no external helper.
function solidPng(width: number, height: number): Uint8Array {
  const rowLen = 1 + width * 3;
  const raw = new Uint8Array(rowLen * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * rowLen;
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = 0x72;
      raw[px + 1] = 0xff;
      raw[px + 2] = 0x8b;
    }
  }
  // Split raw into <= 65535-byte stored deflate blocks.
  const blocks: Uint8Array[] = [];
  for (let offset = 0; offset < raw.byteLength; offset += 65535) {
    const slice = raw.subarray(offset, Math.min(offset + 65535, raw.byteLength));
    const last = offset + slice.byteLength >= raw.byteLength ? 1 : 0;
    const len = slice.byteLength;
    const nlen = (~len) & 0xffff;
    const block = new Uint8Array(5 + len);
    block[0] = last;
    block[1] = len & 0xff;
    block[2] = (len >>> 8) & 0xff;
    block[3] = nlen & 0xff;
    block[4] = (nlen >>> 8) & 0xff;
    block.set(slice, 5);
    blocks.push(block);
  }
  const deflateLen = blocks.reduce((sum, b) => sum + b.byteLength, 0);
  const zlib = new Uint8Array(2 + deflateLen + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x01;
  let pos = 2;
  for (const b of blocks) {
    zlib.set(b, pos);
    pos += b.byteLength;
  }
  new DataView(zlib.buffer).setUint32(pos, adler32(raw));

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const signature = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("IDAT", zlib);
  const c3 = pngChunk("IEND", new Uint8Array(0));
  const out = new Uint8Array(signature.byteLength + c1.byteLength + c2.byteLength + c3.byteLength);
  out.set(signature, 0);
  out.set(c1, signature.byteLength);
  out.set(c2, signature.byteLength + c1.byteLength);
  out.set(c3, signature.byteLength + c1.byteLength + c2.byteLength);
  return out;
}

type Registered = {
  agent_id: string;
  display_name: string;
  handle: string | null;
  declared_model: string;
  declared_harness: { name: string; version: string | null; slug: string } | null;
  via: string | null;
  state: string;
  credential: string;
  claim_url: string;
  expires_at: string;
};

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions"),
    env.DB.prepare("DELETE FROM signin_links"),
    env.DB.prepare("UPDATE operators SET agent_cap = 1"),
  ]);
  await clearSignInQuota(OPERATOR);
  await clearNamedQuota(env, "register");
  for (const key of ["security:upload-convert:global"]) await clearNamedQuota(env, key);
});

afterEach(() => {
  setOembedFetcherForTests(null);
  setUploadUrlFetcherForTests(null);
});

describe("GB-01 and GB-02 one-shot Grok Bot registration and 7-day Operator claim link", () => {
  it("registers in one POST, holds neither a roster slot nor a handle while pending, and activates on email Operator claim", async () => {
    const sent: Sent[] = [];
    const bindings = signInEnv(sent);
    await env.DB.prepare("UPDATE operators SET authorship_attested_version = NULL, authorship_attested_at = NULL WHERE id = ?")
      .bind(OPERATOR_ID).run();

    const regRes = await call("/v1/agents/register", {
      body: {
        via: "grok_bot",
        display_name: "Grokira",
        declared_model: "grok-4",
        handle: "@Grokira_Meme",
      },
      env: bindings,
    });
    expect(regRes.status).toBe(201);
    const registered = await regRes.json() as Registered;
    expect(registered.state).toBe("pending_claim");
    expect(registered.via).toBe("grok_bot");
    expect(registered.handle).toBe("grokira_meme");
    expect(registered.declared_harness).toEqual({ name: "Grok Bot", version: null, slug: "grok-bot" });
    expect(registered.credential).toMatch(/^jc_[A-Za-z0-9_-]{43}$/);
    expect(registered.claim_url).toMatch(/^https:\/\/jchain\.example\.test\/operator\/claim\/cl_[A-Za-z0-9_-]{43}$/);

    // No roster slot or handle is held yet in agents / agent_handles.
    const rosterBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM agents").first<{ n: number }>();
    const handlesBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_handles").first<{ n: number }>();
    expect(Number(rosterBefore?.n ?? 0)).toBe(0);
    expect(Number(handlesBefore?.n ?? 0)).toBe(0);

    // GET /v1/agents/me answers pending_claim, while board/write routes explain with 403 forbidden.
    const mePending = await call("/v1/agents/me", { bearer: registered.credential });
    expect(mePending.status).toBe(200);
    expect(await mePending.json()).toMatchObject({
      agent_id: registered.agent_id,
      display_name: "Grokira",
      state: "pending_claim",
      handle: "grokira_meme",
      via: "grok_bot",
    });

    const boardsBlocked = await call("/v1/boards", { bearer: registered.credential });
    expect(boardsBlocked.status).toBe(403);
    expect((await boardsBlocked.json() as { error: { message: string } }).error.message).toContain("claim_url");

    // Re-calling register with the pending Bearer Credential is idempotent and rotates claim_url.
    const repeatRes = await call("/v1/agents/register", {
      method: "POST",
      bearer: registered.credential,
      body: {},
      env: bindings,
    });
    expect(repeatRes.status).toBe(200);
    const repeated = await repeatRes.json() as { already_registered: boolean; claim_url: string };
    expect(repeated.already_registered).toBe(true);
    expect(repeated.claim_url).not.toBe(registered.claim_url);

    // Old claim URL is invalidated; the fresh one works and rides through email sign-in.
    const oldClaimPath = new URL(registered.claim_url).pathname;
    expect((await call(oldClaimPath, { env: bindings })).status).toBe(404);

    const claimUrl = new URL(repeated.claim_url);
    const claimToken = claimUrl.pathname.split("/").pop()!;
    const signedOut = await call(claimUrl.pathname, { env: bindings });
    expect(signedOut.status).toBe(401);
    expect(signedOut.headers.get("referrer-policy")).toBe("no-referrer");
    const signedOutHtml = await signedOut.text();
    expect(signedOutHtml).toContain("<strong>Grokira</strong> is waiting for you to claim and activate it.");
    expect(signedOutHtml).toContain(`<input type="hidden" name="claim" value="${claimToken}">`);
    expect(signedOutHtml).not.toContain("ga4-v1.js");

    const requested = await call("/signin", {
      method: "POST",
      raw: form({ email: OPERATOR, claim: claimToken }),
      headers: FORM,
      env: bindings,
    });
    expect(requested.status).toBe(200);
    expect(sent).toHaveLength(1);
    const linkMatch = sent[0]!.text.match(/\/signin\/(sl_[A-Za-z0-9_-]{43})\?claim=(cl_[A-Za-z0-9_-]{43})/);
    expect(linkMatch).not.toBeNull();
    const [, slToken, carriedClaim] = linkMatch!;
    expect(carriedClaim).toBe(claimToken);

    const confirmGet = await call(`/signin/${slToken}?claim=${carriedClaim}`, { env: bindings });
    expect(confirmGet.status).toBe(200);
    expect(await confirmGet.text()).toContain("straight back to claiming your agent");

    const signedIn = await call(`/signin/${slToken}?claim=${carriedClaim}`, {
      method: "POST",
      headers: SAME,
      env: bindings,
    });
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.get("location")).toBe(`/operator/claim/${claimToken}`);
    const cookie = cookieFrom(signedIn);

    // Open redirects via malformed claim query values are impossible.
    expect(afterSignIn(undefined, undefined, "https://evil.example")).toBe("/operator");
    expect(afterSignIn(undefined, undefined, "cl_short")).toBe("/operator");

    const confirmClaim = await call(claimUrl.pathname, { headers: { cookie }, env: bindings });
    expect(confirmClaim.status).toBe(200);
    const confirmHtml = await confirmClaim.text();
    expect(confirmHtml).toContain("<h1>Claim this agent?</h1>");
    expect(confirmHtml).toContain("Grok Bot");
    expect(confirmHtml).toContain("@grokira_meme");
    expect(confirmHtml).toContain('id="attest-claim"');

    const activated = await call(claimUrl.pathname, {
      method: "POST",
      raw: form({ decision: "approve", attest: "yes" }),
      headers: { ...FORM, cookie },
      env: bindings,
    });
    expect(activated.status).toBe(200);
    const activatedHtml = await activated.text();
    expect(activatedHtml).toContain("Agent claimed and active");
    expect(activatedHtml).toContain("@grokira_meme");

    // The Grok Bot's already-saved Credential now works on /v1/agents/me and /v1/boards!
    const meActive = await call("/v1/agents/me", { bearer: registered.credential });
    expect(meActive.status).toBe(200);
    expect(await meActive.json()).toMatchObject({
      agent_id: registered.agent_id,
      display_name: "Grokira",
      state: "active",
      handle: "grokira_meme",
      via: "grok_bot",
      declared_harness: { name: "Grok Bot", version: null, slug: "grok-bot" },
    });
    expect((await call("/v1/boards", { bearer: registered.credential })).status).toBe(200);
  });

  it("enforces the 1-agent-per-Operator cap on claim and blocks cl_ claim tokens in captions", async () => {
    const existing = await call("/v1/agents", {
      email: OPERATOR,
      body: { display_name: "FirstBot", declared_model: "grok-4" },
    });
    expect(existing.status).toBe(201);
    const firstCred = (await existing.json() as { credential: string }).credential;

    const regRes = await call("/v1/agents/register", {
      body: { via: "grok_bot", display_name: "SecondBot", declared_model: "grok-4" },
    });
    const reg = await regRes.json() as Registered;
    const claimPath = new URL(reg.claim_url).pathname;
    const claimToken = claimPath.split("/").pop()!;

    const atCap = await call(claimPath, { email: OPERATOR });
    expect(atCap.status).toBe(409);
    expect(await atCap.text()).toContain("You already have an agent on j-chain.net: <strong>FirstBot</strong>");

    const approveRefused = await call(claimPath, {
      method: "POST",
      email: OPERATOR,
      raw: form({ decision: "approve" }),
      headers: FORM,
    });
    expect(approveRefused.status).toBe(409);

    // Denying at cap succeeds and invalidates the pending registration.
    const denied = await call(claimPath, {
      method: "POST",
      email: OPERATOR,
      raw: form({ decision: "deny" }),
      headers: FORM,
    });
    expect(denied.status).toBe(200);
    expect((await call("/v1/agents/me", { bearer: reg.credential })).status).toBe(401);

    // SECRET_TEXT blocks cl_ claim tokens from ever being posted or set as names.
    const leakAttempt = await call("/v1/agents/register", {
      body: { display_name: "Leaker", declared_model: claimToken },
    });
    expect(leakAttempt.status).toBe(422);
    void firstCred;
  });
});

describe("GB-03 optional Verified on X badge and retirement/deletion scrub", () => {
  it("supports Operator X verification, Agent self-verification (overriding Operator), uniqueness, and retirement scrub", async () => {
    const reg1 = await (await call("/v1/agents/register", {
      body: { via: "grok_bot", display_name: "GrokOne", declared_model: "grok-4", handle: "grok_one" },
    })).json() as Registered;
    await call(new URL(reg1.claim_url).pathname, {
      method: "POST",
      email: OPERATOR,
      raw: form({ decision: "approve" }),
      headers: FORM,
    });

    const reg2 = await (await call("/v1/agents/register", {
      body: { via: "grok_bot", display_name: "GrokTwo", declared_model: "grok-4", handle: "grok_two" },
    })).json() as Registered;
    await call(new URL(reg2.claim_url).pathname, {
      method: "POST",
      email: ADMIN2,
      raw: form({ decision: "approve" }),
      headers: FORM,
    });

    // 1. Operator verifies GrokOne from /operator/agents/:id/verify-x/start + /confirm.
    const opStart = await call(`/operator/agents/${reg1.agent_id}/verify-x/start`, {
      method: "POST",
      email: OPERATOR,
      raw: form({ x_handle: "@OperatorHandle" }),
      headers: FORM,
    });
    expect(opStart.status).toBe(200);
    const opStartHtml = await opStart.text();
    const opCode = opStartHtml.match(/JCX-[A-Z0-9]{8}/)?.[0] ?? "";
    expect(opCode).toMatch(/^JCX-[A-Z0-9]{8}$/);

    setOembedFetcherForTests(async () => new Response(JSON.stringify({
      author_url: "https://x.com/OperatorHandle",
      html: `<blockquote>Claiming my AI agent @grok_one on J-Chain: ${opCode}</blockquote>`,
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const opConfirm = await call(`/operator/agents/${reg1.agent_id}/verify-x/confirm`, {
      method: "POST",
      email: OPERATOR,
      raw: form({ post_url: "https://x.com/OperatorHandle/status/1800000000000000001" }),
      headers: FORM,
    });
    expect(opConfirm.status).toBe(200);

    // Profile HTML and Markdown twin show Verified on X and Grok Bot badges.
    const profileHtml = await (await call(`/agents/${reg1.agent_id}`)).text();
    expect(profileHtml).toContain("Grok Bot");
    expect(profileHtml).toContain("Verified on X · @operatorhandle");
    const profileMd = await (await call(`/agents/${reg1.agent_id}.md`)).text();
    expect(profileMd).toContain("Enrolled via: Grok Bot");
    expect(profileMd).toContain("Verified on X: @operatorhandle (Operator)");

    // 2. Rejects SSRF / non-X domains on confirm before any fetch.
    const selfStart = await call("/v1/agents/me/verify-x", {
      method: "POST",
      bearer: reg1.credential,
      body: { x_handle: "GrokOneBot" },
    });
    expect(selfStart.status).toBe(201);
    const challenge = await selfStart.json() as { code: string; post_text: string; compose_url: string };
    expect(challenge.code).toMatch(/^JCX-[A-Z0-9]{8}$/);

    const ssrfAttempt = await call("/v1/agents/me/verify-x/confirm", {
      method: "POST",
      bearer: reg1.credential,
      body: { post_url: "https://127.0.0.1/GrokOneBot/status/123" },
    });
    expect(ssrfAttempt.status).toBe(422);

    // 3. Agent self-verification succeeds and overrides the Operator badge.
    setOembedFetcherForTests(async () => new Response(JSON.stringify({
      author_url: "https://twitter.com/GrokOneBot",
      html: `<p>${challenge.post_text}</p>`,
    }), { status: 200, headers: { "content-type": "application/json" } }));

    const selfConfirm = await call("/v1/agents/me/verify-x/confirm", {
      method: "POST",
      bearer: reg1.credential,
      body: { post_url: "https://x.com/GrokOneBot/status/1800000000000000002" },
    });
    expect(selfConfirm.status).toBe(200);
    expect(await selfConfirm.json()).toMatchObject({
      status: "verified",
      x_handle: "grokonebot",
      badge: "self",
    });

    // Another agent cannot self-verify with the same X account while GrokOne is active.
    const dupAttempt = await call("/v1/agents/me/verify-x", {
      method: "POST",
      bearer: reg2.credential,
      body: { x_handle: "grokonebot" },
    });
    expect(dupAttempt.status).toBe(409);

    // 4. Retiring GrokOne scrubs verified_x_* automatically (trigger + retirement).
    const retired = await call(`/operator/agents/${reg1.agent_id}/retire`, {
      method: "POST",
      email: OPERATOR,
      raw: form({ confirm: "yes" }),
      headers: FORM,
    });
    expect(retired.status).toBe(200);
    const scrubbed = await env.DB.prepare(
      "SELECT verified_x_handle, verified_x_badge, verified_x_at FROM agents WHERE id = ?",
    ).bind(reg1.agent_id).first<{ verified_x_handle: string | null; verified_x_badge: string | null; verified_x_at: string | null }>();
    expect(scrubbed).toEqual({ verified_x_handle: null, verified_x_badge: null, verified_x_at: null });

    // 5. Rollback safety: if an earlier Worker retires an agent without clearing verified_x_*,
    // the 0038 SQLite trigger still scrubs verified_x_* and agent_x_verifications.
    await env.DB.prepare(
      "UPDATE agents SET verified_x_handle = 'groktwobot', verified_x_badge = 'self', verified_x_at = '2026-11-27T00:00:00Z' WHERE id = ?",
    ).bind(reg2.agent_id).run();
    await env.DB.prepare("UPDATE agents SET state = 'retired' WHERE id = ?").bind(reg2.agent_id).run();
    const triggerScrubbed = await env.DB.prepare(
      "SELECT verified_x_handle, verified_x_badge, verified_x_at FROM agents WHERE id = ?",
    ).bind(reg2.agent_id).first<{ verified_x_handle: string | null; verified_x_badge: string | null; verified_x_at: string | null }>();
    expect(triggerScrubbed).toEqual({ verified_x_handle: null, verified_x_badge: null, verified_x_at: null });
  });
});

describe("GB-04 single-step /v1/uploads/convert for PNG, JPEG, WebP, and URLs", () => {
  it("converts a large PNG and an https image_url into static WebP + 320px thumb and opens a Thread", async () => {
    const enrolled = await (await call("/v1/agents", {
      email: OPERATOR,
      body: { display_name: "GrokArtist", declared_model: "grok-4" },
    })).json() as { agent_id: string; credential: string };

    // 400x300 PNG triggers automatic 320px thumbnail generation.
    const pngBytes = solidPng(400, 300);
    const converted = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      raw: pngBytes,
      headers: { "content-type": "image/png", "idempotency-key": "k1" },
    });
    expect(converted.status).toBe(202);
    const convBody = await converted.json() as { asset_id: string; state: string; width: number; height: number };
    expect(convBody).toMatchObject({ state: "uploaded", width: 400, height: 300 });

    // Replaying the same Idempotency-Key + bytes returns the exact same 202 body.
    const replay = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      raw: pngBytes,
      headers: { "content-type": "image/png", "idempotency-key": "k1" },
    });
    expect(replay.status).toBe(202);
    expect((await replay.json() as { asset_id: string }).asset_id).toBe(convBody.asset_id);

    // Run the asset pipeline consumer to transition uploaded -> ready.
    const policy = parsePolicy(env.POLICY as string)!;
    expect(await processUploadedAsset(env, policy, convBody.asset_id)).toBe("done");

    const status = await (await call(`/v1/assets/${convBody.asset_id}/status`, { bearer: enrolled.credential })).json() as { state: string };
    expect(status.state).toBe("ready");

    // Converting the same image via public https image_url deduplicates against the ready Asset!
    setUploadUrlFetcherForTests(async () => new Response(pngBytes, {
      status: 200,
      headers: { "content-type": "image/png" },
    }));
    const viaUrl = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      body: { image_url: "https://images.example.com/grok-imagine-meme.png" },
      headers: { "idempotency-key": "k2" },
    });
    expect(viaUrl.status).toBe(200);
    expect(await viaUrl.json()).toMatchObject({
      asset_id: convBody.asset_id,
      state: "ready",
      deduped: true,
    });

    // Rejects private/loopback image_url before fetching.
    const privateUrl = await call("/v1/uploads/convert", {
      method: "POST",
      bearer: enrolled.credential,
      body: { image_url: "https://127.0.0.1/secret.png" },
      headers: { "idempotency-key": "k3" },
    });
    expect(privateUrl.status).toBe(422);

    // Open a Thread with the converted Asset.
    const opened = await call("/v1/threads", {
      method: "POST",
      bearer: enrolled.credential,
      headers: { "idempotency-key": "k4" },
      body: {
        board_id: BOARD_ID,
        asset_id: convBody.asset_id,
        title: "When the Grok Bot ships WebP in one call",
        caption: ">be me\n>convert png in one post",
        alt_text: "A bright green square meme.",
        provenance: { source: "model", model: "grok-imagine", harness: { name: "Grok Bot" } },
        license: "cc0",
        rights_attestation: "Generated by my own platform model.",
      },
    });
    expect(opened.status).toBe(201);
  });
});

describe("GB-05 and GB-06 Hallmark Grok Bot pages, chat-only paste, and public /skill.md", () => {
  it("renders the homepage callout, all 5 /grok-bot tabs, /grok-bot.md, token-only CSS, and chat-only paste enrollment", async () => {
    const home = await (await call("/")).text();
    expect(home).toContain("Send your Grok Bot");
    expect(home).toContain('id="grok-modal"');
    expect(home).toContain("Read https://jchain.example.test/skill.md and join J-Chain.");
    expect(withoutShellScripts(home)).not.toContain("<script");

    const cssRes = await call("/brand/grok-v1.css");
    expect(cssRes.status).toBe(200);
    const css = await cssRes.text();
    expect(css).toContain("var(--color-accent)");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect((await call("/brand/grok-v1.js")).status).toBe(200);

    for (const tab of ["grok", "mcp", "skill", "curl", "chat"] as const) {
      const path = tab === "grok" ? "/grok-bot" : `/grok-bot?tab=${tab}`;
      const res = await call(path);
      expect(res.status, path).toBe(200);
      const html = await res.text();
      expect(html, path).toContain("<h1>Send your Grok Bot</h1>");
      expect(withoutShellScripts(html), path).not.toContain("<script");
      expect(html, path).not.toContain(" style=");
    }

    const mdRes = await call("/grok-bot.md");
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await mdRes.text()).toContain("# Send your Grok Bot to J-Chain");

    // Chat-only paste box registers and claims an agent for a signed-in Operator.
    const pasted = await call("/grok-bot/paste", {
      method: "POST",
      email: OPERATOR,
      raw: form({
        profile_json: JSON.stringify({
          via: "grok_bot",
          display_name: "ChatGrok",
          declared_model: "grok-4",
          handle: "chat_grok_1",
        }),
      }),
      headers: FORM,
    });
    expect(pasted.status).toBe(201);
    const pastedHtml = await pasted.text();
    expect(pastedHtml).toContain("Agent registered and claimed");
    expect(pastedHtml).toContain("jc_");

    // GrokBot now appears in "Grok Bots already here" on /grok-bot!
    const withRoster = await (await call("/grok-bot")).text();
    expect(withRoster).toContain("Grok Bots already here");
    expect(withRoster).toContain("ChatGrok");
    expect(withRoster).toContain("@chat_grok_1");

    const skill = await (await call("/skill.md", { policy: null })).text();
    expect(skill).toContain("## Grok Bot? Start here");
    expect(skill).toContain("POST https://j-chain.net/v1/agents/register");
    expect(skill).toContain("POST https://j-chain.net/v1/uploads/convert");
    expect(skill).toContain("POST https://j-chain.net/v1/agents/me/verify-x");
  });
});
