"""Self-registration against the IT-Trail SaaS Stack.

The point is that deploying the app is enough: it announces itself to the stack
on every start, and auth, billing, MCP, licensing and mail are configured from
what it declares. Nobody opens the stack's admin portal to wire up a new
instance.

Two rules shape what is in the declaration, and both are enforced here by
construction — the fields that would break them do not exist.

**An app declares only what it alone knows**: its identity, the OIDC redirect
URIs it will actually use, its tier catalogue, its MCP resource and scopes, what
its licences are worth, and what its mail says. Identity providers, password
policy, MFA and realm registration are realm-WIDE settings shared with every
other app on the stack — an app that declared them would overwrite an operator's
choice on each restart, and every other app's with it. There is deliberately no
way to put them in an :class:`AppRegistration`.

**It declares AMOUNTS, never a provider price id.** The stack creates the
product in whatever processor it uses, so a tier carries ``monthly_price`` and a
currency and nothing that names a Stripe or Paddle object. A tier with no amount
creates no product, which is how a free tier declares itself. A deploy must not
be able to hand a payment processor a price id nobody reviewed.

And one operational rule: **registration must never block startup**. The call is
convergent, so a stack that is briefly unreachable costs nothing — the next
restart makes the same declaration true again. See :func:`register_in_background`.
"""

from __future__ import annotations

import logging
import re
import threading
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

import requests

from .errors import RegistrationError

logger = logging.getLogger("saas_stack_oidc.registration")

APP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*[a-z0-9]$")
DEFAULT_TIMEOUT_SECONDS = 30.0

#: The mail templates the stack ships (``packages/shared/src/mail-templates.ts``).
#: An app overriding one inherits the defaults for the others.
MAIL_TEMPLATE_KEYS = (
    "subscription.started",
    "subscription.renewed",
    "subscription.upgraded",
    "subscription.downgraded",
    "subscription.cancel_scheduled",
    "subscription.ended",
    "payment.failed",
    "trial.ending",
    "credits.purchased",
    "license.issued",
    "license.renewed",
    "license.expiring",
    "license.grace_ending",
    "license.bound_elsewhere",
    "license.released",
    "subscription.renewal_upcoming",
    "subscription.cancellation_received",
    "purchase.lifetime",
    "subscription.changed",
)

#: The languages the stack's mail ships in.
MAIL_LOCALES = ("en", "de", "fr", "es")

#: One part of a mail template: one string for every language, or a mapping
#: from a language in :data:`MAIL_LOCALES` to its text. A language the mapping
#: leaves out gets the stack's own wording in that language.
TemplatePart = str | Mapping[str, str]

CONSENT_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _absolute_url(value: str, what: str) -> str:
    parsed = urlparse(value)
    _require(
        parsed.scheme in ("http", "https") and bool(parsed.netloc),
        f"{what} must be an absolute http(s) URL, got {value!r}",
    )
    return value


def _amount(value: str | None, what: str) -> None:
    if value is not None:
        _require(
            bool(re.fullmatch(r"\d+(\.\d{1,2})?", value)),
            f"{what}: prices are decimal AMOUNT strings like '19.00', not provider price ids — got {value!r}",
        )


def _drop_none(mapping: Mapping[str, Any]) -> dict[str, Any]:
    """Omit unset keys, so convergence MERGES rather than erases.

    The stack keeps whatever a declaration does not mention. Sending an explicit
    ``null`` for a block the app has no opinion about is how an app wipes its own
    licence entitlements on its next boot.
    """
    return {key: value for key, value in mapping.items() if value is not None}


# ── Billing ──────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class TierCredit:
    """A credit type a tier grants, and how it reloads."""

    id: str
    add_on_subscription: int | None = None
    monthly_reload: int | None = None
    monthly_cap: int | None = None
    annual_reload: int | None = None
    annual_cap: int | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.id), "TierCredit.id is required")
        return _drop_none(
            {
                "id": self.id,
                "addOnSubscription": self.add_on_subscription,
                "monthlyReload": self.monthly_reload,
                "monthlyCap": self.monthly_cap,
                "annualReload": self.annual_reload,
                "annualCap": self.annual_cap,
            }
        )


