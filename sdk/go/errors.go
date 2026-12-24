package stack

import (
	"errors"
	"fmt"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

// ErrorCode is the machine-readable half of a failure.
//
// An app has to make three different decisions from a failed sign-in — show
// "try again", show the IdP's own refusal ("registration is closed"), or fall
// through to a 500 — and it cannot make them by matching on a message string.
// The codes are the same strings the Node SDK's OidcError uses, so an operator
// grepping logs across two services sees one vocabulary.
type ErrorCode string

const (
	// CodeInvalidConfig is a Config that cannot work; returned by New before
	// any network call.
	CodeInvalidConfig ErrorCode = "invalid_config"
	// CodeDiscoveryFailed means the realm's discovery document or key set could
	// not be fetched or is not usable.
	CodeDiscoveryFailed ErrorCode = "discovery_failed"
	// CodeIssuerMismatch means `issuer` in the discovery document is not the
	// issuer this client was configured for.
	CodeIssuerMismatch ErrorCode = "issuer_mismatch"
	// CodeInvalidState means no `state` on the callback, or no stored
	// transaction for it. Includes replay.
	CodeInvalidState ErrorCode = "invalid_state"
	// CodeAuthorizationError means the IdP sent `error=` back to the redirect
	// URI instead of a code.
	CodeAuthorizationError ErrorCode = "authorization_error"
	// CodeTokenRequestFailed means the token endpoint refused the exchange or
	// the refresh.
	CodeTokenRequestFailed ErrorCode = "token_request_failed"
	// CodeInvalidIDToken means the token response had no `id_token`, or it is
	// not a well-formed JWS.
	CodeInvalidIDToken ErrorCode = "invalid_id_token"
	// CodeUnknownSigningKey means no JWK in the realm's key set matches the
	// token's `kid`/`alg`.
	CodeUnknownSigningKey ErrorCode = "unknown_signing_key"
	// CodeInvalidSignature means the signature does not verify against the
	// realm's key.
	CodeInvalidSignature ErrorCode = "invalid_signature"
	// CodeInvalidIssuer means `iss` is not the realm we trust.
	CodeInvalidIssuer ErrorCode = "invalid_issuer"
	// CodeInvalidAudience means `aud` (or `azp`) does not name this client.
	CodeInvalidAudience ErrorCode = "invalid_audience"
	// CodeTokenExpired means `exp` is in the past, or `nbf` is in the future,
	// beyond the clock skew.
	CodeTokenExpired ErrorCode = "token_expired"
	// CodeInvalidNonce means `nonce` is absent or is not the one this client
	// issued for this login.
	CodeInvalidNonce ErrorCode = "invalid_nonce"
	// CodeUnsupportedAlgorithm means an algorithm we will not accept — `none`,
	// or one outside the allow-list.
	CodeUnsupportedAlgorithm ErrorCode = "unsupported_algorithm"
	// CodeRegistrationFailed means the platform API refused or could not be
	// reached for a self-registration. It is never fatal to an app: see
	// Registrar.
	CodeRegistrationFailed ErrorCode = "registration_failed"
)

// Error is the one error type this package returns.
type Error struct {
	Code    ErrorCode
	Message string
	// OAuthError is `error` from an OAuth error response, e.g. `access_denied`.
	OAuthError string
	// OAuthErrorDescription is `error_description` from an OAuth error
	// response. On a gateway refusal this is the sentence to show the user, as
	// text: escape it before it goes into HTML.
	OAuthErrorDescription string
	// Status is the HTTP status of a failed request, when there was one.
	Status int
	// Details is the raw body of a failed request, for logging.
	Details string
	// Err is the underlying error, if any.
	Err error
}

func (e *Error) Error() string {
	var b strings.Builder
	b.WriteString(string(e.Code))
	b.WriteString(": ")
	b.WriteString(e.Message)
	if e.OAuthError != "" {
		fmt.Fprintf(&b, " (%s", e.OAuthError)
		if e.OAuthErrorDescription != "" {
			fmt.Fprintf(&b, ": %s", e.OAuthErrorDescription)
		}
		b.WriteString(")")
	}
	return b.String()
}

func (e *Error) Unwrap() error { return e.Err }

func newError(code ErrorCode, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

func wrapError(code ErrorCode, err error, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...), Err: err}
}

