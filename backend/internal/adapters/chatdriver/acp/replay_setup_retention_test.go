package acp

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"strings"
	"sync"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

type retentionLog struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *retentionLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *retentionLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func setupCatalog() acpsdk.SessionNotification {
	return acpsdk.SessionNotification{SessionId: "s", Update: acpsdk.SessionUpdate{AvailableCommandsUpdate: &acpsdk.SessionAvailableCommandsUpdate{
		SessionUpdate:     "available_commands_update",
		AvailableCommands: []acpsdk.AvailableCommand{{Name: "compact", Description: "Compact"}},
	}}}
}

func setupUsage(n int, pad int) acpsdk.SessionNotification {
	meta := map[string]any{"n": n}
	if pad > 0 {
		meta["pad"] = strings.Repeat("p", pad)
	}
	return acpsdk.SessionNotification{SessionId: "s", Update: acpsdk.SessionUpdate{UsageUpdate: &acpsdk.SessionUsageUpdate{
		SessionUpdate: "usage_update", Used: n, Size: 1000, Meta: meta,
	}}}
}

func setupInfo(n int, pad int) acpsdk.SessionNotification {
	title := strings.Repeat("t", pad)
	return acpsdk.SessionNotification{SessionId: "s", Update: acpsdk.SessionUpdate{SessionInfoUpdate: &acpsdk.SessionSessionInfoUpdate{
		SessionUpdate: "session_info_update", Title: &title, Meta: map[string]any{"n": n},
	}}}
}

// retainedSetup lists the live setup updates in buffer order, skipping any
// evicted slot.
func retainedSetup(c *conversation) (kinds []string, usageNs []int) {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	for _, update := range c.replayUpdates {
		if update.dropped {
			continue
		}
		switch {
		case update.params.Update.AvailableCommandsUpdate != nil:
			kinds = append(kinds, "commands")
		case update.params.Update.UsageUpdate != nil:
			kinds = append(kinds, "usage")
			if n, ok := update.params.Update.UsageUpdate.Meta["n"].(int); ok {
				usageNs = append(usageNs, n)
			}
		case update.params.Update.SessionInfoUpdate != nil:
			kinds = append(kinds, "info")
		}
	}
	return kinds, usageNs
}

func hasKind(kinds []string, want string) bool {
	for _, kind := range kinds {
		if kind == want {
			return true
		}
	}
	return false
}

