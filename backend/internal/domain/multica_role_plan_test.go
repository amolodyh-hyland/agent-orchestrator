package domain

import (
	"encoding/json"
	"os"
	"testing"
)

func rolePlanFixture(t *testing.T) MulticaRolePlanRecord {
	t.Helper()
	data, err := os.ReadFile("testdata/multica-role-plan.json")
	if err != nil {
		t.Fatal(err)
	}
	var record MulticaRolePlanRecord
	if err := StrictDelegationJSON(data, &record); err != nil {
		t.Fatal(err)
	}
	return record
}

func cloneRolePlan(t *testing.T, r MulticaRolePlanRecord) MulticaRolePlanRecord {
	t.Helper()
	data, _ := json.Marshal(r)
	var out MulticaRolePlanRecord
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestMulticaRolePlanFixtureHashAndValidation(t *testing.T) {
	record := rolePlanFixture(t)
	if got := MulticaRolePlanIntentHash(record.Intent); got != record.IntentHash {
		t.Fatalf("hash = %s, fixture pins %s", got, record.IntentHash)
	}
	if _, err := record.Normalize(); err != nil {
		t.Fatalf("fixture invalid: %v", err)
	}
	cases := map[string]func(*MulticaRolePlanRecord){
		"changed brief keeps hash":   func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].Brief = "Something else" },
		"too many steps for limit":   func(r *MulticaRolePlanRecord) { r.Intent.Limits.MaxSteps = 2 },
		"concurrency over bound":     func(r *MulticaRolePlanRecord) { r.Intent.Limits.MaxConcurrentRuns = 7 },
		"stage skips":                func(r *MulticaRolePlanRecord) { r.Intent.Steps[2].Stage = 3 },
		"first stage not one":        func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].Stage = 2 },
		"duplicate step title":       func(r *MulticaRolePlanRecord) { r.Intent.Steps[1].Title = r.Intent.Steps[0].Title },
		"member target":              func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].TargetType = "member" },
		"squad delegation":           func(r *MulticaRolePlanRecord) { r.Intent.Steps[1].TargetType = "squad" },
		"delegation without runtime": func(r *MulticaRolePlanRecord) { r.Intent.Steps[1].RuntimeID = "" },
		"label breaks mention":       func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].TargetLabel = "x](mention://agent/y)" },
		"secret in brief":            func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].Brief = "token mul_0123456789abcdef0123456789abcdef" },
		"unknown state":              func(r *MulticaRolePlanRecord) { r.State = "waiting" },
		"pause without reason":       func(r *MulticaRolePlanRecord) { r.State = "paused" },
		"retries over limit":         func(r *MulticaRolePlanRecord) { r.Steps[0].Retries = 2 },
		"attempt without time":       func(r *MulticaRolePlanRecord) { r.Parent = MulticaRolePlanIssue{State: "creating", Attempts: 1} },
		"step before parent": func(r *MulticaRolePlanRecord) {
			r.Steps[0] = MulticaRolePlanStep{ID: "design", State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := cloneRolePlan(t, record)
			mutate(&r)
			if name != "changed brief keeps hash" && name != "unknown state" && name != "pause without reason" && name != "retries over limit" && name != "step before parent" && name != "attempt without time" {
				r.IntentHash = MulticaRolePlanIntentHash(r.Intent)
			}
			if r.Validate() == nil {
				t.Fatal("accepted")
			}
		})
	}
}

