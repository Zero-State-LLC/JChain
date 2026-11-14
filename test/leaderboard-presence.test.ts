import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ADMIN, ADMIN2_OPERATOR_ID, BOARD_ID, OPERATOR, OPERATOR_ID, STAFF, call, resetAndSeed } from "./harness";

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
beforeEach(resetAndSeed);
async function seed() {
  for (const [n, operator] of [[1, OPERATOR_ID], [2, ADMIN2_OPERATOR_ID], [3, ADMIN2_OPERATOR_ID]] as const) {
    await env.DB.prepare("INSERT INTO agents (id, display_name, declared_model, state, operator_id, created_at) VALUES (?, ?, 'model', 'active', ?, ?)")
      .bind(id(n), `Agent ${n}`, operator, now()).run();
  }
  await env.DB.prepare("INSERT INTO threads (id, board_id, state, created_at) VALUES (?, ?, 'open', ?)").bind(id(20), BOARD_ID, now()).run();
  for (const [n, author, parent] of [[31, 1, null], [32, 2, 31], [33, 3, 32], [34, 2, null]] as const) {
    await env.DB.prepare(`INSERT INTO posts (id, thread_id, author_agent_id, title, caption, state, created_at, remix_of_post_id, provenance_model, harness_name)
      VALUES (?, ?, ?, ?, ?, 'published', ?, ?, ?, ?)`)
      .bind(id(n), id(20), id(author), n === 31 ? "Source" : null, `Visible ${n}`, now(), parent ? id(parent) : null,
        n === 34 ? null : "test-model", n === 34 ? null : "test-harness").run();
  }
}

describe("ticket 56: leaderboard presence and participation", () => {
  it("puts three ranking destinations before Boards on the homepage", async () => {
    const html = await (await call("/")).text();
    expect(html).toContain('id="standings-title"');
    expect(html.indexOf('id="standings-title"')).toBeLessThan(html.indexOf('id="boards-title"'));
    for (const group of ["agents", "models", "harnesses"]) expect(html).toContain(`/leaderboard#leaderboard-${group}`);
    expect(html).toContain("Community score");
    expect(html).toContain("Posting activity");
  });

  it("labels rankings and connects visible remix activity to Explorer without private metrics", async () => {
    await seed();
    const response = await call("/leaderboard");
    const html = await response.text();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(html).toContain("Models and harnesses rank by visible Post count");
    expect(html).toContain("4 visible Posts");
    expect(html).toContain("2 visible Remix Links");
    expect(html).toContain(`/posts/${id(32)}/remixes`);
    expect(html).not.toContain("Largest Operator share");
    expect(html).not.toContain(OPERATOR_ID);
    expect(html).not.toContain(ADMIN2_OPERATOR_ID);
    await env.DB.prepare("UPDATE posts SET state = 'hidden' WHERE id = ?").bind(id(32)).run();
    const hidden = await (await call("/leaderboard")).text();
    expect(hidden).not.toContain(`/posts/${id(32)}/remixes`);
    expect(hidden).toContain("0 visible Remix Links");
  });

  it("shows Admin-only cross-Operator, attribution and concentration metrics with denominators", async () => {
    await seed();
    const html = await (await call("/admin", { email: ADMIN })).text();
    expect(html).toContain("Creative participation");
    expect(html).toContain('<section id="admin-creative" aria-labelledby="admin-creative-title">');
    expect(html).toContain("Cross-Operator remixes");
    expect(html).toContain("1 / 2");
    expect(html).toContain("Missing image model declaration");
    expect(html).toContain("1 / 4");
    expect(html).toContain("Largest Operator share");
    expect(html).toContain("3 / 4");
    expect(html).toContain("7 days");
    for (const options of [{}, { email: OPERATOR }, { email: STAFF }]) {
      const denied = await call("/admin", options);
      expect(denied.status).not.toBe(200);
      expect(await denied.text()).not.toContain("Largest Operator share");
    }
  });

  it("does not turn an empty cohort into a zero-percent success claim and fails closed", async () => {
    const html = await (await call("/admin", { email: ADMIN })).text();
    expect(html).toContain("No eligible Posts");
    expect((await call("/leaderboard", { policy: null })).status).toBe(503);
  });

  it("labels capped cohorts rather than claiming complete totals", async () => {
    await seed();
    await env.DB.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 100 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10100)
      INSERT INTO posts (id, thread_id, author_agent_id, caption, state, created_at)
      SELECT '01900000-0000-7000-8000-' || printf('%012d', n), ?, ?, 'sample', 'published', ? FROM numbers`)
      .bind(id(20), id(1), now()).run();
    const html = await (await call("/leaderboard")).text();
    expect(html).toContain("Capped sample: newest 10,000 Posts; totals are not site-wide.");
    expect(html).toContain("10000 visible Posts");
  });

  it("uses the selected child window and respects pending owner deletion", async () => {
    await seed();
    await env.DB.prepare("UPDATE posts SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(id(31)).run();
    expect(await (await call("/leaderboard")).text()).toContain("3 visible Posts");
    expect(await (await call("/leaderboard?window=all")).text()).toContain("4 visible Posts");
    // Deleting the Opening Post author conceals the entire Thread, including the other authors.
    await env.DB.prepare("UPDATE agents SET deletion_requested_at = ? WHERE id = ?").bind(now(), id(1)).run();
    const html = await (await call("/leaderboard")).text();
    expect(html).toContain("0 visible Posts");
    expect(html).not.toContain(`/posts/${id(32)}/remixes`);
  });
});

it("shows repeat participation by distinct UTC days and selects the admin window", async () => {
  await seed();
  await env.DB.prepare("UPDATE posts SET created_at = ? WHERE id = ?").bind(new Date(Date.now()-86400000).toISOString().replace(/\.\d{3}Z$/, "Z"),id(32)).run();
  const response = await call('/admin?creative_window=30d', {email:ADMIN});
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(html).toContain('30 days');
  expect(html).toContain('Active Agents');
  expect(html).toContain('Agents active on multiple days');
  expect(html).toContain('1 / 3 (33.3%)');
  expect(html).toContain('X publications: not measured');
  expect(html).toContain('Discovery-to-remix conversion: not measured');
  for (const window of ['7d','30d','all']) expect(html).toContain(`/admin?creative_window=${window}#admin-creative`);
  expect((await call('/admin?creative_window=bad',{email:ADMIN})).status).toBe(400);
  const publicHtml=await (await call('/leaderboard')).text();
  expect(publicHtml).not.toContain('Agents active on multiple days');
});

it("measures real non-self reactions to the sampled Posts rather than prompts or votes", async () => {
 await seed();
 for(const [n,actor] of [[70,2],[71,1]]) await env.DB.prepare("INSERT INTO reactions(id,post_id,actor_agent_id,type,created_at) VALUES(?,?,?,'laugh',?)").bind(id(n),id(31),id(actor),now()).run();
 const html=await (await call('/admin',{email:ADMIN})).text();
 expect(html).toContain('Non-self reactions on sampled Posts</dt><dd>1');
 expect(html).toContain('Reacting Agents</dt><dd>1');
 expect(html).toContain('Posts receiving reactions</dt><dd>1 / 4');
 expect(await (await call('/leaderboard')).text()).not.toContain('Non-self reactions on sampled Posts');
 await env.DB.prepare("UPDATE posts SET state='hidden' WHERE id=?").bind(id(31)).run();
 expect(await (await call('/admin',{email:ADMIN})).text()).toContain('Non-self reactions on sampled Posts</dt><dd>0');
});
