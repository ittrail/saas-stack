---
title: Legal pages
nav_order: 13
---

# Legal pages

The stack signs people in, records consent and sells subscriptions. The operator therefore
needs to provide its legal identity, privacy notice and contract terms on every relevant
page and commercial message. These values are deployment configuration; the repository
contains no operator-specific legal identity.

## Configuration

| Variable | Purpose | Required |
|---|---|---|
| `BRAND_NAME` | Product name shown on pages and as a mail-sender fallback | No |
| `BRAND_LOGO_URL` | The operator's logo on the login page and in the account console, in place of the theme's neutral mark. One of three forms: an `http(s)://` URL, a base64 `data:image/…` URL (png, svg+xml, jpeg, webp, gif) or a path on the auth host starting with a single `/`; anything else stops the admin portal at start. An app's own `logoUrl` still wins on the pages branded for it. A remote URL makes every visitor's browser load the image from that host | No |
| `BRAND_LEGAL_NAME` | Registered legal entity | Production |
| `BRAND_ADDRESS` | Postal address; separate lines with a literal `\n` | Production |
| `BRAND_EMAIL` | Legal/contact address | Production |
| `BRAND_PHONE` | Telephone number for the imprint | If applicable |
| `BRAND_REGISTER` | Commercial-register entry | If applicable |
| `BRAND_VAT_ID` | VAT id; also used in Stripe seller/invoice footers | If applicable |
| `BRAND_REPRESENTATIVE` | Natural person representing the entity | If applicable |
| `BRAND_IMPRINT_URL` | External imprint URL; empty uses the portal page | No |
| `BRAND_PRIVACY_URL` | External privacy URL; empty uses the portal page | No |
| `BRAND_TERMS_URL` | External terms URL; empty uses the portal page | No |
| `LEGAL_DIR` | Directory containing operator-written Markdown documents | No |
| `PLATFORM_TERMS_URL` / `PLATFORM_TERMS_VERSION` | Document and version requested by the consent gate | Both for platform consent |

With `ENVIRONMENT=production`, auth-gateway, PayGate and the admin portal refuse to start
without `BRAND_LEGAL_NAME`, `BRAND_ADDRESS` or `BRAND_EMAIL`.

`PLATFORM_TERMS_URL` identifies the versioned document users accept. `BRAND_TERMS_URL` is
the link shown in footers and checkout fallbacks. They normally point to the same portal
terms page, but they are separate settings. Raise the version whenever the accepted text
changes.

## Hosted pages

The admin portal serves these publicly on the auth hostname:

```text
/legal/imprint
/legal/privacy
/legal/terms
/legal                  redirects to the imprint
```

Language negotiation uses `?lang=en|de|fr|es`, then `Accept-Language`, then English.
Responses include `Content-Language` and `Vary: Accept-Language`.

For each document and language, the first available source wins:

1. `LEGAL_DIR/<doc>.<lang>.md`;
2. `LEGAL_DIR/<doc>.en.md`;
3. the shipped `admin-portal/legal/<doc>.<lang>.md` template;
4. the shipped English template.

An operator-supplied document therefore takes precedence over a shipped template. Mounted
files are checked for changes periodically without requiring a portal restart.

The built-in templates provide generic starting points in English, German, French and
Spanish. They are filled from the brand configuration, selected payment provider, terms
version, account URL and public app list. Outside production, template-rendered pages carry
a visible review notice.

**Review the wording for your organisation and jurisdiction.** In particular, the generic
privacy notice cannot know your hosting providers, subprocessors, retention decisions or
supervisory authority. The templates are not a substitute for legal review.

### Markdown placeholders

Operator documents can use the same small mustache-style substitution subset as the mail
templates. Raw HTML in Markdown is escaped rather than served to users.

{% raw %}
Available values include `{{brandName}}`, `{{legalName}}`, `{{address}}`,
`{{addressInline}}`, `{{email}}`, `{{phone}}`, `{{register}}`, `{{vatId}}`,
`{{representative}}`, `{{portalUrl}}`, `{{accountUrl}}`, `{{imprintUrl}}`,
`{{privacyUrl}}`, `{{termsUrl}}`, `{{termsVersion}}`, `{{paymentProvider}}` and the
`{{apps}}` array. Conditional sections are available for `{{stripe}}` and `{{paddle}}`.
{% endraw %}

See [`deploy/legal/README.md`](https://github.com/ittrail/saas-stack/blob/main/deploy/legal/README.md)
for filename examples.

## Where the links appear

The imprint, privacy and terms URLs are used by:

- every Keycloak login-theme page and its account-related mail;
- the consent gate, account selector and gateway error pages;
- the admin portal, app hub, account, order, cancellation and plan pages;
- the demo app;
- the built-in transactional-mail layouts.

{% raw %}
The mail footer also includes `{{legalName}}`, `{{legalAddressLines}}` and
`{{legalEmail}}`, plus a reason the recipient received the message. If an app overrides a
complete HTML mail template, that app is responsible for retaining an appropriate footer.
{% endraw %}

## Before production

1. Configure the legal name, address and email, plus every additional field required for
   your legal form and jurisdiction.
2. Mount reviewed documents or explicitly review the shipped templates.
3. Point `PLATFORM_TERMS_URL` at the terms users actually accept and assign a version.
4. Configure external `BRAND_*_URL` values only if you host the documents elsewhere.
5. Verify each page and mail in every customer language, and test the consent record
   against the displayed terms version.