// Evicted setup slots must not stay in the replay buffer: the buffer is
// compacted so its size follows the retained updates, not the number received,
// and the drain never hands an evicted slot to the update handler.
func TestReplayEvictedSetupSlotsAreCompactedAndNeverDrained(t *testing.T) {
	var logs retentionLog
	c := replayConversation()
	c.log = slog.New(slog.NewTextHandler(&logs, nil))
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	for i := 0; i < 5000; i++ {
		c.captureReplayUpdate(setupUsage(i, 0))
	}
	c.replayMu.Lock()
	length := len(c.replayUpdates)
	c.replayMu.Unlock()
	if length > 1024 {
		t.Fatalf("replay buffer holds %d slots after 5000 superseded setup updates; want it compacted", length)
	}
	kinds, usageNs := retainedSetup(c)
	if !hasKind(kinds, "commands") || len(usageNs) == 0 || usageNs[len(usageNs)-1] != 4999 {
		t.Fatalf("retained = %v usage %v; want the catalog and the latest usage", kinds, usageNs)
	}
	if err := c.drainAndFinishReplay(context.Background()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if strings.Contains(logs.String(), "unexpected session") {
		t.Fatalf("drain handed an evicted slot to the update handler:\n%s", logs.String())
	}
}

// One setup update that cannot fit the byte bound on its own is rejected before
// it changes retention state, so it cannot wipe a valid catalog.
func TestReplayOversizedSetupUpdateDoesNotEvictTheCatalog(t *testing.T) {
	c := replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	c.captureReplayUpdate(setupInfo(1, 5<<20)) // over the 4 MiB bound, under a 10 MiB frame
	kinds, _ := retainedSetup(c)
	if !hasKind(kinds, "commands") {
		t.Fatalf("retained = %v; the oversized update evicted the catalog", kinds)
	}
	if hasKind(kinds, "info") {
		t.Fatalf("retained = %v; the oversized update must be rejected", kinds)
	}
}

// An update exactly at the byte bound fits; one byte over does not.
func TestReplaySetupUpdateAtTheByteBoundIsKept(t *testing.T) {
	encoded, err := json.Marshal(setupCatalog())
	if err != nil {
		t.Fatal(err)
	}
	previous := maxReplayMetadataBytes
	t.Cleanup(func() { maxReplayMetadataBytes = previous })

	maxReplayMetadataBytes = int64(len(encoded))
	c := replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	if kinds, _ := retainedSetup(c); !hasKind(kinds, "commands") {
		t.Fatalf("an update exactly at the byte bound was rejected: %v", kinds)
	}

	maxReplayMetadataBytes = int64(len(encoded)) - 1
	c = replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	if kinds, _ := retainedSetup(c); hasKind(kinds, "commands") {
		t.Fatalf("an update one byte over the bound was kept: %v", kinds)
	}
}

// When the bound is exceeded and every retained update is the newest of its
// field, the newcomer is rejected: the sole snapshot of a different field is
// never evicted to make room.
func TestReplayNewestOfAFieldIsNotEvictedForANewcomer(t *testing.T) {
	c := replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	c.captureReplayUpdate(setupUsage(1, 2500<<10))
	c.captureReplayUpdate(setupInfo(2, 2500<<10)) // together over the 4 MiB bound
	kinds, _ := retainedSetup(c)
	if !hasKind(kinds, "commands") || !hasKind(kinds, "usage") {
		t.Fatalf("retained = %v; a newcomer evicted the sole snapshot of another field", kinds)
	}
	if hasKind(kinds, "info") {
		t.Fatalf("retained = %v; the newcomer that does not fit must be rejected", kinds)
	}
	// A newer update of an already retained field supersedes it and fits.
	c.captureReplayUpdate(setupUsage(3, 100<<10))
	kinds, usageNs := retainedSetup(c)
	if !hasKind(kinds, "commands") || len(usageNs) == 0 || usageNs[len(usageNs)-1] != 3 {
		t.Fatalf("retained = %v usage %v; the newer usage snapshot should replace the old", kinds, usageNs)
	}
}

// Churn before and after a transcript overflow, with compaction in between,
// keeps the latest of each field in arrival order and a bounded buffer.
func TestReplaySetupRetentionAcrossOverflowAndCompaction(t *testing.T) {
	tinyReplayBudget(t, 4096, 1000)
	var logs retentionLog
	c := replayConversation()
	c.log = slog.New(slog.NewTextHandler(&logs, nil))
	c.beginHistoryReplayBudgeted("s", true)
	for i := 0; i < 400; i++ {
		c.captureReplayUpdate(setupUsage(i, 0))
		if i == 100 {
			c.captureReplayUpdate(setupCatalog())
		}
	}
	for i := 0; i < 20; i++ { // transcript overflow
		c.captureReplayUpdate(replayAgentChunk("s", "a", strings.Repeat("x", 600)))
	}
	for i := 400; i < 900; i++ {
		c.captureReplayUpdate(setupUsage(i, 0))
	}
	c.replayMu.Lock()
	overflowed, length := c.replayOverflow, len(c.replayUpdates)
	c.replayMu.Unlock()
	if !overflowed {
		t.Fatal("transcript did not overflow")
	}
	if length > 1024 {
		t.Fatalf("buffer holds %d slots; want it bounded", length)
	}
	kinds, usageNs := retainedSetup(c)
	if !hasKind(kinds, "commands") {
		t.Fatalf("retained = %v; the catalog was evicted", kinds)
	}
	for i := 1; i < len(usageNs); i++ {
		if usageNs[i] <= usageNs[i-1] {
			t.Fatalf("usage updates out of arrival order: %v", usageNs)
		}
	}
	if len(usageNs) == 0 || usageNs[len(usageNs)-1] != 899 {
		t.Fatalf("usage retained %v; want the latest (899)", usageNs)
	}
	if err := c.drainAndFinishReplay(context.Background()); err == nil {
		t.Fatal("drain after overflow = nil, want the explicit overflow error")
	}
	if strings.Contains(logs.String(), "unexpected session") {
		t.Fatalf("drain handed an evicted slot to the update handler:\n%s", logs.String())
	}
}
