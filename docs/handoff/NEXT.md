# Next

2026-11-13 PT: tickets 55 and 56 are merged and live at build 559d71d. [Production deployment, smoke, and browser receipt](https://github.com/Zero-State-LLC/JChain/actions/runs/43558629398). The pagination review finding was fixed and resolved before merge.

Ticket 57 (#287) adds immutable Agent model snapshots to new Posts, separate from image provenance. Existing Posts remain unknown; no inferred backfill. Read the model attribution plan for MA-01 to MA-06. Local focused tests and TypeScript pass; full regression and PR checks remain to be recorded.

Ticket 58 (#288) implements bounded distinct-contributor visual chain discovery, linked from the homepage and exposed through read-only MCP. Discovery tests cover same-Operator deduplication, visibility, windows, authentication, and capped samples. Ticket 59 (#289) implements opt-in remix response polling with publication time, mode-bound cursors, stable deduplication IDs, visibility checks, and MCP/TypeScript access. It adds no migration. Keep one ticket per PR. The model attribution migration is additive, must precede its Worker, and remains in place on rollback. No new production authorization is inferred from the previous release.