func startedRolePlan(t *testing.T) MulticaRolePlanRecord {
	r := cloneRolePlan(t, rolePlanFixture(t))
	r.Parent = MulticaRolePlanIssue{State: "created", IssueID: "77777777-7777-4777-8777-777777777777", Identifier: "MUL-1", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	r.Steps[0] = MulticaRolePlanStep{ID: "design", State: "running", IssueID: "88888888-8888-4888-8888-888888888888", Identifier: "MUL-2", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	return r
}

func TestMulticaRolePlanStageGatingAndConcurrency(t *testing.T) {
	r := startedRolePlan(t)
	if err := r.Validate(); err != nil {
		t.Fatal(err)
	}
	early := cloneRolePlan(t, r)
	early.Steps[2] = MulticaRolePlanStep{ID: "build", State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	if early.Validate() == nil {
		t.Fatal("stage 2 started while stage 1 is open")
	}
	r.Steps[0].State, r.Steps[1] = "succeeded", MulticaRolePlanStep{ID: "research", State: "succeeded", DelegationRequestID: "request-1", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	r.Steps[2] = MulticaRolePlanStep{ID: "build", State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	if err := r.Validate(); err != nil {
		t.Fatalf("stage 2 after stage 1 ended: %v", err)
	}
	busy := startedRolePlan(t)
	busy.Intent.Limits.MaxConcurrentRuns = 1
	busy.IntentHash = MulticaRolePlanIntentHash(busy.Intent)
	busy.Steps[1] = MulticaRolePlanStep{ID: "research", State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	if busy.Validate() == nil {
		t.Fatal("two in-flight steps accepted with a concurrency limit of one")
	}
	stopped := startedRolePlan(t)
	stopped.State, stopped.Stop = "stopped", &MulticaDelegationApproval{ID: "stop-1", UserID: "user-1", At: "2026-12-24T10:00:00Z"}
	if stopped.Validate() == nil {
		t.Fatal("stopped plan with a running step accepted")
	}
	stopped.Steps[0].State, stopped.Steps[1].State, stopped.Steps[2].State = "cancelled", "cancelled", "cancelled"
	if err := stopped.Validate(); err != nil {
		t.Fatalf("stopped plan: %v", err)
	}
}

func TestMulticaRolePlanSuccessorKeepsCreatedIssuesAndEndedSteps(t *testing.T) {
	r := startedRolePlan(t)
	next := cloneRolePlan(t, r)
	next.Steps[0].IssueID = "99999999-9999-4999-8999-999999999999"
	if r.FollowsRolePlan(next) {
		t.Fatal("created issue replaced")
	}
	next = cloneRolePlan(t, r)
	next.Intent.Steps[0].Brief = "changed"
	next.IntentHash = MulticaRolePlanIntentHash(next.Intent)
	if r.FollowsRolePlan(next) {
		t.Fatal("confirmed intent changed")
	}
	next = cloneRolePlan(t, r)
	next.Steps[0].FirstAttemptAt = "2026-12-24T09:30:00Z"
	if r.FollowsRolePlan(next) {
		t.Fatal("first attempt time moved")
	}
	next = cloneRolePlan(t, r)
	next.Failures = nil
	r.Failures = []string{"2026-12-24T09:10:00Z"}
	if r.FollowsRolePlan(next) {
		t.Fatal("failure history dropped")
	}
	r.Failures = []string{}
	r.Steps[0].State = "failed"
	next = cloneRolePlan(t, r)
	next.Steps[0].State = "running"
	if r.FollowsRolePlan(next) {
		t.Fatal("ended step reopened")
	}
	next = cloneRolePlan(t, r)
	next.State = "completed"
	if !r.FollowsRolePlan(next) {
		t.Fatal("plain successor rejected")
	}
	if next.FollowsRolePlan(cloneRolePlan(t, next)) {
		t.Fatal("ended plan accepted a write")
	}
}

func handoverRolePlan(t *testing.T) MulticaRolePlanRecord {
	r := cloneRolePlan(t, rolePlanFixture(t))
	step := r.Intent.Steps[0]
	step.Kind, step.Role, step.Title, step.TargetType = "handover", "Chief of Staff", r.Intent.Title, "agent"
	r.Intent.Description, r.Intent.Steps = "", []MulticaRolePlanStepIntent{step}
	r.IntentHash = MulticaRolePlanIntentHash(r.Intent)
	r.Steps = []MulticaRolePlanStep{{ID: step.ID, State: "pending"}}
	return r
}

func TestMulticaRolePlanHandover(t *testing.T) {
	r := handoverRolePlan(t)
	if err := r.Validate(); err != nil {
		t.Fatalf("hand-over plan: %v", err)
	}
	parent := "77777777-7777-4777-8777-777777777777"
	r.Parent = MulticaRolePlanIssue{State: "created", IssueID: parent, Identifier: "MUL-1", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	r.Steps[0] = MulticaRolePlanStep{ID: r.Steps[0].ID, State: "running", IssueID: parent, Identifier: "MUL-1"}
	if err := r.Validate(); err != nil {
		t.Fatalf("hand-over step on the parent: %v", err)
	}
	cases := map[string]func(*MulticaRolePlanRecord){
		"second step":        func(r *MulticaRolePlanRecord) { r.Intent.Steps = append(r.Intent.Steps, r.Intent.Steps[0]) },
		"squad target":       func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].TargetType = "squad" },
		"runtime":            func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].RuntimeID = "99999999-9999-4999-8999-999999999999" },
		"own title":          func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].Title = "Something else" },
		"parent description": func(r *MulticaRolePlanRecord) { r.Intent.Description = "More" },
		"empty brief":        func(r *MulticaRolePlanRecord) { r.Intent.Steps[0].Brief = " " },
		"other issue":        func(r *MulticaRolePlanRecord) { r.Steps[0].IssueID = "88888888-8888-4888-8888-888888888888" },
	}
	base := r
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r := cloneRolePlan(t, base)
			mutate(&r)
			r.IntentHash = MulticaRolePlanIntentHash(r.Intent)
			if r.Validate() == nil {
				t.Fatal("accepted")
			}
		})
	}
	issueStep := cloneRolePlan(t, base)
	issueStep.Intent.Steps[0].Kind = "issue"
	issueStep.IntentHash = MulticaRolePlanIntentHash(issueStep.Intent)
	if issueStep.Validate() == nil {
		t.Fatal("an issue step reused the parent title")
	}
}

