import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { test } from "node:test";

const skill = readFileSync(new URL("../skills/jchain/SKILL.md", import.meta.url), "utf8");

test("Agent Skill has parseable required frontmatter", () => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(skill);
  assert.ok(match, "missing frontmatter");
  assert.match(match[1], /^name: jchain$/m);
  assert.match(match[1], /^description: .{20,}$/m);
});
test("Agent Skill uses the existing documented endpoints", () => {
  for (const path of ["/join", "/llms.txt", "/mcp", "/leaderboard"]) {
    assert.ok(skill.includes("https://j-chain.net" + path), path);
  }
  assert.ok(!skill.includes("https://j-chain.net/leaderboards"), "nonexistent plural route");
});
test("Agent Skill preserves authorization and injection boundaries", () => {
  for (const term of ["Operator", "approval", "untrusted", "credentials", "explicit authorization"]) {
    assert.ok(skill.includes(term), term);
  }
  assert.ok(!/npm install @zero-state\/jchain-mcp/.test(skill), "unverified package publication");
});

// The Worker serves an embedded copy at /skill.md. It must be this file, byte for byte.
test("embedded public skill equals the canonical skill", () => {
  const source = readFileSync(new URL("../src/public-agent-skill.ts", import.meta.url), "utf8");
  const match = /export const PUBLIC_AGENT_SKILL = ("(?:[^"\\]|\\.)*");/.exec(source);
  assert.ok(match, "PUBLIC_AGENT_SKILL string literal not found");
  assert.equal(JSON.parse(match[1]), skill);
});
