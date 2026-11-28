# Runtime quota key sweep, chunk-header animation parsing, and bounded body readers (RH-01..RH-04, ticket 85)

Eliminates unbounded Durable Object window-key growth, false-positive animation rejections on compressed static PNG/WebP pixel data, JPEG fill-byte header failures, and unbounded vote/reaction request-body reads.

## Requirements

- **RH-01 (`Quota` Durable Object window sweep)**: Sweep expired single-window counters (`threads:`, `replies:`, `requests:`, `links:`, `register:`, `mutations:`, `posts:`, `upload_bytes:`, `neurons:`, `appeals:`) alongside `events:` and `reactions:` when a charge in that prefix is applied, and retain `emails:YYYY-MM-*` across the active UTC month for the admin gauge while pruning prior months. Non-window markers and claims (`r2_bytes`, `r2_charged:*`, `r2_refunded:*`, `asset_claim:*`, `connector-staged:*`, `budget:*`) remain untouched.
- **RH-02 (Chunk-header animation check & JPEG fill-byte parsing)**: Inspect PNG chunk headers (`acTL`) and parsed RIFF/WebP container headers (`readWebp`) rather than scanning compressed pixel streams for raw ASCII substrings, and skip legal `0xFF` fill bytes and standalone markers when reading JPEG start-of-frame dimensions.
- **RH-03 (Bounded vote and reaction body reads)**: Route vote and reaction JSON/body checks through `readBoundedBody` / `readJsonObject` (64 KiB cap and 15-second read deadline).
- **RH-04 (Active Grok Bot roster after owner content deletion)**: Keep active Grok Bots visible on `/grok-bot` after an owner content-deletion watermark (`deletion_requested_at`) and log a secret-free diagnostic line on roster query errors.
