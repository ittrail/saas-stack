# The operator's legal documents

This directory is mounted into the admin portal at `/etc/saas-stack/legal`
(`LEGAL_DIR`). Put the stack's imprint, privacy notice and platform terms here,
in Markdown, one file per document and language:

```
terms.en.md      terms.de.md
privacy.en.md    privacy.de.md
imprint.en.md    imprint.de.md
```

The portal serves them at `https://auth.<domain>/legal/terms`, `/legal/privacy`
and `/legal/imprint`, in the reader's language (`?lang=` or Accept-Language),
and re-reads a changed file within ten seconds — no restart.

**A document that is not here is rendered from the template shipped in
`admin-portal/legal/`**, filled in from the `BRAND_*` variables and the list of
applications on the stack. Outside production that page carries a visible
"Template — review before relying on it" note. The templates are a complete,
generic set for an identity and billing platform; review them with counsel
and either mount your own wording here or keep them after review.

When only an English file exists for a document, every language gets it —
the operator's real terms in the wrong language are still the operator's
terms, and a generic template in the right language is not.

Markdown only: headings, paragraphs, lists, emphasis, code spans, links and
rules. Raw HTML is escaped, not rendered. The same `{{placeholders}}` the
shipped templates use (`{{legalName}}`, `{{address}}`, `{{email}}`,
`{{apps}}`, ...) work here too — see `docs/legal.md`.

## The checkout's legal wording

The same directory is mounted into **paygate** too, for the two lines with
legal weight on every Stripe checkout page. One plain-text file per kind and
language (`en`, `de`, `fr`, `es`):

```
checkout-waiver-subscription.<lang>.txt   above the Pay button, for a subscription
checkout-waiver-payment.<lang>.txt        above the Pay button, for a one-time purchase
                                          (a tier bought once, a credit pack)
checkout-terms.<lang>.txt                 beside the terms checkbox; {url} is replaced
                                          by the terms link, e.g.
                                          I accept the [terms]({url}).
```

Precedence as for the pages above: your file in the reader's language, else
your English file, else the stack's built-in wording in the reader's language.
Line breaks are joined into one line; a text longer than 1200 characters
(Stripe's limit) or a terms line without `{url}` is refused in the log and
the built-in is used. Changes apply within ten seconds.

**Review the built-in subscription wording before relying on it.** It says the
customer loses the 14-day right of withdrawal. For a running service that right
usually lapses only once the service has been provided in full, and until then a
consumer who withdraws pays pro rata — so most operators will want their own
`checkout-waiver-subscription.<lang>.txt` here after legal review.
