package acp

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"math/rand"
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

func retainedInfoN(c *conversation) (n int, ok bool) {
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	for _, update := range c.replayUpdates {
		if update.dropped || update.params.Update.SessionInfoUpdate == nil {
			continue
		}
		if value, found := update.params.Update.SessionInfoUpdate.Meta["n"].(int); found {
			n, ok = value, true
		}
	}
	return n, ok
}

// A replacement that fits the bound by itself but not beside another field's
// only snapshot is rejected WITHOUT losing the value it would have replaced, and
// leaves every index valid: later churn that forces compaction neither loses the
// old value nor panics on a stale index.
func TestReplayRejectedReplacementKeepsPreviousValueAndValidIndexes(t *testing.T) {
	c := replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	c.captureReplayUpdate(setupCatalog())
	c.captureReplayUpdate(setupUsage(1, 2500<<10)) // another field's only snapshot
	c.captureReplayUpdate(setupInfo(2, 1000<<10))  // fits beside it
	c.captureReplayUpdate(setupInfo(3, 2500<<10))  // alone it fits; beside usage it does not
	if n, ok := retainedInfoN(c); !ok || n != 2 {
		t.Fatalf("session info retained = %d (present %v); the rejected replacement must keep the previous value (2)", n, ok)
	}
	// Churn that forces compaction (the old value and catalog must survive it).
	for i := 0; i < 600; i++ {
		c.captureReplayUpdate(setupUsage(10+i, 0))
	}
	for i := 0; i < 600; i++ {
		c.captureReplayUpdate(setupUsage(700+i, 0))
	}
	kinds, usageNs := retainedSetup(c)
	if !hasKind(kinds, "commands") || len(usageNs) == 0 || usageNs[len(usageNs)-1] != 1299 {
		t.Fatalf("retained = %v usage %v after churn", kinds, usageNs)
	}
	if n, ok := retainedInfoN(c); !ok || n != 2 {
		t.Fatalf("session info retained = %d (present %v) after compaction; want the previous value (2)", n, ok)
	}
	if err := c.drainAndFinishReplay(context.Background()); err != nil {
		t.Fatalf("drain: %v", err)
	}
}

func checkRetentionInvariants(t *testing.T, c *conversation, step int) {
	t.Helper()
	c.replayMu.Lock()
	defer c.replayMu.Unlock()
	var bytes int64
	seen := map[int]bool{}
	for _, index := range c.replayMetaQueue {
		if index < 0 || index >= len(c.replayUpdates) || c.replayUpdates[index].dropped || !c.replayUpdates[index].meta {
			t.Fatalf("step %d: queue holds invalid index %d (buffer %d)", step, index, len(c.replayUpdates))
		}
		if seen[index] {
			t.Fatalf("step %d: queue holds index %d twice", step, index)
		}
		seen[index] = true
		bytes += c.replayUpdates[index].size
	}
	if bytes != c.replayMetaBytes {
		t.Fatalf("step %d: byte accounting %d != queue total %d", step, c.replayMetaBytes, bytes)
	}
	if bytes > maxReplayMetadataBytes || len(c.replayMetaQueue) > maxReplayMetadata {
		t.Fatalf("step %d: bounds broken: %d bytes, %d updates", step, bytes, len(c.replayMetaQueue))
	}
	for key, index := range c.replayMetaLatest {
		if !seen[index] {
			t.Fatalf("step %d: latest[%q] = %d is not a retained update", step, key, index)
		}
	}
	live := 0
	for _, update := range c.replayUpdates {
		if update.meta && !update.dropped {
			live++
		}
	}
	if live != len(c.replayMetaQueue) {
		t.Fatalf("step %d: %d live setup slots but %d queued", step, live, len(c.replayMetaQueue))
	}
	tombstones := 0
	for _, update := range c.replayUpdates {
		if update.dropped {
			tombstones++
		}
	}
	if tombstones != c.replayDropped || (tombstones >= 64 && tombstones*2 >= len(c.replayUpdates)) {
		t.Fatalf("step %d: %d evicted slots (counted %d) in a buffer of %d; want them compacted", step, tombstones, c.replayDropped, len(c.replayUpdates))
	}
}