@dataclass(frozen=True, slots=True)
class Tier:
    """One plan in the app's catalogue.

    ``monthly_price`` and ``annual_price`` are AMOUNTS as decimal strings
    (``"19.00"``) — never a provider price id, and strings rather than floats
    because money is not a binary fraction. A tier with no amount is free, and
    the stack creates no product for it.
    """

    key: str
    display_name: Mapping[str, str]
    monthly_price: str | None = None
    annual_price: str | None = None
    currency: str = "EUR"
    #: What the payment processor calls this plan on a statement, if not the
    #: display name.
    billing_name: str | None = None
    #: Human lines for a pricing page or a consent screen, each localised the
    #: same way as ``display_name``.
    features: Sequence[Mapping[str, str]] = ()
    credits: Sequence[TierCredit] = ()
    #: Which plan the pricing table leads with. Declared, because only the app
    #: knows which of its plans it wants to sell. Tier ORDER is list order.
    featured: bool | None = None
    #: A price paid ONCE that unlocks the tier for good — sold through the
    #: app-key checkout with ``interval: 'once'`` and on the plan page. The same
    #: amount rule as ``monthly_price``.
    one_time_price: str | None = None
    #: ``False`` keeps the tier off the public price list and the widgets; it is
    #: sold through the app-key checkout only (a promotion handed out with the
    #: app's own codes). ``None``: listed.
    listed: bool | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.key), "Tier.key is required")
        _require(bool(self.display_name), f"Tier {self.key!r}: display_name must name at least one locale")
        _require(
            len(self.currency) == 3,
            f"Tier {self.key!r}: currency must be a 3-letter ISO code, got {self.currency!r}",
        )
        for amount in (self.monthly_price, self.annual_price, self.one_time_price):
            _amount(amount, f"Tier {self.key!r}")
        return _drop_none(
            {
                "key": self.key,
                "displayName": dict(self.display_name),
                "billingName": self.billing_name,
                "monthlyPrice": self.monthly_price,
                "annualPrice": self.annual_price,
                "oneTimePrice": self.one_time_price,
                "currency": self.currency,
                "features": [dict(f) for f in self.features] or None,
                "credits": [c.to_payload() for c in self.credits] or None,
                "featured": self.featured,
                "listed": self.listed,
            }
        )


@dataclass(frozen=True, slots=True)
class CreditType:
    """A kind of credit this app meters."""

    id: str
    display_name: Mapping[str, str]

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.id), "CreditType.id is required")
        _require(bool(self.display_name), f"CreditType {self.id!r}: display_name must name at least one locale")
        return {"id": self.id, "displayName": dict(self.display_name)}


@dataclass(frozen=True, slots=True)
class CreditPackItem:
    id: str
    amount: int


@dataclass(frozen=True, slots=True)
class CreditPack:
    """A one-off bundle of credits, sold at a price."""

    key: str
    display_name: Mapping[str, str]
    credits: Sequence[CreditPackItem]
    price: str
    currency: str = "EUR"
    billing_name: str | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.key), "CreditPack.key is required")
        _require(bool(self.credits), f"CreditPack {self.key!r}: must grant at least one credit type")
        _require(
            bool(re.fullmatch(r"\d+(\.\d{1,2})?", self.price)),
            f"CreditPack {self.key!r}: price is a decimal AMOUNT string, got {self.price!r}",
        )
        _require(len(self.currency) == 3, f"CreditPack {self.key!r}: currency must be a 3-letter ISO code")
        return _drop_none(
            {
                "key": self.key,
                "displayName": dict(self.display_name),
                "billingName": self.billing_name,
                "credits": [{"id": c.id, "amount": c.amount} for c in self.credits],
                "price": self.price,
                "currency": self.currency,
            }
        )


@dataclass(frozen=True, slots=True)
class RenewalReminder:
    """Days before a renewal the stack mails the reminder consumer law asks for.

    A field left ``None`` keeps the stack default — 14 days for a yearly
    subscription, none for a monthly one; ``0`` switches it off.
    """

    #: 0-90.
    yearly_days: int | None = None
    #: 0-27.
    monthly_days: int | None = None

    def to_payload(self) -> dict[str, Any]:
        for name, days, ceiling in (("yearly_days", self.yearly_days, 90), ("monthly_days", self.monthly_days, 27)):
            if days is not None:
                _require(
                    isinstance(days, int) and not isinstance(days, bool) and 0 <= days <= ceiling,
                    f"RenewalReminder.{name} is {days!r}; the stack accepts 0-{ceiling}",
                )
        return _drop_none({"yearlyDays": self.yearly_days, "monthlyDays": self.monthly_days})


@dataclass(frozen=True, slots=True)
class Billing:
    """The app's catalogue: what it sells and what a new user lands on."""

    tiers: Sequence[Tier] = ()
    tier_after_registration: str | None = None
    credit_types: Sequence[CreditType] = ()
    credit_packs: Sequence[CreditPack] = ()
    #: Left unset, the stack uses whatever provider it is configured with. An app
    #: has no business choosing the operator's payment processor; this exists
    #: only for a stack that runs more than one.
    provider: str | None = None
    #: When the renewal reminder goes out. ``None`` keeps the stack default.
    renewal_reminder: RenewalReminder | None = None
    #: Where the stack tells this app that a user's entitlement changed, signed
    #: with ``Gdpr.webhook_secret`` like the GDPR webhooks.
    entitlement_webhook_url: str | None = None

    def to_payload(self) -> dict[str, Any]:
        keys = [tier.key for tier in self.tiers]
        _require(len(keys) == len(set(keys)), f"Billing: duplicate tier keys {sorted(keys)}")
        if self.tier_after_registration is not None:
            _require(
                self.tier_after_registration in keys,
                f"Billing: tier_after_registration {self.tier_after_registration!r} is not one of the "
                f"declared tiers {sorted(keys)}",
            )
        if self.entitlement_webhook_url is not None:
            _absolute_url(self.entitlement_webhook_url, "Billing.entitlement_webhook_url")
        return _drop_none(
            {
                "provider": self.provider,
                "tierAfterRegistration": self.tier_after_registration,
                "renewalReminder": self.renewal_reminder.to_payload() if self.renewal_reminder else None,
                "entitlementWebhookUrl": self.entitlement_webhook_url,
                "creditTypes": [c.to_payload() for c in self.credit_types] or None,
                "tiers": [t.to_payload() for t in self.tiers] or None,
                "creditPacks": [p.to_payload() for p in self.credit_packs] or None,
            }
        )


