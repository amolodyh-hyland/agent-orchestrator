package controllers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// MulticaRolePlanStore is the daemon's role plan store as agents see it: they
// may leave one pending proposal per session and read plan status. Confirming
// a plan is not here: only the desktop's native confirmation reserves one.
type MulticaRolePlanStore interface {
	ProposeMulticaRolePlan(context.Context, domain.MulticaRolePlanProposal) error
	GetMulticaRolePlanProposal(context.Context, string, string) (domain.MulticaRolePlanProposal, bool, error)
	ListSessionMulticaRolePlans(context.Context, string, string) ([]domain.MulticaRolePlanRecord, error)
}

// MulticaRolePlanSessionReader reads the session a role plan route names.
type MulticaRolePlanSessionReader interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

// MulticaRolePlansController lets agents propose role plans and read their
// status. A proposal stays pending until the human confirms a plan in the app.
type MulticaRolePlansController struct {
	Store    MulticaRolePlanStore
	Sessions MulticaRolePlanSessionReader
	Now      func() time.Time
}

// ProposeMulticaRolePlanRequest is an agent's proposed plan. Steps name roles;
// the app maps them to targets when the human previews the plan.
type ProposeMulticaRolePlanRequest struct {
	Title       string                               `json:"title"`
	Description string                               `json:"description,omitempty"`
	Steps       []domain.MulticaRolePlanProposalStep `json:"steps"`
	Limits      *domain.MulticaRolePlanLimits        `json:"limits,omitempty"`
}

// MulticaRolePlanProposalResponse is the session's pending proposal.
type MulticaRolePlanProposalResponse struct {
	Proposal domain.MulticaRolePlanProposal `json:"proposal"`
}

// MulticaRolePlanStepStatus is one confirmed step's progress.
type MulticaRolePlanStepStatus struct {
	ID          string `json:"id"`
	Stage       int    `json:"stage"`
	Role        string `json:"role"`
	TargetLabel string `json:"targetLabel"`
	Title       string `json:"title"`
	State       string `json:"state"`
	Identifier  string `json:"identifier"`
	FailureCode string `json:"failureCode"`
	Retries     int    `json:"retries"`
}

// MulticaRolePlanStatus is one confirmed plan's progress, without briefs.
type MulticaRolePlanStatus struct {
	PlanID           string                      `json:"planId"`
	Version          int64                       `json:"version"`
	Title            string                      `json:"title"`
	State            string                      `json:"state"`
	PauseReason      string                      `json:"pauseReason"`
	ConfirmedAt      string                      `json:"confirmedAt"`
	ParentIdentifier string                      `json:"parentIdentifier"`
	Steps            []MulticaRolePlanStepStatus `json:"steps"`
}

// MulticaRolePlansStatusResponse is the session's pending proposal, if any,
// and its newest confirmed plans.
type MulticaRolePlansStatusResponse struct {
	Proposal *domain.MulticaRolePlanProposal `json:"proposal"`
	Plans    []MulticaRolePlanStatus         `json:"plans"`
}

// Register adds the role plan routes. There is deliberately no confirm route.
func (c *MulticaRolePlansController) Register(r chi.Router) {
	r.Post("/sessions/{sessionId}/multica-role-plans/proposal", c.propose)
	r.Get("/sessions/{sessionId}/multica-role-plans", c.status)
}

func (c *MulticaRolePlansController) session(w http.ResponseWriter, r *http.Request) (domain.Session, bool) {
	if c.Store == nil || c.Sessions == nil {
		apispec.NotImplemented(w, r, r.Method, r.URL.Path)
		return domain.Session{}, false
	}
	session, err := c.Sessions.Get(r.Context(), domain.SessionID(chi.URLParam(r, "sessionId")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return session, false
	}
	if session.ProjectID == "" {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_HAS_NO_PROJECT", "Role plans belong to a project session", nil)
		return session, false
	}
	return session, true
}

func (c *MulticaRolePlansController) propose(w http.ResponseWriter, r *http.Request) {
	// A session may only propose for itself, so it cannot drop a draft into
	// another session's or project's dialog. The desktop sends no caller.
	if from := caller.From(r.Context()); from != "" && from != chi.URLParam(r, "sessionId") {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "ROLE_PLAN_NOT_OWN_SESSION", "A session may only propose a role plan for itself", nil)
		return
	}
	session, ok := c.session(w, r)
	if !ok {
		return
	}
	var req ProposeMulticaRolePlanRequest
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 256<<10))
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err != nil || decoder.Decode(&req) != nil || decoder.Decode(&struct{}{}) != io.EOF {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "One bounded role plan proposal object is required", nil)
		return
	}
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	limits := domain.DefaultMulticaRolePlanLimits
	if req.Limits != nil {
		limits = *req.Limits
	}
	proposal := domain.MulticaRolePlanProposal{
		ProjectID: string(session.ProjectID), SessionID: string(session.ID),
		Title: req.Title, Description: req.Description, Steps: req.Steps, Limits: limits,
		ProposedAt: now().UTC().Format(time.RFC3339Nano),
	}
	if err := c.Store.ProposeMulticaRolePlan(r.Context(), proposal); err != nil {
		if errors.Is(err, domain.ErrInvalidMulticaRolePlanProposal) {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_ROLE_PLAN", "The plan needs a title and 1 to maxSteps steps with unique lowercase ids, unique titles, roles, briefs and stages that start at 1 and rise by at most 1; limits must be within the dialog's bounds", nil)
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, MulticaRolePlanProposalResponse{Proposal: proposal})
}

func (c *MulticaRolePlansController) status(w http.ResponseWriter, r *http.Request) {
	session, ok := c.session(w, r)
	if !ok {
		return
	}
	projectID, sessionID := string(session.ProjectID), string(session.ID)
	response := MulticaRolePlansStatusResponse{Plans: []MulticaRolePlanStatus{}}
	proposal, found, err := c.Store.GetMulticaRolePlanProposal(r.Context(), projectID, sessionID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if found {
		response.Proposal = &proposal
	}
	records, err := c.Store.ListSessionMulticaRolePlans(r.Context(), projectID, sessionID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	for _, record := range records {
		response.Plans = append(response.Plans, multicaRolePlanStatus(record))
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

func multicaRolePlanStatus(record domain.MulticaRolePlanRecord) MulticaRolePlanStatus {
	status := MulticaRolePlanStatus{
		PlanID: record.PlanID, Version: record.Version, Title: record.Intent.Title, State: record.State,
		PauseReason: record.PauseReason, ConfirmedAt: record.ConfirmedAt, ParentIdentifier: record.Parent.Identifier,
		Steps: make([]MulticaRolePlanStepStatus, 0, len(record.Intent.Steps)),
	}
	progress := map[string]domain.MulticaRolePlanStep{}
	for _, step := range record.Steps {
		progress[step.ID] = step
	}
	for _, intent := range record.Intent.Steps {
		step := progress[intent.ID]
		status.Steps = append(status.Steps, MulticaRolePlanStepStatus{
			ID: intent.ID, Stage: intent.Stage, Role: intent.Role, TargetLabel: intent.TargetLabel, Title: intent.Title,
			State: step.State, Identifier: step.Identifier, FailureCode: step.FailureCode, Retries: step.Retries,
		})
	}
	return status
}
