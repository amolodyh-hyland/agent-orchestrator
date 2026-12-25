package store

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

func decodeRolePlan(document string, err error) (domain.MulticaRolePlanRecord, error) {
	var record domain.MulticaRolePlanRecord
	if err != nil {
		return record, err
	}
	if err := domain.StrictDelegationJSON([]byte(document), &record); err != nil {
		return record, err
	}
	return record.Normalize()
}

func rolePlanActive(record domain.MulticaRolePlanRecord) int64 {
	if record.RolePlanActive() {
		return 1
	}
	return 0
}

// GetMulticaRolePlan reads and verifies a confirmed role plan.
func (s *Store) GetMulticaRolePlan(ctx context.Context, planID string) (domain.MulticaRolePlanRecord, error) {
	return decodeRolePlan(s.qr.GetMulticaRolePlan(ctx, planID))
}

// ListActiveMulticaRolePlans returns the plans the runner still has to carry
// out, so it can resume them after a restart.
func (s *Store) ListActiveMulticaRolePlans(ctx context.Context) ([]domain.MulticaRolePlanRecord, error) {
	return decodeRolePlans(s.qr.ListActiveMulticaRolePlans(ctx))
}

// ListSessionMulticaRolePlans returns a session's newest plans, finished ones
// included, for the session's role-run panel.
func (s *Store) ListSessionMulticaRolePlans(ctx context.Context, projectID, sessionID string) ([]domain.MulticaRolePlanRecord, error) {
	return decodeRolePlans(s.qr.ListSessionMulticaRolePlans(ctx, gen.ListSessionMulticaRolePlansParams{ProjectID: projectID, SessionID: sessionID}))
}

func decodeRolePlans(documents []string, err error) ([]domain.MulticaRolePlanRecord, error) {
	if err != nil {
		return nil, err
	}
	records := make([]domain.MulticaRolePlanRecord, 0, len(documents))
	for _, document := range documents {
		record, err := decodeRolePlan(document, nil)
		if err != nil {
			return nil, err
		}
		records = append(records, record)
	}
	return records, nil
}

// ReserveMulticaRolePlan journals a newly confirmed plan, or returns the plan
// already stored for the same confirmation.
func (s *Store) ReserveMulticaRolePlan(ctx context.Context, record domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error) {
	normalized, err := record.Normalize()
	if err != nil {
		return record, err
	}
	record = normalized
	if record.Version != 0 || record.State != "running" || record.Parent != (domain.MulticaRolePlanIssue{State: "pending"}) || len(record.Failures) != 0 || len(record.Edits) != 0 || record.Stop != nil {
		return record, domain.ErrDelegationInvalid
	}
	for _, step := range record.Steps {
		if step != (domain.MulticaRolePlanStep{ID: step.ID, State: "pending"}) {
			return record, domain.ErrDelegationInvalid
		}
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return record, err
	}
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return record, err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	confirmed, err := decodeRolePlan(q.FindMulticaRolePlanConfirmation(ctx, record.ConfirmationID))
	if err == nil {
		candidate := record
		candidate.PlanID = confirmed.PlanID
		if !confirmed.SameIntent(candidate) {
			return record, domain.ErrDelegationConflict
		}
		return confirmed, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return record, err
	}
	data, err := json.Marshal(record)
	if err != nil {
		return record, err
	}
	if err := q.InsertMulticaRolePlan(ctx, gen.InsertMulticaRolePlanParams{PlanID: record.PlanID, ProjectID: record.ProjectID, SessionID: record.SessionID, ConfirmationID: record.ConfirmationID, Document: string(data)}); err != nil {
		return record, err
	}
	if err := q.InsertMulticaRolePlanTransition(ctx, gen.InsertMulticaRolePlanTransitionParams{PlanID: record.PlanID, Version: 0, State: record.State, Document: string(data)}); err != nil {
		return record, err
	}
	// The human's confirmation answers the session's pending proposal, whether
	// they confirmed it as proposed, edited it or drafted another plan.
	if err := q.DeleteMulticaRolePlanProposal(ctx, gen.DeleteMulticaRolePlanProposalParams{ProjectID: record.ProjectID, SessionID: record.SessionID}); err != nil {
		return record, err
	}
	return record, tx.Commit()
}

// ProposeMulticaRolePlan stores an agent's proposed plan as the session's
// pending proposal, replacing any earlier one. It never confirms or runs it.
func (s *Store) ProposeMulticaRolePlan(ctx context.Context, proposal domain.MulticaRolePlanProposal) error {
	if err := proposal.Validate(); err != nil {
		return err
	}
	data, err := json.Marshal(proposal)
	if err != nil {
		return err
	}
	if err := s.writeMu.LockContext(ctx); err != nil {
		return err
	}
	defer s.writeMu.Unlock()
	return s.qw.UpsertMulticaRolePlanProposal(ctx, gen.UpsertMulticaRolePlanProposalParams{ProjectID: proposal.ProjectID, SessionID: proposal.SessionID, Document: string(data)})
}