// A seeded random sequence of setup updates of mixed fields and sizes, with
// small bounds so evictions, rejections and compactions all happen, never breaks
// the retention invariants and never panics.
func TestReplaySetupRetentionInvariantsUnderRandomUpdates(t *testing.T) {
	previousCount, previousBytes := maxReplayMetadata, maxReplayMetadataBytes
	maxReplayMetadata, maxReplayMetadataBytes = 12, 96<<10
	t.Cleanup(func() { maxReplayMetadata, maxReplayMetadataBytes = previousCount, previousBytes })
	for seed := int64(1); seed <= 20; seed++ {
		rng := rand.New(rand.NewSource(seed))
		c := replayConversation()
		c.beginHistoryReplayBudgeted("s", true)
		for step := 0; step < 1500; step++ {
			pad := []int{0, 100, 4 << 10, 30 << 10, 70 << 10, 200 << 10}[rng.Intn(6)]
			switch rng.Intn(4) {
			case 0:
				c.captureReplayUpdate(setupCatalog())
			case 1:
				c.captureReplayUpdate(setupUsage(step, pad))
			case 2:
				c.captureReplayUpdate(setupInfo(step, pad+1))
			default:
				c.captureReplayUpdate(replayAgentChunk("s", "a", "x")) // transcript content interleaved
			}
			checkRetentionInvariants(t, c, step)
		}
		if err := c.drainAndFinishReplay(context.Background()); err != nil {
			t.Fatalf("seed %d: drain: %v", seed, err)
		}
	}
}

// The plain-text fast path may only apply when nothing else in the notification
// can be large: its own envelope metadata and its session id count too. Small
// text chunks with large envelope metadata must not slip under the budget.
func TestReplayUpdateBytesCountsEnvelopeMetadataAndSessionID(t *testing.T) {
	pad := strings.Repeat("m", 50<<10)
	chunks := map[string]acpsdk.SessionNotification{
		"user":      replayUserChunk("s", "u1", "hi"),
		"assistant": replayAgentChunk("s", "a1", "hi"),
		"thought": {SessionId: "s", Update: acpsdk.SessionUpdate{AgentThoughtChunk: &acpsdk.SessionUpdateAgentThoughtChunk{
			Content: acpsdk.ContentBlock{Text: &acpsdk.ContentBlockText{Text: "hi"}},
		}}},
	}
	for name, base := range chunks {
		t.Run(name+" envelope meta", func(t *testing.T) {
			n := base
			n.Meta = map[string]any{"pad": pad}
			if got := replayUpdateBytes(n); got < int64(len(pad)) {
				t.Fatalf("size = %d; want at least the %d bytes of envelope metadata", got, len(pad))
			}
		})
		t.Run(name+" session id", func(t *testing.T) {
			n := base
			n.SessionId = acpsdk.SessionId(strings.Repeat("s", 50<<10))
			if got := replayUpdateBytes(n); got < 50<<10 {
				t.Fatalf("size = %d; want at least the 50 KiB session id", got)
			}
		})
	}
}

// Many small text chunks whose envelopes carry large metadata overflow the
// budget instead of holding far more than it while staying under the count cap.
func TestReplayOverflowsOnSmallChunksWithLargeEnvelopeMetadata(t *testing.T) {
	tinyReplayBudget(t, 1<<20, 50000) // 1 MiB; the count cap is far away
	c := replayConversation()
	c.beginHistoryReplayBudgeted("s", true)
	pad := strings.Repeat("m", 64<<10)
	for i := 0; i < 40; i++ { // 40 x 64 KiB = 2.5 MiB of envelope metadata
		n := replayAgentChunk("s", "a", "hi")
		n.Meta = map[string]any{"pad": pad}
		c.captureReplayUpdate(n)
	}
	c.replayMu.Lock()
	overflowed := c.replayOverflow
	c.replayMu.Unlock()
	if !overflowed {
		t.Fatal("2.5 MiB of envelope metadata on small chunks did not overflow a 1 MiB budget")
	}
}

// An update whose size cannot be measured is counted as large, so the replay
// fails closed rather than holding an update of unknown size.
func TestReplayUpdateBytesFailsClosedOnUnmeasurableUpdate(t *testing.T) {
	unmeasurable := replayAgentChunk("s", "a1", "hi")
	unmeasurable.Meta = map[string]any{"c": make(chan int)}
	if got := replayUpdateBytes(unmeasurable); got < 1<<20 {
		t.Fatalf("unmeasurable update = %d; want a conservative 1 MiB", got)
	}
}
