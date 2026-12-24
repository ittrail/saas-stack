package stack

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Transaction is the one-shot secret triple of a login.
//
// It is created before the redirect to the IdP and consumed exactly once on
// the callback; nothing in it may outlive that round trip.
type Transaction struct {
	// State binds the callback to this browser (CSRF). Echoed by the IdP.
	State string `json:"state"`
	// Nonce binds the ID TOKEN to this login (replay). It goes into the token.
	Nonce string `json:"nonce"`
	// CodeVerifier binds the CODE to this client instance (PKCE). Only its
	// S256 hash ever left this process.
	CodeVerifier string `json:"code_verifier"`
	// ReturnTo is where the app wanted the user after sign-in: always a path
	// of the app, or empty. The SDK never redirects; it just carries this back
	// to you.
	ReturnTo string `json:"return_to,omitempty"`
	// CreatedAt lets a store expire an abandoned login.
	CreatedAt time.Time `json:"created_at"`
}

// TransactionStore is where the login transaction lives between the redirect
// and the callback.
//
// A store holds the logins of ONE browser, the one whose request is being
// answered. The callback is a link that anybody can be sent, so a login that
// could be finished in another browser would sign its visitor in to somebody
// else's account.
//
// Two methods on purpose: an app that already has a session backs this with
// its session ([FuncStore]), and an app with no session at all uses a
// [CookieStore]. No session library is imposed. A store of your own over Redis
// or a table needs a key for the browser as well, from a cookie, never the
// state alone.
//
// Take MUST be destructive: a transaction that can be read twice is a
// transaction that can be replayed. It finds nothing for a state that is not
// the one of a login it holds, and leaves that login as it is.
type TransactionStore interface {
	Put(ctx context.Context, state string, tx Transaction) error
	Take(ctx context.Context, state string) (tx Transaction, found bool, err error)
}

// loginTTL is long enough for a real person to get through a password, an
// email code and a second factor.
const loginTTL = 10 * time.Minute

const (
	// maxLoginCookies is how many logins one browser may have in flight in
	// cookies; each request carries them all.
	maxLoginCookies = 3
	// maxLoginCookie is the longest value. Three of them stay well below what
	// a server takes as headers.
	maxLoginCookie = 2048
)

// mintedState is what [Client.CreateAuthorizationRequest] mints. Anything else
// never gets near a header.
var mintedState = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// CookieStore keeps a login in the browser that began it, for an app with no
// session.
//
// One cookie per login, signed, HttpOnly, Secure, SameSite=Lax, gone after the
// callback or after ten minutes, and with the __Host- prefix, so that no other
// host of the domain can set one. A callback that is opened in another browser
// finds nothing. It needs no memory and works across replicas.
//
//	logins, err := stack.NewCookieStore(os.Getenv("SESSION_SECRET"))
//	// at the login and at the callback, before anything is written to w:
//	client.CreateAuthorizationRequest(ctx, logins.For(w, r), nil)
//	client.HandleCallback(ctx, logins.For(w, r), r.URL.Query())
//
// The cookie is signed, not encrypted: it holds nothing the browser's owner may
// not see. A person who keeps a copy of the cookie can send it again; the realm
// takes each code once.
type CookieStore struct {
	// Insecure leaves out Secure and the __Host- prefix. Only where the app is
	// reached over plain http in development: a browser drops both there.
	Insecure bool

	key []byte
}

// NewCookieStore returns a store that signs with secret: at least 32 random
// characters, the same on every replica and across restarts. The app's session
// secret will do; the key is derived from it for this purpose alone.
func NewCookieStore(secret string) (*CookieStore, error) {
	if len(secret) < 32 {
		return nil, errors.New("stack: the secret of a cookie store must be at least 32 characters")
	}
	return &CookieStore{key: sign([]byte(secret), "saas-stack login cookie")}, nil
}

// For returns the store of the browser that sent r. Its cookies go to w, so it
// is used before anything is written there.
func (s *CookieStore) For(w http.ResponseWriter, r *http.Request) TransactionStore {
	b := &browserCookies{w: w, key: s.key, secure: !s.Insecure, prefix: "oidc_login_", jar: map[string]string{}}
	if b.secure {
		b.prefix = "__Host-" + b.prefix
	}
	for _, c := range r.Cookies() {
		if strings.HasPrefix(c.Name, b.prefix) {
			b.jar[c.Name] = c.Value
		}
	}
	return b
}

type browserCookies struct {
	w      http.ResponseWriter
	key    []byte
	secure bool
	prefix string
	jar    map[string]string
}

func (b *browserCookies) Put(_ context.Context, state string, tx Transaction) error {
	if !mintedState.MatchString(state) {
		return errors.New("stack: not a state of this package")
	}
	name := b.name(state)
	type login struct {
		name      string
		createdAt time.Time
	}
	var others []login
	for other, value := range b.jar {
		if tx, ok := b.open(value); ok && other != name {
			others = append(others, login{other, tx.CreatedAt})
		}
	}
	slices.SortFunc(others, func(x, y login) int { return y.createdAt.Compare(x.createdAt) })
	for _, old := range others[min(len(others), maxLoginCookies-1):] {
		b.write(old.name, "", -1)
	}

	value, err := b.seal(tx)
	if err == nil && len(value) > maxLoginCookie {
		// The person signs in all the same, and lands on the start page.
		tx.ReturnTo = ""
		value, err = b.seal(tx)
	}
	if err != nil {
		return err
	}
	b.write(name, value, max(1, int(time.Until(tx.CreatedAt.Add(loginTTL)).Seconds())))
	return nil
}