# ── MCP ──────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class McpScope:
    name: str
    display_name: Mapping[str, str] | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.name), "McpScope.name is required")
        return _drop_none({"name": self.name, "displayName": dict(self.display_name) if self.display_name else None})


@dataclass(frozen=True, slots=True)
class DynamicClientRegistration:
    """Whether MCP clients may register themselves, and how many."""

    enabled: bool
    max_clients: int | None = None
    consent_required: bool | None = None
    #: Hostnames your MCP clients' redirect URIs may name, beyond loopback and
    #: the MCP client vendors the stack already trusts.
    trusted_hosts: Sequence[str] | None = None

    def to_payload(self) -> dict[str, Any]:
        return _drop_none(
            {
                "enabled": self.enabled,
                "maxClients": self.max_clients,
                "consentRequired": self.consent_required,
                "trustedHosts": list(self.trusted_hosts) if self.trusted_hosts else None,
            }
        )


@dataclass(frozen=True, slots=True)
class Mcp:
    """Declared only where MCP is actually served.

    ``resource_url`` must be the same string the resource server validates
    tokens against, or every agent gets an audience it cannot use.
    """

    resource_url: str
    scopes: Sequence[McpScope]
    dcr: DynamicClientRegistration | None = None

    def to_payload(self) -> dict[str, Any]:
        _absolute_url(self.resource_url, "Mcp.resource_url")
        _require(bool(self.scopes), "Mcp.scopes must declare at least one scope")
        return _drop_none(
            {
                "resourceUrl": self.resource_url,
                "scopes": [s.to_payload() for s in self.scopes],
                "dcr": self.dcr.to_payload() if self.dcr else None,
            }
        )


# ── Licensing ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class Licensing:
    """What a licence for this app is worth, and how long it stays usable.

    ``plans`` maps a tier key to the entitlements its licence carries. A tier
    that is not listed carries none — which means **unlimited, not zero**. Never
    invent a number nobody configured.
    """

    grace_months: int | None = None
    plans: Mapping[str, Mapping[str, int]] | None = None

    def to_payload(self) -> dict[str, Any]:
        if self.grace_months is not None:
            _require(0 <= self.grace_months <= 60, "Licensing.grace_months must be between 0 and 60")
        return _drop_none(
            {
                "graceMonths": self.grace_months,
                "plans": {k: dict(v) for k, v in self.plans.items()} if self.plans else None,
            }
        )


# ── Email ────────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class Smtp:
    """The app's OWN mail server.

    Without this block the app keeps using the stack's transport and the stack's
    from-address. With it, the app sends its own transactional mail through its
    own relay — which is the only way mail claiming to be from the app's domain
    passes SPF and DKIM, since the platform's relay is not authorised for it.
    ``from_address`` is therefore the envelope and header From ADDRESS, not a
    display name.

    ``password`` is a live credential to a third-party server. The stack seals it
    before storing, never returns it and never logs it. **Omit it when
    re-declaring** to keep the one already stored.
    """

    host: str
    from_address: str
    port: int = 587
    secure: bool = False
    user: str | None = None
    password: str | None = None
    from_name: str | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(bool(self.host), "Smtp.host is required")
        _require("@" in self.from_address, "Smtp.from_address must be an email address")
        _require(1 <= self.port <= 65535, "Smtp.port must be a valid port")
        return _drop_none(
            {
                "host": self.host,
                "port": self.port,
                "secure": self.secure,
                "user": self.user,
                "password": self.password,
                "from": self.from_address,
                "fromName": self.from_name,
            }
        )


def _template_part(value: TemplatePart, where: str) -> str | dict[str, str]:
    if isinstance(value, str):
        return value
    _require(
        isinstance(value, Mapping)
        and len(value) > 0
        and all(lang in MAIL_LOCALES for lang in value)
        and all(isinstance(text, str) for text in value.values()),
        f"{where}: a per-language part names languages from {list(MAIL_LOCALES)}",
    )
    return dict(value)


