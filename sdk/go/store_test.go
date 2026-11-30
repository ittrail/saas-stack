package stack

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestMemoryStoreIsOneShot(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore(0)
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
	s := NewMemoryStore(50 * time.Millisecond)
	if err := s.Put(ctx, "s1", Transaction{State: "s1", CreatedAt: time.Now().Add(-time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := s.Take(ctx, "s1"); found {
		t.Fatal("an abandoned login must expire")
	}
}

func TestMemoryStoreDoesNotMixUpLogins(t *testing.T) {
	ctx := context.Background()
	s := NewMemoryStore(0)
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

	t.Run("a mismatched state still consumes the slot", func(t *testing.T) {
		// So a replayed callback finds an empty slot even if the first attempt
		// failed.
		store, _ := newStore()
		_ = store.Put(ctx, "s1", Transaction{State: "s1", CreatedAt: time.Now()})
		if _, found, _ := store.Take(ctx, "somebody-elses-state"); found {
			t.Fatal("Take must refuse a state that does not match")
		}
		if _, found, _ := store.Take(ctx, "s1"); found {
			t.Fatal("the rightful state must find nothing either: the slot was consumed")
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
