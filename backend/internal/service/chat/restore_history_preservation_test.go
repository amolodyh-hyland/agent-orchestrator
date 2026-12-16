package chat_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// skippedReplayConversation is what an ACP driver returns after its transcript
// load failed and it resumed the session without replay: typed history reads as
// unavailable, which a non-required restore tolerates.
type skippedReplayConversation struct{ *fakeConversation }

func (skippedReplayConversation) HistoryReplaySkipped() bool { return true }

func (skippedReplayConversation) ReadHistory(context.Context) ([]ports.ChatEvent, error) {
	return nil, fmt.Errorf("%w: replay skipped after a failed load", ports.ErrChatHistoryUnavailable)
}

// scopeCountingStore counts PR92's provider-scoped durable read on the same
// counter as the full snapshot, so "durable history was read" covers both routes
// a restore can take to it.
type scopeCountingStore struct {
	*sqlite.Store
	reads *atomic.Int32
}

func (s scopeCountingStore) ConversationProviderScopeRows(
	ctx context.Context, conversationID, providerScopeID string,
) ([]domain.ConversationTurn, []domain.ConversationMessage, []domain.ConversationActivity, error) {
	s.reads.Add(1)
	return s.Store.ConversationProviderScopeRows(ctx, conversationID, providerScopeID)
}

// countingSnapshotReader is the production snapshot adapter plus a call counter,
// so a test can prove whether a restore loaded the full durable snapshot.
func countingSnapshotReader(st *sqlite.Store, calls *atomic.Int32) chatsvc.SnapshotReader {
	return chatsvc.SnapshotReaderFunc(func(ctx context.Context, conversationID string) (chatsvc.ConversationRows, error) {
		calls.Add(1)
		rows, err := st.LoadConversationSnapshot(ctx, conversationID)
		if err != nil {
			return chatsvc.ConversationRows{}, err
		}
		return chatsvc.ConversationRows{
			Conversation:                     rows.Conversation,
			ActiveBranch:                     rows.ActiveBranch,
			EditFloorSequence:                rows.EditFloorSequence,
			NativeForkAvailableAfterSequence: rows.NativeForkAvailableAfterSequence,
			Turns:                            rows.Turns,
			Messages:                         rows.Messages,
			Activities:                       rows.Activities,
			BranchPoints:                     rows.BranchPoints,
			BranchedFromEarlierMessage:       rows.BranchedFromEarlierMessage,
			BatchedDeliveries:                rows.BatchedDeliveries,
		}, nil
	})
}

// durableHistoryDigest fingerprints every durable row a restore could touch, so
// a test can prove a restore (successful or failed) neither dropped nor altered
// any of it.
func durableHistoryDigest(t *testing.T, st *sqlite.Store, conversationID string) (string, int) {
	t.Helper()
	rows, err := st.LoadConversationSnapshot(context.Background(), conversationID)
	if err != nil {
		t.Fatalf("LoadConversationSnapshot: %v", err)
	}
	hash := sha256.New()
	for _, activity := range rows.Activities {
		fmt.Fprintf(hash, "a|%s|%d|%s|%s\n", activity.ID, activity.Sequence, activity.Status, activity.Summary)
	}
	for _, message := range rows.Messages {
		fmt.Fprintf(hash, "m|%s|%d|%s\n", message.ID, message.Sequence, message.Text)
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), len(rows.Activities) + len(rows.Messages)
}

// seedLargeSyntheticHistory writes a synthetic long conversation (no real
// content) of the size that makes a provider transcript replay impractical.
func seedLargeSyntheticHistory(t *testing.T, st *sqlite.Store, conversationID string, session domain.SessionID, rows int) {
	t.Helper()
	ctx := context.Background()
	now := time.Date(2026, 9, 1, 8, 0, 0, 0, time.UTC)
	if _, err := st.CreateConversation(ctx, conversationID, domain.ConversationScopeSession, testProject, session, now); err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	filler := strings.Repeat("synthetic-history-", 60)
	for i := 0; i < rows; i++ {
		if err := st.UpsertActivity(ctx, conversationID, "", domain.ConversationActivity{
			ID: fmt.Sprintf("%s-synthetic-%05d", conversationID, i), Kind: domain.ActivityKindSystem,
			Status: domain.ActivityStatusCompleted, Summary: fmt.Sprintf("%d %s", i, filler),
			ProviderItemID: fmt.Sprintf("%s-item-%05d", conversationID, i),
		}, now.Add(time.Duration(i)*time.Second)); err != nil {
			t.Fatalf("seed synthetic history row %d: %v", i, err)
		}
	}
}

