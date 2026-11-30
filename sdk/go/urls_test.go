package stack

import (
	"testing"
	"time"
)

func TestAccountURL(t *testing.T) {
	tests := []struct {
		name   string
		issuer string
		opts   AccountURLOptions
		want   string
	}{
		{
			name:   "bare",
			issuer: "https://auth.example.test/realms/saas-stack",
			want:   "https://auth.example.test/realms/saas-stack/account/",
		},
		{
			name:   "a trailing slash on the issuer does not double up",
			issuer: "https://auth.example.test/realms/saas-stack/",
			want:   "https://auth.example.test/realms/saas-stack/account/",
		},
		{
			// The referrer pair is what draws the "Back to <app>" link and
			// picks up the app's branding.
			name:   "referrer pair",
			issuer: "https://auth.example.test/realms/saas-stack",
			opts:   AccountURLOptions{Referrer: "demo-app", ReferrerURI: "https://demo.example.test/"},
			want:   "https://auth.example.test/realms/saas-stack/account/?referrer=demo-app&referrer_uri=https%3A%2F%2Fdemo.example.test%2F",
		},
		{
			name:   "locale",
			issuer: "https://auth.example.test/realms/saas-stack",
			opts:   AccountURLOptions{Locale: "de"},
			want:   "https://auth.example.test/realms/saas-stack/account/?kc_locale=de",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := AccountURL(tc.issuer, tc.opts); got != tc.want {
				t.Fatalf("AccountURL() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPlanURL(t *testing.T) {
	tests := []struct {
		name   string
		portal string
		appID  string
		opts   PlanURLOptions
		want   string
	}{
		{
			name:   "bare",
			portal: "https://auth.example.test",
			appID:  "demo",
			want:   "https://auth.example.test/apps/demo/plan",
		},
		{
			name:   "trailing slash",
			portal: "https://auth.example.test/",
			appID:  "demo",
			want:   "https://auth.example.test/apps/demo/plan",
		},
		{
			name:   "locale",
			portal: "https://auth.example.test",
			appID:  "demo",
			opts:   PlanURLOptions{Locale: "de"},
			want:   "https://auth.example.test/apps/demo/plan?locale=de",
		},
		{
			name:   "an app id is escaped into the path",
			portal: "https://auth.example.test",
			appID:  "demo app",
			want:   "https://auth.example.test/apps/demo%20app/plan",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := PlanURL(tc.portal, tc.appID, tc.opts); got != tc.want {
				t.Fatalf("PlanURL() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCancelURL(t *testing.T) {
	tests := []struct {
		name   string
		portal string
		appID  string
		opts   CancelURLOptions
		want   string
	}{
		{name: "bare, trailing slash tolerated", portal: "https://auth.example.test/", appID: "demo", want: "https://auth.example.test/apps/demo/cancel"},
		{name: "a language", portal: "https://auth.example.test", appID: "demo", opts: CancelURLOptions{Lang: "de"}, want: "https://auth.example.test/apps/demo/cancel?lang=de"},
		{name: "an app id is escaped into the path", portal: "https://auth.example.test", appID: "a b", opts: CancelURLOptions{Lang: "de"}, want: "https://auth.example.test/apps/a%20b/cancel?lang=de"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := CancelURL(tc.portal, tc.appID, tc.opts); got != tc.want {
				t.Fatalf("CancelURL() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestDeleteAccountURL(t *testing.T) {
	tests := []struct {
		name   string
		portal string
		opts   DeleteAccountURLOptions
		want   string
	}{
		{name: "bare, trailing slash tolerated", portal: "https://auth.example.test/", want: "https://auth.example.test/account/delete"},
		{name: "the app and a language", portal: "https://auth.example.test", opts: DeleteAccountURLOptions{AppID: "demo", Lang: "fr"}, want: "https://auth.example.test/account/delete?app=demo&lang=fr"},
		{name: "a language alone", portal: "https://auth.example.test", opts: DeleteAccountURLOptions{Lang: "es"}, want: "https://auth.example.test/account/delete?lang=es"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := DeleteAccountURL(tc.portal, tc.opts); got != tc.want {
				t.Fatalf("DeleteAccountURL() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestRandomTokenIsPKCEShaped(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 100; i++ {
		tok, err := randomToken()
		if err != nil {
			t.Fatal(err)
		}
		// RFC 7636 §4.1: 43–128 characters from the unreserved set. 32 random
		// bytes base64url-encoded is exactly 43.
		if len(tok) != 43 {
			t.Fatalf("randomToken() is %d characters, want 43", len(tok))
		}
		for _, r := range tok {
			switch {
			case r >= 'A' && r <= 'Z', r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_':
			default:
				t.Fatalf("randomToken() contains %q, which is not in the unreserved set", r)
			}
		}
		if seen[tok] {
			t.Fatal("randomToken() repeated a value")
		}
		seen[tok] = true
	}
}

func TestS256(t *testing.T) {
	// RFC 7636 Appendix B, the specification's own worked example.
	const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	const want = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	if got := s256(verifier); got != want {
		t.Fatalf("s256() = %q, want %q", got, want)
	}
}

func TestSubtleEqual(t *testing.T) {
	tests := []struct {
		a, b string
		want bool
	}{
		{"abc", "abc", true},
		{"", "", true},
		{"abc", "abd", false},
		{"abc", "abcd", false},
		{"abc", "", false},
	}
	for _, tc := range tests {
		if got := subtleEqual(tc.a, tc.b); got != tc.want {
			t.Errorf("subtleEqual(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestIsExpiring(t *testing.T) {
	now := time.Now().Unix()
	tests := []struct {
		name    string
		payload map[string]any
		skew    time.Duration
		want    bool
	}{
		{name: "no exp at all", payload: map[string]any{}, skew: 30 * time.Second},
		{name: "fresh", payload: map[string]any{"exp": float64(now + 600)}, skew: 30 * time.Second},
		{name: "inside the skew", payload: map[string]any{"exp": float64(now + 10)}, skew: 30 * time.Second, want: true},
		{name: "already past", payload: map[string]any{"exp": float64(now - 10)}, skew: 30 * time.Second, want: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsExpiring(tc.payload, tc.skew); got != tc.want {
				t.Fatalf("IsExpiring() = %v, want %v", got, tc.want)
			}
		})
	}
}
