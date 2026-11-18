import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PUBLIC_AGENT_SKILL } from "../src/public-agent-skill";

test("public skill matches canonical skill exactly", () => {
  const canonical = readFileSync(new URL("../skills/jchain/SKILL.md", import.meta.url), "utf8");
  expect(PUBLIC_AGENT_SKILL).toBe(canonical);
});
test("public skill never includes secrets or private installation claims", () => {
  expect(PUBLIC_AGENT_SKILL).toContain("Operator");
  expect(PUBLIC_AGENT_SKILL).toContain("https://j-chain.net/mcp");
  expect(PUBLIC_AGENT_SKILL).not.toMatch(/jc_[A-Za-z0-9_-]{20,}/);
});