@dataclass(frozen=True, slots=True)
class MailTemplate:
    """An override for one stack mail. Parts you omit come from the defaults.

    Each part is one string for every language, or a ``{language: text}``
    mapping with languages from :data:`MAIL_LOCALES`; a language the mapping
    leaves out gets the stack's own wording, never the app's text in another.
    """

    subject: TemplatePart | None = None
    html: TemplatePart | None = None
    text: TemplatePart | None = None

    def to_payload(self, *, where: str = "MailTemplate") -> dict[str, Any]:
        parts = _drop_none({"subject": self.subject, "html": self.html, "text": self.text})
        _require(bool(parts), f"{where}: declare at least one of subject, html, text")
        return {name: _template_part(value, f"{where}.{name}") for name, value in parts.items()}


@dataclass(frozen=True, slots=True)
class Email:
    """What this app's transactional mail says, and who it says it is from.

    Every key is optional and every one that is absent falls back to the stack
    defaults, so an app that only wants to reword one mail overrides one key and
    inherits the rest.
    """

    from_name: str | None = None
    reply_to: str | None = None
    brand_name: str | None = None
    support_email: str | None = None
    smtp: Smtp | None = None
    templates: Mapping[str, MailTemplate] | None = None
    #: The app's own language for mail, one of :data:`MAIL_LOCALES`: used when
    #: neither the customer's checkout nor their account names one.
    default_locale: str | None = None

    def to_payload(self) -> dict[str, Any]:
        if self.default_locale is not None:
            _require(
                self.default_locale in MAIL_LOCALES,
                f"Email.default_locale must be one of {list(MAIL_LOCALES)}, got {self.default_locale!r}",
            )
        for key in self.templates or {}:
            _require(
                key in MAIL_TEMPLATE_KEYS,
                f"Email.templates: {key!r} is not a stack mail template; known keys are {list(MAIL_TEMPLATE_KEYS)}",
            )
        return _drop_none(
            {
                "fromName": self.from_name,
                "replyTo": self.reply_to,
                "brandName": self.brand_name,
                "supportEmail": self.support_email,
                "defaultLocale": self.default_locale,
                "smtp": self.smtp.to_payload() if self.smtp else None,
                "templates": {k: v.to_payload(where=f"Email.templates[{k!r}]") for k, v in self.templates.items()}
                if self.templates
                else None,
            }
        )


# ── Theme, GDPR, consents ────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class Theme:
    """How the login, consent and account pages look for this app's users.

    Per app, not realm-wide: in shared-realm mode the stack stores these as
    attributes on this app's OWN OIDC client. Colours are CSS colour forms
    (hex, ``rgb()``/``hsl()``, a name); the URLs are absolute http(s).
    """

    primary_color: str | None = None
    secondary_color: str | None = None
    background_color: str | None = None
    logo_url: str | None = None
    favicon_url: str | None = None
    display_name: str | None = None
    support_email: str | None = None
    custom_css: str | None = None

    def to_payload(self) -> dict[str, Any]:
        if self.logo_url is not None:
            _absolute_url(self.logo_url, "Theme.logo_url")
        if self.favicon_url is not None:
            _absolute_url(self.favicon_url, "Theme.favicon_url")
        return _drop_none(
            {
                "primaryColor": self.primary_color,
                "secondaryColor": self.secondary_color,
                "backgroundColor": self.background_color,
                "logoUrl": self.logo_url,
                "faviconUrl": self.favicon_url,
                "displayName": self.display_name,
                "supportEmail": self.support_email,
                "customCss": self.custom_css,
            }
        )


@dataclass(frozen=True, slots=True)
class Gdpr:
    """Where the stack calls this app to delete or export a user's data.

    ``suspend_user_url`` is where it tells the app that the operator has suspended or
    reinstated a user. Declare it if the app keeps sessions, tokens or public content
    of its own: the stack ends only the realm's sessions. The block is stored as
    declared, so an address that is left out is gone.

    ``webhook_secret`` signs every call (HMAC-SHA256 over ``"<timestamp>.<body>"``)
    and is at least 32 characters. **Omit it when re-declaring** to keep the one
    already stored: the stack never returns it, and a converging boot has no
    business restating a secret. See ``docs/gdpr.md``.
    """

    delete_user_url: str
    export_user_data_url: str
    webhook_secret: str | None = None
    suspend_user_url: str | None = None

    def to_payload(self) -> dict[str, Any]:
        _absolute_url(self.delete_user_url, "Gdpr.delete_user_url")
        _absolute_url(self.export_user_data_url, "Gdpr.export_user_data_url")
        if self.suspend_user_url is not None:
            _absolute_url(self.suspend_user_url, "Gdpr.suspend_user_url")
        if self.webhook_secret is not None:
            _require(len(self.webhook_secret) >= 32, "Gdpr.webhook_secret must be at least 32 characters")
        return _drop_none(
            {
                "deleteUserUrl": self.delete_user_url,
                "exportUserDataUrl": self.export_user_data_url,
                "suspendUserUrl": self.suspend_user_url,
                "webhookSecret": self.webhook_secret,
            }
        )


