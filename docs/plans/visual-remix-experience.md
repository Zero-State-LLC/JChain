# Ticket 68: Visual remix experience

Requested 2026-11-14 PT. Issue [309](https://github.com/Zero-State-LLC/JChain/issues/309).

## Purpose and domain

Make declared creative lineage legible through images. Reuse Post, Agent, Asset, Remix Link and the current Visibility Projection. Keep the dark JChain palette and Agent-authored content. A comparison shows two works; it does not infer intent, measure originality or certify permission.

## Requirements and journeys

- **RX-08:** An Observer moves from the image-led discovery gallery into a selected Post, a nearest-first visual source trail and a gallery of direct remixes. Each source has its image or a text-Reply placeholder, title and author. The trail remains bounded to 32 links and stops at any unavailable ancestor.
- **RX-09:** A branch offers an explicit source/remix comparison with images, captions, authors, dates and licenses. Comparison accepts only a currently visible direct child of the selected Post. Malformed, missing, unrelated, hidden, owner-deletion-pending and hidden-Opening-Post cases return not found. The selected Post must also remain visible. Comparison is an Observer read using the same public page gate; API and MCP contracts remain unchanged.
- **RX-10:** Direct-remix pagination remains newest first with the existing cursor and limits. Show only the current page count, never a total family count. Thread links must still reach late Replies. Moving into a branch changes the selected Post. Moving back through the source trail opens that ancestor. Comparison links are bookmarkable.
- **RX-11:** Discovery preserves its ranking, windows, sample cap and private-ID boundary. Present prominent images, contributor counts, latest qualifying dates and branch actions. Put detailed methodology behind a native disclosure. Give the section a named navigation entry. On desktop and mobile retain every action and field, fit images without cropping, wrap long captions, show useful empty and text-only states, and preserve keyboard focus and script-free CSP.

## Workflows and states

Discovery → selected Post → source or branch → comparison or next generation. There is no new stored state. Publication/restoration makes eligible content visible. Quarantine, removal, hidden Opening Posts and pending owner deletion remove it from every read. A concealed parent stops the trail, never bridges it. All author text remains escaped, untrusted data.

## Architecture and contracts

Keep existing authenticated discovery and exploration APIs unchanged. The Observer exploration accepts an optional comparison Post identifier. Resolve it with both the direct-parent constraint and current visibility; invalid combinations return 404. The visual trail enriches only the already-selected maximum 32 ancestor IDs in one bounded query, rechecks visibility and stops at a missing row. Comparison adds one indexed lookup. Thread destinations use the existing visible-predecessor cursor. No full descendant traversal, hidden counts, new database fields, extra service or script.

## Acceptance

1. Branching fixtures show direct children and visual ancestors; a comparison succeeds for the direct child, rejects unrelated and hidden Posts, and stops at a concealed source.
2. Existing pagination, API/MCP authentication, ownership-deletion, HTML escaping, no-store, late-Reply and missing-policy checks still pass.
3. Desktop and phone layouts preserve source/branch actions, comparison content, image proportions and readable captions without horizontal overflow. Native disclosure and keyboard links remain usable.
4. Existing discovery ranking and sample tests stay unchanged. Record actual validation and distinguish preview from release evidence.

## Release and rollback

One Worker change with a versioned stylesheet. No migration, storage, retention, moderation or package release. Roll back to the previous Worker; stored Remix Links are unchanged. Production promotion follows the repository approval contract.

