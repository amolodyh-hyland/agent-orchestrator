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
