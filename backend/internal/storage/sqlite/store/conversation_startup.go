package store

import (
	"context"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// The reads a starting chat controller uses. A project conversation outlives its
// orchestrators and grows without bound, so none of these loads it whole.

// ConversationBranchHasDeliveredTurn checks for a turn known or possibly sent
// to its provider. Queue entries alone do not establish delivery.
func (s *Store) ConversationBranchHasDeliveredTurn(ctx context.Context, conversationID, branchID string) (bool, error) {
	delivered, err := s.qr.ConversationBranchHasDeliveredTurn(ctx, gen.ConversationBranchHasDeliveredTurnParams{
		ConversationID: conversationID, BranchID: branchID,
	})
	if err != nil {
		return false, errors.Errorf("check delivered turns on branch %s: %w", branchID, err)
	}
	return delivered, nil
}

// RunningConversationTurns reads visible running turns and masks IDs owned by
// inactive provider scopes.
func (s *Store) RunningConversationTurns(ctx context.Context, conversationID string) ([]domain.ConversationTurn, error) {
	rows, err := s.qr.SelectRunningConversationTurns(ctx, conversationID)
	if err != nil {
		return nil, errors.Errorf("select running turns: %w", err)
	}
	return s.startupConversationTurns(ctx, conversationID, rows), nil
}

// ConversationProviderScopeRows reads visible native replay rows for one scope.
func (s *Store) ConversationProviderScopeRows(
	ctx context.Context,
	conversationID, providerScopeID string,
) ([]domain.ConversationTurn, []domain.ConversationMessage, []domain.ConversationActivity, error) {
	turnRows, err := s.qr.SelectConversationTurnsInScope(ctx, gen.SelectConversationTurnsInScopeParams{
		ConversationID: conversationID, ProviderScopeID: providerScopeID,
	})
	if err != nil {
		return nil, nil, nil, errors.Errorf("select scope turns: %w", err)
	}
	messageRows, err := s.qr.SelectConversationMessagesInScope(ctx, gen.SelectConversationMessagesInScopeParams{
		ConversationID: conversationID, ProviderScopeID: providerScopeID,
	})
	if err != nil {
		return nil, nil, nil, errors.Errorf("select scope messages: %w", err)
	}
	activityRows, err := s.qr.SelectConversationActivitiesInScope(ctx, gen.SelectConversationActivitiesInScopeParams{
		ConversationID: conversationID, ProviderScopeID: providerScopeID,
	})
	if err != nil {
		return nil, nil, nil, errors.Errorf("select scope activities: %w", err)
	}
	turns := s.startupConversationTurns(ctx, conversationID, turnRows)
	var messages []domain.ConversationMessage
	for _, row := range messageRows {
		messages = append(messages, messageToDomain(row))
	}
	var activities []domain.ConversationActivity
	for _, row := range activityRows {
		activities = append(activities, activityToDomain(row))
	}
	return turns, messages, activities, nil
}

func (s *Store) startupConversationTurns(ctx context.Context, conversationID string, rows []gen.ConversationTurn) []domain.ConversationTurn {
	if len(rows) == 0 {
		return nil
	}
	presentation, _ := s.conversationBranchPresentation(ctx, conversationID)
	turns := make([]domain.ConversationTurn, 0, len(rows))
	for _, row := range rows {
		turn := turnToDomain(row)
		presentation.filterInactiveProviderTurn(&turn)
		turns = append(turns, turn)
	}
	return turns
}