// CodeOf reports the ErrorCode of err, or "" if it is not one of ours.
// Use it instead of matching on messages:
//
//	if stack.CodeOf(err) == stack.CodeInvalidState { http.Error(w, ..., 400) }
func CodeOf(err error) ErrorCode {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// IsCode reports whether err carries the given code.
func IsCode(err error, code ErrorCode) bool { return CodeOf(err) == code }

// AsError returns the *Error in err's chain, if there is one.
func AsError(err error) (*Error, bool) {
	var e *Error
	ok := errors.As(err, &e)
	return e, ok
}

// oauthError turns an oauth2 failure into our taxonomy, keeping the realm's or
// the gateway's own words. A 403 with `access_denied` from the gateway means
// registration is closed for this app, not that the user typed a bad password,
// and only OAuthErrorDescription says which.
func oauthError(err error, what string) *Error {
	var re *oauth2.RetrieveError
	if errors.As(err, &re) {
		out := &Error{
			Code:                  CodeTokenRequestFailed,
			Message:               fmt.Sprintf("%s failed", what),
			OAuthError:            re.ErrorCode,
			OAuthErrorDescription: re.ErrorDescription,
			Details:               string(re.Body),
			Err:                   err,
		}
		if re.Response != nil {
			out.Status = re.Response.StatusCode
			out.Message = fmt.Sprintf("%s returned %d", what, re.Response.StatusCode)
		}
		return out
	}
	return wrapError(CodeTokenRequestFailed, err, "%s failed: %v", what, err)
}

// verifyError maps go-oidc's verification failures onto the shared taxonomy.
//
// go-oidc returns plain errors with stable prose; matching on it is not pretty,
// but the alternative is re-implementing verification to get typed errors out
// of it, which is exactly the code this SDK exists not to own.
func verifyError(err error) *Error {
	var expired *oidc.TokenExpiredError
	if errors.As(err, &expired) {
		return wrapError(CodeTokenExpired, err, "the ID token expired at %s", expired.Expiry.UTC().Format("2006-01-02T15:04:05Z"))
	}
	msg := err.Error()
	switch {
	case strings.Contains(msg, "id token issued by a different provider"):
		return wrapError(CodeInvalidIssuer, err, "%s", msg)
	case strings.Contains(msg, "expected audience"):
		return wrapError(CodeInvalidAudience, err, "%s", msg)
	case strings.Contains(msg, "before the nbf"):
		return wrapError(CodeTokenExpired, err, "%s", msg)
	case strings.Contains(msg, "unsupported signing algorithm"),
		strings.Contains(msg, "signed with unsupported algorithm"),
		strings.Contains(msg, "unexpected signature algorithm"):
		return wrapError(CodeUnsupportedAlgorithm, err, "%s", msg)
	case strings.Contains(msg, "failed to verify id token signature"),
		strings.Contains(msg, "no public keys able to verify"):
		// This is also what an unknown `kid` looks like after go-oidc has
		// already refetched the key set once, which is the rotation path.
		return wrapError(CodeInvalidSignature, err, "the ID token is not signed by a current key of the realm: %s", msg)
	case strings.Contains(msg, "get keys failed"), strings.Contains(msg, "fetching keys"):
		return wrapError(CodeDiscoveryFailed, err, "%s", msg)
	case strings.Contains(msg, "malformed jwt"), strings.Contains(msg, "failed to unmarshal claims"):
		return wrapError(CodeInvalidIDToken, err, "%s", msg)
	}
	return wrapError(CodeInvalidIDToken, err, "%s", msg)
}
