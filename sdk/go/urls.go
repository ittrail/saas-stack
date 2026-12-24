package stack

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"net/url"
	"strings"
	"unicode"
)

// maxReturnTo is longer than any page's own address; the path travels in a
// session or a cookie.
const maxReturnTo = 2048

// SafeReturnTo is where to go after a sign-in: a path on the app's own origin,
// or "/".
//
// A login is started by a link that anybody can write, so the path is read the
// way a browser reads it: a browser takes `\` for `/`, drops tabs and line
// breaks, and goes to another site for `//host`. An encoded slash at the start
// is refused as well, because a proxy may decode it.
//
// CreateAuthorizationRequest applies this to AuthOptions.ReturnTo. An app that
// keeps the path somewhere else applies it itself.
func SafeReturnTo(returnTo string) string {
	if len(returnTo) > maxReturnTo || !strings.HasPrefix(returnTo, "/") ||
		strings.ContainsFunc(returnTo, func(r rune) bool { return r == '\\' || unicode.IsControl(r) }) {
		return "/"
	}
	rest := strings.ToLower(returnTo[1:])
	for _, slash := range []string{"/", "%2f", "%5c"} {
		if strings.HasPrefix(rest, slash) {
			return "/"
		}
	}
	return returnTo
}

// ownPath is SafeReturnTo for a value that may also be an absolute address on
// this app's own origin, the redirect URI's: that is taken for its path.
func (c *Client) ownPath(returnTo string) string {
	if u, err := url.Parse(c.cfg.RedirectURI); err == nil {
		origin := u.Scheme + "://" + u.Host
		if strings.HasPrefix(returnTo, origin+"/") {
			returnTo = strings.TrimPrefix(returnTo, origin)
		}
	}
	return SafeReturnTo(returnTo)
}

// AccountURLOptions configure the account-console link.
type AccountURLOptions struct {
	// Referrer is the client id of the app sending the user. Keycloak's own
	// convention: the Account Console renders a "Back to <app>" link from it,
	// and the stack's `saas-stack` account theme reads it to brand the page for
	// that app.
	Referrer string
	// ReferrerURI is where "Back to <app>" goes. Keycloak DROPS this unless it
	// matches one of that client's registered redirect URIs — a silently
	// missing back-link is almost always a redirect URI that does not cover it.
	ReferrerURI string
	// Locale, e.g. "de". Left empty, the console follows the user's own
	// preference.
	Locale string
}

// AccountURL is Keycloak's Account Console for a realm — password, sessions
// and devices, second factors, linked identity providers, personal data, data
// export and account deletion.
//
// No app builds any of it. This is a link, and that is the whole feature.
//
// issuer is the realm issuer, https://auth.<domain>/realms/<realm>.
func AccountURL(issuer string, opts AccountURLOptions) string {
	base := strings.TrimRight(issuer, "/") + "/account/"
	params := url.Values{}
	if opts.Referrer != "" {
		params.Set("referrer", opts.Referrer)
	}
	if opts.ReferrerURI != "" {
		params.Set("referrer_uri", opts.ReferrerURI)
	}
	if opts.Locale != "" {
		params.Set("kc_locale", opts.Locale)
	}
	if len(params) == 0 {
		return base
	}
	return base + "?" + params.Encode()
}

// PlanURLOptions configure the plan-page link.
type PlanURLOptions struct {
	Locale string
}

// PlanURL is the stack's hosted manage-my-plan page for one app: current plan,
// the plans it could move to, the change, the cancel, invoices and credit
// balance.
//
// portalBaseURL is the stack portal's public origin, https://auth.<domain>.
func PlanURL(portalBaseURL, appID string, opts PlanURLOptions) string {
	base := strings.TrimRight(portalBaseURL, "/") + "/apps/" + url.PathEscape(appID) + "/plan"
	if opts.Locale != "" {
		return base + "?locale=" + url.QueryEscape(opts.Locale)
	}
	return base
}

// CancelURLOptions configure the cancellation-page link.
type CancelURLOptions struct {
	// Lang is "en", "de", "fr" or "es". Left empty, the page negotiates.
	Lang string
}

// CancelURL is the stack's public cancellation page for one app (§ 312k BGB):
// no sign-in, in English, German, French and Spanish. Put it in the app's
// footer as "Verträge hier kündigen" / "Cancel contracts here" — German law
// asks for exactly that label on a button or link that is always reachable.
//
// portalBaseURL is the stack portal's public origin, https://auth.<domain>.
func CancelURL(portalBaseURL, appID string, opts CancelURLOptions) string {
	base := strings.TrimRight(portalBaseURL, "/") + "/apps/" + url.PathEscape(appID) + "/cancel"
	if opts.Lang != "" {
		return base + "?lang=" + url.QueryEscape(opts.Lang)
	}
	return base
}

// DeleteAccountURLOptions configure the account-deletion link.
type DeleteAccountURLOptions struct {
	// AppID is the app sending the person, which the page names and returns to.
	AppID string
	// Lang is "en", "de", "fr" or "es". Left empty, the page negotiates.
	Lang string
}

// DeleteAccountURL goes straight to deleting the account (App Store rule
// 5.1.1(v): an app that lets people sign up must let them start deleting the
// account from inside it).
//
// It is the stack's own deletion page, not Keycloak's delete_account action:
// the stack's deletion is the cross-app erasure — every app the person uses
// is asked to delete first, billing records are erased, then the identity —
// where Keycloak's would delete the sign-in alone and leave the data behind.
// A signed-out visitor signs in first and lands back on it.
//
// portalBaseURL is the stack portal's public origin, https://auth.<domain>.
func DeleteAccountURL(portalBaseURL string, opts DeleteAccountURLOptions) string {
	base := strings.TrimRight(portalBaseURL, "/") + "/account/delete"
	params := url.Values{}
	if opts.AppID != "" {
		params.Set("app", opts.AppID)
	}
	if opts.Lang != "" {
		params.Set("lang", opts.Lang)
	}
	if len(params) == 0 {
		return base
	}
	return base + "?" + params.Encode()
}

// randomToken is 32 bytes of crypto/rand, base64url — 43 characters, which is
// also exactly the minimum a PKCE verifier may be.
func randomToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// s256 is the PKCE code challenge of a verifier. oauth2 computes this itself
// for the authorization request; this exists so the tests can check that what
// the request carries really is the hash of what was stored.
func s256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// subtleEqual compares two strings without an early return on the first
// differing byte. The values are hashed first so the compare is always over
// equal-length buffers.
func subtleEqual(a, b string) bool {
	ah := sha256.Sum256([]byte(a))
	bh := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ah[:], bh[:]) == 1
}
