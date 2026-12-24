"""The declaration: its shape, what it may not contain, and how it fails."""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

import pytest
import requests

from saas_stack_oidc import (
    MAIL_LOCALES,
    AppleStore,
    AppRegistration,
    Billing,
    Consent,
    CreditPack,
    CreditPackItem,
    CreditType,
    DynamicClientRegistration,
    Email,
    Gdpr,
    GoogleStore,
    Legal,
    LegalByKind,
    Licensing,
    MailTemplate,
    Mcp,
    McpScope,
    RegistrationError,
    RegistrationResult,
    RenewalReminder,
    Smtp,
    StackRegistrationClient,
    StoreProducts,
    Stores,
    Theme,
    Tier,
    TierCredit,
    register_in_background,
)


def minimal() -> AppRegistration:
    return AppRegistration(
        app_id="demo",
        display_name="Demo",
        redirect_uris=["https://demo.example.test/auth/callback"],
    )


def full() -> AppRegistration:
    return AppRegistration(
        app_id="demo",
        display_name="Demo",
        domain="demo.example.test",
        redirect_uris=["https://demo.example.test/auth/callback"],
        web_origins=["https://demo.example.test"],
        billing=Billing(
            tier_after_registration="free",
            credit_types=[CreditType(id="renders", display_name={"en": "Renders"})],
            tiers=[
                Tier(key="free", display_name={"en": "Free"}, features=[{"en": "1 project"}]),
                Tier(
                    key="pro",
                    display_name={"en": "Pro", "de": "Pro"},
                    monthly_price="19.00",
                    annual_price="190.00",
                    currency="EUR",
                    featured=True,
                    credits=[TierCredit(id="renders", monthly_reload=500, monthly_cap=1000)],
                ),
            ],
            credit_packs=[
                CreditPack(
                    key="pack-100",
                    display_name={"en": "100 renders"},
                    credits=[CreditPackItem(id="renders", amount=100)],
                    price="9.00",
                )
            ],
        ),
        mcp=Mcp(
            resource_url="https://demo.example.test/mcp",
            scopes=[McpScope(name="demo:read", display_name={"en": "View your projects"})],
            dcr=DynamicClientRegistration(enabled=True, max_clients=500, consent_required=True),
        ),
        licensing=Licensing(grace_months=3, plans={"pro": {"seats": 5}}),
        email=Email(
            brand_name="Demo",
            support_email="help@demo.example.test",
            templates={"payment.failed": MailTemplate(subject="We could not take your payment")},
            smtp=Smtp(host="smtp.demo.example.test", from_address="no-reply@demo.example.test"),
        ),
    )


# ── Shape ─────────────────────────────────────────────────────────────────────


def test_minimal_declaration_is_identity_and_redirect_uris_only() -> None:
    assert minimal().to_payload() == {
        "app_id": "demo",
        "display_name": "Demo",
        "auth": {"redirectUris": ["https://demo.example.test/auth/callback"]},
    }


def test_the_full_declaration_matches_the_platform_api_shape() -> None:
    payload = full().to_payload()
    assert payload["app_id"] == "demo"
    assert payload["auth"]["webOrigins"] == ["https://demo.example.test"]
    assert payload["billing"]["tierAfterRegistration"] == "free"
    assert payload["billing"]["tiers"][1] == {
        "key": "pro",
        "displayName": {"en": "Pro", "de": "Pro"},
        "monthlyPrice": "19.00",
        "annualPrice": "190.00",
        "currency": "EUR",
        "credits": [{"id": "renders", "monthlyReload": 500, "monthlyCap": 1000}],
        "featured": True,
    }
    assert payload["mcp"]["dcr"] == {"enabled": True, "maxClients": 500, "consentRequired": True}
    assert payload["licensing"] == {"graceMonths": 3, "plans": {"pro": {"seats": 5}}}
    assert payload["email"]["templates"] == {"payment.failed": {"subject": "We could not take your payment"}}
    assert payload["email"]["smtp"]["from"] == "no-reply@demo.example.test"
    # It has to survive the wire.
    json.dumps(payload)


