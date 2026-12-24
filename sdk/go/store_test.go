package stack

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestMemoryStoreIsOneShot(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore(0).ForBrowser("this-one")
	tx := Transaction{State: "s1", Nonce: "n1", CodeVerifier: "v1", CreatedAt: time.Now()}
	if err := s.Put(ctx, "s1", tx); err != nil {
		t.Fatal(err)
	}

	got, found, err := s.Take(ctx, "s1")
	if err != nil || !found {
		t.Fatalf("first Take: found=%v err=%v", found, err)
	}
	if got.Nonce != "n1" {
		t.Fatalf("Take returned the wrong transaction: %+v", got)
	}
	// A transaction that can be read twice is a transaction that can be
	// replayed.
	if _, found, _ := s.Take(ctx, "s1"); found {
		t.Fatal("the second Take found the transaction; Take must be destructive")
	}
}

func TestMemoryStoreExpires(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore(50 * time.Millisecond).ForBrowser("this-one")
	if err := s.Put(ctx, "s1", Transaction{State: "s1", CreatedAt: time.Now().Add(-time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := s.Take(ctx, "s1"); found {
		t.Fatal("an abandoned login must expire")
	}
}

func TestMemoryStoreDoesNotMixUpLogins(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore(0).ForBrowser("this-one")
	_ = s.Put(ctx, "a", Transaction{State: "a", Nonce: "na", CreatedAt: time.Now()})
	_ = s.Put(ctx, "b", Transaction{State: "b", Nonce: "nb", CreatedAt: time.Now()})
	got, found, _ := s.Take(ctx, "b")
	if !found || got.Nonce != "nb" {
		t.Fatalf("Take(b) = %+v found=%v", got, found)
	}
	if _, found, _ := s.Take(ctx, "a"); !found {
		t.Fatal("taking one login must not consume another")
	}
}

// FuncStore is the Go answer to the Node SDK's objectStore(req.session): one
// slot on a session the app already has.
func TestFuncStore(t *testing.T) {
	ctx := context.Background()

	newStore := func() (TransactionStore, *Transaction) {
		var slot *Transaction
		store := FuncStore(
			func(context.Context) (Transaction, bool, error) {
				if slot == nil {
					return Transaction{}, false, nil
				}
				return *slot, true, nil
			},
			func(_ context.Context, tx *Transaction) error { slot = tx; return nil },
		)
		return store, slot
	}

	t.Run("round trip", func(t *testing.T) {
		store, _ := newStore()
		tx := Transaction{State: "s1", Nonce: "n1", CreatedAt: time.Now()}
		if err := store.Put(ctx, "s1", tx); err != nil {
			t.Fatal(err)
		}
		got, found, err := store.Take(ctx, "s1")
		if err != nil || !found || got.Nonce != "n1" {
			t.Fatalf("Take = %+v found=%v err=%v", got, found, err)
		}
		if _, found, _ := store.Take(ctx, "s1"); found {
			t.Fatal("the slot must be consumed")
		}
	})

	t.Run("a mismatched state leaves the login in flight", func(t *testing.T) {
		store, _ := newStore()
		_ = store.Put(ctx, "s1", Transaction{State: "s1", CreatedAt: time.Now()})
		if _, found, _ := store.Take(ctx, "somebody-elses-state"); found {
			t.Fatal("Take must refuse a state that does not match")
		}
		if _, found, _ := store.Take(ctx, "s1"); !found {
			t.Fatal("a callback that belongs to no login must not end the one in flight")
		}
	})

	t.Run("a save error surfaces", func(t *testing.T) {
		boom := errors.New("session store is down")
		store := FuncStore(
			func(context.Context) (Transaction, bool, error) { return Transaction{State: "s1"}, true, nil },
			func(context.Context, *Transaction) error { return boom },
		)
		if _, _, err := store.Take(ctx, "s1"); !errors.Is(err, boom) {
			t.Fatalf("err = %v, want the store's own error", err)
		}
	})
}

const cookieSecret = "a-made-up-secret-of-32-characters"

// browser keeps what Set-Cookie says, and hands out a store for each request
// it makes.
type browser struct {
	t       *testing.T
	store   *CookieStore
	jar     map[string]string
	headers []*http.Cookie
}

func newBrowser(t *testing.T) *browser {
	t.Helper()
	store, err := NewCookieStore(cookieSecret)
	if err != nil {
		t.Fatal(err)
	}
	return &browser{t: t, store: store, jar: map[string]string{}}
}

// request runs one request of this browser and applies its answer to the jar.
func (b *browser) request(handle func(TransactionStore)) {
	b.t.Helper()
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.AddCookie(&http.Cookie{Name: "theme", Value: "dark"})
	for name, value := range b.jar {
		r.AddCookie(&http.Cookie{Name: name, Value: value})
	}
	w := httptest.NewRecorder()
	handle(b.store.For(w, r))
	for _, c := range w.Result().Cookies() {
		b.headers = append(b.headers, c)
		if c.MaxAge < 0 {
			delete(b.jar, c.Name)
		} else {
			b.jar[c.Name] = c.Value
		}
	}
}

func (b *browser) put(tx Transaction) {
	b.t.Helper()
	b.request(func(s TransactionStore) {
		if err := s.Put(context.Background(), tx.State, tx); err != nil {
			b.t.Fatal(err)
		}
	})
}

func (b *browser) take(state string) (tx Transaction, found bool) {
	b.t.Helper()
	b.request(func(s TransactionStore) {
		var err error
		if tx, found, err = s.Take(context.Background(), state); err != nil {
			b.t.Fatal(err)
		}
	})
	return tx, found
}

// aState is a state as this package mints them: 32 random bytes, base64url.
func aState(letter string) string { return strings.Repeat(letter, 43) }

// signingRealm answers the code exchange with an ID token it has signed.
type signingRealm struct {
	*httptest.Server
	nonce    string
	redeemed int
}

func newSigningRealm(t *testing.T) *signingRealm {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	enc := base64.RawURLEncoding.EncodeToString
	object := func(v map[string]any) string {
		raw, err := json.Marshal(v)
		if err != nil {
			t.Error(err)
		}
		return string(raw)
	}
	realm := &signingRealm{}
	realm.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := map[string]any{
			"issuer":                 realm.URL,
			"authorization_endpoint": realm.URL + "/auth",
			"token_endpoint":         realm.URL + "/token",
			"jwks_uri":               realm.URL + "/certs",
		}
		switch r.URL.Path {
		case "/certs":
			body = map[string]any{"keys": []map[string]any{{
				"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "realm-key-1",
				"n": enc(key.N.Bytes()), "e": "AQAB",
			}}}
		case "/token":
			realm.redeemed++
			now := time.Now().Unix()
			token := enc([]byte(object(map[string]any{"alg": "RS256", "kid": "realm-key-1"}))) + "." +
				enc([]byte(object(map[string]any{
					"iss": realm.URL, "aud": "demo-app", "sub": "user-123", "nonce": realm.nonce, "iat": now, "exp": now + 300,
				})))
			digest := sha256.Sum256([]byte(token))
			signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
			if err != nil {
				t.Error(err)
			}
			body = map[string]any{"access_token": "at", "token_type": "Bearer", "id_token": token + "." + enc(signature)}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, object(body))
	}))
	t.Cleanup(realm.Close)
	return realm
}