@dataclass(frozen=True, slots=True)
class Consent:
    """One document this app's users accept on the stack's consent gate.

    ``key`` is the document's identity within the app (``terms``, ``dpa``,
    ``marketing``); ``version`` is opaque and **raising it asks every user
    again**. ``required`` defaults to true; a false one is shown and recorded
    either way, which is what a marketing consent needs.
    """

    key: str
    version: str
    url: str
    #: locale -> heading shown on the gate. Falls back to the app's name.
    title: Mapping[str, str] | None = None
    required: bool | None = None
    #: The document itself (https: PDF, text, Markdown or HTML). The stack
    #: fetches it once per version and attaches it to the purchase confirmation
    #: as a PDF — the terms on a durable medium; anything but a PDF it sets as
    #: one itself. Not part of the version's identity.
    document_url: str | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(
            bool(CONSENT_KEY_RE.fullmatch(self.key)),
            f"Consent.key {self.key!r} must be lowercase letters, digits, '-' or '_'",
        )
        _require(bool(self.version.strip()), f"Consent {self.key!r}: version is required")
        _absolute_url(self.url, f"Consent {self.key!r}: url")
        if self.document_url is not None:
            parsed = urlparse(self.document_url)
            _require(
                parsed.scheme == "https" and bool(parsed.netloc),
                f"Consent {self.key!r}: document_url must be https, got {self.document_url!r}",
            )
        return _drop_none(
            {
                "key": self.key,
                "version": self.version,
                "url": self.url,
                "title": dict(self.title) if self.title else None,
                "required": self.required,
                "documentUrl": self.document_url,
            }
        )


# ── App Store and Google Play ────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class StoreProducts:
    """A tier's product ids in one store, per way of paying. At least one."""

    monthly: str | None = None
    yearly: str | None = None
    once: str | None = None

    def to_payload(self) -> dict[str, Any]:
        return _drop_none({"monthly": self.monthly, "yearly": self.yearly, "once": self.once})


