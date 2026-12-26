package controllers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
)

type fakeRolePlanStore struct {
	proposal *domain.MulticaRolePlanProposal
	plans    []domain.MulticaRolePlanRecord
}

func (f *fakeRolePlanStore) ProposeMulticaRolePlan(_ context.Context, p domain.MulticaRolePlanProposal) error {
	if err := p.Validate(); err != nil {
		return err
	}
	f.proposal = &p
	return nil
}

func (f *fakeRolePlanStore) GetMulticaRolePlanProposal(context.Context, string, string) (domain.MulticaRolePlanProposal, bool, error) {
	if f.proposal == nil {
		return domain.MulticaRolePlanProposal{}, false, nil
	}
	return *f.proposal, true, nil
}

func (f *fakeRolePlanStore) ListSessionMulticaRolePlans(context.Context, string, string) ([]domain.MulticaRolePlanRecord, error) {
	return f.plans, nil
}

type rolePlanSessions map[domain.SessionID]domain.ProjectID

func (s rolePlanSessions) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	project, ok := s[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return domain.Session{SessionRecord: domain.SessionRecord{ID: id, ProjectID: project}}, nil
}

func rolePlanRouter(store *fakeRolePlanStore) http.Handler {
	r := chi.NewRouter()
	r.Use(caller.Middleware)
	c := &controllers.MulticaRolePlansController{Store: store, Sessions: rolePlanSessions{"ao-1": "p1", "ao-2": "", "ao-3": "p1"},
		Now: func() time.Time { return time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC) }}
	r.Route("/api/v1", c.Register)
	return r
}

func rolePlanCall(t *testing.T, h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	return rec
}

const proposedPlan = `{"title":"Ship it","steps":[{"id":"build","stage":1,"role":"Builder","title":"Build","brief":"Build it."},{"id":"review","stage":2,"role":"Reviewer","title":"Review","brief":"Review it."}]}`

func TestMulticaRolePlanProposalStaysPendingWithTheDialogDefaults(t *testing.T) {
	store := &fakeRolePlanStore{}
	h := rolePlanRouter(store)
	rec := rolePlanCall(t, h, http.MethodPost, "/api/v1/sessions/ao-1/multica-role-plans/proposal", proposedPlan)
	if rec.Code != http.StatusCreated || store.proposal == nil {
		t.Fatalf("propose = %d %s", rec.Code, rec.Body.String())
	}
	if p := store.proposal; p.ProjectID != "p1" || p.SessionID != "ao-1" || p.Limits != domain.DefaultMulticaRolePlanLimits || p.ProposedAt != "2026-12-26T09:00:00Z" {
		t.Fatalf("proposal = %+v", p)
	}
	for name, tc := range map[string]struct {
		path, body string
		code       int
	}{
		"unknown field":         {"/api/v1/sessions/ao-1/multica-role-plans/proposal", `{"title":"x","steps":[],"confirmed":true}`, http.StatusBadRequest},
		"two objects":           {"/api/v1/sessions/ao-1/multica-role-plans/proposal", proposedPlan + proposedPlan, http.StatusBadRequest},
		"no steps":              {"/api/v1/sessions/ao-1/multica-role-plans/proposal", `{"title":"x","steps":[]}`, http.StatusBadRequest},
		"limits out of bounds":  {"/api/v1/sessions/ao-1/multica-role-plans/proposal", strings.TrimSuffix(proposedPlan, "}") + `,"limits":{"maxSteps":20,"maxConcurrentRuns":3,"freeRetries":1,"breakerFailures":3,"breakerWindowMinutes":15}}`, http.StatusBadRequest},
		"standalone session":    {"/api/v1/sessions/ao-2/multica-role-plans/proposal", proposedPlan, http.StatusConflict},
		"unknown session":       {"/api/v1/sessions/ao-9/multica-role-plans/proposal", proposedPlan, http.StatusNotFound},
		"no confirm route here": {"/api/v1/sessions/ao-1/multica-role-plans/proposal/confirm", `{}`, http.StatusNotFound},
	} {
		if rec := rolePlanCall(t, h, http.MethodPost, tc.path, tc.body); rec.Code != tc.code {
			t.Fatalf("%s = %d %s, want %d", name, rec.Code, rec.Body.String(), tc.code)
		}
	}
	if store.proposal.Title != "Ship it" {
		t.Fatalf("a refused proposal replaced the pending one: %+v", store.proposal)
	}
}

func TestMulticaRolePlanProposalOnlyLandsInTheCallingSession(t *testing.T) {
	store := &fakeRolePlanStore{}
	h := rolePlanRouter(store)
	propose := func(from, target string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/sessions/"+target+"/multica-role-plans/proposal", strings.NewReader(proposedPlan))
		req.Header.Set(caller.Header, from)
		h.ServeHTTP(rec, req)
		return rec
	}
	if rec := propose("ao-3", "ao-1"); rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "ROLE_PLAN_NOT_OWN_SESSION") || store.proposal != nil {
		t.Fatalf("another session's proposal = %d %s, stored %+v", rec.Code, rec.Body.String(), store.proposal)
	}
	if rec := propose("ao-1", "ao-1"); rec.Code != http.StatusCreated || store.proposal == nil || store.proposal.SessionID != "ao-1" {
		t.Fatalf("own proposal = %d %s", rec.Code, rec.Body.String())
	}
}

func TestMulticaRolePlanStatusShowsTheProposalAndPlanProgressWithoutBriefs(t *testing.T) {
	data, err := os.ReadFile("../../domain/testdata/multica-role-plan.json")
	if err != nil {
		t.Fatal(err)
	}
	var record domain.MulticaRolePlanRecord
	if err := domain.StrictDelegationJSON(data, &record); err != nil {
		t.Fatal(err)
	}
	record.Steps[0].Identifier, record.Steps[0].Retries = "MUL-7", 1
	store := &fakeRolePlanStore{plans: []domain.MulticaRolePlanRecord{record}}
	h := rolePlanRouter(store)
	if rec := rolePlanCall(t, h, http.MethodPost, "/api/v1/sessions/ao-1/multica-role-plans/proposal", proposedPlan); rec.Code != http.StatusCreated {
		t.Fatal(rec.Body.String())
	}
	rec := rolePlanCall(t, h, http.MethodGet, "/api/v1/sessions/ao-1/multica-role-plans", "")
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), record.Intent.Steps[0].Brief) {
		t.Fatalf("status = %d %s", rec.Code, rec.Body.String())
	}
	var got controllers.MulticaRolePlansStatusResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Proposal == nil || got.Proposal.Title != "Ship it" || len(got.Plans) != 1 {
		t.Fatalf("status = %+v", got)
	}
	plan, step := got.Plans[0], got.Plans[0].Steps[0]
	want := record.Intent.Steps[0]
	if plan.PlanID != record.PlanID || plan.Title != record.Intent.Title || plan.State != record.State || len(plan.Steps) != len(record.Intent.Steps) ||
		step.ID != want.ID || step.Role != want.Role || step.TargetLabel != want.TargetLabel || step.State != record.Steps[0].State || step.Identifier != "MUL-7" || step.Retries != 1 {
		t.Fatalf("plan status = %+v", plan)
	}
}