func amendedRolePlan(t *testing.T, r MulticaRolePlanRecord, change func(*MulticaRolePlanRecord)) MulticaRolePlanRecord {
	t.Helper()
	next := cloneRolePlan(t, r)
	change(&next)
	next.IntentHash = MulticaRolePlanIntentHash(next.Intent)
	next.Amendments = append(append([]MulticaRolePlanAmendment{}, r.Amendments...), MulticaRolePlanAmendment{ConfirmationID: "amend-1", ConfirmedBy: "desktop-user", ConfirmedAt: "2026-12-24T10:00:00Z", PreviousHash: r.IntentHash})
	return next
}

func TestMulticaRolePlanAmendChangesOnlyWhatHasNotStarted(t *testing.T) {
	r := startedRolePlan(t)
	allowed := map[string]func(*MulticaRolePlanRecord){
		"pending target":  func(n *MulticaRolePlanRecord) { n.Intent.Steps[2].TargetID = "12121212-1212-4212-8212-121212121212" },
		"limits in bound": func(n *MulticaRolePlanRecord) { n.Intent.Limits.MaxConcurrentRuns = 4 },
		"appended step": func(n *MulticaRolePlanRecord) {
			s := n.Intent.Steps[2]
			s.ID, s.Title = "review", "Review the build"
			n.Intent.Steps = append(n.Intent.Steps, s)
			n.Steps = append(n.Steps, MulticaRolePlanStep{ID: "review", State: "pending"})
		},
		"dropped pending step": func(n *MulticaRolePlanRecord) {
			n.Intent.Steps, n.Steps = n.Intent.Steps[:2], n.Steps[:2]
		},
	}
	for name, change := range allowed {
		t.Run(name, func(t *testing.T) {
			next := amendedRolePlan(t, r, change)
			if _, err := next.Normalize(); err != nil || !r.AmendsRolePlan(next) {
				t.Fatalf("refused: %v", err)
			}
			if r.FollowsRolePlan(next) {
				t.Fatal("a plain save changed the confirmed intent")
			}
		})
	}
	refused := map[string]func(*MulticaRolePlanRecord){
		"started step brief": func(n *MulticaRolePlanRecord) { n.Intent.Steps[0].Brief = "changed" },
		"plan title":         func(n *MulticaRolePlanRecord) { n.Intent.Title = "Another plan" },
		"workspace":          func(n *MulticaRolePlanRecord) { n.Intent.Binding.WorkspaceID = "12121212-1212-4212-8212-121212121212" },
		"dropped started":    func(n *MulticaRolePlanRecord) { n.Intent.Steps, n.Steps = n.Intent.Steps[1:], n.Steps[1:] },
		"new step started": func(n *MulticaRolePlanRecord) {
			s := n.Intent.Steps[2]
			s.ID, s.Title = "review", "Review the build"
			n.Intent.Steps = append(n.Intent.Steps, s)
			n.Steps = append(n.Steps, MulticaRolePlanStep{ID: "review", State: "running", IssueID: "12121212-1212-4212-8212-121212121212", Attempts: 1, FirstAttemptAt: "2026-12-24T10:00:00Z"})
		},
		"edits dropped": func(n *MulticaRolePlanRecord) {
			n.Edits = []MulticaRolePlanEdit{{StepID: "design", Field: "status", Value: "x", At: "2026-12-24T10:00:00Z"}}
		},
	}
	for name, change := range refused {
		t.Run(name, func(t *testing.T) {
			if r.AmendsRolePlan(amendedRolePlan(t, r, change)) {
				t.Fatal("accepted")
			}
		})
	}
	unconfirmed := cloneRolePlan(t, r)
	unconfirmed.Intent.Steps[2].Brief = "changed"
	unconfirmed.IntentHash = MulticaRolePlanIntentHash(unconfirmed.Intent)
	if r.AmendsRolePlan(unconfirmed) {
		t.Fatal("change without a diff confirmation accepted")
	}
	stopping := cloneRolePlan(t, r)
	stopping.State, stopping.Stop = "stopping", &MulticaDelegationApproval{ID: "stop", UserID: "desktop-user", At: "2026-12-24T10:00:00Z"}
	if stopping.AmendsRolePlan(amendedRolePlan(t, stopping, func(n *MulticaRolePlanRecord) { n.Intent.Limits.FreeRetries = 0 })) {
		t.Fatal("stopping plan amended")
	}
	unchained := amendedRolePlan(t, r, func(n *MulticaRolePlanRecord) { n.Intent.Limits.FreeRetries = 0 })
	if _, err := unchained.Normalize(); err != nil || !r.AmendsRolePlan(unchained) {
		t.Fatalf("chained amendment refused: %v", err)
	}
	unchained.Amendments[len(unchained.Amendments)-1].PreviousHash = unchained.IntentHash
	if r.AmendsRolePlan(unchained) {
		t.Fatal("amendment not based on the current intent accepted")
	}
	paused := cloneRolePlan(t, r)
	paused.State, paused.PauseReason = "paused", "step_failed"
	if !paused.AmendsRolePlan(amendedRolePlan(t, paused, func(n *MulticaRolePlanRecord) {
		n.Intent.Limits.FreeRetries = 0
		n.State, n.PauseReason = "running", ""
	})) {
		t.Fatal("paused plan not amended")
	}
	paused.PauseReason = "parent_failed"
	if paused.AmendsRolePlan(amendedRolePlan(t, paused, func(n *MulticaRolePlanRecord) {
		n.Intent.Limits.FreeRetries = 0
		n.State, n.PauseReason = "running", ""
	})) {
		t.Fatal("plan whose parent failed resumed by an amendment")
	}
}

