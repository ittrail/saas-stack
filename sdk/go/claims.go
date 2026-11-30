package stack

import (
	"encoding/base64"
	"encoding/json"
	"sort"
	"strings"
	"time"
)

// User is the identity an app puts in its session.
//
// Deliberately the same seven fields the Node SDK's StackUser carries, so two
// services in two languages store the same shape.
type User struct {
	Subject           string `json:"sub"`
	Email             string `json:"email,omitempty"`
	EmailVerified     bool   `json:"email_verified,omitempty"`
	Name              string `json:"name,omitempty"`
	GivenName         string `json:"given_name,omitempty"`
	FamilyName        string `json:"family_name,omitempty"`
	PreferredUsername string `json:"preferred_username,omitempty"`
}

// Claims are the claims of a VERIFIED ID token.
//
// The standard set is typed; everything beyond it is realm configuration and
// lives in Raw, which is also what AppAccess and RealmRoles read.
type Claims struct {
	Issuer            string   `json:"iss"`
	Subject           string   `json:"sub"`
	Audience          []string `json:"-"`
	Expiry            int64    `json:"exp"`
	IssuedAt          int64    `json:"iat"`
	NotBefore         int64    `json:"nbf,omitempty"`
	AuthTime          int64    `json:"auth_time,omitempty"`
	Nonce             string   `json:"nonce,omitempty"`
	AuthorizedParty   string   `json:"azp,omitempty"`
	SessionID         string   `json:"sid,omitempty"`
	Email             string   `json:"email,omitempty"`
	EmailVerified     bool     `json:"email_verified,omitempty"`
	Name              string   `json:"name,omitempty"`
	GivenName         string   `json:"given_name,omitempty"`
	FamilyName        string   `json:"family_name,omitempty"`
	PreferredUsername string   `json:"preferred_username,omitempty"`
	Locale            string   `json:"locale,omitempty"`

	// Raw is every claim as it arrived, including the app_access_* attributes
	// and realm_access.
	Raw map[string]any `json:"-"`
}

// User is the session-shaped subset of these claims.
func (c Claims) User() User {
	return User{
		Subject:           c.Subject,
		Email:             c.Email,
		EmailVerified:     c.EmailVerified,
		Name:              c.Name,
		GivenName:         c.GivenName,
		FamilyName:        c.FamilyName,
		PreferredUsername: c.PreferredUsername,
	}
}

// AppAccess lists the apps this user has ever signed into. See the package
// function AppAccess for the rules.
func (c Claims) AppAccess() []string { return AppAccess(c.Raw) }

// HasAppAccess reports whether this user has ever signed into appID.
func (c Claims) HasAppAccess(appID string) bool { return HasAppAccess(c.Raw, appID) }

// RealmRoles are the realm roles on this token.
func (c Claims) RealmRoles() []string { return RealmRoles(c.Raw) }

const appAccessPrefix = "app_access_"

// AppAccess lists the apps a user has ever signed into.
//
// `app_access_<appId>` is the stack's own marker, stamped on the Keycloak user
// by the auth-gateway the first time an authorization-code exchange for that
// app succeeds. In shared-realm mode every app's users live in one realm, so
// this attribute — not realm membership — is what separates "a user of this
// app" from "a user of the stack who has never heard of this app". PayGate,
// the hosted plan page and the gateway's membership middleware all authorise
// on it.
//
// Two cautions:
//
//   - It is PRESENCE, not value. The gateway writes the string "1"; nothing
//     reads it. Do not test the value for truthiness.
//   - It IS in the ID token for any app registered through the stack:
//     onboarding puts a mapper for that app's own app_access_<appID> on the
//     app's own OIDC client, into the ID token and userinfo, so the claim an
//     app sees is its OWN access and nothing about other apps. Two cases still
//     have none — a client created before the mapper existed (it gains it on
//     the app's next registration), and a user's very FIRST sign-in to an app,
//     because the gateway stamps the attribute after it has proxied that token
//     response. For those, ask the gateway
//     (GET /api/v1/<appId>/users/<userId>/attributes) and pass that map here —
//     which is why this takes a loose map rather than Claims.
func AppAccess(source map[string]any) []string {
	if source == nil {
		return nil
	}
	var apps []string
	for k, v := range source {
		if !strings.HasPrefix(k, appAccessPrefix) || v == nil {
			continue
		}
		apps = append(apps, strings.TrimPrefix(k, appAccessPrefix))
	}
	sort.Strings(apps)
	return apps
}

