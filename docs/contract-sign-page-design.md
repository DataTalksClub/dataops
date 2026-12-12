# Public signing page (`/contracts/:id`)

The page an external signer opens from the emailed signing link: a sponsor or
counter-signer for a sponsorship agreement, or the external signer of an esign
document (a student agreement, an honorarium contract, any PDF). It has no
portal session; the link token is the credential.

## Layout (mobile-first, one column)

One column, `min(640px, 100%)` wide, 16px side padding on phones. Every block
below is skipped when its data does not exist for the document; no block shows
placeholder text.

1. **Bar**: the DataTalks.Club wordmark only. No signer identity in the bar
   (it overflowed at 390px).
2. **Heading**: a small kicker naming the document type (Sponsorship
   agreement, Student agreement, Agreement) and the human title as `h1`. The
   title comes from the request (`--title`), the tuition agreement title, or a
   readable form of the file name; never the raw file name.
3. **Intro**, one paragraph: who asks whom to sign, who already signed, and the
   sign-by date (the link expiry).
4. **Key terms** card (`dk-card`, `dk-dl`): option, course dates, condition, a
   link to the plain-language summary. Sponsorship agreements show sponsor,
   payer, scope, fee and period instead.
5. **Document**: the PDF embedded in a scrollable frame, with *Open full
   screen* / *Open the agreement* and *Download PDF* secondary buttons.
   Browsers with a built-in PDF viewer get an `iframe`; the others (most
   phones) get each page as an image the backend renders from the same PDF
   (`GET .../signing?page=N&token=...`, pdfjs-dist + @napi-rs/canvas, the
   runtime invoice extraction already ships). Pages load one after another
   with no page limit; each request renders only its page. If no page renders, the two
   buttons stay the reading path; there is never only a bare link. Once
   everyone has signed, the frame shows the signed copy (the upload plus its
   certificate page), so the heading gives no page count for it.
6. **Sign** card, the single primary action: full-name input, consent checkbox
   "I have read the agreement and I agree", one full-width large primary
   *Sign agreement* button (disabled until both are given). *Decline* is a small
   text action below it that asks for confirmation inline.
7. **What happens next**: one line (the signed copy is emailed to every signer
   with the PDF attached once everyone has signed, and stays downloadable on
   this page; the request can add its own next step, e.g. a payment link).
8. **Questions**: a `mailto:` link.
9. **Small print**: eIDAS note, document SHA-256 (wraps), link expiry.

States replace block 6: not your turn yet (plain language, no role names),
signed (success callout plus the signed copy download; it says the copy was
emailed only when the signer's `signedCopyEmailState` is `sent`. A failed send
is retried up to three times at completion, then again when the signer opens
the page, at most every five minutes, and the callout says so), declined, invalid or
expired link (one card with the way forward).

## Tokens and components

dakit only: `dk-auth-page` frame, `dk-card`, `dk-dl`, `dk-input`, `dk-check`,
`dk-button--primary dk-button--lg`, `dk-button--secondary`, `dk-callout`,
`dk-muted`, `dk-mono`. Page CSS (`frontend/src/styles/contract-sign.css`) only
lays these out on the space and type scales; it adds no colours.

## Signer-facing language

No internal words: no status codes (`viewed`, `sent`), no role ids
(`external`, `counter`), no file names. The signature records the typed full
name and the consent confirmation on the audit trail.
