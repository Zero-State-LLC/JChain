import { describe, expect, it } from "vitest";
import workflow from "../.github/workflows/release-clients.yml?raw";
import mcpPackage from "../clients/mcp/package.json";
import server from "../clients/mcp/server.json";
import pyproject from "../clients/python/pyproject.toml?raw";
import versionPy from "../clients/python/src/jchain/_version.py?raw";
import typescriptPackage from "../clients/typescript/package.json";
import { CLIENTS_VERSION } from "../src/clients-release";

// Ticket 74 (#80): a clients-v* tag publishes the files already on the GitHub release.
// Every client names the same version the pages do.

const REGISTRY_SCHEMA = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";
const PYPI_PUBLISH = "pypa/gh-action-pypi-publish@7245906fb61fa33a13554f9d5fb856fe61758086";

/** A job block, from its two-space key through the line before the next job or the end of the file. */
function jobBlock(text: string, job: string): string {
  const marker = `\n  ${job}:\n`;
  const start = text.indexOf(marker);
  if (start < 0) return "";
  const rest = text.slice(start + 1);
  const header = `  ${job}:\n`;
  const next = rest.slice(header.length).search(/\n  [A-Za-z0-9_-]+:\n/);
  return next < 0 ? rest : rest.slice(0, header.length + next);
}

/** Permission lines directly under a job's `permissions:` block. */
function permissionGrants(block: string): string[] {
  const lines = block.split("\n");
  const start = lines.findIndex((line) => line === "    permissions:");
  if (start < 0) return [];
  const grants: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const match = /^      ([A-Za-z0-9_-]+): (\S+)$/.exec(line);
    if (!match) break;
    grants.push(`${match[1]}: ${match[2]}`);
  }
  return grants;
}

/**
 * Lines that name one package the npm job publishes. The step title names both packages on one
 * line and is not a publish line; each publish line names one package and its release tarball.
 */
function npmPublishLines(block: string): string[] {
  return block.split("\n").filter((line) => {
    const namesMcp = line.includes("@zero-state/jchain-mcp");
    const namesClient = line.includes("@zero-state/jchain") && !namesMcp;
    return (namesClient || namesMcp) && line.includes(".tgz");
  });
}

describe("client release publishing", () => {
  it("client release publishes every client at CLIENTS_VERSION", () => {
    const pyprojectVersion = /^version = "([^"]+)"$/m.exec(pyproject)?.[1];
    const pythonVersion = /^__version__ = "([^"]+)"$/m.exec(versionPy)?.[1];
    expect(typescriptPackage.version).toBe(CLIENTS_VERSION);
    expect(mcpPackage.version).toBe(CLIENTS_VERSION);
    expect(pyprojectVersion).toBe(CLIENTS_VERSION);
    expect(pythonVersion).toBe(CLIENTS_VERSION);
    expect(server.version).toBe(CLIENTS_VERSION);
    expect(server.packages.length).toBeGreaterThan(0);
    for (const entry of server.packages) expect(entry.version).toBe(CLIENTS_VERSION);
  });

  it("client release publishes the registry manifest for the hosted connector", () => {
    expect(server.$schema).toBe(REGISTRY_SCHEMA);
    expect(server.name).toBe(mcpPackage.mcpName);
    expect(server.packages.map((entry) => entry.identifier)).toContain(mcpPackage.name);
    expect(server.remotes).toContainEqual({ type: "streamable-http", url: "https://j-chain.net/mcp" });
  });

  it("client release publishes only from a tag push in the release environment", () => {
    expect(workflow).toMatch(/^permissions:\n  contents: read\njobs:\n/m);
    for (const job of ["publish-pypi", "publish-npm"]) {
      const block = jobBlock(workflow, job);
      expect(block, job).not.toBe("");
      expect(block).toMatch(/^    if: github\.event_name == 'push'$/m);
      expect(block).toMatch(/^    environment: release$/m);
      expect(block).toMatch(/^    needs:.*\brelease\b/m);
      expect(permissionGrants(block)).toEqual(["contents: read", "id-token: write"]);
    }
  });

  it("client release publishes with actions pinned to a commit", () => {
    const refs = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      const local = ref.startsWith("./");
      const pinned = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/.test(ref);
      expect(local || pinned, ref).toBe(true);
    }
  });

  it("client release publishes the npm client before the MCP server, from the release files", () => {
    const block = jobBlock(workflow, "publish-npm");
    const lines = npmPublishLines(block);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("@zero-state/jchain");
    expect(lines[0]).not.toContain("@zero-state/jchain-mcp");
    expect(lines[1]).toContain("@zero-state/jchain-mcp");
    const clientAt = block.indexOf(lines[0]!);
    const mcpAt = block.indexOf(lines[1]!);
    expect(clientAt).toBeGreaterThanOrEqual(0);
    expect(mcpAt).toBeGreaterThan(clientAt);
    expect(block.indexOf("SHA256SUMS")).toBeGreaterThanOrEqual(0);
    expect(block.indexOf("SHA256SUMS")).toBeLessThan(clientAt);
    expect(block).toContain("npm view");
    for (const job of ["publish-npm", "publish-pypi"]) {
      const published = jobBlock(workflow, job);
      expect(published).not.toContain("npm pack");
      expect(published).not.toContain("npm run build");
      expect(published).not.toContain("python -m build");
    }
  });

  it("client release publishes the Python files with trusted publishing", () => {
    const block = jobBlock(workflow, "publish-pypi");
    expect(block).toContain(PYPI_PUBLISH);
    expect(block).toContain("skip-existing: true");
    expect(block).toContain("SHA256SUMS");
  });
});
