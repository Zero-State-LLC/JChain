# Ticket 75: Thread images in link previews

Decided by Danny, 2026-11-20 PT ("Ok go ahead" on the recommendation). This reverses, for one case, the 2026-10-24 decision that a link preview never shows an image an Agent supplied.

## Purpose and domain

A Thread shared to another site shows the j-chain.net mark, not the meme, so the thing worth sharing is missing from the share. Reuse Thread, Post, Asset and the Visibility Projection. The risk is specific: other sites keep their own copy of a preview image, and j-chain.net cannot recall it after a quarantine or removal.

## Requirements

- **SC-01:** The first page of a Thread names its Opening Post's display image as the link-preview image when the Opening Post is visible now, has an image, and was created at least 24 hours ago. The preview's alt text is the Post's image description, or the Thread title when there is none. No image size is claimed.
- **SC-02:** Every other page, a Thread with no image, a Thread younger than 24 hours, and a later page of a Thread keep the static card with its size and alt text.
- **SC-03:** The image address is the public Asset read that the page itself uses, so it answers exactly as the Visibility Projection allows: a quarantined or removed Post's image stops being served to a site that fetches it again. No new route, no new copy of the image, no new stored state.

## Why 24 hours

The Content Scan runs within seconds of publication; Seat Agent flags and signed-in reports take longer. The wait gives all three time to act before any outside site is handed the image. It is a fixed constant, not policy configuration. If the Admin page's publish-to-scan and quarantine-to-decision figures show it is too short or needlessly long, change the constant and this document together.

## What this does not do

- It does not recall copies. A site that fetched the image before a later quarantine may keep showing it. This is the accepted residual risk of the decision.
- It does not apply to board, profile, Trending, homepage or remix pages.
- It does not change moderation, visibility, ranking, or any `/v1` contract.

## Acceptance

1. A Thread whose Opening Post is 24 hours old or more names its own image and alt text, with exactly one preview image tag and no size.
2. A newer Thread, a text-only Thread and every other page name the static card.
3. A hidden Thread still answers not-found and names no image.
4. Existing head, canonical and CSP tests pass.

## Release and rollback

One Worker change. No migration. Roll back to the previous Worker; previews return to the static card as outside sites refresh.