func (b *browserCookies) Take(_ context.Context, state string) (Transaction, bool, error) {
	if !mintedState.MatchString(state) {
		return Transaction{}, false, nil
	}
	name := b.name(state)
	tx, ok := b.open(b.jar[name])
	if !ok || tx.State != state {
		return Transaction{}, false, nil
	}
	b.write(name, "", -1)
	return tx, true, nil
}

func (b *browserCookies) name(state string) string { return b.prefix + state[:22] }

func (b *browserCookies) write(name, value string, maxAge int) {
	if maxAge > 0 {
		b.jar[name] = value
	} else {
		delete(b.jar, name)
	}
	http.SetCookie(b.w, &http.Cookie{
		Name: name, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: b.secure, SameSite: http.SameSiteLaxMode,
	})
}

func (b *browserCookies) seal(tx Transaction) (string, error) {
	raw, err := json.Marshal(tx)
	if err != nil {
		return "", err
	}
	payload := base64.RawURLEncoding.EncodeToString(raw)
	return payload + "." + base64.RawURLEncoding.EncodeToString(sign(b.key, payload)), nil
}

func (b *browserCookies) open(cookie string) (tx Transaction, ok bool) {
	payload, mac, _ := strings.Cut(cookie, ".")
	given, err := base64.RawURLEncoding.DecodeString(mac)
	if err != nil || !hmac.Equal(given, sign(b.key, payload)) {
		return Transaction{}, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload)
	if err != nil || json.Unmarshal(raw, &tx) != nil {
		return Transaction{}, false
	}
	return tx, time.Since(tx.CreatedAt) <= loginTTL
}

func sign(key []byte, message string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(message))
	return mac.Sum(nil)
}

// MemoryStore keeps logins in this process's memory, for tests and for an app
// of one instance: a login started on one replica cannot be completed on
// another.
//
// It is no [TransactionStore] itself, because a login belongs to the browser
// that began it: [MemoryStore.ForBrowser] gives the store of one browser. An
// app with no session at all uses a [CookieStore] instead.
type MemoryStore struct {
	ttl     time.Duration
	mu      sync.Mutex
	entries map[loginKey]Transaction
}

type loginKey struct{ browser, state string }

// NewMemoryStore returns a store that forgets a transaction after ttl. Pass 0
// for the default of 10 minutes.
func NewMemoryStore(ttl time.Duration) *MemoryStore {
	if ttl <= 0 {
		ttl = loginTTL
	}
	return &MemoryStore{ttl: ttl, entries: map[loginKey]Transaction{}}
}

// ForBrowser returns the logins of one browser. The id is what tells this
// browser from every other one: the id of its session, or a random value in a
// cookie of its own. Never something a link can carry. With an empty id nothing
// is stored: Put returns an error.
func (s *MemoryStore) ForBrowser(id string) TransactionStore { return memoryLogins{s, id} }

type memoryLogins struct {
	store   *MemoryStore
	browser string
}

func (m memoryLogins) Put(_ context.Context, state string, tx Transaction) error {
	if m.browser == "" {
		return errors.New("stack: MemoryStore.ForBrowser needs the id of the browser's session")
	}
	m.store.mu.Lock()
	defer m.store.mu.Unlock()
	cutoff := time.Now().Add(-m.store.ttl)
	maps.DeleteFunc(m.store.entries, func(_ loginKey, tx Transaction) bool { return tx.CreatedAt.Before(cutoff) })
	m.store.entries[loginKey{m.browser, state}] = tx
	return nil
}

func (m memoryLogins) Take(_ context.Context, state string) (Transaction, bool, error) {
	m.store.mu.Lock()
	defer m.store.mu.Unlock()
	key := loginKey{m.browser, state}
	tx, ok := m.store.entries[key]
	delete(m.store.entries, key)
	if !ok || time.Since(tx.CreatedAt) > m.store.ttl {
		return Transaction{}, false, nil
	}
	return tx, true, nil
}

// FuncStore adapts a single session slot to a TransactionStore.
//
// This is the Go answer to the Node SDK's objectStore(req.session): an app that
// already has a session gives this a load and a save, and adds no dependency.
// Only one login can be in flight per session at a time, which is what a
// browser actually does.
//
//	store := stack.FuncStore(
//	    func(context.Context) (stack.Transaction, bool, error) { return sess.Tx, sess.HasTx, nil },
//	    func(_ context.Context, tx *stack.Transaction) error { sess.Tx, sess.HasTx = deref(tx); return save(sess) },
//	)
//
// save is called with nil to clear the slot, which happens when the callback of
// the login in it arrives. A callback with another state finds nothing and
// leaves the slot as it is.
func FuncStore(
	load func(ctx context.Context) (Transaction, bool, error),
	save func(ctx context.Context, tx *Transaction) error,
) TransactionStore {
	return &funcStore{load: load, save: save}
}

type funcStore struct {
	load func(ctx context.Context) (Transaction, bool, error)
	save func(ctx context.Context, tx *Transaction) error
}

func (s *funcStore) Put(ctx context.Context, _ string, tx Transaction) error {
	return s.save(ctx, &tx)
}

func (s *funcStore) Take(ctx context.Context, state string) (Transaction, bool, error) {
	tx, ok, err := s.load(ctx)
	if err != nil || !ok || tx.State != state {
		return Transaction{}, false, err
	}
	// One shot: gone the moment it is asked for.
	if err := s.save(ctx, nil); err != nil {
		return Transaction{}, false, err
	}
	return tx, true, nil
}