func TestMulticaRolePlanAmendReplacesEndedStep(t *testing.T) {
	r := startedRolePlan(t)
	r.State, r.PauseReason = "paused", "step_failed"
	r.Steps[0].State, r.Steps[0].FailureCode = "failed", "run_failed"
	next := amendedRolePlan(t, r, func(n *MulticaRolePlanRecord) {
		s := n.Intent.Steps[0]
		s.ID, s.Title, s.TargetID = "design-2", "Design the page again", "12121212-1212-4212-8212-121212121212"
		n.Intent.Steps = append([]MulticaRolePlanStepIntent{n.Intent.Steps[0], s}, n.Intent.Steps[1:]...)
		n.Steps = append([]MulticaRolePlanStep{n.Steps[0], {ID: "design-2", State: "pending"}}, n.Steps[1:]...)
		n.Steps[0].ReplacedBy = "design-2"
		n.State, n.PauseReason = "running", ""
	})
	if _, err := next.Normalize(); err != nil || !r.AmendsRolePlan(next) {
		t.Fatalf("replacement refused: %v", err)
	}
	reopened := cloneRolePlan(t, next)
	reopened.Steps[0].State = "running"
	if r.AmendsRolePlan(reopened) {
		t.Fatal("replaced step reopened")
	}
	later := cloneRolePlan(t, next)
	later.Steps[0].ReplacedBy = "research"
	if later.Validate() == nil && r.AmendsRolePlan(later) {
		t.Fatal("replaced by an existing step")
	}
	if !next.FollowsRolePlan(cloneRolePlan(t, next)) {
		t.Fatal("amended plan cannot be saved")
	}
	running := startedRolePlan(t)
	failed := cloneRolePlan(t, running)
	failed.Steps[0].State, failed.Steps[0].FailureCode = "failed", "run_failed"
	if !running.FollowsRolePlan(failed) {
		t.Fatal("plain failure refused")
	}
	failed.Steps[0].ReplacedBy = "research"
	if _, err := failed.Normalize(); err != nil {
		t.Fatalf("replacement by a later step invalid: %v", err)
	}
	if running.FollowsRolePlan(failed) {
		t.Fatal("plain save replaced a step without a diff confirmation")
	}
	dropped := cloneRolePlan(t, next)
	dropped.Amendments = nil
	if next.FollowsRolePlan(dropped) {
		t.Fatal("amendment history dropped")
	}
	done := cloneRolePlan(t, next)
	done.State = "completed"
	for n := range done.Steps {
		if n > 0 {
			done.Steps[n] = MulticaRolePlanStep{ID: done.Steps[n].ID, State: "succeeded", IssueID: "12121212-1212-4212-8212-12121212121" + string(rune('0'+n)), Attempts: 1, FirstAttemptAt: "2026-12-24T10:00:00Z"}
			if done.Intent.Steps[n].Kind == "delegation" {
				done.Steps[n].IssueID, done.Steps[n].DelegationRequestID = "", "request-1"
			}
		}
	}
	if err := done.Validate(); err != nil {
		t.Fatalf("plan with a replaced failed step cannot complete: %v", err)
	}
}

func TestMulticaRolePlanHandoverIsNotAmended(t *testing.T) {
	r := handoverRolePlan(t)
	r.State = "running"
	next := amendedRolePlan(t, r, func(n *MulticaRolePlanRecord) { n.Intent.Limits.FreeRetries = 0 })
	if r.AmendsRolePlan(next) {
		t.Fatal("hand-over amended")
	}
}