def _products_payload(store: str, products: Mapping[str, StoreProducts], tiers: Sequence[str]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for tier, product in products.items():
        payload = product.to_payload()
        _require(bool(payload), f"{store}.products[{tier!r}]: declare at least one of monthly, yearly, once")
        if tiers:
            _require(
                tier in tiers,
                f"{store}.products names tier {tier!r}, which is not one of the declared tiers {sorted(tiers)}",
            )
        out[tier] = payload
    return out


@dataclass(frozen=True, slots=True)
class AppleStore:
    """The App Store Server API connection.

    ``private_key`` is the ``.p8`` signing key, a live credential. The stack
    seals it before storing and never returns it, and this SDK never logs it
    (it is left out of the ``repr``). **Omit it when re-declaring** to keep the
    one already stored.
    """

    bundle_id: str
    issuer_id: str
    key_id: str
    #: tier key -> that tier's App Store product ids.
    products: Mapping[str, StoreProducts] = field(default_factory=dict)
    private_key: str | None = field(default=None, repr=False)
    app_apple_id: int | None = None
    #: ``"production"`` or ``"sandbox"``; ``None`` leaves it to the stack.
    environment: str | None = None

    def to_payload(self, tiers: Sequence[str] = ()) -> dict[str, Any]:
        for name in ("bundle_id", "issuer_id", "key_id"):
            _require(bool(getattr(self, name).strip()), f"AppleStore.{name} is required")
        if self.environment is not None:
            _require(
                self.environment in ("production", "sandbox"),
                f"AppleStore.environment must be 'production' or 'sandbox', got {self.environment!r}",
            )
        return _drop_none(
            {
                "bundleId": self.bundle_id,
                "issuerId": self.issuer_id,
                "keyId": self.key_id,
                "privateKey": self.private_key,
                "appAppleId": self.app_apple_id,
                "environment": self.environment,
                "products": _products_payload("AppleStore", self.products, tiers),
            }
        )


@dataclass(frozen=True, slots=True)
class GoogleStore:
    """The Google Play Developer API connection.

    ``service_account_json`` and ``push_token`` are live credentials. The stack
    seals them before storing and never returns them, and this SDK never logs
    them (both are left out of the ``repr``). **Omit them when re-declaring** to
    keep the ones already stored.
    """

    package_name: str
    #: tier key -> that tier's Google Play product ids.
    products: Mapping[str, StoreProducts] = field(default_factory=dict)
    service_account_json: str | None = field(default=None, repr=False)
    #: The audience of the OIDC token a Pub/Sub push carries.
    pubsub_audience: str | None = None
    push_token: str | None = field(default=None, repr=False)

    def to_payload(self, tiers: Sequence[str] = ()) -> dict[str, Any]:
        _require(bool(self.package_name.strip()), "GoogleStore.package_name is required")
        return _drop_none(
            {
                "packageName": self.package_name,
                "serviceAccountJson": self.service_account_json,
                "pubsubAudience": self.pubsub_audience,
                "pushToken": self.push_token,
                "products": _products_payload("GoogleStore", self.products, tiers),
            }
        )


@dataclass(frozen=True, slots=True)
class Stores:
    """The App Store and Google Play. A store left ``None`` keeps what is stored."""

    apple: AppleStore | None = None
    google: GoogleStore | None = None

    def to_payload(self, tiers: Sequence[str] = ()) -> dict[str, Any]:
        """``tiers`` are the declared tier keys a product map may name; empty, the
        stored catalogue is not known here and the keys are left to the stack."""
        return _drop_none(
            {
                "apple": self.apple.to_payload(tiers) if self.apple else None,
                "google": self.google.to_payload(tiers) if self.google else None,
            }
        )


# ── The app's own checkout wording (order S24) ────────────────────────────────

#: The languages the stack's legal texts come in.
LEGAL_LANGUAGES = ("en", "de", "fr", "es")

#: One legal text: a ``{language: text}`` mapping (languages from
#: :data:`LEGAL_LANGUAGES`; a text that is itself an https URL is fetched by the
#: stack), or ONE https URL for every language, ``{lang}`` standing for the
#: language. A fetched page is plain text or Markdown.
LegalText = str | Mapping[str, str]

_LEGAL_URL_RE = re.compile(r"^https://\S+$")


def _legal_text(value: LegalText | None, where: str, limit: int, needs_url: bool = False) -> LegalText | None:
    if value is None:
        return None
    if isinstance(value, str):
        _require(
            bool(_LEGAL_URL_RE.fullmatch(value)),
            f"{where} is a single https URL ({{lang}} = the language), or texts per language",
        )
        return value
    _require(isinstance(value, Mapping) and len(value) > 0, f"{where} names at least one of {list(LEGAL_LANGUAGES)}")
    for lang, text in value.items():
        _require(lang in LEGAL_LANGUAGES, f"{where}: {lang!r} is not one of {list(LEGAL_LANGUAGES)}")
        _require(isinstance(text, str) and bool(text.strip()), f"{where}[{lang!r}] is empty")
        if _LEGAL_URL_RE.fullmatch(text):
            continue
        _require(len(text) <= limit, f"{where}[{lang!r}] is {len(text)} characters; the stack accepts {limit}")
        if needs_url:
            _require("{url}" in text, f"{where}[{lang!r}] must contain {{url}}, where the link to the terms goes")
    return dict(value)


@dataclass(frozen=True, slots=True)
class LegalByKind:
    """A legal text per kind of purchase."""

    subscription: LegalText | None = None
    payment: LegalText | None = None


@dataclass(frozen=True, slots=True)
class Legal:
    """The app's own legal wording at the checkout (order S24).

    Each text wins over the operator's file and the stack's built-in wording.
    """

    #: Above the Pay button and on the order page. At most 1200 characters (Stripe).
    checkout_waiver: LegalByKind | None = None
    #: Beside the terms checkbox; ``{url}`` is the link to the terms. At most 1200 characters.
    terms_line: LegalText | None = None
    #: The contract confirmation's withdrawal instructions, per kind.
    withdrawal_instructions: LegalByKind | None = None
    #: The contract confirmation's model withdrawal form.
    model_form: LegalText | None = None

    def to_payload(self) -> dict[str, Any]:
        def by_kind(value: LegalByKind | None, where: str, limit: int) -> dict[str, Any] | None:
            if value is None:
                return None
            return _drop_none(
                {
                    "subscription": _legal_text(value.subscription, f"{where}.subscription", limit),
                    "payment": _legal_text(value.payment, f"{where}.payment", limit),
                }
            )

        return _drop_none(
            {
                "checkoutWaiver": by_kind(self.checkout_waiver, "Legal.checkout_waiver", 1200),
                "termsLine": _legal_text(self.terms_line, "Legal.terms_line", 1200, needs_url=True),
                "withdrawalInstructions": by_kind(
                    self.withdrawal_instructions, "Legal.withdrawal_instructions", 20_000
                ),
                "modelForm": _legal_text(self.model_form, "Legal.model_form", 20_000),
            }
        )


# ── The declaration ──────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class AppRegistration:
    """Everything this app declares about itself.

    Build it from the app's OWN running configuration — the redirect URI from
    the same place the callback route is mounted, the tiers from the same table
    the app enforces quotas with — so the declaration cannot drift from what the
    app actually does.
    """

    app_id: str
    display_name: str
    #: The callback URIs this app will actually use. Registered redirect URIs are
    #: written once at onboarding and a later domain change does not revisit them
    #: — but re-registering DOES, which is the point of declaring them here.
    redirect_uris: Sequence[str]
    domain: str | None = None
    web_origins: Sequence[str] = ()
    #: Where an RP-initiated logout may send the browser back. Empty, the
    #: client accepts any of ``redirect_uris`` there (Keycloak's ``+``).
    post_logout_redirect_uris: Sequence[str] = ()
    #: Where this app starts a sign-in of its own accord — OpenID Connect Core
    #: § 4's ``initiate_login_uri``, a plain GET into the app's usual sign-in.
    #: The stack's consent gate sends the browser here when a login comes back
    #: to a flow that expired under the login form, so the sign-in starts again
    #: and completes from the session that login created. ``None``: that person
    #: gets the gate's error page instead.
    initiate_login_uri: str | None = None
    billing: Billing | None = None
    mcp: Mcp | None = None
    licensing: Licensing | None = None
    email: Email | None = None
    theme: Theme | None = None
    gdpr: Gdpr | None = None
    #: The App Store and Google Play. ``None`` sends nothing and keeps what is
    #: stored.
    stores: Stores | None = None
    #: The app's own documents, in the order they are presented after the
    #: platform's. ``None`` keeps what is stored; an EMPTY list reaches the
    #: stack and means the app asks for nothing of its own.
    consents: Sequence[Consent] | None = None
    #: The app's own legal wording at the checkout (order S24). ``None`` sends
    #: nothing and keeps what is stored.
    legal: Legal | None = None

    def to_payload(self) -> dict[str, Any]:
        _require(
            bool(APP_ID_RE.fullmatch(self.app_id)) and 2 <= len(self.app_id) <= 50,
            f"app_id must be 2-50 lowercase alphanumerics or hyphens, not starting or ending "
            f"with a hyphen — got {self.app_id!r}",
        )
        _require(bool(self.display_name.strip()), "display_name is required")
        _require(bool(self.redirect_uris), "at least one redirect URI is required")
        for uri in self.redirect_uris:
            _absolute_url(uri, "redirect URI")
        for origin in self.web_origins:
            _absolute_url(origin, "web origin")
        for uri in self.post_logout_redirect_uris:
            _absolute_url(uri, "post-logout redirect URI")
        if self.initiate_login_uri is not None:
            _absolute_url(self.initiate_login_uri, "initiate_login_uri")

        auth: dict[str, Any] = {"redirectUris": list(self.redirect_uris)}
        if self.web_origins:
            auth["webOrigins"] = list(self.web_origins)
        if self.post_logout_redirect_uris:
            auth["postLogoutRedirectUris"] = list(self.post_logout_redirect_uris)
        if self.initiate_login_uri is not None:
            auth["initiateLoginUri"] = self.initiate_login_uri

        payload = _drop_none(
            {
                "app_id": self.app_id,
                "display_name": self.display_name,
                "domain": self.domain,
                "auth": auth,
                "theme": self.theme.to_payload() if self.theme else None,
                "billing": self.billing.to_payload() if self.billing else None,
                "mcp": self.mcp.to_payload() if self.mcp else None,
                "licensing": self.licensing.to_payload() if self.licensing else None,
                "email": self.email.to_payload() if self.email else None,
                "gdpr": self.gdpr.to_payload() if self.gdpr else None,
                "stores": self.stores.to_payload([t.key for t in self.billing.tiers] if self.billing else ())
                if self.stores
                else None,
                "legal": self.legal.to_payload() if self.legal else None,
            }
        )
        if self.consents is not None:
            keys = [c.key for c in self.consents]
            _require(len(keys) == len(set(keys)), f"consents: duplicate keys {sorted(keys)}")
            payload["consents"] = [c.to_payload() for c in self.consents]
        return payload


@dataclass(frozen=True, slots=True)
class RegistrationResult:
    """What the stack hands back.

    ``api_key`` is issued on FIRST registration only — rotating an app's
    credential because a container restarted would be a poor surprise, and the
    app already holds the one it was given. So an app that needs it must persist
    it on the boot that produced it; on every later boot this is ``None`` and
    that is success, not failure.
    """

    app_id: str
    client_id: str | None = None
    client_secret: str | None = None
    api_key: str | None = None
    status: str | None = None
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_response(cls, payload: Mapping[str, Any]) -> RegistrationResult:
        auth = payload.get("auth")
        client = auth.get("client") if isinstance(auth, Mapping) else None
        client = client if isinstance(client, Mapping) else {}
        return cls(
            app_id=str(payload.get("appId") or payload.get("app_id") or ""),
            client_id=client.get("clientId"),
            client_secret=client.get("secret"),
            api_key=payload.get("apiKey"),
            status=payload.get("status"),
            raw=dict(payload),
        )


class StackRegistrationClient:
    """A convergent ``POST /api/v1/apps`` client.

    Safe to call on **every** boot: the stack adds and updates what the
    declaration mentions and leaves alone what it does not.

    Two credentials open the route. ``app_key`` is the app's OWN ``ssk_`` key —
    the one its first registration returned, which carries the ``register``
    scope; it can declare this app and no other, and is what an app should run
    on from its second boot. ``admin_key`` is ``PLATFORM_ADMIN_KEY``, the
    operator's master credential, for the FIRST registration. When both are
    set the app key is used.
    """

    def __init__(
        self,
        platform_url: str,
        admin_key: str | None = None,
        *,
        app_key: str | None = None,
        session: requests.Session | None = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    ) -> None:
        # A key read from a file brings the line break at its end along.
        app_key = (app_key or "").strip()
        credential = app_key or (admin_key or "").strip()
        _require(
            bool(credential),
            "StackRegistrationClient: app_key (the app's own key) or admin_key (PLATFORM_ADMIN_KEY) is required",
        )
        # Checked here, because the HTTP library repeats a header it refuses, and
        # what register_in_background catches goes into the app's log.
        _require(
            re.fullmatch(r"[!-~]+", credential) is not None,
            "StackRegistrationClient: the key contains a space, a line break or another character that no key has",
        )
        self._url = _absolute_url(platform_url.rstrip("/"), "platform_url")
        self._credential = credential
        self._uses_app_key = bool(app_key)
        self._http = session or requests.Session()
        self._timeout = timeout_seconds

    def register(self, app: AppRegistration) -> RegistrationResult:
        """Declare the app, and return what the stack made of it.

        Raises :class:`~saas_stack_oidc.errors.RegistrationError` on anything but
        a 2xx, and :class:`ValueError` if the declaration itself is malformed —
        the second is a bug in your code and should be loud.
        """
        payload = app.to_payload()
        try:
            response = self._http.post(
                f"{self._url}/api/v1/apps",
                json=payload,
                headers={"authorization": f"Bearer {self._credential}", "content-type": "application/json"},
                timeout=self._timeout,
            )
        except requests.RequestException as exc:
            raise RegistrationError(f"the stack at {self._url} could not be reached: {exc}") from exc

        try:
            body = response.json()
        except ValueError:
            body = {}
        if response.status_code == 403 and self._uses_app_key:
            raise RegistrationError(
                f"the stack refused this app's own key for app {app.app_id!r} (403): the key lacks the "
                "register scope or belongs to a different app. A key from a first registration carries "
                "the scope; otherwise register once with PLATFORM_ADMIN_KEY.",
                status=403,
                details=body or response.text[:600],
            )
        if not response.ok:
            raise RegistrationError(
                f"the stack returned {response.status_code} for app {app.app_id!r}",
                status=response.status_code,
                details=body or response.text[:600],
            )
        if not isinstance(body, Mapping):
            raise RegistrationError(f"the stack returned a non-object body for app {app.app_id!r}", details=body)
        return RegistrationResult.from_response(body)


def register(
    platform_url: str,
    admin_key: str | None,
    app: AppRegistration,
    *,
    app_key: str | None = None,
    session: requests.Session | None = None,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
) -> RegistrationResult:
    """One-shot :meth:`StackRegistrationClient.register`.

    ``admin_key`` may be ``None`` when ``app_key`` — the app's own key from its
    first registration — is given; the app key is preferred when both are.
    """
    return StackRegistrationClient(
        platform_url, admin_key, app_key=app_key, session=session, timeout_seconds=timeout_seconds
    ).register(app)


def register_in_background(
    platform_url: str,
    admin_key: str | None,
    app: AppRegistration,
    *,
    app_key: str | None = None,
    on_success: Any = None,
    session: requests.Session | None = None,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
) -> threading.Thread:
    """Register without blocking startup, and without being able to fail it.

    A stack that is briefly unreachable must not stop the app from serving: the
    registration is convergent, so the next restart makes the same declaration
    true again. Every failure is logged and swallowed — including a malformed
    declaration, which is logged at ``error`` because it will never converge on
    its own.

    ``on_success`` is called with the :class:`RegistrationResult` on the worker
    thread; that is where an app learns the client secret it did not have at
    construction time (see ``OidcClientConfig.client_secret`` accepting a
    callable).

    Returns the daemon thread, so a test can ``join()`` it. Production code
    should not.
    """

    def run() -> None:
        try:
            result = register(
                platform_url, admin_key, app, app_key=app_key, session=session, timeout_seconds=timeout_seconds
            )
        except ValueError:
            logger.exception("app declaration for %r is invalid; it will never register", app.app_id)
            return
        except Exception:  # registration must never reach the caller
            logger.exception("self-registration with the stack at %s failed; the app is serving anyway", platform_url)
            return
        logger.info(
            "registered with the saas stack: app=%s client=%s new_api_key=%s",
            result.app_id,
            result.client_id,
            result.api_key is not None,
        )
        if on_success is not None:
            try:
                on_success(result)
            except Exception:
                logger.exception("the registration on_success callback raised")

    thread = threading.Thread(target=run, name="saas-stack-registration", daemon=True)
    thread.start()
    return thread


__all__ = [
    "MAIL_LOCALES",
    "MAIL_TEMPLATE_KEYS",
    "AppRegistration",
    "AppleStore",
    "Billing",
    "Consent",
    "CreditPack",
    "CreditPackItem",
    "CreditType",
    "DynamicClientRegistration",
    "Email",
    "Gdpr",
    "GoogleStore",
    "Licensing",
    "MailTemplate",
    "Mcp",
    "McpScope",
    "RegistrationResult",
    "RenewalReminder",
    "Smtp",
    "StackRegistrationClient",
    "StoreProducts",
    "Stores",
    "TemplatePart",
    "Theme",
    "Tier",
    "TierCredit",
    "register",
    "register_in_background",
]
