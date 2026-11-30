package stack

import (
	"context"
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
	// ReturnTo is where the app wanted the user after sign-in. The SDK never
	// redirects; it just carries this back to you.
	ReturnTo string `json:"return_to,omitempty"`
	// CreatedAt lets a store expire an abandoned login.
	CreatedAt time.Time `json:"created_at"`
}

// TransactionStore is where the login transaction lives between the redirect
// and the callback.
//
// Two methods on purpose: an app that already has a session backs this with
// its session, and an app with no session at all backs it with a cookie, Redis
// or a table, without this package caring which. No session library is
// imposed.
//
// Take MUST be destructive: a transaction that can be read twice is a
// transaction that can be replayed. Take must also refuse a transaction whose
// State does not match the state argument — while still consuming it.
type TransactionStore interface {
	Put(ctx context.Context, state string, tx Transaction) error
	Take(ctx context.Context, state string) (tx Transaction, found bool, err error)
}

// MemoryStore is a process-local store, for tests and for single-instance apps
// with no session at all.
//
// Not for a multi-replica deployment: a login started on one replica cannot be
// completed on another.
type MemoryStore struct {
	ttl     time.Duration
	mu      sync.Mutex
	entries map[string]Transaction
}

// NewMemoryStore returns a store that forgets a transaction after ttl. Pass 0
// for the default of 10 minutes — long enough for a real person to get through
// a password, an email code and a second factor.
func NewMemoryStore(ttl time.Duration) *MemoryStore {
	if ttl <= 0 {
		ttl = 10 * time.Minute
	}
	return &MemoryStore{ttl: ttl, entries: map[string]Transaction{}}
}

func (s *MemoryStore) Put(_ context.Context, state string, tx Transaction) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cutoff := time.Now().Add(-s.ttl)
	for k, v := range s.entries {
		if v.CreatedAt.Before(cutoff) {
			delete(s.entries, k)
		}
	}
	s.entries[state] = tx
	return nil
}

func (s *MemoryStore) Take(_ context.Context, state string) (Transaction, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, ok := s.entries[state]
	delete(s.entries, state)
	if !ok {
		return Transaction{}, false, nil
	}
	if time.Since(tx.CreatedAt) > s.ttl {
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
// save is called with nil to clear the slot. The returned store consumes the
// slot on Take whether or not the state matched, so a replayed callback finds
// an empty slot even if the first attempt failed.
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
	// Clear first and unconditionally — one shot, matched or not.
	if clearErr := s.save(ctx, nil); err == nil {
		err = clearErr
	}
	if err != nil {
		return Transaction{}, false, err
	}
	if !ok || tx.State != state {
		return Transaction{}, false, nil
	}
	return tx, true, nil
}
