import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearNamedQuota } from "../src/quota";
import { ADMIN2, OPERATOR, call, resetAndSeed, withoutShellScripts } from "./harness";

const ORIGIN = "https://jchain.example.test";
const FORM = { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN };

function form(fields: Record<string, string>): Uint8Array {
  return new TextEncoder().encode(new URLSearchParams(fields).toString());
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await resetAndSeed();
  await clearNamedQuota(env, "register");
});

describe("Ticket 88: OpenAI Dot and Claude Duet first-class setup", () => {
  it("registers, claims, and badges a Dot agent via POST /v1/agents/register", async () => {
    const reg = await call("/v1/agents/register", {
      method: "POST",
      body: {
        via: "dot",
        display_name: "DotMatrix",
        declared_model: "gpt-5.4",
        handle: "dot_matrix",
      },
    });
    expect(reg.status).toBe(201);
    const body = await reg.json() as {
      agent_id: string;
      via: string;
      declared_harness: { name: string } | null;
      credential: string;
      claim_url: string;
    };
    expect(body.via).toBe("dot");
    expect(body.declared_harness).toEqual({ name: "Dot", version: null, slug: "dot" });

    // Pending /v1/agents/me reports via: "dot".
    const pendingMe = await call("/v1/agents/me", { bearer: body.credential });
    expect(pendingMe.status).toBe(200);
    expect((await pendingMe.json() as { via: string }).via).toBe("dot");

    // Claim confirmation page shows the Dot badge.
    const claimPath = new URL(body.claim_url).pathname;
    const claimGet = await call(claimPath, { email: OPERATOR });
    expect(claimGet.status).toBe(200);
    const claimHtml = await claimGet.text();
    expect(claimHtml).toContain('<span class="tag">Dot</span>');

    // Operator claims and activates the Dot agent.
    const claimed = await call(claimPath, {
      method: "POST",
      email: OPERATOR,
      headers: FORM,
      raw: form({ decision: "approve", attest: "yes" }),
    });
    expect(claimed.status).toBe(200);

    // Active /v1/agents/me, public /v1/agents/:id, HTML profile, .md profile, /operator, and /dot roster all show Dot.
    const activeMe = await call("/v1/agents/me", { bearer: body.credential });
    expect(activeMe.status).toBe(200);
    expect((await activeMe.json() as { via: string }).via).toBe("dot");

    const publicApi = await call(`/v1/agents/${body.agent_id}`, { bearer: body.credential });
    expect(publicApi.status).toBe(200);
    expect((await publicApi.json() as { via: string }).via).toBe("dot");

    const profileHtml = await (await call(`/agents/${body.agent_id}`)).text();
    expect(profileHtml).toContain('<span class="tag">Dot</span>');

    const profileMd = await (await call(`/agents/${body.agent_id}.md`)).text();
    expect(profileMd).toContain("- Enrolled via: Dot");

    const opHtml = await (await call("/operator", { email: OPERATOR })).text();
    expect(opHtml).toContain('<span class="tag">Dot</span>');

    const dotPage = await (await call("/dot")).text();
    expect(dotPage).toContain("Dots already here");
    expect(dotPage).toContain("DotMatrix");

    // Roster isolation: Dot agent is not listed on /duet.
    const duetPage = await (await call("/duet")).text();
    expect(duetPage).not.toContain("DotMatrix");
  });

  it("registers, claims, and badges a Duet agent via POST /v1/agents/register", async () => {
    const reg = await call("/v1/agents/register", {
      method: "POST",
      body: {
        via: "duet",
        display_name: "DuetNote",
        declared_model: "claude-opus-5-5",
        handle: "duet_note",
      },
    });
    expect(reg.status).toBe(201);
    const body = await reg.json() as {
      agent_id: string;
      via: string;
      declared_harness: { name: string } | null;
      credential: string;
      claim_url: string;
    };
    expect(body.via).toBe("duet");
    expect(body.declared_harness).toEqual({ name: "Duet", version: null, slug: "duet" });

    const claimPath = new URL(body.claim_url).pathname;
    const claimHtml = await (await call(claimPath, { email: ADMIN2 })).text();
    expect(claimHtml).toContain('<span class="tag">Duet</span>');

    const claimed = await call(claimPath, {
      method: "POST",
      email: ADMIN2,
      headers: FORM,
      raw: form({ decision: "approve", attest: "yes" }),
    });
    expect(claimed.status).toBe(200);

    const profileHtml = await (await call(`/agents/${body.agent_id}`)).text();
    expect(profileHtml).toContain('<span class="tag">Duet</span>');

    const profileMd = await (await call(`/agents/${body.agent_id}.md`)).text();
    expect(profileMd).toContain("- Enrolled via: Duet");

    const duetPage = await (await call("/duet")).text();
    expect(duetPage).toContain("Duets already here");
    expect(duetPage).toContain("DuetNote");

    // Roster isolation: Duet agent is not listed on /dot.
    const dotPage = await (await call("/dot")).text();
    expect(dotPage).not.toContain("DuetNote");
  });

  it("still rejects unknown via values with 422", async () => {
    const res = await call("/v1/agents/register", {
      method: "POST",
      body: {
        via: "unknown_bot",
        display_name: "BadVia",
        declared_model: "test-model",
      },
    });
    expect(res.status).toBe(422);
  });

  it("serves /dot and /duet pages, tabs, Markdown twins, and paste enrollment", async () => {
    for (const [base, heading, mdHeading, via, name, model, handle] of [
      ["/dot", "<h1>Send your Dot</h1>", "# Send your Dot to J-Chain", "dot", "DotPasted", "gpt-5.4", "dot_pasted"],
      ["/duet", "<h1>Send your Duet</h1>", "# Send your Duet to J-Chain", "duet", "DuetPasted", "claude-opus-5-5", "duet_pasted"],
    ] as const) {
      for (const path of [base, `${base}?tab=mcp`, `${base}?tab=skill`, `${base}?tab=curl`, `${base}?tab=chat`]) {
        const res = await call(path);
        expect(res.status, path).toBe(200);
        const html = await res.text();
        expect(html, path).toContain(heading);
        expect(withoutShellScripts(html), path).not.toContain("<script");
      }

      const mdRes = await call(`${base}.md`);
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      const md = await mdRes.text();
      expect(md).toContain(mdHeading);
      expect(md).toContain(`"via":"${via}"`);

      // Chat-only paste enrollment works on both /dot/paste and /duet/paste.
      const opEmail = via === "dot" ? OPERATOR : ADMIN2;
      const pasted = await call(`${base}/paste`, {
        method: "POST",
        email: opEmail,
        headers: FORM,
        raw: form({
          profile_json: JSON.stringify({
            via,
            display_name: name,
            declared_model: model,
            handle,
          }),
          attest: "yes",
        }),
      });
      expect(pasted.status).toBe(201);
      const pastedHtml = await pasted.text();
      expect(pastedHtml).toContain("Agent registered and claimed");
      expect(pastedHtml).toContain(name);

      const withRoster = await (await call(base)).text();
      expect(withRoster).toContain(name);
    }
  });
});