def test_dcr_trusted_hosts_ride_under_their_wire_name() -> None:
    registration = AppRegistration(
        **BASE,
        mcp=Mcp(
            resource_url="https://demo.example.test/mcp",
            scopes=[McpScope(name="demo:read")],
            dcr=DynamicClientRegistration(enabled=True, trusted_hosts=["agent.example.test", "tools.example.test"]),
        ),
    )
    payload = registration.to_payload()
    assert payload["mcp"]["dcr"] == {"enabled": True, "trustedHosts": ["agent.example.test", "tools.example.test"]}
    json.dumps(payload)


def test_unset_dcr_trusted_hosts_are_omitted_not_nulled() -> None:
    """The stack's schema refuses a null for an optional field."""
    dcr = full().to_payload()["mcp"]["dcr"]
    assert "trustedHosts" not in dcr
    assert None not in dcr.values()


def test_tier_order_is_declaration_order() -> None:
    keys = [t["key"] for t in full().to_payload()["billing"]["tiers"]]
    assert keys == ["free", "pro"]


def test_a_free_tier_declares_no_amount() -> None:
    """A tier with no amount creates no product in the payment processor."""
    free = full().to_payload()["billing"]["tiers"][0]
    assert "monthlyPrice" not in free
    assert "annualPrice" not in free


def test_unset_blocks_are_omitted_not_nulled() -> None:
    """Convergence MERGES: a null would erase what the app never mentioned."""
    payload = minimal().to_payload()
    assert "licensing" not in payload
    assert "billing" not in payload
    assert "email" not in payload
    assert "mcp" not in payload
    assert None not in payload.values()


def test_realm_wide_settings_cannot_be_declared() -> None:
    """Identity providers, password policy, MFA and realm registration are the
    operator's, shared with every other app. There is no field for them."""
    fields = set(AppRegistration.__dataclass_fields__)
    assert not fields & {
        "identity_providers",
        "identityProviders",
        "password_policy",
        "mfa",
        "registration_enabled",
    }
    assert "identityProviders" not in json.dumps(full().to_payload())


def test_a_tier_cannot_carry_a_provider_price_id() -> None:
    assert not set(Tier.__dataclass_fields__) & {"price_id", "priceId", "stripe_price_id", "paddle_price_id"}
    with pytest.raises(ValueError, match="decimal AMOUNT"):
        Tier(key="pro", display_name={"en": "Pro"}, monthly_price="price_1QabcDEF").to_payload()


# ── Validation ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("app_id", ["", "A", "-demo", "demo-", "demo_app", "Demo", "x" * 51])
def test_bad_app_ids_are_refused(app_id: str) -> None:
    with pytest.raises(ValueError, match="app_id"):
        AppRegistration(app_id=app_id, display_name="D", redirect_uris=["https://d.test/cb"]).to_payload()


def test_at_least_one_redirect_uri_is_required() -> None:
    with pytest.raises(ValueError, match="redirect URI"):
        AppRegistration(app_id="demo", display_name="D", redirect_uris=[]).to_payload()


def test_a_relative_redirect_uri_is_refused() -> None:
    with pytest.raises(ValueError, match="absolute http"):
        AppRegistration(app_id="demo", display_name="D", redirect_uris=["/auth/callback"]).to_payload()


def test_auth_carries_where_a_sign_out_lands_and_where_a_sign_in_starts() -> None:
    payload = AppRegistration(
        app_id="demo",
        display_name="D",
        redirect_uris=["https://d.test/cb"],
        post_logout_redirect_uris=["https://d.test/signed-out"],
        initiate_login_uri="https://d.test/login",
    ).to_payload()
    assert payload["auth"]["postLogoutRedirectUris"] == ["https://d.test/signed-out"]
    assert payload["auth"]["initiateLoginUri"] == "https://d.test/login"

    # Unset, both stay OFF the wire: an omitted post-logout list keeps
    # Keycloak's "+", and the stack's schema is strict about keys.
    bare = AppRegistration(app_id="demo", display_name="D", redirect_uris=["https://d.test/cb"]).to_payload()
    assert "postLogoutRedirectUris" not in bare["auth"]
    assert "initiateLoginUri" not in bare["auth"]


@pytest.mark.parametrize(
    "field,value",
    [("post_logout_redirect_uris", ["/signed-out"]), ("initiate_login_uri", "javascript:alert(1)")],
)
def test_a_relative_sign_out_landing_or_sign_in_start_is_refused(field: str, value: Any) -> None:
    with pytest.raises(ValueError, match="absolute http"):
        AppRegistration(
            app_id="demo", display_name="D", redirect_uris=["https://d.test/cb"], **{field: value}
        ).to_payload()


