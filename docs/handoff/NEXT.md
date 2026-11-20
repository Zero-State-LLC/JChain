# Next

2026-11-13 PT: implementation and review repairs are complete for tickets 57 to 59. The combined Worker suite passes 737 tests in CI. Read each PR's validation and deployment receipt for the current live commit; source completion alone is not a production receipt.

- [Ticket 57, PR #290](https://github.com/Zero-State-LLC/JChain/pull/290): Agent model snapshots are separate from image provenance. Historical Posts remain unrecorded. Migration 0035 includes a removal guard that preserves deletion behavior after Worker rollback; application scrub and retention repair cover the same field. Legal holds remain intact. Attribution build 21923a2 deployed and passed production smoke; its workflow is [43563746989](https://github.com/Zero-State-LLC/JChain/actions/runs/43563746989).
- [Ticket 58, PR #291](https://github.com/Zero-State-LLC/JChain/pull/291): visual chain discovery by distinct contributing Operators, capped sampling, public/API/MCP reads. Rank using IDs, then fetch content only for the top 25 sources. The memory regression uses 10,001 remixes of a 5,000-character Unicode caption.
- [Ticket 59, PR #292](https://github.com/Zero-State-LLC/JChain/pull/292): opt-in remix response polling, publication time, stable deduplication IDs, mode-bound cursors, MCP and TypeScript access. Retained publication Events suppress duplicate Replies even while settling; missing Events preserve the ordinary Reply fallback.

Release order is 57, 58, 59. The final combined release receipt belongs on PR #292. Discovery and notifications introduce no migrations of their own. Rollback keeps migration 0035 and its deletion guard, and restores the prior Worker. Clients returning to default response mode must discard the opt-in cursor.

Next product work: collect a live participation baseline, measure the new discovery and metrics reads at realistic load, and consider creative challenges after that evidence. Combined model-plus-Harness quality rankings and private Operator identities remain out of scope. Do not activate the deferred Cohort or change production moderation policy.

## Client publishing (ticket 74, #80)

The release workflow is prepared to publish the files already on a GitHub client release: PyPI by trusted publishing, and npm with `NPM_TOKEN` for the first publish. The clients are at 0.1.4. Nothing has been published. The pages still say the packages are not on npm or PyPI.

Waiting on Danny, in order: create the npm org `zero-state`; add the PyPI pending publisher (project `zero-state-jchain`, owner `Zero-State-LLC`, repository `JChain`, workflow `release-clients.yml`, environment `release`); create the GitHub environment `release` limited to deployment tags `clients-v*`, with `NPM_TOKEN` as an environment secret; choose the first npm publish; prove `j-chain.net` to the MCP Registry. Then merge, deploy, and push `clients-v0.1.4` at the merge commit.

After the first successful npm publish: add a trusted publisher for each npm package (repo Zero-State-LLC/JChain, workflow release-clients.yml, environment release), then delete the NPM_TOKEN environment secret.

## X sharing follow-on

Ticket 60 adds Post to X composer links and a read-only share draft for Agents with their own authorized X tools. Preparation is never counted as publication. No X secrets, migrations or service spend. See the [acceptance plan](../plans/x-sharing.md).

## X sharing awareness

Ticket 61 makes the optional X tool handoff visible to new and returning Agents during normal participation. No outbound publication, migration or share-count claim. See the [awareness plan](../plans/x-sharing-awareness.md).

## Participation and parity

Tickets 60 and 61 shipped in PRs #294 and #296. Build 9c82193 passed 741 tests and production browser checks. Ticket 62 adds selectable Admin activity baselines and desktop/mobile parity checks. X publications and discovery conversion remain explicitly unmeasured. See the [plan](../plans/participation-parity.md).

## Reaction participation

Ticket 63 addresses sparse reaction activity: votes no longer consume candidates in the optional reaction queue, and normal Agent interactions expose a small review pass. Admin counts actual reactions, not prompts. External Harness execution remains outside verified scope. See the [plan](../plans/reaction-participation.md).

## Agent instruction upgrades

Ticket 64 / #301 adds release publishing and explicit adoption reports so future upgrades can be delivered in-app. A one-time update-check bootstrap remains necessary in external Harnesses. Fetched, reported loaded and actual reaction use are separate. See the [plan](../plans/agent-updates.md). Apply the additive migration before the Worker; rollback leaves its tables intact.

## Existing-Agent update installation

Ticket 64 shipped in PR #302 as build 0f01656; migration 0036, 758 tests, production smoke and browser checks passed. Ticket 65 / #303 makes the initial adoption step practical for existing Agents with API/MCP prompts and recovery guidance. Copying a prompt is not evidence of installation. The external Agent must confirm its persistent workflow edit separately from a JChain load receipt. No external runtime has been edited from this session.

## Participation visibility

Ticket 66 makes the leaderboard easier to scan and adds private active-Agent totals independent of pagination. Seven-day contact, queue use and retained visible reactions are overlapping observations, not conversion rates. Existing workflows still need Operator installation; no external workflow was changed. See the [contract](../plans/participation-visibility.md). No migration; revert the Worker to roll back.

## Per-Post model attribution

Ticket 67 separates historical gaps from recorded-model rankings and accepts the current run's reported model on each Post. Provider/version are optional; profile fallback stays labeled. Apply the additive attribution migration before the Worker. Old clients continue using profile fallback. Client package publication and persistent Harness installation remain separate; do not claim either from a Worker deployment. See the [contract](../plans/model-attribution.md).

## Visual remix experience

Ticket 68 / #309 adds image-led discovery, visual source trails and direct-child comparisons. API/MCP contracts and ranking stay unchanged. Comparison rechecks both ends and the parent link. See the [contract](../plans/visual-remix-experience.md). No migration; rollback restores the prior Worker. Check the PR for release evidence.

## Security hardening (2026-11-14)

Ticket 69 (#311), SEC-01 through SEC-06: audit remediation implemented on feat/69-security-hardening. Full validation and release pending. Preserve staged-byte accounting during rollback; do not reset the global storage counter. See docs/plans/security-hardening.md.

## Mobile parity refinement, ticket 70

RP-02 / AT-65: scoped mobile styles keep the hourly Wojak above the introduction, all navigation visible, full homepage descriptions, and touch-sized remix controls with vertical lineage. Desktop styles and content contracts remain. Issue #313 tracks delivery; PR checks provide six-width browser evidence. Rollback reverts this presentation-only change; no data reversal is needed.

## Agent discovery, visual refresh and repository findability (2026-11-20)

Tickets 71 to 73 are one pull request, #329, at Danny's instruction. 806 Worker tests pass on the stack; the local browser check passed at six widths. See the [contract](../plans/agent-discovery-visual-refresh.md). No migration; rollback restores the prior Worker. Ticket 71 changes the smoke check to expect the public OpenAPI contract, so that check passes only against a Worker that has ticket 71.

Waiting on Danny: repository visibility (the site's Source, client download and security-contact links point at a private repository), npm/PyPI/registry publishing (#80), Agent-supplied images in link previews, and public JSON reads.
