package stack

import (
	"encoding/base64"
	"encoding/json"
	"reflect"
	"testing"
)

func TestAppAccess(t *testing.T) {
	tests := []struct {
		name   string
		source map[string]any
		want   []string
	}{
		{name: "nil"},
		{name: "no markers", source: map[string]any{"email": "ada@example.test"}},
		{
			// It is PRESENCE, not value: the gateway writes the string "1" and
			// nothing reads it.
			name:   "the gateway's own value",
			source: map[string]any{"app_access_example": "1"},
			want:   []string{"example"},
		},
		{
			name:   "a value nobody would call truthy still counts",
			source: map[string]any{"app_access_demo": "", "app_access_other": float64(0), "app_access_third": false},
			want:   []string{"demo", "other", "third"},
		},
		{
			name:   "a null marker does not count",
			source: map[string]any{"app_access_demo": nil},
			want:   nil,
		},
		{
			name:   "sorted, and mixed in with real claims",
			source: map[string]any{"sub": "u1", "app_access_zeta": "1", "app_access_alpha": "1"},
			want:   []string{"alpha", "zeta"},
		},
		{
			name:   "an app id with hyphens survives",
			source: map[string]any{"app_access_go-sdk-demo": "1"},
			want:   []string{"go-sdk-demo"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := AppAccess(tc.source); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("AppAccess() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestHasAppAccess(t *testing.T) {
	tests := []struct {
		name   string
		source map[string]any
		appID  string
		want   bool
	}{
		{name: "nil source", appID: "demo"},
		{name: "present", source: map[string]any{"app_access_demo": "1"}, appID: "demo", want: true},
		{name: "present but empty", source: map[string]any{"app_access_demo": ""}, appID: "demo", want: true},
		{name: "null", source: map[string]any{"app_access_demo": nil}, appID: "demo"},
		{name: "a different app", source: map[string]any{"app_access_other": "1"}, appID: "demo"},
		{name: "not a prefix match", source: map[string]any{"app_access_demo-two": "1"}, appID: "demo"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := HasAppAccess(tc.source, tc.appID); got != tc.want {
				t.Fatalf("HasAppAccess() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestRealmAndClientRoles(t *testing.T) {
	source := map[string]any{
		"realm_access":    map[string]any{"roles": []any{"offline_access", "default-roles-saas-stack", 42}},
		"resource_access": map[string]any{"demo-app": map[string]any{"roles": []any{"admin"}}},
	}
	if got, want := RealmRoles(source), []string{"offline_access", "default-roles-saas-stack"}; !reflect.DeepEqual(got, want) {
		t.Errorf("RealmRoles() = %v, want %v (non-strings dropped)", got, want)
	}
	if got, want := ClientRoles(source, "demo-app"), []string{"admin"}; !reflect.DeepEqual(got, want) {
		t.Errorf("ClientRoles() = %v, want %v", got, want)
	}
	if got := ClientRoles(source, "nobody"); got != nil {
		t.Errorf("ClientRoles(unknown) = %v, want nil", got)
	}
	if got := RealmRoles(map[string]any{}); got != nil {
		t.Errorf("RealmRoles(empty) = %v, want nil", got)
	}
	if got := RealmRoles(map[string]any{"realm_access": "not an object"}); got != nil {
		t.Errorf("RealmRoles(garbage) = %v, want nil", got)
	}
}

func TestClaimsFromMapAndUser(t *testing.T) {
	raw := map[string]any{
		"iss": "https://auth.example.test/realms/saas-stack",
		"sub": "3f1c-uuid",
		"aud": []any{"demo-app", "account"},
		"azp": "demo-app",
		"exp": float64(1900000000),
		"iat": float64(1800000000),

		"email":              "ada@example.test",
		"email_verified":     true,
		"name":               "Ada Lovelace",
		"given_name":         "Ada",
		"family_name":        "Lovelace",
		"preferred_username": "ada@example.test",
		"nonce":              "n-1",
		"app_access_demo":    "1",
		"realm_access":       map[string]any{"roles": []any{"offline_access"}},
	}
	c := claimsFromMap(raw)

	if c.Subject != "3f1c-uuid" || c.Issuer != "https://auth.example.test/realms/saas-stack" {
		t.Fatalf("claims = %+v", c)
	}
	if !reflect.DeepEqual(c.Audience, []string{"demo-app", "account"}) {
		t.Fatalf("Audience = %v", c.Audience)
	}
	if c.AuthorizedParty != "demo-app" || c.Nonce != "n-1" || c.Expiry != 1900000000 {
		t.Fatalf("claims = %+v", c)
	}

	want := User{
		Subject: "3f1c-uuid", Email: "ada@example.test", EmailVerified: true,
		Name: "Ada Lovelace", GivenName: "Ada", FamilyName: "Lovelace",
		PreferredUsername: "ada@example.test",
	}
	if got := c.User(); got != want {
		t.Fatalf("User() = %+v, want %+v", got, want)
	}
	if got := c.AppAccess(); !reflect.DeepEqual(got, []string{"demo"}) {
		t.Fatalf("AppAccess() = %v", got)
	}
	if !c.HasAppAccess("demo") {
		t.Fatal("HasAppAccess(demo) = false")
	}
	if got := c.RealmRoles(); !reflect.DeepEqual(got, []string{"offline_access"}) {
		t.Fatalf("RealmRoles() = %v", got)
	}
}

func TestClaimsAudienceAsAString(t *testing.T) {
	// `aud` is a string OR an array of strings; both are legal.
	c := claimsFromMap(map[string]any{"aud": "demo-app"})
	if !reflect.DeepEqual(c.Audience, []string{"demo-app"}) {
		t.Fatalf("Audience = %v", c.Audience)
	}
}

func TestClaimsBooleanAttributeAsAString(t *testing.T) {
	// A Keycloak attribute mapper can stringify a boolean; reading
	// email_verified as false because it arrived as "true" would silently
	// change an app's behaviour.
	c := claimsFromMap(map[string]any{"email_verified": "true"})
	if !c.EmailVerified {
		t.Fatal(`email_verified: "true" was read as false`)
	}
}

func TestDecodeJWTPayload(t *testing.T) {
	payload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"u1","exp":1900000000}`))
	tests := []struct {
		name    string
		token   string
		wantErr bool
	}{
		{name: "a three-part jwt", token: "aGVhZGVy." + payload + ".c2ln"},
		{name: "padded segments", token: "x." + payload + "==.y"},
		{name: "one segment", token: "notajwt", wantErr: true},
		{name: "payload is not base64url", token: "x.!!!.y", wantErr: true},
		{name: "payload is not JSON", token: "x." + base64.RawURLEncoding.EncodeToString([]byte("hello")) + ".y", wantErr: true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := DecodeJWTPayload(tc.token)
			if tc.wantErr {
				if err == nil {
					t.Fatal("expected an error")
				}
				if CodeOf(err) != CodeInvalidIDToken {
					t.Fatalf("code = %q", CodeOf(err))
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got["sub"] != "u1" {
				t.Fatalf("payload = %v", got)
			}
		})
	}
}

func TestUserJSONShapeMatchesTheOtherSDKs(t *testing.T) {
	// Two services in two languages must be able to store the same session
	// object; the field names are the contract.
	raw, err := json.Marshal(User{Subject: "u1", Email: "ada@example.test", EmailVerified: true, Name: "Ada"})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"sub", "email", "email_verified", "name"} {
		if _, ok := got[key]; !ok {
			t.Errorf("User JSON has no %q", key)
		}
	}
}