def test_default_tier_must_be_one_of_the_declared_tiers() -> None:
    with pytest.raises(ValueError, match="tier_after_registration"):
        Billing(tiers=[Tier(key="free", display_name={"en": "Free"})], tier_after_registration="pro").to_payload()


def test_duplicate_tier_keys_are_refused() -> None:
    with pytest.raises(ValueError, match="duplicate tier keys"):
        Billing(tiers=[Tier(key="a", display_name={"en": "A"}), Tier(key="a", display_name={"en": "A"})]).to_payload()


def test_currency_must_be_an_iso_code() -> None:
    with pytest.raises(ValueError, match="3-letter"):
        Tier(key="pro", display_name={"en": "Pro"}, monthly_price="9.00", currency="Euro").to_payload()


def test_a_tier_needs_a_localised_name() -> None:
    with pytest.raises(ValueError, match="display_name"):
        Tier(key="pro", display_name={}).to_payload()


def test_mcp_needs_a_scope_and_an_absolute_resource() -> None:
    with pytest.raises(ValueError, match="at least one scope"):
        Mcp(resource_url="https://d.test/mcp", scopes=[]).to_payload()
    with pytest.raises(ValueError, match="absolute http"):
        Mcp(resource_url="/mcp", scopes=[McpScope(name="r")]).to_payload()


def test_an_unknown_mail_template_is_refused() -> None:
    with pytest.raises(ValueError, match="not a stack mail template"):
        Email(templates={"invented.mail": MailTemplate(subject="x")}).to_payload()


def test_an_empty_mail_override_is_refused() -> None:
    with pytest.raises(ValueError, match="at least one of"):
        MailTemplate().to_payload()


def test_grace_months_has_a_ceiling() -> None:
    with pytest.raises(ValueError, match="grace_months"):
        Licensing(grace_months=61).to_payload()


def test_smtp_password_may_be_omitted_to_keep_the_stored_one() -> None:
    payload = Smtp(host="h", from_address="a@b.test").to_payload()
    assert "password" not in payload


# ── The client ────────────────────────────────────────────────────────────────


class RecordingSession:
    def __init__(self, status: int = 201, body: Any = None) -> None:
        self.status = status
        self.body = body if body is not None else {}
        self.calls: list[tuple[str, dict[str, Any], dict[str, str]]] = []
        self.raises: Exception | None = None

    def post(self, url: str, *, json: Any = None, headers: Any = None, timeout: Any = None):
        del timeout
        if self.raises:
            raise self.raises
        self.calls.append((url, json, headers))
        response = requests.Response()
        response.status_code = self.status
        response._content = __import__("json").dumps(self.body).encode()
        return response


def test_register_posts_to_the_apps_endpoint_with_the_admin_key() -> None:
    session = RecordingSession(
        201,
        {
            "appId": "demo",
            "status": "active",
            "apiKey": "ssk_test_x",
            "auth": {"client": {"clientId": "demo-app", "secret": "sh"}},
        },
    )
    result = StackRegistrationClient("https://platform.test/", "adminkey", session=session).register(minimal())

    url, body, headers = session.calls[0]
    assert url == "https://platform.test/api/v1/apps"
    assert headers["authorization"] == "Bearer adminkey"
    assert body == minimal().to_payload()
    assert result == RegistrationResult(
        app_id="demo",
        client_id="demo-app",
        client_secret="sh",
        api_key="ssk_test_x",
        status="active",
        raw=result.raw,
    )


def test_a_converging_registration_returns_no_new_api_key() -> None:
    session = RecordingSession(201, {"appId": "demo", "auth": {"client": {"clientId": "demo-app", "secret": "sh"}}})
    result = StackRegistrationClient("https://platform.test", "k", session=session).register(minimal())
    assert result.api_key is None
    assert result.client_secret == "sh"


def test_a_refusal_carries_the_status_and_the_body() -> None:
    session = RecordingSession(400, {"error": {"message": "Invalid app configuration"}})
    with pytest.raises(RegistrationError) as excinfo:
        StackRegistrationClient("https://platform.test", "k", session=session).register(minimal())
    assert excinfo.value.status == 400
    assert "Invalid app configuration" in str(excinfo.value.details)


