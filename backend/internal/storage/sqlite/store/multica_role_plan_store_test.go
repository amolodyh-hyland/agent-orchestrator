package store_test

import (
	"context"
	"errors"
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func rolePlanRecord(t *testing.T) domain.MulticaRolePlanRecord {
	t.Helper()
	data, err := os.ReadFile("../../../domain/testdata/multica-role-plan.json")
	if err != nil {
		t.Fatal(err)
	}
	var record domain.MulticaRolePlanRecord
	if err := domain.StrictDelegationJSON(data, &record); err != nil {
		t.Fatal(err)
	}
	return record
}

func TestMulticaRolePlanReserveSaveAndRestart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := sqlite.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	record, err := s.ReserveMulticaRolePlan(ctx, rolePlanRecord(t))
	if err != nil {
		t.Fatal(err)
	}
	repeated := rolePlanRecord(t)
	repeated.PlanID = "9d0f5d8e-3c1a-4c55-9a43-0b7f4e2a9c12"
	if again, err := s.ReserveMulticaRolePlan(ctx, repeated); err != nil || again.PlanID != record.PlanID {
		t.Fatalf("same confirmation = %+v, %v", again, err)
	}
	changed := rolePlanRecord(t)
	changed.Intent.Steps[0].Brief = "Different brief"
	changed.IntentHash = domain.MulticaRolePlanIntentHash(changed.Intent)
	if _, err := s.ReserveMulticaRolePlan(ctx, changed); !errors.Is(err, domain.ErrDelegationConflict) {
		t.Fatalf("changed plan under the same confirmation = %v", err)
	}
	progressed := rolePlanRecord(t)
	progressed.ConfirmationID = "plan-approval-2"
	progressed.PlanID = "9d0f5d8e-3c1a-4c55-9a43-0b7f4e2a9c12"
	progressed.Parent = domain.MulticaRolePlanIssue{State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	if _, err := s.ReserveMulticaRolePlan(ctx, progressed); !errors.Is(err, domain.ErrDelegationInvalid) {
		t.Fatalf("reserve with progress = %v", err)
	}

	record.Parent = domain.MulticaRolePlanIssue{State: "creating", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	saved, err := s.SaveMulticaRolePlan(ctx, record)
	if err != nil || saved.Version != 1 {
		t.Fatalf("save = %+v, %v", saved, err)
	}
	if _, err := s.SaveMulticaRolePlan(ctx, record); !errors.Is(err, domain.ErrDelegationConflict) {
		t.Fatalf("stale save = %v", err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}

	s, err = sqlite.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	active, err := s.ListActiveMulticaRolePlans(ctx)
	if err != nil || len(active) != 1 || active[0].Version != 1 || active[0].Parent.State != "creating" {
		t.Fatalf("after restart = %+v, %v", active, err)
	}
	saved = active[0]
	saved.Parent = domain.MulticaRolePlanIssue{State: "created", IssueID: "77777777-7777-4777-8777-777777777777", Identifier: "MUL-1", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	saved.State, saved.Stop = "stopped", &domain.MulticaDelegationApproval{ID: "stop-1", UserID: "user-1", At: "2026-12-24T10:00:00Z"}
	for n := range saved.Steps {
		saved.Steps[n].State = "cancelled"
	}
	if saved, err = s.SaveMulticaRolePlan(ctx, saved); err != nil {
		t.Fatal(err)
	}
	if active, err := s.ListActiveMulticaRolePlans(ctx); err != nil || len(active) != 0 {
		t.Fatalf("stopped plan still active = %+v, %v", active, err)
	}
	if _, err := s.SaveMulticaRolePlan(ctx, saved); !errors.Is(err, domain.ErrDelegationConflict) {
		t.Fatalf("write after stop = %v", err)
	}
	if got, err := s.GetMulticaRolePlan(ctx, record.PlanID); err != nil || got.State != "stopped" || got.Version != 2 {
		t.Fatalf("get = %+v, %v", got, err)
	}
	if session, err := s.ListSessionMulticaRolePlans(ctx, record.ProjectID, record.SessionID); err != nil || len(session) != 1 || session[0].PlanID != record.PlanID || session[0].State != "stopped" {
		t.Fatalf("finished plan missing from its session = %+v, %v", session, err)
	}
	for _, other := range [][2]string{{record.ProjectID, "other-session"}, {"other-project", record.SessionID}} {
		if session, err := s.ListSessionMulticaRolePlans(ctx, other[0], other[1]); err != nil || len(session) != 0 {
			t.Fatalf("plans leaked to %v = %+v, %v", other, session, err)
		}
	}
}

func rolePlanProposal(record domain.MulticaRolePlanRecord) domain.MulticaRolePlanProposal {
	return domain.MulticaRolePlanProposal{
		ProjectID: record.ProjectID, SessionID: record.SessionID, Title: "Ship the feature", Description: "Why",
		Steps: []domain.MulticaRolePlanProposalStep{
			{ID: "build", Stage: 1, Role: "Builder", Title: "Build it", Brief: "Build the feature."},
			{ID: "review", Stage: 2, Role: "Reviewer", Title: "Review it", Brief: "Review the feature."},
		},
		Limits: domain.DefaultMulticaRolePlanLimits, ProposedAt: "2026-12-26T09:00:00Z",
	}
}

func TestMulticaRolePlanProposalStaysPendingUntilAPlanIsConfirmed(t *testing.T) {
	ctx := context.Background()
	s, err := sqlite.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	record := rolePlanRecord(t)
	if _, found, err := s.GetMulticaRolePlanProposal(ctx, record.ProjectID, record.SessionID); found || err != nil {
		t.Fatalf("no proposal = %v, %v", found, err)
	}
	invalid := rolePlanProposal(record)
	invalid.Steps[1].Stage = 3
	if err := s.ProposeMulticaRolePlan(ctx, invalid); !errors.Is(err, domain.ErrInvalidMulticaRolePlanProposal) {
		t.Fatalf("skipped stage = %v", err)
	}
	proposal := rolePlanProposal(record)
	if err := s.ProposeMulticaRolePlan(ctx, proposal); err != nil {
		t.Fatal(err)
	}
	replacement := rolePlanProposal(record)
	replacement.Title = "A better plan"
	if err := s.ProposeMulticaRolePlan(ctx, replacement); err != nil {
		t.Fatal(err)
	}
	got, found, err := s.GetMulticaRolePlanProposal(ctx, record.ProjectID, record.SessionID)
	if err != nil || !found || got.Title != "A better plan" {
		t.Fatalf("pending proposal = %+v, %v, %v", got, found, err)
	}
	if plans, err := s.ListSessionMulticaRolePlans(ctx, record.ProjectID, record.SessionID); err != nil || len(plans) != 0 {
		t.Fatalf("a proposal confirmed a plan: %+v, %v", plans, err)
	}
	if _, err := s.ReserveMulticaRolePlan(ctx, record); err != nil {
		t.Fatal(err)
	}
	if _, found, err := s.GetMulticaRolePlanProposal(ctx, record.ProjectID, record.SessionID); found || err != nil {
		t.Fatalf("confirmation left the proposal pending: %v, %v", found, err)
	}
}