// HasAppAccess reports whether a user has ever signed into appID. Presence,
// not value.
func HasAppAccess(source map[string]any, appID string) bool {
	if source == nil {
		return false
	}
	v, ok := source[appAccessPrefix+appID]
	return ok && v != nil
}

// RealmRoles reads the realm roles off a token's `realm_access.roles`.
func RealmRoles(source map[string]any) []string {
	access, ok := source["realm_access"].(map[string]any)
	if !ok {
		return nil
	}
	raw, ok := access["roles"].([]any)
	if !ok {
		return nil
	}
	roles := make([]string, 0, len(raw))
	for _, r := range raw {
		if s, ok := r.(string); ok {
			roles = append(roles, s)
		}
	}
	return roles
}

// ClientRoles reads the roles a specific client granted, from
// `resource_access.<clientID>.roles`.
func ClientRoles(source map[string]any, clientID string) []string {
	access, ok := source["resource_access"].(map[string]any)
	if !ok {
		return nil
	}
	client, ok := access[clientID].(map[string]any)
	if !ok {
		return nil
	}
	raw, ok := client["roles"].([]any)
	if !ok {
		return nil
	}
	roles := make([]string, 0, len(raw))
	for _, r := range raw {
		if s, ok := r.(string); ok {
			roles = append(roles, s)
		}
	}
	return roles
}

// IsExpiring reports whether a token payload's `exp` is within skew of now (or
// already past). Use it on the ACCESS token you merely carry to PayGate, to
// decide whether to Refresh first.
func IsExpiring(payload map[string]any, skew time.Duration) bool {
	exp, ok := numericClaim(payload, "exp")
	if !ok {
		return false
	}
	return time.Unix(exp, 0).Sub(time.Now()) <= skew
}

// DecodeJWTPayload reads a JWT's payload WITHOUT verifying anything.
//
// This is not a shortcut around verification and must never be used on a token
// that arrived from a user. It exists for the one honest case: reading `exp`
// off an access token this process fetched itself and only carries, to decide
// whether to refresh it. Every token that grants something is verified by
// Client.Verify instead.
func DecodeJWTPayload(token string) (map[string]any, error) {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return nil, newError(CodeInvalidIDToken, "not a JWT: %d segments", len(parts))
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return nil, wrapError(CodeInvalidIDToken, err, "JWT payload is not base64url")
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, wrapError(CodeInvalidIDToken, err, "JWT payload is not JSON")
	}
	return out, nil
}

func numericClaim(m map[string]any, key string) (int64, bool) {
	switch v := m[key].(type) {
	case float64:
		return int64(v), true
	case int64:
		return v, true
	case int:
		return int64(v), true
	case json.Number:
		n, err := v.Int64()
		return n, err == nil
	}
	return 0, false
}

func stringClaim(m map[string]any, key string) string {
	if s, ok := m[key].(string); ok {
		return s
	}
	return ""
}

func boolClaim(m map[string]any, key string) bool {
	switch v := m[key].(type) {
	case bool:
		return v
	case string:
		// Keycloak attribute mappers can stringify booleans.
		return v == "true"
	}
	return false
}

func audienceClaim(m map[string]any) []string {
	switch v := m["aud"].(type) {
	case string:
		return []string{v}
	case []any:
		out := make([]string, 0, len(v))
		for _, a := range v {
			if s, ok := a.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

// claimsFromMap builds typed Claims from a verified payload.
func claimsFromMap(raw map[string]any) Claims {
	exp, _ := numericClaim(raw, "exp")
	iat, _ := numericClaim(raw, "iat")
	nbf, _ := numericClaim(raw, "nbf")
	authTime, _ := numericClaim(raw, "auth_time")
	return Claims{
		Issuer:            stringClaim(raw, "iss"),
		Subject:           stringClaim(raw, "sub"),
		Audience:          audienceClaim(raw),
		Expiry:            exp,
		IssuedAt:          iat,
		NotBefore:         nbf,
		AuthTime:          authTime,
		Nonce:             stringClaim(raw, "nonce"),
		AuthorizedParty:   stringClaim(raw, "azp"),
		SessionID:         stringClaim(raw, "sid"),
		Email:             stringClaim(raw, "email"),
		EmailVerified:     boolClaim(raw, "email_verified"),
		Name:              stringClaim(raw, "name"),
		GivenName:         stringClaim(raw, "given_name"),
		FamilyName:        stringClaim(raw, "family_name"),
		PreferredUsername: stringClaim(raw, "preferred_username"),
		Locale:            stringClaim(raw, "locale"),
		Raw:               raw,
	}
}