def test_an_unreachable_stack_is_a_registration_error() -> None:
    import requests

    session = RecordingSession()
    session.raises = requests.ConnectionError("no route to host")
    with pytest.raises(RegistrationError, match="could not be reached"):
        StackRegistrationClient("https://platform.test", "k", session=session).register(minimal())


def test_a_credential_is_required() -> None:
    with pytest.raises(ValueError, match=r"app_key.*admin_key"):
        StackRegistrationClient("https://platform.test", "")
    with pytest.raises(ValueError, match=r"app_key.*admin_key"):
        StackRegistrationClient("https://platform.test")


def test_the_app_key_is_preferred_over_the_admin_key() -> None:
    session = RecordingSession(201, {"appId": "demo", "status": "active"})
    both = StackRegistrationClient("https://platform.test", "the-admin-key", app_key="ssk_test_own", session=session)
    both.register(minimal())
    assert session.calls[0][2]["authorization"] == "Bearer ssk_test_own"

    alone = RecordingSession(201, {"appId": "demo", "status": "active"})
    StackRegistrationClient("https://platform.test", app_key="ssk_test_own", session=alone).register(minimal())
    assert alone.calls[0][2]["authorization"] == "Bearer ssk_test_own"


def test_a_403_on_the_app_key_names_the_register_scope() -> None:
    session = RecordingSession(403, {"error": "REGISTER_SCOPE_REQUIRED"})
    with pytest.raises(RegistrationError, match="register scope"):
        StackRegistrationClient("https://platform.test", app_key="ssk_test_old", session=session).register(minimal())


class StackAdapter(requests.adapters.BaseAdapter):
    """The stack behind a real session, which checks headers as it does in production."""

    def __init__(self) -> None:
        super().__init__()
        self.sent: list[requests.PreparedRequest] = []

    def send(self, request, **_: Any) -> requests.Response:
        self.sent.append(request)
        response = requests.Response()
        response.status_code = 200
        response._content = b"{}"
        return response

    def close(self) -> None:
        pass


@pytest.mark.parametrize("ending", ["\n", "\r\n", " "])
def test_a_key_read_from_a_file_works_with_the_line_break_at_its_end(ending: str) -> None:
    for which in ("app_key", "admin_key"):
        session = requests.Session()
        session.mount("https://", stack := StackAdapter())
        key = f"ssk_test_made_up{ending}"
        StackRegistrationClient("https://platform.test", **{which: key}, session=session).register(minimal())
        assert stack.sent[0].headers["authorization"] == "Bearer ssk_test_made_up"


@pytest.mark.parametrize(
    "key", ["ssk_test_made\nup", "ssk_test_made\r\nx: up", "ssk_test_made up", "ssk_test_made\u20acup"]
)
def test_a_key_that_is_none_is_refused_without_repeating_it(key: str, caplog: pytest.LogCaptureFixture) -> None:
    session = requests.Session()
    session.mount("https://", StackAdapter())
    register_in_background("https://platform.test", None, minimal(), app_key=key, session=session).join(10)
    assert "key" in caplog.text
    assert "made" not in caplog.text


def test_the_declaration_carries_theme_gdpr_and_consents() -> None:
    payload = AppRegistration(
        app_id="demo",
        display_name="Demo",
        redirect_uris=["https://demo.example.test/auth/callback"],
        theme=Theme(primary_color="#123456", logo_url="https://demo.example.test/logo.png", display_name="Demo"),
        gdpr=Gdpr(
            delete_user_url="https://demo.example.test/gdpr/delete",
            export_user_data_url="https://demo.example.test/gdpr/export",
            suspend_user_url="https://demo.example.test/gdpr/suspend",
            webhook_secret="s" * 40,
        ),
        consents=[
            Consent(key="terms", version="2026-09-08", url="https://demo.example.test/terms"),
            Consent(key="dpa", version="1", url="https://demo.example.test/dpa", title={"en": "DPA"}, required=True),
        ],
    ).to_payload()
    assert payload["theme"] == {
        "primaryColor": "#123456",
        "logoUrl": "https://demo.example.test/logo.png",
        "displayName": "Demo",
    }
    assert payload["gdpr"] == {
        "deleteUserUrl": "https://demo.example.test/gdpr/delete",
        "exportUserDataUrl": "https://demo.example.test/gdpr/export",
        "suspendUserUrl": "https://demo.example.test/gdpr/suspend",
        "webhookSecret": "s" * 40,
    }
    assert payload["consents"] == [
        {"key": "terms", "version": "2026-09-08", "url": "https://demo.example.test/terms"},
        {
            "key": "dpa",
            "version": "1",
            "url": "https://demo.example.test/dpa",
            "title": {"en": "DPA"},
            "required": True,
        },
    ]


