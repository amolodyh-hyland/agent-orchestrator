package httpd

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/delegationauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
)

// MulticaRolePlanJournal is the daemon-owned durable store for confirmed role plans.
type MulticaRolePlanJournal interface {
	GetMulticaRolePlan(context.Context, string) (domain.MulticaRolePlanRecord, error)
	ListActiveMulticaRolePlans(context.Context) ([]domain.MulticaRolePlanRecord, error)
	ListSessionMulticaRolePlans(context.Context, string, string) ([]domain.MulticaRolePlanRecord, error)
	ReserveMulticaRolePlan(context.Context, domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error)
	SaveMulticaRolePlan(context.Context, domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error)
	AmendMulticaRolePlan(context.Context, domain.MulticaRolePlanRecord) (domain.MulticaRolePlanRecord, error)
	ImportMulticaRolePlanResult(context.Context, domain.MulticaRolePlanResult) (domain.MulticaRolePlanResult, error)
	ListMulticaRolePlanResults(context.Context, string) ([]domain.MulticaRolePlanResult, error)
}

func mountMulticaRolePlanJournal(r chi.Router, journal MulticaRolePlanJournal, authority *delegationauth.Authority) {
	if journal == nil {
		return
	}
	r.Post("/internal/multica-role-plan-journal", func(w http.ResponseWriter, req *http.Request) {
		if !localControlRequest(req) || authority == nil {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden"})
			return
		}
		raw, readErr := io.ReadAll(http.MaxBytesReader(w, req.Body, 250000))
		if readErr != nil || !authority.AuthorizeRolePlan(raw, req.Header.Get("X-AO-Delegation-MAC")) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]string{"status": "forbidden"})
			return
		}
		var body struct {
			RequestNonce      string                       `json:"requestNonce"`
			Operation         string                       `json:"operation"`
			PlanID            string                       `json:"planId"`
			ProjectID         string                       `json:"projectId"`
			SessionID         string                       `json:"sessionId"`
			Record            domain.MulticaRolePlanRecord `json:"record"`
			Result            domain.MulticaRolePlanResult `json:"result"`
			ConfirmationProof string                       `json:"confirmationProof,omitempty"`
		}
		if domain.StrictDelegationJSON(raw, &body) != nil || body.RequestNonce == "" {
			envelope.WriteJSON(w, http.StatusBadRequest, map[string]string{"status": "invalid_request"})
			return
		}
		if body.Operation == "reserve" && !authority.ConfirmRolePlan(body.Record, body.ConfirmationProof) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]string{"status": "confirmation_required"})
			return
		}
		if body.Operation == "amend" && !authority.ConfirmRolePlanAmendment(body.Record, body.ConfirmationProof) {
			envelope.WriteJSON(w, http.StatusForbidden, map[string]string{"status": "confirmation_required"})
			return
		}
		var result any
		var err error
		switch body.Operation {
		case "get":
			result, err = journal.GetMulticaRolePlan(req.Context(), body.PlanID)
		case "listActive":
			result, err = journal.ListActiveMulticaRolePlans(req.Context())
		case "listSession":
			if body.ProjectID == "" || body.SessionID == "" {
				err = domain.ErrDelegationInvalid
				break
			}
			result, err = journal.ListSessionMulticaRolePlans(req.Context(), body.ProjectID, body.SessionID)
		case "reserve":
			result, err = journal.ReserveMulticaRolePlan(req.Context(), body.Record)
		case "save":
			result, err = journal.SaveMulticaRolePlan(req.Context(), body.Record)
		case "amend":
			result, err = journal.AmendMulticaRolePlan(req.Context(), body.Record)
		case "importResult":
			result, err = journal.ImportMulticaRolePlanResult(req.Context(), body.Result)
		case "listResults":
			result, err = journal.ListMulticaRolePlanResults(req.Context(), body.PlanID)
		default:
			err = domain.ErrDelegationInvalid
		}
		if errors.Is(err, sql.ErrNoRows) && body.Operation == "get" {
			writeRolePlanJournalResponse(w, req, authority, nil)
			return
		}
		if err != nil {
			status := http.StatusInternalServerError
			if errors.Is(err, domain.ErrDelegationConflict) {
				status = http.StatusConflict
			}
			if errors.Is(err, domain.ErrDelegationInvalid) {
				status = http.StatusBadRequest
			}
			envelope.WriteJSON(w, status, map[string]string{"status": "journal_unavailable"})
			return
		}
		writeRolePlanJournalResponse(w, req, authority, result)
	})
}

func writeRolePlanJournalResponse(w http.ResponseWriter, req *http.Request, authority *delegationauth.Authority, result any) {
	body, err := json.Marshal(map[string]any{"result": result})
	if err != nil {
		envelope.WriteJSON(w, http.StatusInternalServerError, map[string]string{"status": "journal_unavailable"})
		return
	}
	body = append(body, '\n')
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-AO-Delegation-Response-MAC", authority.ResponseMAC(body, req.Header.Get("X-AO-Delegation-MAC")))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body)
}