func TestRestoreWithFailedTranscriptReplayPreservesLargeDurableHistory(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	const conversationID = "conversation-large-restore"
	seedLargeSyntheticHistory(t, st, conversationID, testSession, 1500)
	before, count := durableHistoryDigest(t, st, conversationID)
	if count < 1500 {
		t.Fatalf("seeded %d durable rows, want at least 1500", count)
	}

	// The unhealthy session's provider fails the transcript load every time; the
	// driver then either resumes without replay (healthy) or cannot (failing).
	failing := atomic.Bool{}
	var resumes, snapshotLoads atomic.Int32
	svc := chatsvc.New(chatsvc.Options{
		Store: scopeCountingStore{st, &snapshotLoads}, Sessions: st,
		Reader: countingSnapshotReader(st, &snapshotLoads),
		Drivers: fakeRegistry{driver: fakeDriver{
			resume: func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				resumes.Add(1)
				if failing.Load() {
					return nil, fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, ports.ErrChatHistoryLoadFailed)
				}
				conv := newFakeConversation()
				conv.providerConversationID = cfg.ProviderConversationID
				return skippedReplayConversation{conv}, nil
			},
		}},
		Log:   slog.New(slog.DiscardHandler),
		NewID: func() string { return fmt.Sprintf("id-%d", time.Now().UnixNano()) },
	})
	t.Cleanup(func() { svc.StopAll(context.Background()) })
	start := func() error {
		_, err := svc.Start(ctx, chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
			Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
		})
		return err
	}
	assertUnchanged := func(stage string) {
		t.Helper()
		after, afterCount := durableHistoryDigest(t, st, conversationID)
		if after != before || afterCount != count {
			t.Fatalf("%s: durable history changed (rows %d -> %d)", stage, count, afterCount)
		}
	}

	// Healthy recovery with the replay skipped, repeated across stop/start.
	for round := 1; round <= 3; round++ {
		if err := start(); err != nil {
			t.Fatalf("restore round %d: %v", round, err)
		}
		assertUnchanged(fmt.Sprintf("healthy restore %d", round))
		if loads := snapshotLoads.Load(); loads != 0 {
			t.Fatalf("restore %d loaded the full durable snapshot %d times on the skipped-replay path", round, loads)
		}
		if err := svc.Stop(ctx, testSession); err != nil {
			t.Fatalf("stop round %d: %v", round, err)
		}
		assertUnchanged(fmt.Sprintf("stop %d", round))
	}

	// Recovery that cannot proceed fails closed, repeatedly, and keeps every row.
	failing.Store(true)
	for round := 1; round <= 3; round++ {
		err := start()
		if !errors.Is(err, ports.ErrChatResumeFailed) {
			t.Fatalf("failing restore round %d = %v, want ErrChatResumeFailed", round, err)
		}
		assertUnchanged(fmt.Sprintf("failed restore %d", round))
	}

	// The same session recovers once the provider can resume again.
	failing.Store(false)
	if err := start(); err != nil {
		t.Fatalf("restore after failures: %v", err)
	}
	assertUnchanged("restore after failures")
}

// One unreadable orchestrator transcript must not touch a healthy session
// restored by the same service.
func TestFailedRestoreLeavesHealthySessionUsable(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	now := time.Date(2026, 9, 2, 8, 0, 0, 0, time.UTC)
	other, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessCodex,
		Mode: domain.SessionModeChat, CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	seedLargeSyntheticHistory(t, st, "conversation-failing", testSession, 50)
	seedLargeSyntheticHistory(t, st, "conversation-healthy", other.ID, 50)
	healthyBefore, healthyCount := durableHistoryDigest(t, st, "conversation-healthy")

	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st,
		Drivers: fakeRegistry{driver: fakeDriver{
			resume: func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				if cfg.SessionID == testSession {
					return nil, fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, ports.ErrChatHistoryLoadFailed)
				}
				conv := newFakeConversation()
				conv.providerConversationID = cfg.ProviderConversationID
				return conv, nil
			},
		}},
		Log:   slog.New(slog.DiscardHandler),
		NewID: func() string { return fmt.Sprintf("id-%d", time.Now().UnixNano()) },
	})
	t.Cleanup(func() { svc.StopAll(context.Background()) })

	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-bad",
	}); !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("failing restore = %v, want ErrChatResumeFailed", err)
	}
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: other.ID, ProjectID: testProject, Kind: domain.KindWorker,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-good",
	}); err != nil {
		t.Fatalf("healthy restore after a failed one: %v", err)
	}
	if _, err := svc.Controller(other.ID); err != nil {
		t.Fatalf("healthy session controller: %v", err)
	}
	if after, count := durableHistoryDigest(t, st, "conversation-healthy"); after != healthyBefore || count != healthyCount {
		t.Fatal("healthy session's durable history changed")
	}
}

// Contrast: when the driver did replay (or cannot say), the restore still loads
// the durable snapshot so native history is deduplicated against it.
func TestRestoreWithReplayStillLoadsDurableSnapshotForDedupe(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	seedLargeSyntheticHistory(t, st, "conversation-replayed", testSession, 20)
	var snapshotLoads atomic.Int32
	svc := chatsvc.New(chatsvc.Options{
		Store: scopeCountingStore{st, &snapshotLoads}, Sessions: st,
		Reader: countingSnapshotReader(st, &snapshotLoads),
		Drivers: fakeRegistry{driver: fakeDriver{
			resume: func(cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
				conv := newFakeConversation()
				conv.providerConversationID = cfg.ProviderConversationID
				return &nativeHistoryConversation{fakeConversation: conv}, nil
			},
		}},
		Log:   slog.New(slog.DiscardHandler),
		NewID: func() string { return fmt.Sprintf("id-%d", time.Now().UnixNano()) },
	})
	t.Cleanup(func() { svc.StopAll(context.Background()) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
		Harness: domain.HarnessCodex, WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
	}); err != nil {
		t.Fatalf("restore: %v", err)
	}
	if snapshotLoads.Load() == 0 {
		t.Fatal("a restore that reads native history did not read durable history (snapshot or provider-scoped rows)")
	}
}
