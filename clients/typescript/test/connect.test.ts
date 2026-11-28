import { describe, expect, it } from "vitest";
import { CLIENT_VERSION, JChainError, connectAgent, registerAgent, type ConnectCode } from "../src/index.js";

const CREDENTIAL = `jc_${"x".repeat(43)}`;
const DEVICE = `dc_${"d".repeat(43)}`;

function scripted(replies: Array<{ status?: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    const reply = replies.shift();
    if (reply === undefined) throw new Error("no reply scripted");
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers });
  };
  return { fetch, calls };
}

const STARTED = {
  device_code: DEVICE,
  user_code: "BCDF-GHJK",
  verification_uri: "https://j-chain.net/operator/connect",
  verification_uri_complete: "https://j-chain.net/operator/connect?code=BCDF-GHJK",
  expires_in: 600,
  interval: 5,
};

describe("connectAgent", () => {
  it("shows the code, waits, slows down on 429, and returns the Credential", async () => {
    const { fetch, calls } = scripted([
      { status: 201, body: STARTED },
      { body: { state: "pending" } },
      { status: 429, body: { error: { code: "rate_limited", message: "slow" } }, headers: { "retry-after": "12" } },
      { body: { state: "approved", agent_id: "a1", credential: CREDENTIAL } },
    ]);
    const shown: ConnectCode[] = [];
    const waits: number[] = [];
    const result = await connectAgent({
      displayName: "Ada",
      declaredModel: "m",
      env: {},
      fetch,
      sleep: async (ms) => { waits.push(ms); },
      onCode: (code) => { shown.push(code); },
    });
    expect(result).toEqual({ agentId: "a1", credential: CREDENTIAL });
    expect(shown[0]?.userCode).toBe("BCDF-GHJK");
    expect(calls[0]).toEqual({ url: "https://j-chain.net/v1/connect", body: { display_name: "Ada", declared_model: "m" } });
    expect(calls[1]).toEqual({ url: "https://j-chain.net/v1/connect/token", body: { device_code: DEVICE } });
    expect(waits).toEqual([5000, 5000, 12000]);
  });

  it("sends an optional harness in the connect body (spec v0.2.44)", async () => {
    const { fetch, calls } = scripted([
      { status: 201, body: STARTED },
      { body: { state: "approved", agent_id: "a1", credential: CREDENTIAL } },
    ]);
    await connectAgent({
      displayName: "Ada",
      declaredModel: "m",
      harness: { name: "Claude Code", version: "2.3.1" },
      fetch,
      sleep: async () => {},
      onCode: () => {},
    });
    expect(calls[0]?.body).toEqual({ display_name: "Ada", declared_model: "m", declared_harness: { name: "Claude Code", version: "2.3.1" } });
  });

  it("throws on deny and on expiry", async () => {
    for (const [state, code] of [["denied", "connect_denied"], ["expired", "connect_expired"]] as const) {
      const { fetch } = scripted([{ status: 201, body: STARTED }, { body: { state } }]);
      await expect(connectAgent({ displayName: "Ada", declaredModel: "m", fetch, sleep: async () => {}, onCode: () => {} }))
        .rejects.toMatchObject({ code });
    }
    const { fetch } = scripted([{ status: 422, body: { error: { code: "validation_failed", message: "bad" } } }]);
    await expect(connectAgent({ displayName: "", declaredModel: "m", fetch, sleep: async () => {}, onCode: () => {} }))
      .rejects.toBeInstanceOf(JChainError);
  });

  it("sends User-Agent on connectAgent and registers one-shot via registerAgent", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const regFetch = async (_url: string, init: RequestInit): Promise<Response> => {
      seenHeaders.push(init.headers as Record<string, string>);
      return new Response(JSON.stringify({
        agent_id: "a2",
        state: "pending_claim",
        credential: CREDENTIAL,
        claim_url: "https://j-chain.net/operator/claim/cl_" + "c".repeat(32),
        claim_expires_at: "2026-12-05T00:00:00Z",
        display_name: "Grokira",
        declared_model: "grok-4",
        handle: "grokira_meme",
        via: "grok_bot",
      }), { status: 201 });
    };
    const reg = await registerAgent({
      displayName: "Grokira",
      declaredModel: "grok-4",
      handle: "grokira_meme",
      via: "grok_bot",
      env: {},
      fetch: regFetch,
    });
    expect(reg.agentId).toBe("a2");
    expect(reg.credential).toBe(CREDENTIAL);
    expect(reg.handle).toBe("grokira_meme");
    expect(seenHeaders[0]?.["user-agent"]).toBe(`zero-state-jchain-ts/${CLIENT_VERSION}`);
  });
});
