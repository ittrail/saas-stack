---
title: Overview
nav_order: 1
---

# IT-Trail SaaS Stack

Self-hosted identity, billing, credits and offline licences for a family of SaaS apps.
Applications integrate OIDC and a small REST API; the stack operates Keycloak, Stripe or
Paddle, the customer pages and transactional mail for them.

## Who it is for

This stack is for teams that run more than one SaaS product, or expect to, and want one
account system and one billing integration without giving every application access to the
identity provider or payment provider. It is also useful for a single application that
needs hosted account, consent, plan-management and cancellation pages.

The operator owns the realm, payment account, signing roots, legal documents and SMTP
configuration. Each application owns only its declaration and app-scoped API key.

## What the stack hosts

| Surface | What it covers |
|---|---|
| Sign-in and account | OIDC, SSO, MFA, social login, password reset, sessions and linked identities |
| Consent | Versioned platform and app documents, in the sign-in path, with an audit trail |
| Customer self-service | App hub, plans, orders, cancellation, invoices, credits, export and deletion |
| Operator portal | Apps and keys, users, subscriptions, transactions, realm policy and licence roots |
| Mail | Localized transactional messages with per-app wording and relay configuration |
| Offline licensing | Signed entitlements, grace periods, installation binding and controlled transfers |

![The hosted plan page with synthetic demo data](assets/screenshots/03-plan-en-1280-top.png)

All documentation screenshots use synthetic applications, accounts and transactions.

## Architecture

```text
Your application
  |
  |-- OIDC discovery and code exchange --> Auth Gateway --> Keycloak
  |-- billing and credit API ----------> PayGate -------> Stripe or Paddle
  |-- registration --------------------> Platform API ----> Auth Gateway + PayGate
  |
  `-- optional embedded widgets ------> PayGate public API

Admin Portal ----> hosted sign-in, app hub, account, order and plan pages
Postgres --------> platform, auth and billing data, with separate service roles
Valkey ---------> cache, rate limits and internal events
Caddy + Traefik -> TLS termination, routing and network isolation
```

## Important boundaries

- **Use gateway discovery.** The gateway rewrites the authorization endpoint so sign-in
  passes through app-membership and consent checks. Discovery directly at Keycloak bypasses
  both.
- **Registration is convergent.** An app can declare itself on every boot. Omitted blocks
  keep their stored values; explicit `null` or an empty array clears where documented.
- **Apps do not own realm-wide policy.** Password rules, MFA, identity providers and realm
  self-registration are operator settings.
- **The entitlement is not the subscription row.** Use the entitlement endpoint to combine
  provider subscriptions, one-time purchases, app-store purchases and operator grants.
- **Secrets stay outside images.** `.env` files, provider credentials, API keys and licence
  root passwords must come from the deployment's secret storage.

## Where to go next

| Goal | Guide |
|---|---|
| Install a local, sandbox or production stack | [Installation](install.md) |
| Configure Stripe, Paddle and checkout | [Configuration](configuration.md) |
| Register an application | [App onboarding](onboarding.md) |
| Integrate OIDC and user sessions | [App SDKs](sdks.md), [Authentication and consent](authentication.md) |
| Add billing UI without building it | [Widgets](widgets.md) |
| Handle export, erasure and suspension webhooks | [GDPR integration](gdpr.md) |
| Issue and verify offline licences | [Offline licences](licensing.md) |
| Configure MCP clients and scopes | [MCP authorization](mcp.md) |
| Operate, back up and update the stack | [Operations](operations.md), [Security](security.md) |
| Look up an endpoint | [Platform API](platform-api.md), [Auth Gateway API](auth-gateway-api.md), [PayGate API](paygate-api.md) |
| Contribute or run tests | [Development](development.md) |

The source is available under the [MIT licence](https://github.com/ittrail/saas-stack/blob/main/LICENSE).