// A login belongs to the browser that began it. The callback is a link, and a
// link can be opened by somebody else, who would then be working in the
// account of the one who began the login.
func TestACallbackEndsOnlyTheLoginOfItsOwnBrowser(t *testing.T) {
	ctx := context.Background()
	realm := newSigningRealm(t)
	client, err := New(Config{Issuer: realm.URL, ClientID: "demo-app", RedirectURI: "https://demo.example.test/cb"})
	if err != nil {
		t.Fatal(err)
	}
	callback := func(store TransactionStore, req *AuthorizationRequest) (*Result, error) {
		realm.nonce = req.Nonce
		return client.HandleCallback(ctx, store, url.Values{"state": {req.State}, "code": {"the-code"}})
	}

	t.Run("with a cookie", func(t *testing.T) {
		mine, other := newBrowser(t), newBrowser(t)
		other.put(Transaction{State: aState("o"), CreatedAt: time.Now()})
		var req *AuthorizationRequest
		mine.request(func(s TransactionStore) {
			var err error
			if req, err = client.CreateAuthorizationRequest(ctx, s, &AuthOptions{ReturnTo: "/invoices"}); err != nil {
				t.Fatal(err)
			}
		})
		other.request(func(s TransactionStore) {
			if _, err := callback(s, req); CodeOf(err) != CodeInvalidState {
				t.Fatalf("another browser finished the login: %v", err)
			}
		})
		if realm.redeemed != 0 {
			t.Fatal("the code was redeemed for another browser")
		}
		mine.request(func(s TransactionStore) {
			result, err := callback(s, req)
			if err != nil || result.Transaction.ReturnTo != "/invoices" {
				t.Fatalf("the login did not end where it began: %+v, %v", result, err)
			}
		})
		if len(mine.jar) != 0 {
			t.Fatalf("something of the login is left: %v", mine.jar)
		}
		mine.request(func(s TransactionStore) {
			if _, err := callback(s, req); CodeOf(err) != CodeInvalidState {
				t.Fatalf("the login ended twice: %v", err)
			}
		})
	})

	t.Run("with the memory store", func(t *testing.T) {
		store := NewMemoryStore(0)
		req, err := client.CreateAuthorizationRequest(ctx, store.ForBrowser("session-1"), nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := callback(store.ForBrowser("session-2"), req); CodeOf(err) != CodeInvalidState {
			t.Fatalf("another browser finished the login: %v", err)
		}
		if _, err := callback(store.ForBrowser("session-1"), req); err != nil {
			t.Fatalf("the login did not end where it began: %v", err)
		}
		if _, err := client.CreateAuthorizationRequest(ctx, store.ForBrowser(""), nil); err == nil {
			t.Fatal("a login was stored without knowing the browser")
		}
	})
}

func TestCookieStoreCookie(t *testing.T) {
	b := newBrowser(t)
	b.put(Transaction{State: aState("a"), CreatedAt: time.Now()})
	c := b.headers[0]
	// __Host-: no other host of the domain can set it.
	if !strings.HasPrefix(c.Name, "__Host-") || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" {
		t.Fatalf("the login cookie is %s", c)
	}
	if c.MaxAge <= 0 || c.MaxAge > 600 {
		t.Fatalf("the login cookie lives %d seconds", c.MaxAge)
	}

	// Over plain http a browser would drop either.
	b = newBrowser(t)
	b.store.Insecure = true
	b.put(Transaction{State: aState("a"), CreatedAt: time.Now()})
	if c := b.headers[0]; c.Secure || strings.HasPrefix(c.Name, "__Host-") {
		t.Fatalf("the login cookie over http is %s", c)
	}

	for _, secret := range []string{"", "changeme"} {
		if _, err := NewCookieStore(secret); err == nil {
			t.Fatalf("NewCookieStore took %q for a secret", secret)
		}
	}
}

