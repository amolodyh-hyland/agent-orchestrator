package store_test

import (
	"context"
	"database/sql"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// Startup retains the snapshot's replay and ownership data without loading
// timeline presentation fields.
func TestStartupReadsMatchTheFullSnapshot(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	conversationID, _ := seedForkedConversation(t, s)

	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "ao.db"))+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	// Two provider scopes on one lineage, with each kind of turn the visibility
	// rules treat differently. The child inherits the root's scope.
	// turn-r15 is past the first fork, so it is hidden.
	for _, statement := range []string{
		`UPDATE conversation_branches SET provider_scope_id = 'scope-old' WHERE parent_branch_id IS NULL`,
		`UPDATE conversation_branches SET provider_scope_id = 'scope-new' WHERE id = 'branch-nested'`,
		`UPDATE conversation_branches SET replaced_turn_id = 'turn-r15' WHERE id = 'branch-child'`,
		`UPDATE conversation_turns SET state = 'completed'`,
		`UPDATE conversation_turns SET state = 'running' WHERE id IN ('turn-r05', 'turn-r15', 'turn-n03')`,
		`UPDATE conversation_turns SET rolled_back_at = requested_at WHERE id IN ('turn-c02', 'turn-n00')`,
		`UPDATE conversation_turns SET state = 'cancelled' WHERE id = 'turn-n01'`,
		`UPDATE conversation_turns SET promoted_to_turn_id = 'turn-n03' WHERE id = 'turn-n02'`,
	} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("%s: %v", statement, err)
		}
	}

	snapshot, err := s.LoadConversationSnapshot(ctx, conversationID)
	if err != nil {
		t.Fatal(err)
	}

	for i := range snapshot.Turns {
		snapshot.Turns[i].HasRetryAttempt = false
		snapshot.Turns[i].HasHumanPrompt = false
		snapshot.Turns[i].HasEventPrompt = false
	}
	var running []domain.ConversationTurn
	for _, turn := range snapshot.Turns {
		if turn.State == domain.TurnStateRunning {
			running = append(running, turn)
		}
	}
	gotRunning, err := s.RunningConversationTurns(ctx, conversationID)
	if err != nil {
		t.Fatal(err)
	}
	if len(running) != 2 || !reflect.DeepEqual(gotRunning, running) {
		t.Fatalf("running turns = %+v\nwant the snapshot's two = %+v", gotRunning, running)
	}

	for scope, branches := range map[string]map[string]bool{
		"scope-old": {snapshot.Turns[0].BranchID: true, "branch-child": true},
		"scope-new": {"branch-nested": true},
	} {
		var turns []domain.ConversationTurn
		owned := map[string]bool{}
		for _, turn := range snapshot.Turns {
			if branches[turn.BranchID] {
				turns = append(turns, turn)
				owned[turn.ID] = true
			}
		}
		var messages []domain.ConversationMessage
		for _, message := range snapshot.Messages {
			if owned[message.TurnID] {
				messages = append(messages, message)
			}
		}
		var activities []domain.ConversationActivity
		for _, activity := range snapshot.Activities {
			if owned[activity.TurnID] {
				activities = append(activities, activity)
			}
		}
		if len(turns) == 0 || len(messages) == 0 || len(activities) == 0 {
			t.Fatalf("%s: fixture has nothing to compare", scope)
		}

		gotTurns, gotMessages, gotActivities, err := s.ConversationProviderScopeRows(ctx, conversationID, scope)
		if err != nil {
			t.Fatal(err)
		}
		// The scoped read may also return rows of a turn the snapshot hides as a
		// turn (promoted into another); the replay filter drops them by turn.
		var keptMessages []domain.ConversationMessage
		for _, message := range gotMessages {
			if owned[message.TurnID] {
				keptMessages = append(keptMessages, message)
			}
		}
		var keptActivities []domain.ConversationActivity
		for _, activity := range gotActivities {
			if owned[activity.TurnID] {
				keptActivities = append(keptActivities, activity)
			}
		}
		if !reflect.DeepEqual(gotTurns, turns) {
			t.Fatalf("%s turns = %+v\nwant %+v", scope, gotTurns, turns)
		}
		if !reflect.DeepEqual(keptMessages, messages) {
			t.Fatalf("%s messages = %+v\nwant %+v", scope, keptMessages, messages)
		}
		if !reflect.DeepEqual(keptActivities, activities) {
			t.Fatalf("%s activities = %+v\nwant %+v", scope, keptActivities, activities)
		}
	}
}

func TestConversationBranchHasDeliveredTurn(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	conversationID, _ := seedForkedConversation(t, s)
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "ao.db"))+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	for _, tc := range []struct {
		name, set string
		want      bool
	}{
		{name: "queued", set: `state = 'queued', provider_turn_id = '', started_at = NULL`},
		{name: "failed before it started", set: `state = 'failed', provider_turn_id = '', started_at = NULL`},
		{name: "cancelled in the queue", set: `state = 'cancelled', provider_turn_id = '', started_at = NULL`},
		{name: "bound to the provider", set: `state = 'failed', provider_turn_id = 'bound-' || id, started_at = NULL`, want: true},
		{name: "legacy send failed after recording provider input", set: `state = 'failed', provider_turn_id = '', started_at = NULL, provider_input_text = 'prompt'`, want: true},
		{name: "started", set: `state = 'failed', provider_turn_id = '', started_at = requested_at`, want: true},
		{name: "running", set: `state = 'running', provider_turn_id = '', started_at = NULL`, want: true},
		{name: "completed", set: `state = 'completed', provider_turn_id = '', started_at = NULL`, want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := db.Exec(`UPDATE conversation_turns SET provider_input_text = '', ` + tc.set + ` WHERE branch_id = 'branch-nested'`); err != nil {
				t.Fatal(err)
			}
			got, err := s.ConversationBranchHasDeliveredTurn(ctx, conversationID, "branch-nested")
			if err != nil || got != tc.want {
				t.Fatalf("delivered = %v, err=%v; want %v", got, err, tc.want)
			}
		})
	}

	branch, err := s.ConversationBranch(ctx, conversationID, "branch-nested")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE conversation_turns SET state = 'queued', provider_turn_id = '', started_at = NULL, provider_input_text = '' WHERE branch_id = 'branch-nested'`); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleUncertainTurnDelivery(ctx, "turn-n00", "provider acknowledgement lost", time.Now()); err != nil {
		t.Fatal(err)
	}
	got, err := s.ConversationBranchHasDeliveredTurn(ctx, conversationID, branch.ID)
	if err != nil || !got {
		t.Fatalf("attachment-only send with uncertain delivery: delivered = %v, err=%v", got, err)
	}
	if err := s.RebindUnansweredBranchProvider(ctx, conversationID, branch.ID, branch.ProviderConversationID, "replacement"); err == nil {
		t.Fatal("rebind ignored uncertain provider delivery")
	}
}
