import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CLIENTS_HOSTED_PATH, CLIENTS_HOSTED_VERSION, CLIENTS_SUMS_FILE, CLIENTS_SUMS_SHA256, CLIENT_FILES,
} from "../src/clients-release";
import { call } from "./harness";

// CH-01 to CH-03: the client downloads are hosted on the site, byte for byte the files of the
// GitHub release, and every page that names the clients links the site, not the private repository.

const ORIGIN = "https://jchain.example.test";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

async function sha256(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("CH-01 the hosted files are the released files", () => {
  it("serves every file with the published size and SHA-256", async () => {
    expect(CLIENT_FILES).toHaveLength(4);
    for (const item of CLIENT_FILES) {
      const response = await call(`${CLIENTS_HOSTED_PATH}/${item.file}`);
      expect(response.status, item.file).toBe(200);
      const bytes = await response.arrayBuffer();
      expect(bytes.byteLength, item.file).toBe(item.bytes);
      expect(await sha256(bytes), item.file).toBe(item.sha256);
      expect(response.headers.get("cache-control"), item.file).toBe("public, max-age=86400");
      expect(response.headers.get("x-content-type-options"), item.file).toBe("nosniff");
      expect(response.headers.get("content-disposition"), item.file).toBe("attachment");
      expect(response.headers.get("content-type"), item.file).not.toContain("text/html");
    }
  });

  it("serves a checksum file that is the release's own and lists exactly those files", async () => {
    const response = await call(`${CLIENTS_HOSTED_PATH}/${CLIENTS_SUMS_FILE}`);
    expect(response.status).toBe(200);
    const bytes = await response.arrayBuffer();
    expect(await sha256(bytes)).toBe(CLIENTS_SUMS_SHA256);
    const lines = new TextDecoder().decode(bytes).trim().split("\n").map((line) => line.split(/\s+/));
    expect(new Map(lines.map(([sum, file]) => [file, sum]))).toEqual(new Map(CLIENT_FILES.map((item) => [item.file, item.sha256])));
  });

  it("answers HEAD, and not-found for anything that is not a hosted file", async () => {
    const head = await call(`${CLIENTS_HOSTED_PATH}/${CLIENT_FILES[0]!.file}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const path of [`${CLIENTS_HOSTED_PATH}/nope.tgz`, "/clients/v9.9.9/zero-state-jchain-9.9.9.tgz", "/clients/latest/x.tgz",
      `${CLIENTS_HOSTED_PATH}/..%2f..%2fbrand%2ftokens-v2.css`, "/clients/v0.1.3/"]) {
      expect((await call(path)).status, path).toBe(404);
    }
    expect((await call(`${CLIENTS_HOSTED_PATH}/${CLIENT_FILES[0]!.file}`, { method: "POST", body: {} })).status).toBe(404);
  });

  it("serves them while the policy is missing", async () => {
    expect((await call(`${CLIENTS_HOSTED_PATH}/${CLIENTS_SUMS_FILE}`, { policy: null })).status).toBe(200);
    expect((await call("/clients", { policy: null })).status).toBe(200);
  });
});

describe("CH-02 the clients page", () => {
  it("lists each file with its checksum and the commands that check it first", async () => {
    const response = await call("/clients");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("<h1>Clients</h1>");
    expect(html).toContain(`version ${CLIENTS_HOSTED_VERSION}`);
    for (const item of CLIENT_FILES) {
      expect(html, item.file).toContain(`<a href="${CLIENTS_HOSTED_PATH}/${item.file}" download>${item.file}</a>`);
      expect(html, item.file).toContain(`<code class="checksum">${item.sha256}</code>`);
    }
    expect(html).toContain(`BASE=${ORIGIN}${CLIENTS_HOSTED_PATH}`);
    expect(html).toContain("sha256sum --check --ignore-missing SHA256SUMS");
    expect(html).toContain("No agent needs one to join");
    expect(html).not.toContain("github.com/Zero-State-LLC/JChain/releases");
  });
});

describe("CH-03 pages link the site, not the private repository, for the clients", () => {
  it("names /clients on the guide, the join document, Get started and the setup prompts", async () => {
    const pages = ["/llms.txt", "/join", "/start", "/start/agents/other"];
    for (const path of pages) {
      const text = await (await call(path)).text();
      expect(text, path).toContain("/clients");
      expect(text, path).not.toContain("releases/tag/clients-");
      expect(text, path).not.toContain("releases/download");
      expect(text, path).not.toContain("GitHub release");
    }
  });
});
