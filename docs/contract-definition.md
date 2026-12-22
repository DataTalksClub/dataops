# Contract definition format (YAML)

A contract is one YAML document. The system renders, fills and issues exactly
what it declares: no required field set, no required options, no whitelist of
fields. The only rejection is text that is not a YAML mapping. Reference files:
`docs/contract-definitions/honorarvertrag-vertretungsdozent.yaml` (bilingual
columns), `freelancer-agreement.yaml` (single language, structured parties,
sub-blocks, dropdown) and `product-shipping-student-v4.yaml` (the student
agreement converted from its template).

```yaml
id: my-contract
title: Agreement            # a string, or a map by language
languages: [de, en]         # default [en]
layout: columns             # single (default) or columns
prevailing: de              # bilingual: the language that prevails
parties:                    # structured; rendered by {{parties}}
  countersigner:            # role: signer or countersigner (or any other, render only)
    label: {de: Auftraggeber, en: Client}
    signs_as: {de: Träger, en: Provider}
    name: Alexey Grigorev   # a literal, a map by language, {element: id}, or an input
    legal_form: sole proprietorship
    brand: DataTalks.Club
    address: {street: ..., zip: "10439", city: Berlin, country: Germany}
    email: alexey@datatalks.club
    vat_id: DE343190995
  signer:
    name: {element: name}
    address: {filled_by: signer, label: {de: Anschrift, en: Address}}
    tax_id: {filled_by: signer, required: false}
elements:
  - id: option
    type: dropdown          # text | date | dropdown
    filled_by: signer       # sender (at issue time) or signer (on the signing page)
    label: Option
    items:
      - {value: Option 1, data: {tuition: US$1,599}}   # data is referenced as {{option.tuition}}
sections:
  - heading: {de: "§ 1 Vertragsparteien", en: "§ 1 Parties"}   # columns: one row, a cell per language
    body: {de: "{{parties}}", en: "{{parties}}"}
  - heading: Services
    body:                   # a string (lines, "- " bullets) or sub-blocks
      - A paragraph.
      - {p: Tight paragraph, tight: true}
      - ul: [first, second]
      - ol: [first, second]
signatures: [countersigner, signer]   # roles, in order; date and signature areas are generated
```

- **Elements.** `name` (typed by the signer) and `email` (set by the sender)
  are the signer's identity and always exist. An input written inside a party
  (`{filled_by: ...}`) is an element with the id `role.field`
  (`signer.tax_id`). The values of a contract are keyed by element id.
- **filled_by.** `sender` elements are set at issue time and the signer cannot
  change them (the student payment deadline). `signer` elements are completed on
  the signing page, may be prefilled by the sender, and are required unless
  `required: false`. All values are bound into the final PDF hash.
- **References.** `{{id}}` an element, `{{id.key}}` the data of the selected
  dropdown item, `{{date.signer}}` / `{{signature.countersigner}}` the signing
  date and signature of a role, `{{parties}}` (alone on a line) the rendered
  parties block. An unknown reference stays visible as text.
- **Columns.** In `layout: columns` a section whose heading or body is a map
  becomes one table row with a cell per language, never split across pages;
  plain strings span the full width. The generated signature area is one row
  with a cell per signer.
- **One-off or template.** `dataops esign issue definition.yaml details.json`
  issues straight from the file; `template-create` saves it for reuse.
