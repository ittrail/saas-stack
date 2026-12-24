---
title: GDPR integration
nav_order: 12
---

# GDPR Integration Guide for SaaS Apps

This guide explains how SaaS applications built on the IT-Trail SaaS Stack can integrate with the platform's GDPR compliance features (account deletion and data export).

## Overview

The SaaS Stack provides centralized GDPR orchestration:

- **Data Export (GDPR Art. 20)**: The platform collects the Keycloak identity, the consent records, and — for **every app the person is a member of** — that app's own data and everything PayGate holds for it, returning one combined JSON export.
- **Account Deletion (GDPR Art. 17)**: The platform calls **every member app's** delete endpoint (each signed with that app's own secret), erases every app's PayGate rows, erases the consent records, and only then removes the user from Keycloak. If any app's deletion fails, or PayGate cannot erase, the identity is left in place to prevent orphaned personal data; the caller gets a `502` naming the step and the apps that did succeed, and gives the order again. An app the account shows no membership of is asked too, but does not hold up the deletion; until it has confirmed, the platform lists it as open and the order can be given again for it.

**One request, every app.** In shared-realm mode a user is one identity for every app on the stack. An erasure ordered through app A therefore also reaches apps B and C — the person's data must not survive in another app's database under a user id that no longer resolves. That is why your delete endpoint has to be **idempotent** (below): on a retry after another app failed, you will be asked again for a user you already deleted.

**Your app must implement two HTTP endpoints** that the platform calls when an admin triggers export or deletion from the dashboard, or when the person exercises their rights through any app they use. **A third is optional and strongly recommended**: the [suspension webhook](#suspend-user-endpoint-optional), which tells your app when the operator suspends an abusive account — the stack ends the person's Keycloak sessions, but only your app can end the sessions it issued itself.

**Where the endpoints may live.** The platform calls them from inside the stack's network, so the URL is checked before every call: `http(s)` only, no credentials in the URL, a hostname that resolves to a **public** address (loopback, RFC 1918, link-local, CGNAT, ULA and their IPv6 spellings are refused), and the connection is made to the very address that was checked — a name that resolves differently a moment later does not get a different connection. **Redirects are not followed**: a `301`/`302`/`307`/`308` from your endpoint is a failed call, so point the URL at the handler itself. On a laptop stack, where every `*.localtest.me` name is `127.0.0.1`, the operator sets `GDPR_WEBHOOK_ALLOW_PRIVATE=true`; nothing else changes.

## Bootstrap Configuration

When onboarding your app via `POST /api/v1/apps`, include the `gdpr` section:

```json
{
  "app_id": "my-app",
  "display_name": "My App",
  "auth": { ... },
  "gdpr": {
    "deleteUserUrl": "https://my-app.example.com/api/gdpr/delete-user",
    "exportUserDataUrl": "https://my-app.example.com/api/gdpr/export-user",
    "suspendUserUrl": "https://my-app.example.com/api/gdpr/suspend-user",
    "webhookSecret": "a-random-string-of-at-least-32-characters"
  }
}
```

| Field | Description |
|-------|-------------|
| `deleteUserUrl` | URL the platform calls to delete a user's data from your app |
| `exportUserDataUrl` | URL the platform calls to export a user's data from your app |
| `suspendUserUrl` | *Optional.* URL the platform calls when the operator suspends or reinstates a user. Omitted: your app is not told |
| `webhookSecret` | Shared secret (min 32 chars) for HMAC-SHA256 request signing — all three webhooks |

`POST /api/v1/apps` is **convergent** — it is safe to call on every boot, and a
block it does not mention keeps whatever it had — so re-sending this block is
the normal way to rotate a URL or the secret.

`PATCH /api/v1/apps/{app_id}` accepts the same top-level `gdpr` block, validated
against the same shape and merged into the app record the same way. An unknown or
unaccepted top-level key is a `400` that names the key.

## Request Signing (HMAC-SHA256)

All requests from the platform to your GDPR endpoints are signed:

- **`X-Signature`** header: `sha256=<HMAC-SHA256 of "<timestamp>.<body>" using webhookSecret>`
- **`X-Timestamp`** header: Unix timestamp (seconds) when the request was created

> **The signed string is `` `${timestamp}.${body}` ``, not the body alone.** The timestamp is
> inside the HMAC so a captured request cannot be replayed with a fresh timestamp. Signing
> only the body produces a different digest and every request will fail verification.

**One secret signs several kinds of calls**, so a good signature says who sent a call, not
what it is for. The bodies of the GDPR requests carry no `event`; the body of the entitlement
webhook (`billing.entitlementWebhookUrl`) carries `"event": "entitlement.changed"`. Let an
endpoint refuse what is not meant for it: answer `400` on your delete, export and suspend
endpoints when the body has an `event` other than their own, and on the entitlement endpoint
when `event` is not `entitlement.changed`.

### Verification (Node.js / Express example)

```javascript
import { createHmac, timingSafeEqual } from 'node:crypto';

function verifySignature(req, webhookSecret) {
  const signature = req.headers['x-signature'];
  const timestamp = req.headers['x-timestamp'];

  if (!signature || !timestamp) return false;

  // Reject requests older than 5 minutes (replay protection)
  const age = Math.floor(Date.now() / 1000) - parseInt(timestamp, 10);
  if (age > 300) return false;

  // Must match the raw bytes the platform signed — a re-serialized req.body can
  // differ in key order or whitespace and silently break verification.
  const body = req.rawBody;
  const expected = 'sha256=' + createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${body}`)
    .digest('hex');

  if (signature.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}