BASE = {"app_id": "demo", "display_name": "Demo", "redirect_uris": ["https://demo.example.test/auth/callback"]}
GDPR_URLS = {"delete_user_url": "https://demo.example.test/d", "export_user_data_url": "https://demo.example.test/e"}


def test_an_empty_consents_list_reaches_the_stack_and_an_omitted_one_does_not() -> None:
    assert AppRegistration(**BASE, consents=[]).to_payload()["consents"] == []
    assert "consents" not in AppRegistration(**BASE).to_payload()


def test_gdpr_and_consent_declarations_are_checked() -> None:
    base = BASE
    urls = GDPR_URLS
    assert AppRegistration(**base, gdpr=Gdpr(**urls)).to_payload()["gdpr"].keys() == {
        "deleteUserUrl",
        "exportUserDataUrl",
    }
    with pytest.raises(ValueError, match="suspend_user_url"):
        AppRegistration(**base, gdpr=Gdpr(**urls, suspend_user_url="/relative")).to_payload()
    with pytest.raises(ValueError, match="at least 32"):
        AppRegistration(**base, gdpr=Gdpr(**urls, webhook_secret="short")).to_payload()
    with pytest.raises(ValueError, match="lowercase"):
        AppRegistration(
            **base, consents=[Consent(key="Terms", version="1", url="https://demo.example.test/t")]
        ).to_payload()
    with pytest.raises(ValueError, match="duplicate"):
        AppRegistration(
            **base,
            consents=[
                Consent(key="terms", version="1", url="https://demo.example.test/t"),
                Consent(key="terms", version="2", url="https://demo.example.test/t2"),
            ],
        ).to_payload()


def _stack_mail_template_keys() -> tuple[str, ...]:
    # The stack's own list, read from the repository: a key the SDK lacks is an
    # override the platform API would take and the SDK refuses before sending it.
    source = (Path(__file__).resolve().parents[3] / "packages/shared/src/mail-templates.ts").read_text("utf-8")
    found = re.search(r"MAIL_TEMPLATE_KEYS = \[(.*?)\] as const", source, re.S)
    assert found, "MAIL_TEMPLATE_KEYS not found in packages/shared/src/mail-templates.ts"
    code = "\n".join(re.sub(r"//.*", "", line) for line in found.group(1).splitlines())
    return tuple(re.findall(r"'([^']+)'", code))


def test_the_mail_template_keys_are_the_ones_the_stack_ships() -> None:
    from saas_stack_oidc import MAIL_TEMPLATE_KEYS

    assert _stack_mail_template_keys() == MAIL_TEMPLATE_KEYS
    assert "welcome" not in MAIL_TEMPLATE_KEYS
    assert MAIL_LOCALES == ("en", "de", "fr", "es")


# ── Consumer commerce (docs/paygate-api.md) ──
#
# The fields the platform API learnt on 2026-10-23. A registrar that dropped
# them would make an unlisted promotion tier PUBLIC, without a word; one that
# sent them under the wrong name is a 400, because the schema is strict.

TIERS = [
    Tier(key="free", display_name={"en": "Free"}),
    Tier(
        key="alles", display_name={"en": "All"}, monthly_price="5.99", annual_price="49.99", one_time_price="149.99"
    ),
    Tier(key="alles-code", display_name={"en": "All (code)"}, annual_price="24.99", listed=False),
]


def apple(**overrides: Any) -> AppleStore:
    fields: dict[str, Any] = {
        "bundle_id": "test.demo.app",
        "issuer_id": "issuer-uuid",
        "key_id": "KEY123",
        "private_key": "-----BEGIN PRIVATE KEY-----apple",
        "app_apple_id": 1234567890,
        "environment": "sandbox",
        "products": {"alles": StoreProducts(monthly="alles.monthly", yearly="alles.yearly", once="alles.once")},
    }
    fields.update(overrides)
    return AppleStore(**fields)


