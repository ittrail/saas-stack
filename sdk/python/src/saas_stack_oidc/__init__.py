"""``saas-stack-oidc`` — the IT-Trail SaaS Stack's sign-in and self-registration for Python.

Two things, so a Python app writes neither:

- **Sign-in.** :class:`OidcClient` — discovery with the issuer checked, an
  authorization URL carrying ``state``, ``nonce`` and PKCE ``S256``, one-shot
  callback handling, real ID-token validation, refresh and RP-initiated logout.
  The cryptography is Authlib's; see the README section "What is wrapped".
- **Self-registration.** :func:`register_in_background` — a convergent
  ``POST /api/v1/apps`` that is safe on every boot, never blocks startup, and
  declares only what the app itself owns.

Plus the helpers an integrated app always ends up writing: ``app_access``,
``has_app_access``, ``realm_roles``, and the ``account_url``/``plan_url``/
``cancel_url``/``delete_account_url`` links that replace the account, billing,
cancellation and deletion screens the app does not build.

The API deliberately mirrors ``@saas-stack/oidc`` (Node) name for name, in
Python spelling, so the SDKs read as siblings.
"""

from __future__ import annotations

from .claims import (
    APP_ACCESS_PREFIX,
    app_access,
    client_roles,
    decode_jwt_payload,
    has_app_access,
    is_expiring,
    read_user,
    realm_roles,
)
from .client import (
    DEFAULT_ID_TOKEN_ALGORITHMS,
    DEFAULT_SCOPE,
    OidcClient,
    OidcClientConfig,
)
from .errors import OIDC_ERROR_CODES, OidcError, OidcErrorCode, RegistrationError
from .registration import (
    LEGAL_LANGUAGES,
    MAIL_LOCALES,
    MAIL_TEMPLATE_KEYS,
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
    LegalText,
    Licensing,
    MailTemplate,
    Mcp,
    McpScope,
    RegistrationResult,
    RenewalReminder,
    Smtp,
    StackRegistrationClient,
    StoreProducts,
    Stores,
    TemplatePart,
    Theme,
    Tier,
    TierCredit,
    register,
    register_in_background,
)
from .store import (
    CookieTransactionStore,
    MappingTransactionStore,
    MemoryTransactionStore,
    TransactionStore,
    mapping_store,
)
from .types import (
    AuthorizationRequest,
    IdTokenClaims,
    LoginResult,
    LoginTransaction,
    OidcMetadata,
    StackUser,
    TokenSet,
)
from .urls import account_url, cancel_url, delete_account_url, plan_url, safe_return_to

__version__ = "1.0.0"

__all__ = [
    "APP_ACCESS_PREFIX",
    "DEFAULT_ID_TOKEN_ALGORITHMS",
    "DEFAULT_SCOPE",
    "LEGAL_LANGUAGES",
    "MAIL_LOCALES",
    "MAIL_TEMPLATE_KEYS",
    "OIDC_ERROR_CODES",
    "AppRegistration",
    "AppleStore",
    "AuthorizationRequest",
    "Billing",
    "Consent",
    "CookieTransactionStore",
    "CreditPack",
    "CreditPackItem",
    "CreditType",
    "DynamicClientRegistration",
    "Email",
    "Gdpr",
    "GoogleStore",
    "IdTokenClaims",
    "Legal",
    "LegalByKind",
    "LegalText",
    "Licensing",
    "LoginResult",
    "LoginTransaction",
    "MailTemplate",
    "MappingTransactionStore",
    "Mcp",
    "McpScope",
    "MemoryTransactionStore",
    "OidcClient",
    "OidcClientConfig",
    "OidcError",
    "OidcErrorCode",
    "OidcMetadata",
    "RegistrationError",
    "RegistrationResult",
    "RenewalReminder",
    "Smtp",
    "StackRegistrationClient",
    "StackUser",
    "StoreProducts",
    "Stores",
    "TemplatePart",
    "Theme",
    "Tier",
    "TierCredit",
    "TokenSet",
    "TransactionStore",
    "__version__",
    "account_url",
    "app_access",
    "cancel_url",
    "client_roles",
    "decode_jwt_payload",
    "delete_account_url",
    "has_app_access",
    "is_expiring",
    "mapping_store",
    "plan_url",
    "read_user",
    "realm_roles",
    "register",
    "register_in_background",
    "safe_return_to",
]