```

**Important:** `req.rawBody` above is not set by Express out of the box — capture it in the
`express.json()` verify hook, before the parser discards the raw bytes:

```javascript
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString(); }
}));
```

## Delete User Endpoint

### Request

```
POST <deleteUserUrl>
Content-Type: application/json
X-Signature: sha256=<hmac>
X-Timestamp: <unix-seconds>
```

```json
{
  "userId": "keycloak-user-uuid",
  "email": "user@example.com"
}
```

Find the person by `userId`. The platform also asks about people whose account shows no
membership of your app, because they left it or signed in past the consent gate; `email` is
empty then.

### Expected Responses

| Status | Meaning |
|--------|---------|
| `200` | User data deleted successfully |
| `204` | User data deleted successfully (no body) |
| `409` | You hold the deletion back on purpose, because content is locked as evidence, say. Not a failure, and not a confirmation: the platform will NOT delete from Keycloak and asks again later |
| any other 4xx/5xx | Deletion failed — **platform will NOT delete from Keycloak** |

If the account shows no membership of your app, its identity is deleted whatever you answer. Anything
but a 2xx then keeps your app on the platform's list of open deletions, and the operator gives the
order again: you get the same `userId`, with an empty `email`, until you confirm.

> **`404` is a failure, not a success.** The platform treats it like every other status that
> is no 2xx: it aborts and leaves the Keycloak user in place. If your endpoint returns `404` for a
> user whose data you already removed, deletion can never complete — Art. 17 silently stalls.
> Return `200` for an unknown user (deletion is idempotent: nothing left to delete is the
> desired end state).
>
> This is deliberate, not an oversight. From the platform's side a `404` from "user not
> found" is indistinguishable from a `404` from a mistyped `deleteUserUrl` hitting a route
> that does not exist. Accepting it would delete the Keycloak identity while your app
> silently keeps the personal data — with the identity gone, that data is no longer even
> attributable. A visible failure the admin can fix is the safer of the two.

### Response Body (200)

```json
{
  "status": "deleted",
  "deletedResources": ["profile", "projects", "files"]
}
```

### Example Implementation (Express)

```javascript
app.post('/api/gdpr/delete-user', async (req, res) => {
  if (!verifySignature(req, process.env.GDPR_WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const { userId, email } = req.body;

  try {
    // Delete all user data from your database
    await db.transaction(async (tx) => {
      await tx.delete(projects).where(eq(projects.userId, userId));
      await tx.delete(files).where(eq(files.userId, userId));
      await tx.delete(userProfiles).where(eq(userProfiles.userId, userId));
    });

    res.json({ status: 'deleted', deletedResources: ['profile', 'projects', 'files'] });
  } catch (err) {
    console.error('GDPR delete failed:', err);
    res.status(500).json({ error: 'Deletion failed' });
  }
});
```

## Export User Data Endpoint

### Request

```
POST <exportUserDataUrl>
Content-Type: application/json
X-Signature: sha256=<hmac>
X-Timestamp: <unix-seconds>
```

```json
{
  "userId": "keycloak-user-uuid",
  "email": "user@example.com"
}
```

### Expected Response (200)

Return a JSON object containing all user-specific data stored by your app:

```json
{
  "profile": {
    "displayName": "Jane Doe",
    "language": "de",
    "createdAt": "2025-03-15T10:00:00Z"
  },
  "projects": [
    {
      "id": "proj-1",
      "name": "My Website",
      "createdAt": "2025-03-20T14:00:00Z",
      "pagesCount": 5
    }
  ],
  "settings": {
    "theme": "dark",
    "notifications": true
  }
}
```

The platform combines this with identity data from Keycloak into a single export file:

```json
{
  "appId": "my-app",
  "userId": "keycloak-user-uuid",
  "exportedAt": "2026-02-22T12:00:00Z",
  "identity": {
    "email": "user@example.com",
    "firstName": "Jane",
    "lastName": "Doe"
  },
  "appData": { ... }
}
```

### Example Implementation (Express)

```javascript
app.post('/api/gdpr/export-user', async (req, res) => {
  if (!verifySignature(req, process.env.GDPR_WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const { userId } = req.body;

  const [profile, projects, settings] = await Promise.all([
    db.query.userProfiles.findFirst({ where: eq(userProfiles.userId, userId) }),
    db.query.projects.findMany({ where: eq(projects.userId, userId) }),
    db.query.userSettings.findFirst({ where: eq(userSettings.userId, userId) }),
  ]);

  res.json({
    profile: profile || null,
    projects: projects || [],
    settings: settings || null,
  });
});
```

## Suspend User Endpoint (optional)

The operator suspends an account that abuses the stack — a phishing page, a
payment scam — from the admin portal. The stack disables the Keycloak account
(keeping it, so a Google or Microsoft sign-in is refused rather than creating
a new account), ends every Keycloak session, revokes every offline token, and
then calls this endpoint on **every app** that declared it, whether or not the
account shows a membership of the app. See [Suspending a user](operations.md#suspending-a-user).

### Request

```
POST <suspendUserUrl>
Content-Type: application/json
X-Signature: sha256=<hmac>
X-Timestamp: <unix-seconds>
```

```json
{
  "userId": "keycloak-user-uuid",
  "email": "user@example.com",
  "suspended": true,
  "reason": "phishing page imitating a bank"
}
```

Signed exactly like the delete and export requests (above). Find the person by
`userId`: `email` and `reason` are empty when the account shows no membership of your app.
`reason` is the operator's free text and may be empty in any case. When the suspension is lifted the same
request arrives with `"suspended": false` and `"reason": ""`.

### What to do

- **`suspended: true`** — end every session and revoke every API or OAuth
  token your app issued to this user, and take whatever they published offline.
  Keep the data: a suspension is reversible, and erasure is a separate request.
- **`suspended: false`** — reverse it.

### Expected Responses

| Status | Meaning |
|--------|---------|
| `2xx` | Confirmed |
| anything else, a redirect, or no answer within 15 s | Not confirmed — the operator sees your app listed as not confirming |

**Answer `200` for a user you do not know**, and for a suspension you already
applied. The suspension in Keycloak stands whatever you answer, and the
operator's retry is simply to suspend again, which calls every app once more.

### Example Implementation (Express)

```javascript
app.post('/api/gdpr/suspend-user', async (req, res) => {
  if (!verifySignature(req, process.env.GDPR_WEBHOOK_SECRET)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }
  const { userId, suspended } = req.body;
  if (suspended) {
    await db.sessions.deleteMany({ userId });
    await db.apiTokens.deleteMany({ userId });
    await db.sites.updateMany({ ownerId: userId }, { $set: { offline: true } });
  } else {
    await db.sites.updateMany({ ownerId: userId }, { $set: { offline: false } });
  }
  res.json({ status: 'ok' }); // 200 for an unknown user as well
});
```

## Error Handling

- **Deletion**: If your endpoint returns a non-2xx status — or redirects — the platform **will not** delete the user from Keycloak, and it stops calling the remaining apps. The caller gets `502 GDPR_APP_DELETION_FAILED` naming your app, with `details.apps[]` listing what did succeed, and gives the order again once you answer; apps called before yours will then be asked a second time for a user they no longer have, which is why `200` for an unknown user is required. For a person whose account shows no membership of your app, a failure is reported to the operator (`unconfirmed`) and does not stop the erasure.
- **Size**: An export answer may have up to 10 MB; a larger one counts as failed. Of a deletion or suspension answer only the first 64 KB are read, and its status decides.
- **Export**: If your endpoint fails, the platform returns the export without your half and says so in `warnings` (per app: `apps[].warnings`). The admin can see what data was available.
- **Suspension**: If your endpoint fails, the account stays suspended in Keycloak anyway; the operator is shown that your app did not confirm (`apps[].outcome`, `unconfirmed`) and suspends again to retry.
- **Timeouts**: Requests have a 30-second timeout. For large data sets, consider streaming or returning a summary with a download link.
- **The response you get to read**: `apps[]` carries one entry per app the person belonged to, the requesting app first; `appDeletion`/`billingErasure` (delete) and `appData`/`billing` (export) at the top level are the requesting app's. A `200` from the delete route means the identity is gone; a partial outcome is always a `502`.

## Testing

1. **Configure GDPR endpoints** during app bootstrap (or update via PATCH `/api/v1/apps/:appId`)
2. **Verify in dashboard**: Go to Apps > Your App — the "GDPR Integration" card shows endpoint status
3. **Test export**: Go to Apps > Your App > Users > Select User > "Export User Data"
4. **Test deletion**: Go to Apps > Your App > Users > Select User > "Delete User Account"
5. **Test suspension**: the same page, "Suspend user" — then "Lift suspension"

For local development, you can use a tool like [webhook.site](https://webhook.site) to inspect incoming requests and verify the HMAC signature.