def google(**overrides: Any) -> GoogleStore:
    fields: dict[str, Any] = {
        "package_name": "test.demo.app",
        "service_account_json": '{"type":"service_account"}',
        "pubsub_audience": "https://demo.example.test/push",
        "push_token": "push-secret",
        "products": {"alles-code": StoreProducts(yearly="alles_code_yearly")},
    }
    fields.update(overrides)
    return GoogleStore(**fields)


def test_a_tier_carries_its_one_time_price_and_whether_it_is_listed_billing_its_reminder_and_webhook() -> None:
    payload = AppRegistration(
        **BASE,
        billing=Billing(
            tier_after_registration="free",
            renewal_reminder=RenewalReminder(yearly_days=14, monthly_days=0),
            entitlement_webhook_url="https://demo.example.test/hooks/entitlement",
            tiers=TIERS,
        ),
    ).to_payload()
    billing = payload["billing"]
    # 0 is "off", not "unset": it must reach the stack.
    assert billing["renewalReminder"] == {"yearlyDays": 14, "monthlyDays": 0}
    assert billing["entitlementWebhookUrl"] == "https://demo.example.test/hooks/entitlement"
    assert billing["tiers"][1]["oneTimePrice"] == "149.99"
    assert billing["tiers"][2]["listed"] is False
    assert "listed" not in billing["tiers"][1], "an unset flag is left to the stack default"
    json.dumps(payload)


def test_unset_commerce_fields_are_omitted_not_nulled() -> None:
    payload = AppRegistration(
        **BASE,
        billing=Billing(tiers=[Tier(key="pro", display_name={"en": "Pro"}, monthly_price="6.00")]),
        email=Email(brand_name="Demo"),
        consents=[Consent(key="terms", version="1", url="https://demo.example.test/t")],
    ).to_payload()
    assert "renewalReminder" not in payload["billing"]
    assert "entitlementWebhookUrl" not in payload["billing"]
    assert "oneTimePrice" not in payload["billing"]["tiers"][0]
    assert "listed" not in payload["billing"]["tiers"][0]
    assert "defaultLocale" not in payload["email"]
    assert "documentUrl" not in payload["consents"][0]
    assert "stores" not in payload
    assert "null" not in json.dumps(payload)
    assert RenewalReminder(yearly_days=30).to_payload() == {"yearlyDays": 30}


@pytest.mark.parametrize(
    "reminder,field",
    [
        (RenewalReminder(yearly_days=120), "yearly_days"),
        (RenewalReminder(yearly_days=-1), "yearly_days"),
        (RenewalReminder(monthly_days=28), "monthly_days"),
        (RenewalReminder(monthly_days=True), "monthly_days"),  # type: ignore[arg-type]
    ],
)
def test_a_reminder_outside_what_the_stack_accepts_is_refused(reminder: RenewalReminder, field: str) -> None:
    with pytest.raises(ValueError, match=f"RenewalReminder.{field}"):
        AppRegistration(**BASE, billing=Billing(renewal_reminder=reminder)).to_payload()


def test_the_reminder_bounds_themselves_are_accepted() -> None:
    assert RenewalReminder(yearly_days=90, monthly_days=27).to_payload() == {"yearlyDays": 90, "monthlyDays": 27}


def test_a_relative_entitlement_webhook_and_a_one_time_price_id_are_refused() -> None:
    with pytest.raises(ValueError, match="entitlement_webhook_url"):
        Billing(entitlement_webhook_url="/hooks/entitlement").to_payload()
    with pytest.raises(ValueError, match="decimal AMOUNT"):
        Tier(key="pro", display_name={"en": "Pro"}, one_time_price="price_1Abc").to_payload()


