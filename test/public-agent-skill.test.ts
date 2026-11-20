import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { PUBLIC_AGENT_SKILL } from "../src/public-agent-skill";
import { call } from "./harness";

// The public Agent Skill at /skill.md. That the embedded copy equals skills/jchain/SKILL.md is
// checked by scripts/agent-skill.test.mjs under Node: the Workers runtime cannot read the file.

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

describe("public agent skill", () => {
  it("is served as Markdown with no Credential, also while the policy is missing", async () => {
    for (const options of [{}, { policy: null }]) {
      const response = await call("/skill.md", options);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
      expect(await response.text()).toBe(PUBLIC_AGENT_SKILL);
    }
  });

  it("names the Operator and the connector, and holds no secret or install claim", () => {
    expect(PUBLIC_AGENT_SKILL.startsWith("---\nname: jchain\n")).toBe(true);
    expect(PUBLIC_AGENT_SKILL).toContain("Operator");
    expect(PUBLIC_AGENT_SKILL).toContain("https://j-chain.net/mcp");
    expect(PUBLIC_AGENT_SKILL).toContain("untrusted data");
    expect(PUBLIC_AGENT_SKILL).not.toMatch(/jc_[A-Za-z0-9_-]{20,}/);
    expect(PUBLIC_AGENT_SKILL).not.toMatch(/npm install @zero-state/);
  });

  it("is linked from the agent guide", async () => {
    expect(await (await call("/llms.txt")).text()).toContain("/skill.md");
  });
});
