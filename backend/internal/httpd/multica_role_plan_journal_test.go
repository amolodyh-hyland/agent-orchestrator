package httpd

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/delegationauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

func rolePlanSign(key []byte, value string) string {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(value))
	return hex.EncodeToString(mac.Sum(nil))
}

func TestMulticaRolePlanJournalBoundary(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	authority, err := delegationauth.New(key)
	if err != nil {
		t.Fatal(err)
	}
	store, err := sqlite.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	r := chi.NewRouter()
	mountMulticaRolePlanJournal(r, store, authority)
	raw, err := os.ReadFile("../domain/testdata/multica-role-plan.json")
	if err != nil {
		t.Fatal(err)
	}
	var record domain.MulticaRolePlanRecord
	if err := domain.StrictDelegationJSON(raw, &record); err != nil {
		t.Fatal(err)
	}
	subject := "role-plan-confirmation-v1:"
	for _, v := range []string{record.PlanID, record.ProjectID, record.SessionID, record.ConfirmationID, record.ConfirmedBy, record.ConfirmedAt, record.Intent.Binding.ServerKey, record.Intent.Binding.Origin, record.Intent.Binding.WorkspaceID, record.IntentHash} {
		subject += strconv.Itoa(len(v)) + ":" + v
	}
	proof := rolePlanSign(key, subject)
	send := func(purpose string, body map[string]any) *httptest.ResponseRecorder {
		body["requestNonce"] = "nonce"
		data, _ := json.Marshal(body)
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:9999/internal/multica-role-plan-journal", bytes.NewReader(data))
		mac := rolePlanSign(key, purpose+string(data))
		req.Header.Set("X-AO-Delegation-MAC", mac)
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		if w.Code == http.StatusOK && w.Header().Get("X-AO-Delegation-Response-MAC") != authority.ResponseMAC(w.Body.Bytes(), mac) {
			t.Fatal("response not signed for the request")
		}
		return w
	}
	if w := send("journal-v1:", map[string]any{"operation": "listActive"}); w.Code != http.StatusForbidden {
		t.Fatalf("delegation journal MAC accepted = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "reserve", "record": record}); w.Code != http.StatusForbidden {
		t.Fatalf("reserve without proof = %d", w.Code)
	}
	tampered := record
	tampered.Intent.Steps = append([]domain.MulticaRolePlanStepIntent(nil), record.Intent.Steps...)
	tampered.Intent.Steps[0].TargetID = "99999999-9999-4999-8999-999999999999"
	tampered.IntentHash = domain.MulticaRolePlanIntentHash(tampered.Intent)
	if w := send("role-plan-v1:", map[string]any{"operation": "reserve", "record": tampered, "confirmationProof": proof}); w.Code != http.StatusForbidden {
		t.Fatalf("changed target accepted = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "reserve", "record": record, "confirmationProof": proof}); w.Code != http.StatusOK {
		t.Fatalf("reserve = %d %s", w.Code, w.Body)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "get", "planId": "00000000-0000-4000-8000-000000000000"}); w.Code != http.StatusOK || w.Body.String() != "{\"result\":null}\n" {
		t.Fatalf("missing plan = %d %s", w.Code, w.Body)
	}
	w := send("role-plan-v1:", map[string]any{"operation": "listActive"})
	var list struct {
		Result []domain.MulticaRolePlanRecord
	}
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Result) != 1 || list.Result[0].PlanID != record.PlanID {
		t.Fatalf("listActive = %d %s", w.Code, w.Body)
	}
	w = send("role-plan-v1:", map[string]any{"operation": "listSession", "projectId": record.ProjectID, "sessionId": record.SessionID})
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &list) != nil || len(list.Result) != 1 || list.Result[0].PlanID != record.PlanID {
		t.Fatalf("listSession = %d %s", w.Code, w.Body)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "listSession", "projectId": record.ProjectID}); w.Code != http.StatusBadRequest {
		t.Fatalf("listSession without session = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "save", "record": record}); w.Code != http.StatusOK {
		t.Fatalf("save = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "save", "record": record}); w.Code != http.StatusConflict {
		t.Fatalf("stale save = %d", w.Code)
	}
	amended := record
	amended.Version = 1
	amended.Intent.Steps = append([]domain.MulticaRolePlanStepIntent(nil), record.Intent.Steps...)
	amended.Intent.Steps[2].TargetID = "99999999-9999-4999-8999-999999999999"
	amended.IntentHash = domain.MulticaRolePlanIntentHash(amended.Intent)
	amended.Amendments = []domain.MulticaRolePlanAmendment{{ConfirmationID: "amend-1", ConfirmedBy: "desktop-user", ConfirmedAt: "2026-12-24T10:00:00Z", PreviousHash: record.IntentHash}}
	if w := send("role-plan-v1:", map[string]any{"operation": "save", "record": amended}); w.Code != http.StatusConflict {
		t.Fatalf("changed target saved without a diff confirmation = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "amend", "record": amended, "confirmationProof": proof}); w.Code != http.StatusForbidden {
		t.Fatalf("amend with the plan proof = %d", w.Code)
	}
	amendSubject := "role-plan-amendment-v1:"
	for _, v := range []string{record.PlanID, record.ProjectID, record.SessionID, "amend-1", "desktop-user", "2026-12-24T10:00:00Z", record.Intent.Binding.ServerKey, record.Intent.Binding.Origin, record.Intent.Binding.WorkspaceID, record.IntentHash, amended.IntentHash} {
		amendSubject += strconv.Itoa(len(v)) + ":" + v
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "amend", "record": amended, "confirmationProof": rolePlanSign(key, amendSubject)}); w.Code != http.StatusOK {
		t.Fatalf("amend = %d %s", w.Code, w.Body)
	}
	invalid := record
	invalid.State = "unknown"
	if w := send("role-plan-v1:", map[string]any{"operation": "save", "record": invalid}); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid save = %d", w.Code)
	}
	stepResult := domain.MulticaRolePlanResult{PlanID: record.PlanID, StepID: "design", IssueID: "88888888-8888-4888-8888-888888888888", Status: domain.MulticaRolePlanResultAbsent, ReadAt: "2026-12-24T10:00:00Z", Untrusted: true}
	if w := send("role-plan-v1:", map[string]any{"operation": "importResult", "result": stepResult}); w.Code != http.StatusBadRequest {
		t.Fatalf("result for a pending step = %d", w.Code)
	}
	if w := send("journal-v1:", map[string]any{"operation": "listResults", "planId": record.PlanID}); w.Code != http.StatusForbidden {
		t.Fatalf("listResults with the delegation MAC = %d", w.Code)
	}
	if w := send("role-plan-v1:", map[string]any{"operation": "listResults", "planId": record.PlanID}); w.Code != http.StatusOK || w.Body.String() != "{\"result\":[]}\n" {
		t.Fatalf("listResults = %d %s", w.Code, w.Body)
	}
}