def test_mail_the_app_language_and_a_template_part_per_language() -> None:
    payload = Email(
        default_locale="de",
        templates={
            "subscription.started": MailTemplate(subject={"de": "Willkommen", "en": "Welcome"}, text="All languages"),
            "purchase.lifetime": MailTemplate(subject="Yours for good"),
        },
    ).to_payload()
    assert payload["defaultLocale"] == "de"
    assert payload["templates"]["subscription.started"] == {
        "subject": {"de": "Willkommen", "en": "Welcome"},
        "text": "All languages",
    }
    # On the wire a part is a JSON string or a JSON object, nothing else.
    wire = json.loads(json.dumps(payload))
    assert isinstance(wire["templates"]["subscription.started"]["subject"], dict)
    assert isinstance(wire["templates"]["subscription.started"]["text"], str)
    assert wire["templates"]["purchase.lifetime"] == {"subject": "Yours for good"}


@pytest.mark.parametrize(
    "email,match",
    [
        (Email(default_locale="it"), "default_locale"),
        (Email(templates={"subscription.started": MailTemplate(subject={"it": "x"})}), "per-language"),
        (Email(templates={"subscription.started": MailTemplate(html={})}), "per-language"),
        (Email(templates={"subscription.started": MailTemplate(text={"de": "x", "pt": "y"})}), "per-language"),
        (Email(templates={"subscription.started": MailTemplate()}), "at least one of"),
    ],
)
def test_mail_languages_the_stack_does_not_ship_are_refused(email: Email, match: str) -> None:
    with pytest.raises(ValueError, match=match):
        AppRegistration(**BASE, email=email).to_payload()


def test_a_consent_document_can_name_the_file_the_confirmation_attaches_https_only() -> None:
    doc = Consent(
        key="terms",
        version="3",
        url="https://demo.example.test/agb",
        document_url="https://demo.example.test/agb-v3.pdf",
    )
    assert AppRegistration(**BASE, consents=[doc]).to_payload()["consents"][0]["documentUrl"] == (
        "https://demo.example.test/agb-v3.pdf"
    )
    with pytest.raises(ValueError, match="document_url must be https"):
        Consent(
            key="terms",
            version="3",
            url="https://demo.example.test/agb",
            document_url="http://demo.example.test/agb.pdf",
        ).to_payload()


def test_the_apps_own_checkout_wording_rides_under_its_wire_names() -> None:
    legal = Legal(
        checkout_waiver=LegalByKind(
            subscription={"de": "Ihr Widerrufsrecht bleibt bestehen."},
            payment="https://demo.example.test/legal/waiver-{lang}.txt",
        ),
        terms_line={"de": "Ich habe die [AGB]({url}) gelesen."},
        model_form={"en": "To {legalName}"},
    )
    assert AppRegistration(**BASE, legal=legal).to_payload()["legal"] == {
        "checkoutWaiver": {
            "subscription": {"de": "Ihr Widerrufsrecht bleibt bestehen."},
            "payment": "https://demo.example.test/legal/waiver-{lang}.txt",
        },
        "termsLine": {"de": "Ich habe die [AGB]({url}) gelesen."},
        "modelForm": {"en": "To {legalName}"},
    }


@pytest.mark.parametrize(
    ("legal", "match"),
    [
        (Legal(terms_line={"de": "Ohne Link."}), "must contain"),
        (Legal(checkout_waiver=LegalByKind(subscription={"de": "x" * 1201})), "1200"),
        (Legal(checkout_waiver=LegalByKind(payment="http://demo.example.test/w.txt")), "https URL"),
        (Legal(model_form={"it": "Modulo"}), "not one of"),
        (Legal(model_form={}), "at least one"),
    ],
)
def test_legal_wording_the_stack_would_refuse_is_refused(legal: Legal, match: str) -> None:
    with pytest.raises(ValueError, match=match):
        AppRegistration(**BASE, legal=legal).to_payload()


def test_the_stores_block_rides_under_its_wire_names() -> None:
    payload = AppRegistration(
        **BASE, billing=Billing(tiers=TIERS), stores=Stores(apple=apple(), google=google())
    ).to_payload()
    assert payload["stores"] == {
        "apple": {
            "bundleId": "test.demo.app",
            "issuerId": "issuer-uuid",
            "keyId": "KEY123",
            "privateKey": "-----BEGIN PRIVATE KEY-----apple",
            "appAppleId": 1234567890,
            "environment": "sandbox",
            "products": {"alles": {"monthly": "alles.monthly", "yearly": "alles.yearly", "once": "alles.once"}},
        },
        "google": {
            "packageName": "test.demo.app",
            "serviceAccountJson": '{"type":"service_account"}',
            "pubsubAudience": "https://demo.example.test/push",
            "pushToken": "push-secret",
            "products": {"alles-code": {"yearly": "alles_code_yearly"}},
        },
    }
    json.dumps(payload)


