# Public signing page (`/contracts/:id`)

The standalone document signing page an external signer opens from an emailed
link: a student signing a course agreement, a speaker signing an honorarium
contract, a sponsor or counter-signer signing a sponsorship agreement, or a
document issued earlier (the uploaded-PDF creation flow was removed on
2026-12-20; already-issued documents keep this page). It has no portal
session; the link token is the credential.

## Design principles

- **Light, calm, document-like**: always rendered in light mode
  (`data-theme="light"` on `<html>`, white `--dk-bg-page` canvas, dark text,
  one blue accent `--dk-accent-default`). Never switches to a dark app theme,
  even on phones with `prefers-color-scheme: dark`.
- **Mobile-first single column**: centered container up to `720px` content
  width on desktop (`min(768px, 100%)` with `24px` side padding), `24px` side
  padding at `390px` and `20px` side padding at `360px`. Nothing touches screen
  edges.
- **One primary action, minimal clutter**: every block whose data does not
  exist for the document is omitted, never filled with placeholder text.

## Layout hierarchy (top to bottom)

1. **Brand line**: small `DataTalks.Club` wordmark aligned to the top of the
   document column.
2. **Document title (`h1`)**: large human-readable title (`24px` mobile to
   `32px` desktop), never a raw file name.
3. **Plain intro**: one concise paragraph stating who sent the agreement
   (`DataTalks.Club` and any party who already signed), what signing means, and
   the sign-by date when open.
4. **Key terms card** (`dk-card dk-card--muted`, `dk-dl`), rendered only when
   key terms or a plain-language summary URL exist. Stacks cleanly on phone
   widths so values never squeeze.
5. **Agreement body**: separated by a clean top divider with a quiet `Agreement`
   label and compact secondary *Download PDF* button, followed directly by the
   extracted semantic HTML text (`16px` mobile / `17px` desktop, `1.65`
   line-height, generous `16px` paragraph spacing, `22px` `h3` and `19px` `h4`
   headings with clear top spacing, bold clause numbers `1.1.`, indented
   `ul`/`ol` lists, `blockquote` notes, `dl` definition blocks, horizontally
   scrollable desktop tables that stack into labelled cards on phones, and
   `overflow-wrap: break-word` for long URLs).
6. **Signing block** (`dk-card dk-card--muted`), visually separated at the end:
   - *Your full name* input (`48px` height, `16px` font so mobile browsers do
     not auto-zoom).
   - Consent checkbox (*I have read the agreement and I agree to its terms*,
     `44px+` tap target).
   - One large full-width primary *Sign agreement* button (disabled until both
     fields are completed).
   - Quiet *Decline this agreement* text link below, with inline confirmation.
   - *What happens next* in one line plus the `mailto:alexey@datatalks.club`
     contact link.
7. **Legal small print**: muted footer at the very bottom with the eIDAS Simple
   Electronic Signature disclosure, wrapping SHA-256 checksum, and personal
   link validity timestamp.

## Non-open states (already signed, declined, waiting, expired)

When the agreement is already signed, declined, or waiting on another party, a
calm status banner renders right below the intro so confirmation and the
prominent *Download signed PDF* primary button are immediately visible above
the fold on a phone while the full agreement text stays readable below. The
signed banner states that the signed copy was emailed only when
`signedCopyEmailState === 'sent'`. Expired or invalid links render the same
clean light document layout with plain wording and the contact email.

## Tokens and components

Strictly dakit semantic tokens and components (`dk-card`, `dk-card--muted`,
`dk-dl`, `dk-label`, `dk-input`, `dk-check`, `dk-button--primary dk-button--lg`,
`dk-button--secondary`, `dk-callout`, `dk-muted`, `dk-mono`). Verified by
`check-borders`, `check-colors`, `check-scale`, and `check-slop`.
