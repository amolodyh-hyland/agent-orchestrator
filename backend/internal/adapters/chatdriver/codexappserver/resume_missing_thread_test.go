package codexappserver

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A switch target that never had a turn left Codex an empty rollout. Waking it
// must start a new thread when the caller proves it never started, and must
// still refuse otherwise.
func TestCodexResumeOfAThreadThatNeverStarted(t *testing.T) {
	const empty = "failed to read thread: thread-store internal error: failed to read session metadata /x/rollout.jsonl: rollout at /x/rollout.jsonl is empty"
	for _, tt := range []struct {
		name           string
		freshIfMissing bool
	}{
		{"started fresh when it never had a turn", true},
		{"refused without that proof", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.replyError("thread/resume", -32603, empty)
			srv.respondTo("thread/start", `{"thread":{"id":"thread-new"},"model":"gpt-test"}`)
			conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "unanswered-codex", ProviderConversationID: "thread-empty", WorkspacePath: t.TempDir(),
				FreshIfMissing: tt.freshIfMissing,
			})
			if !tt.freshIfMissing {
				if !errors.Is(err, ports.ErrChatResumeFailed) {
					t.Fatalf("resume = %v, want ErrChatResumeFailed", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("resume: %v", err)
			}
			defer func() { _ = conv.Close() }()
			if got := conv.ProviderConversationID(); got != "thread-new" {
				t.Fatalf("thread = %q, want the new thread-new", got)
			}
		})
	}
}

func TestCodexResumeNamesAThreadTheProviderDoesNotHave(t *testing.T) {
	for _, tt := range []struct {
		name        string
		code        int
		message     string
		wantMissing bool
	}{
		{"no rollout", -32600, "no rollout found for thread id thread-gone", true},
		{"empty rollout", -32603, "failed to read thread: rollout at /x/rollout.jsonl is empty", true},
		{"active writer", -32600, "thread thread-gone already has an active writer", false},
		{"other failure", -32603, "app-server is shutting down", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.replyError("thread/resume", tt.code, tt.message)
			_, err := d.Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "gone-codex", ProviderConversationID: "thread-gone", WorkspacePath: t.TempDir(),
			})
			if err == nil {
				t.Fatal("resume succeeded, want a failure")
			}
			if got := errors.Is(err, ports.ErrChatProviderConversationMissing); got != tt.wantMissing {
				t.Fatalf("resume = %v; missing = %v, want %v", err, got, tt.wantMissing)
			}
			if tt.wantMissing && !errors.Is(err, ports.ErrChatResumeFailed) {
				t.Fatalf("resume = %v, want it to stay a resume failure too", err)
			}
		})
	}
}