def test_omitted_store_secrets_keep_the_stored_ones() -> None:
    payload = Stores(
        apple=AppleStore(bundle_id="b", issuer_id="i", key_id="k"),
        google=GoogleStore(package_name="p"),
    ).to_payload()
    assert payload == {
        "apple": {"bundleId": "b", "issuerId": "i", "keyId": "k", "products": {}},
        "google": {"packageName": "p", "products": {}},
    }
    assert "google" not in Stores(apple=AppleStore(bundle_id="b", issuer_id="i", key_id="k")).to_payload()


@pytest.mark.parametrize(
    "stores,match",
    [
        (Stores(apple=apple(bundle_id=" ")), "AppleStore.bundle_id"),
        (Stores(apple=apple(issuer_id="")), "AppleStore.issuer_id"),
        (Stores(apple=apple(key_id="")), "AppleStore.key_id"),
        (Stores(apple=apple(environment="staging")), "production"),
        (Stores(google=google(package_name="")), "GoogleStore.package_name"),
        (Stores(google=google(products={"alles": StoreProducts()})), "at least one of monthly, yearly, once"),
        (
            Stores(apple=apple(products={"gold": StoreProducts(yearly="gold.yearly")})),
            "not one of the declared tiers",
        ),
    ],
)
def test_a_malformed_store_is_refused(stores: Stores, match: str) -> None:
    with pytest.raises(ValueError, match=match):
        AppRegistration(**BASE, billing=Billing(tiers=TIERS), stores=stores).to_payload()


def test_store_products_are_not_checked_against_tiers_the_declaration_does_not_carry() -> None:
    payload = AppRegistration(
        **BASE, stores=Stores(apple=apple(products={"gold": StoreProducts(once="g")}))
    ).to_payload()
    assert payload["stores"]["apple"]["products"] == {"gold": {"once": "g"}}


def test_store_secrets_never_reach_a_repr_or_a_refusal() -> None:
    stores = Stores(apple=apple(), google=google())
    printed = repr(AppRegistration(**BASE, stores=stores))
    for secret in ("BEGIN PRIVATE KEY", "service_account", "push-secret"):
        assert secret not in printed
    with pytest.raises(ValueError) as excinfo:
        Stores(apple=apple(key_id="")).to_payload()
    assert "BEGIN PRIVATE KEY" not in str(excinfo.value)


# ── Never block startup ───────────────────────────────────────────────────────


def test_background_registration_swallows_an_unreachable_stack(caplog) -> None:
    import requests

    session = RecordingSession()
    session.raises = requests.ConnectionError("no route to host")
    with caplog.at_level(logging.ERROR):
        register_in_background("https://platform.test", "k", minimal(), session=session).join(timeout=5)
    assert "serving anyway" in caplog.text


def test_background_registration_swallows_a_malformed_declaration(caplog) -> None:
    bad = AppRegistration(app_id="Demo!", display_name="D", redirect_uris=["https://d.test/cb"])
    with caplog.at_level(logging.ERROR):
        register_in_background("https://platform.test", "k", bad, session=RecordingSession()).join(timeout=5)
    assert "will never register" in caplog.text


def test_background_registration_hands_the_secret_to_the_app() -> None:
    session = RecordingSession(201, {"appId": "demo", "auth": {"client": {"clientId": "demo-app", "secret": "sh"}}})
    learned: list[RegistrationResult] = []
    register_in_background("https://platform.test", "k", minimal(), session=session, on_success=learned.append).join(
        timeout=5
    )
    assert learned[0].client_secret == "sh"


def test_a_raising_callback_cannot_take_the_app_down(caplog) -> None:
    session = RecordingSession(201, {"appId": "demo"})

    def boom(_: RegistrationResult) -> None:
        raise RuntimeError("kaboom")

    with caplog.at_level(logging.ERROR):
        register_in_background("https://platform.test", "k", minimal(), session=session, on_success=boom).join(
            timeout=5
        )
    assert "on_success callback raised" in caplog.text
