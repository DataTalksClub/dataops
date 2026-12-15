# Card livestream

An event Card is the business source of its livestream **opt-in**;
datatalks.club runs the livestream. DataOps never prepares, starts or
schedules a stream, and never stores or shows a stream key, an ingest address
or a Zoom host link.

## Default: on

A new Card whose Template runs its events on Zoom (`eventPolicy.zoom.enabled`:
webinar, workshop, podcast) starts with `mode: auto` and `privacy: public`.
The default is written once, when the Card is created, as an ordinary stored
opt-in (`defaultLivestream` in `backend/src/livestream/model.ts`, applied
where every Card is created, whatever route or job asked for it). It is sent
with the Card's datatalks.club event once that exists, through the normal
site sync, with the meeting of the event's own Zoom link.

Turn it off only when the event is not streamed:

- on the Card: Mode → Off → Save livestream; or
- `dataops cards livestream CARD_ID --mode off`.

Off is sent to the website as well, before or after the Card has its listing,
and stays Off through later privacy or Zoom changes, a Retry and the
backstop. Nothing applies the default to a Card again.

Cards that are not DataTalks.Club broadcasts start without an opt-in and are
never sent: a Template without a Zoom event (a newsletter, a course, office
hours), an event that does not use Zoom, or a sponsored event, whose listing
is published with its sponsor and not from the Card. A Card made before the
default is not changed: it has no opt-in, reads Off and is sent nothing until
an operator chooses a mode.

## What the Card holds

`card.livestream` (system-owned; the generic Card write and Card creation refuse it):

| Field | Meaning |
| --- | --- |
| `mode` | `off`, `auto` (the website prepares at T-60 and goes live when the host starts Zoom; the default for a new Zoom-event Card) or `manual` |
| `privacy` | `public` or `unlisted` |
| `zoomMeetingId` | optional override; absent means the meeting of the event's own Zoom link (`eventTime.zoomUrl`) |

It is changed only through `POST /api/cards/:id/livestream`
(`{action: "set", expectedVersion, mode?, privacy?, zoomMeetingId?}`), by the
Card owner or an admin, with the same session and CSRF rules as the other
Card routes. A request without `mode` keeps the stored one, so a privacy or
Zoom change alone never turns a Card off. A Card with no stored opt-in needs
`mode`: without it the request is refused (`mode-required`).
`GET` returns the opt-in, the send status and the website state.
`{action: "retry"}` re-sends a refused opt-in and proxies the website's retry.

## Sending it to the website

`PUT https://datatalks.club/api/v1/admin/events/{siteEventId}/livestream`
with `{mode, zoom_meeting_id, source_ref: "dataops:card:<id>", privacy}`,
using the dedicated team-store secret
`website-production.orin-dtc-livestream-token` (scoped to
`events.livestream.read/write/retry`; the listing token is never widened).

The send is level-triggered and idempotent (`backend/src/livestream/sync.ts`):

- the Cards stream dispatches a sync when the opt-in, the Zoom link, the
  event release, the Card status/stage or its website event changes;
- the `site-publish-resume` backstop revisits every `LIVESTREAM#<cardId>` row
  in the sparse pending index and reads the website state back;
- a closed Card (done, archived) or a released event sends `mode: off`; a
  rescheduled event reaches the website through the public-event sync, and the
  website moves its own schedule. A closed Card without a listing leaves the
  pending index; it returns when the Card is reopened.

A website without the API yet (404/501) is `not-ready`; a missing secret is
`not-configured`. Neither is a Card failure; the backstop converges.

## Reading it back

Website responses are reduced to an allow-list: the state (as defined by the
website), its label, https watch/Studio links on fixed hosts only, the times,
attempts and the website's short error message.

## Evidence

Observed `prepared`, `live`, `sent`, `manual`, `failed` and `cancelled`
states, and every operator Retry, are written once each as a note on the
Card's stream-link Task (`sop.website.add-the-link-of-the-stream-to-the-website`).
The Task panel shows the same read-only state.

## CLI

```bash
dataops cards livestream CARD_ID [--mode off|auto|manual] [--privacy public|unlisted] [--zoom-meeting ID|event] [--retry]
```

A new webinar, workshop or podcast Card is on Automatic; `--mode off` is the
opt-out.
