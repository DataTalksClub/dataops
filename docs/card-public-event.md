# Publishing a Card to datatalks.club

DataOps is the editing surface of a DataTalks.Club live event. One explicit
**Publish** on the Card creates its public listing on datatalks.club. **Link
existing event** connects a page already on the site. Later saves and confirmed
reschedules update the same listing automatically.

## Mobile layout plan (360x800), recorded before the UI code

1. One `Public event` section in the Card editor, directly above `Links`, which holds the `Event page` link. A heading and one state word share a line; no pills, no new panel chrome.
2. Single column on mobile, same `dk-input` fields and labels as `Event time`: `Public description`, then one `Website speaker` short per People entry linked to the Card.
3. The internal Card description is never shown here and never sent; a quiet hint says so.
4. One primary button (`Publish to datatalks.club`, `Link existing event`, or `Save public fields`), with the sync status and live link alongside it.
5. `Retry` appears only on an error or a blocked sync, beside the message that says what to fix. 44px targets, no horizontal scroll, buttons stack below 640px.

## What is published

Only the Card title, the dedicated **Public description**, the website speaker
short keys, the event format and the confirmed event time. The internal
description, guest contacts, Zoom links, notes and draft fields stay private.

Supported Cards: own workshop, webinar and podcast Cards that are not
sponsored. A Card registered on Luma is never republished or overwritten.

## Flow

Nothing the operator does waits for the website. Save, Publish and Retry commit
to DataOps and return; the Cards table stream then starts the sync, and the
section shows its progress.

- **New event.** `Publish` needs a Public description, one to three website
  speakers (each must exist on datatalks.club and have a published portrait)
  and a confirmed event time. DataOps saves the speakers' site portraits as
  Card images, renders the standard cover with the native banner renderer (the
  finished render wakes the sync), stores the 1000x1000 picture once, stages it
  in ordered chunks (progress is saved per chunk; a batch that runs out of time
  hands over to the next one), then makes one final create call carrying the
  Card UUID as `dataops_card_id`. The listing's UUID and canonical URL are
  recorded on the Card and its `Event page` link is set. There is no manual
  image step. New website listings are enabled only in the live DataOps stack.
- **Already linked event.** A Card whose `Event page` link is a
  `datatalks.club/events/<id>/<slug>` page is *adopted*. First a read-only
  check verifies that the website event is still upcoming and compares its canonical URL and public
  id, title, format, start and end as instants plus the time zone, the website
  speakers chosen on the Card (otherwise the website keeps its own), and the
  Public description byte for byte. A Card without a Public description takes
  the website text exactly, whitespace included. On a match DataOps records the
  website UUID and writes nothing to the website; on a difference the sync stops
  with the differing fields and changes nothing. Artwork and slug are never
  touched.
- **Later saves and reschedules.** Only public fields that changed since the
  last sync are considered. DataOps reads the listing first and sends only what
  it does not already show, so a lost response never repeats a schedule change
  (and its calendar update), and a text the website normalizes causes no retry.
- **Status and retry.** The section shows `Ready to publish`, `Ready to link`,
  `Waiting to sync`, `Syncing` (with cover upload progress), `Synced`, or what
  needs attention. `Retry` repeats the same sync; it never creates a second
  listing. A possibly applied create is replayed with the same Card UUID before
  anything is staged again.

## CLI

```sh
dataops cards public CARD_ID                      # status
dataops cards public CARD_ID --check              # read-only comparison with the website event
dataops cards public CARD_ID --description-file public.md --speakers ada=PERSON_ID
dataops cards public CARD_ID --publish --wait     # the explicit first Publish
dataops cards public CARD_ID --retry
```

## Safety

The website credential is the scoped Orin token in the encrypted DataOps team
store (`website-production.orin-dtc-token`), read server-side only, once per
worker batch. Requests go only to `https://datatalks.club`, redirects are
refused so the credential is never forwarded, and failures show a code and a
fixed message, never a response body or token. Status lives in a durable
`SITEPUB#<cardId>` row (artifacts table, sparse pending index). An exclusive
lease serializes workers; a trigger that finds it held asks the holder to run
again, so a save made during a sync is not lost. The five-minute backstop
resumes pending rows first, then the least recently checked, so no listing is
starved.
