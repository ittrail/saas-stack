# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, through GitHub: open the
[Security tab](https://github.com/ittrail/saas-stack/security) of this repository and
choose **Report a vulnerability**. Only the maintainers see the report.

Please do not open a public issue for anything you believe is exploitable, and do not send
details by mail.

A useful report says:

- the release you tested (the tag, or the image digests from its `compose.yaml`), or the
  commit when you built from source;
- the affected component: a service, the admin portal, a package or widget, an SDK, the
  Compose file, the Caddy or Traefik configuration, or the Keycloak theme;
- which settings matter, for example `BILLING_PROVIDER`, `ENVIRONMENT` or the MCP and
  consent settings;
- what you did, what happened and what you expected, with the role you had: anonymous, a
  customer, an application with its app key, or the operator.

Leave real customer data, passwords, keys and tokens out of the report. You will receive an
acknowledgement within three working days and a status update at least every two weeks
until resolution.

## Which versions get fixes

The newest release. A fix ships as a new release, with its own images and `compose.yaml`;
[Upgrading](docs/upgrading.md) describes the move. Older releases get no fixes.

## Disclosure

We use coordinated disclosure. A fix is developed privately and published as a new
release; the reporter is credited in the release notes if they wish. We ask for 90 days
from acknowledgement before public disclosure, or less once the fix has shipped. If a fix
takes longer, we explain why and agree on a date.

## Scope

In scope: the three services, the admin portal, the packages and widgets, the Node.js OIDC
client and the Go, Python and .NET SDKs, `deploy/compose.yaml` with its Caddy and Traefik
configuration, the Keycloak theme, and the scripts in this repository.

Out of scope: vulnerabilities in Keycloak, Postgres, Valkey, Traefik, Caddy or the payment
providers themselves (report those upstream), denial of service through request volume
alone, and findings that already require the `PLATFORM_ADMIN_KEY` or access to the host.

[`docs/security.md`](docs/security.md) documents the intended trust boundaries and the
deployment checklist.