// GetMulticaRolePlanProposal returns the session's pending proposal; ok is
// false when there is none.
func (s *Store) GetMulticaRolePlanProposal(ctx context.Context, projectID, sessionID string) (domain.MulticaRolePlanProposal, bool, error) {
	var proposal domain.MulticaRolePlanProposal
	document, err := s.qr.GetMulticaRolePlanProposal(ctx, gen.GetMulticaRolePlanProposalParams{ProjectID: projectID, SessionID: sessionID})
	if errors.Is(err, sql.ErrNoRows) {
		return proposal, false, nil
	}
	if err != nil {
		return proposal, false, err
	}
	if err := domain.StrictDelegationJSON([]byte(document), &proposal); err != nil {
		return proposal, false, err
	}
	return proposal, true, proposal.Validate()
}

// SaveMulticaRolePlan appends a transition with optimistic version checking.
// Confirmed intent, created issues and ended steps cannot change, and an
// ended plan accepts no further writes.
func (s *Store) SaveMulticaRolePlan(ctx context.Context, record domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error) {
	return s.writeMulticaRolePlan(ctx, record, domain.MulticaRolePlanRecord.FollowsRolePlan)
}

// AmendMulticaRolePlan records one diff confirmation: only steps that have not
// started change, and the previous intent hash is kept in the amendment.
func (s *Store) AmendMulticaRolePlan(ctx context.Context, record domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error) {
	return s.writeMulticaRolePlan(ctx, record, domain.MulticaRolePlanRecord.AmendsRolePlan)
}

func (s *Store) writeMulticaRolePlan(ctx context.Context, record domain.MulticaRolePlanRecord, allowed func(old, next domain.MulticaRolePlanRecord) bool) (domain.MulticaRolePlanRecord, error) {
	normalized, err := record.Normalize()
	if err != nil {
		return record, err
	}
	record = normalized
	if err := s.writeMu.LockContext(ctx); err != nil {
		return record, err
	}
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return record, err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	old, err := decodeRolePlan(q.GetMulticaRolePlan(ctx, record.PlanID))
	if err != nil {
		return record, err
	}
	if old.Version != record.Version || !allowed(old, record) {
		return record, domain.ErrDelegationConflict
	}
	record.Version++
	data, err := json.Marshal(record)
	if err != nil {
		return record, err
	}
	count, err := q.UpdateMulticaRolePlan(ctx, gen.UpdateMulticaRolePlanParams{Version: record.Version, Active: rolePlanActive(record), Document: string(data), PlanID: record.PlanID, Version_2: old.Version})
	if err != nil {
		return record, err
	}
	if count != 1 {
		return record, domain.ErrDelegationConflict
	}
	if err := q.InsertMulticaRolePlanTransition(ctx, gen.InsertMulticaRolePlanTransitionParams{PlanID: record.PlanID, Version: record.Version, State: record.State, Document: string(data)}); err != nil {
		return record, err
	}
	return record, tx.Commit()
}

func decodeRolePlanResult(document string, err error) (domain.MulticaRolePlanResult, error) {
	var result domain.MulticaRolePlanResult
	if err != nil {
		return result, err
	}
	if err := domain.StrictDelegationJSON([]byte(document), &result); err != nil {
		return result, err
	}
	return result.Normalize()
}

// ImportMulticaRolePlanResult records the result of a running issue step once.
// A repeated import returns the result already recorded, so a retried import
// after a crash keeps the first result.
func (s *Store) ImportMulticaRolePlanResult(ctx context.Context, result domain.MulticaRolePlanResult) (domain.MulticaRolePlanResult, error) {
	normalized, err := result.Normalize()
	if err != nil {
		return result, err
	}
	result = normalized
	if err := s.writeMu.LockContext(ctx); err != nil {
		return result, err
	}
	defer s.writeMu.Unlock()
	tx, err := s.writeDB.BeginTx(ctx, nil)
	if err != nil {
		return result, err
	}
	defer func() { _ = tx.Rollback() }()
	q := s.txQueries(tx)
	existing, err := decodeRolePlanResult(q.GetMulticaRolePlanResult(ctx, gen.GetMulticaRolePlanResultParams{PlanID: result.PlanID, StepID: result.StepID}))
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	plan, err := decodeRolePlan(q.GetMulticaRolePlan(ctx, result.PlanID))
	if err != nil {
		return result, err
	}
	if err := result.ValidateFor(plan); err != nil {
		return result, err
	}
	data, err := json.Marshal(result)
	if err != nil {
		return result, err
	}
	if err := q.InsertMulticaRolePlanResult(ctx, gen.InsertMulticaRolePlanResultParams{PlanID: result.PlanID, StepID: result.StepID, Document: string(data)}); err != nil {
		return result, err
	}
	return result, tx.Commit()
}

// ListMulticaRolePlanResults returns the imported results of a plan.
func (s *Store) ListMulticaRolePlanResults(ctx context.Context, planID string) ([]domain.MulticaRolePlanResult, error) {
	documents, err := s.qr.ListMulticaRolePlanResults(ctx, planID)
	if err != nil {
		return nil, err
	}
	results := make([]domain.MulticaRolePlanResult, 0, len(documents))
	for _, document := range documents {
		result, err := decodeRolePlanResult(document, nil)
		if err != nil {
			return nil, err
		}
		results = append(results, result)
	}
	return results, nil
}
