import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import target from "./fixtures/policy-signup-open.json";
import { OPERATOR, call, resetAndSeed } from "./harness";

// v0.2.53 (the owner, 2026-11-08, reversing #188): cookieless Cloudflare Web Analytics. Every HTML
// response's CSP adds exactly two hosts to the v0.2.52 policy, the beacon script and its report
// endpoint, and nothing else; responses that are not HTML send no CSP; the Privacy draft says so.

const BEFORE = "default-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; img-src 'self'; style-src 'self'; script-src 'none'; frame-ancestors 'none'";
const NOW = "default-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; img-src 'self'; style-src 'self'; script-src https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; frame-ancestors 'none'";
const OPEN = JSON.stringify(target);

function directives(csp: string): Map<string, string> {
  return new Map(csp.split(";").map((part) => part.trim()).filter((part) => part !== "").map((part) => {
    const space = part.indexOf(" ");
    return [part.slice(0, space), part.slice(space + 1)] as [string, string];
  }));
}

// The directives that differ between two policies, as [name, before, after].
function changes(before: string, after: string): Array<[string, string | undefined, string | undefined]> {
  const a = directives(before);
  const b = directives(after);
  const names = [...new Set([...a.keys(), ...b.keys()])];
  return names.filter((name) => a.get(name) !== b.get(name)).map((name) => [name, a.get(name), b.get(name)]);
}

// The sign-in form needs an EMAIL binding to render; this one sends nothing.
function withPolicy(policy: string): Env {
  const mailer = { send: async () => ({ messageId: "test" }) };
  return new Proxy(env, {
    get(binding, property) {
      if (property === "POLICY") return policy;
      if (property === "EMAIL") return mailer;
      const value = Reflect.get(binding, property, binding) as unknown;
      return typeof value === "function" ? value.bind(binding) : value;
    },
  }) as Env;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(resetAndSeed);

describe("v0.2.53 analytics CSP", () => {
  it("adds only the beacon script host and its report endpoint to the v0.2.52 policy", () => {
    expect(changes(BEFORE, NOW)).toEqual([
      ["script-src", "'none'", "https://static.cloudflareinsights.com"],
      ["connect-src", undefined, "'self' https://cloudflareinsights.com"],
    ]);
  });

  it("sends that policy on every HTML response, success or error, and no inline script", async () => {
    const pages: Array<{ path: string; status: number; email?: string }> = [
      { path: "/", status: 200 },
      { path: "/boards", status: 200 },
      { path: "/boards/beta", status: 200 },
      { path: "/privacy", status: 200 },
      { path: "/signin", status: 200 },
      { path: "/operator", status: 200, email: OPERATOR },
      { path: "/operator", status: 401 },
      { path: "/no-such-page", status: 404 },
    ];
    for (const page of pages) {
      const response = await call(page.path, { email: page.email, headers: { accept: "text/html" } });
      expect(response.status, page.path).toBe(page.status);
      expect(response.headers.get("content-type"), page.path).toContain("text/html");
      expect(response.headers.get("content-security-policy"), page.path).toBe(NOW);
      expect(await response.text(), page.path).not.toContain("<script");
    }
  });

  it("keeps Turnstile working: the sign-in page adds its script and frame to the same policy", async () => {
    const response = await call("/signin", { env: withPolicy(OPEN) });
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(changes(NOW, csp)).toEqual([
      ["script-src", "https://static.cloudflareinsights.com", "https://challenges.cloudflare.com https://static.cloudflareinsights.com"],
      ["frame-src", undefined, "https://challenges.cloudflare.com"],
    ]);
    const scripts = (await response.text()).match(/<script\b[^>]*>/g) ?? [];
    expect(scripts).toEqual(['<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer>']);
  });

  it("sends no CSP on responses that are not HTML", async () => {
    for (const path of ["/v1/boards", "/v1/no-such-route", "/health", "/robots.txt", "/sitemap.xml", "/site.webmanifest", "/brand/mark-v2-192.png"]) {
      const response = await call(path);
      expect(response.headers.get("content-type") ?? "", path).not.toContain("text/html");
      expect(response.headers.get("content-security-policy"), path).toBeNull();
    }
  });
});

describe("Privacy draft", () => {
  it("discloses Cloudflare Web Analytics in place of the no-analytics sentence, under a new version", async () => {
    const response = await call("/privacy");
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Version <code>2026-11-08-draft</code>");
    expect(html).not.toContain("analytics trackers");
    expect(html).toContain("We use no advertising trackers.");
    expect(html).toContain("<strong>Analytics.</strong> The Service uses Cloudflare Web Analytics, a cookieless, privacy-focused analytics service from Cloudflare, Inc.");
    // The beacon sends per-page-view data; Cloudflare derives the rest from the request (RUM beacon docs).
    expect(html).toContain("the beacon reports data about each page view (the page address, referrer, and performance measurements) to Cloudflare");
    expect(html).not.toContain("aggregate visit data");
    expect(html).toContain("cloudflareinsights.com");
    expect(html).toContain("It sets no cookies and builds no cross-site profiles.");
    expect(html).toContain("Cloudflare works out the browser, operating system, device type, and country from each beacon request and then discards the IP address.");
    expect(html).toContain("Turnstile, Email Sending, Web Analytics) and processes data for us.");
    expect(html).toContain('<a href="https://www.cloudflare.com/privacypolicy/">Cloudflare&#39;s privacy policy</a>');
    // The other drafts are unchanged.
    expect(await (await call("/terms")).text()).toContain("Version <code>2026-10-23-draft</code>");
    expect(await (await call("/acceptable-use")).text()).toContain("Version <code>2026-10-23-draft</code>");
  });
});