func TestCookieStoreTakesOnlyWhatItWrote(t *testing.T) {
	b := newBrowser(t)
	tx := Transaction{State: aState("a"), Nonce: "n1", CreatedAt: time.Now()}
	b.put(tx)
	name, value := b.headers[0].Name, b.headers[0].Value
	payload, mac, _ := strings.Cut(value, ".")
	forged := base64.RawURLEncoding.EncodeToString([]byte(`{"state":"` + tx.State + `","created_at":"` + time.Now().Format(time.RFC3339) + `"}`))
	for _, cookie := range []string{forged + "." + mac, payload, payload + ".", payload + "." + mac + "x", "." + mac, "", ".", "x"} {
		b.jar = map[string]string{name: cookie}
		if _, found := b.take(tx.State); found {
			t.Errorf("took %q", cookie)
		}
	}

	b.jar = map[string]string{name: value}
	// The same cookie name, for a state that only begins alike.
	if _, found := b.take(tx.State[:42] + "b"); found {
		t.Error("took the login of another state")
	}
	own := b.store
	b.store, _ = NewCookieStore("another-secret-of-more-than-32-chars")
	if _, found := b.take(tx.State); found {
		t.Error("took a cookie signed with another secret")
	}
	b.store = own
	if got, found := b.take(tx.State); !found || got.Nonce != "n1" {
		t.Errorf("its own cookie: %+v found=%v", got, found)
	}

	// Ten minutes, also when the browser keeps the cookie.
	b.headers = nil
	b.put(Transaction{State: aState("l"), CreatedAt: time.Now().Add(-11 * time.Minute)})
	b.jar[b.headers[0].Name] = b.headers[0].Value
	if _, found := b.take(aState("l")); found {
		t.Error("an abandoned login must expire")
	}

	// A state from the outside never reaches a header.
	b.headers = nil
	for _, state := range []string{"", "x", aState("a")[1:] + ";", aState("a") + "\r\nSet-Cookie: a=b"} {
		if _, found := b.take(state); found || len(b.headers) != 0 {
			t.Errorf("%q: found=%v, headers=%v", state, found, b.headers)
		}
	}
}

func TestCookieStoreHoldsAFewLoginsSideBySide(t *testing.T) {
	b := newBrowser(t)
	for i, letter := range []string{"a", "b", "c", "d", "e"} {
		b.put(Transaction{
			State: aState(letter), ReturnTo: "/" + strings.Repeat("ä", 2000),
			CreatedAt: time.Now().Add(time.Duration(i-10) * time.Second),
		})
	}
	size := 0
	for name, value := range b.jar {
		size += len(name) + len(value)
	}
	if len(b.jar) != 3 || size > 8192 {
		t.Fatalf("%d logins in %d bytes, want the newest three, well within a server's header limit", len(b.jar), size)
	}
	if _, found := b.take(aState("a")); found {
		t.Error("the oldest login is still there")
	}
	// A path too long for a cookie is left out; the login still works.
	if tx, found := b.take(aState("e")); !found || tx.ReturnTo != "" {
		t.Errorf("the newest login: found=%v, ReturnTo of %d bytes", found, len(tx.ReturnTo))
	}
}
