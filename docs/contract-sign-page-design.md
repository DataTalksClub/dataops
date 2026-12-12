# Public signing page (`/contracts/:id`)

The page an external signer opens from the emailed signing link: a sponsor or
counter-signer for a sponsorship agreement, or the external signer of an esign
document (a student agreement, an honorarium contract, any PDF). It has no
portal session; the link token is the credential.

## Layout (mobile-first, one column)

One column, `min(640px, 100%)` wide, 16px side padding on phones (verified at
390px and 360px with zero horizontal overflow or clipped edges). Every block
below is skipped when its data does not exist for the document; no block shows
placeholder text.

1. **Bar**: the DataTalks.Club wordmark only. No signer identity in the bar.
2. **Heading**: a small kicker naming the document type (Sponsorship
   agreement, Student agreement, Agreement) and the human title as `h1`. The
   title comes from the request (`--title`), the tuition agreement title, or a
   readable form of the file name; never the raw file name.
3. **Intro**, one paragraph: who asks whom to sign, who already signed, and the
   sign-by date (the link expiry).
4. **Key terms** card (`dk-card`, `dk-dl`): option, course dates, condition, a
   link to the plain-language summary. Sponsorship agreements show sponsor,
   payer, scope, fee and period instead.
5. **Agreement text** card (`dk-card`): the full agreement text rendered as
   semantic HTML (`h3`/`h4` headings, `p` paragraphs, `ul`/`ol` lists,
   `blockquote` notes, `dk-dl` pairs and mobile-stacked tables) directly in the
   page flow, extracted server-side from the exact PDF bytes that get signed
   (`GET .../signing?token=...` returns `agreementBlocks`). No embedded PDF
   `iframe` and no server-rendered PDF page images: the signer reads readable
   web typography at native mobile text size and downloads the unsigned PDF via
   a secondary *Download PDF* button in the card header. If a scanned PDF has
   no selectable text, the card states so honestly and points to *Download PDF*.
6. **Sign** card, the single primary action: full-name input, consent checkbox
   "I have read the agreement and I agree", one full-width large primary
   *Sign agreement* button (disabled until both are given). *Decline* is a small
   text action below it that asks for confirmation inline.
7. **What happens next**: one line (the signed copy is emailed to every signer
   with the PDF attached once everyone has signed, and stays downloadable on
   this page; the request can add its own next step, e.g. a payment link).
8. **Questions**: a `mailto:` link.
9. **Small print**: eIDAS note, document SHA-256 (wraps), link expiry.

When the agreement is no longer waiting for this signer's signature (already
signed, declined, or waiting for an earlier party), the status callout appears
above the key terms and agreement text so the confirmation and *Download the
signed copy* primary button are immediately visible above the fold on a phone,
while the full agreement text remains readable right below. The signed callout
says the copy was emailed only when the signer's `signedCopyEmailState` is
`sent`; failed sends retry up to three times at completion and again when the
signer opens the page (at most every five minutes). Invalid or expired links
render one clear error message with the contact email.

## Tokens and components

dakit only: `dk-auth-page` frame, `dk-card`, `dk-dl`, `dk-input`, `dk-check`,
`dk-button--primary dk-button--lg`, `dk-button--secondary`, `dk-callout`,
`dk-muted`, `dk-mono`. Page CSS (`frontend/src/styles/contract-sign.css`) only
lays these out on the space and type scales; it adds no colours.

## Signer-facing language

No internal words: no status codes (`viewed`, `sent`), no role ids
(`external`, `counter`), no file names. Appended certificate/audit pages on
signed PDFs stay in the downloadable signed PDF rather than dumping raw IP and
User-Agent log lines into the reading prose. The signature records the typed
full name and the consent confirmation on the audit trail.
