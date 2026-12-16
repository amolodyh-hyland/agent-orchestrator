package httpd

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/delegationauth"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/factoryrun"
)

type confirmedRunService struct{ calls int }

func (*confirmedRunService) List(context.Context, string) ([]domain.FactoryRun, error) {
	return nil, nil
}
func (*confirmedRunService) Get(context.Context, string) (domain.RunDetail, error) {
	return domain.RunDetail{}, nil
}
func (*confirmedRunService) Create(context.Context, factoryrun.CreateInput) (domain.RunDetail, error) {
	return domain.RunDetail{}, nil
}
func (*confirmedRunService) Record(context.Context, string, factoryrun.RecordInput) (domain.RunDetail, error) {
	return domain.RunDetail{}, nil
}
func (*confirmedRunService) Advance(context.Context, string, factoryrun.AdvanceInput) (domain.RunDetail, error) {
	return domain.RunDetail{}, nil
}
func (s *confirmedRunService) Preview(context.Context, string, string) (factoryrun.ConfirmationPreview, error) {
	s.calls++
	return factoryrun.ConfirmationPreview{}, nil
}
func (s *confirmedRunService) Confirm(context.Context, string, string, int64, string) (domain.RunDetail, error) {
	s.calls++
	return domain.RunDetail{}, nil
}

func TestFactoryRunConfirmationNativeFetchMetadata(t *testing.T) {
	for _, tc := range []struct {
		name, origin, fetchSite, fetchMode string
		status                             int
	}{
		{"native", "", "", "", http.StatusOK},
		{"chromium main process", "", "none", "no-cors", http.StatusForbidden},
		{"renderer", "app://renderer", "same-origin", "cors", http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			key := bytes.Repeat([]byte{7}, 32)
			authority, err := delegationauth.New(key)
			if err != nil {
				t.Fatal(err)
			}
			svc := &confirmedRunService{}
			router := NewRouterWithControl(config.Config{AllowedOrigins: []string{"app://renderer"}}, discardLogger(), nil,
				APIDeps{FactoryRuns: svc, DelegationAuth: authority}, ControlDeps{})
			raw, err := json.Marshal(map[string]any{"operation": "preview", "runId": "run", "action": "evidence", "nonce": "native-transport-preview", "expires": time.Now().Add(9 * time.Second).UnixMilli()})
			if err != nil {
				t.Fatal(err)
			}
			mac := hmac.New(sha256.New, key)
			_, _ = mac.Write(append([]byte("factory-run-v1:"), raw...))
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:9999/internal/factory-run-confirmation", bytes.NewReader(raw))
			req.Header.Set("X-AO-Delegation-MAC", hex.EncodeToString(mac.Sum(nil)))
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			req.Header.Set("Sec-Fetch-Site", tc.fetchSite)
			req.Header.Set("Sec-Fetch-Mode", tc.fetchMode)
			out := httptest.NewRecorder()
			router.ServeHTTP(out, req)
			if out.Code != tc.status {
				t.Fatalf("status=%d, want %d", out.Code, tc.status)
			}
			if tc.status == http.StatusOK && svc.calls != 1 || tc.status != http.StatusOK && svc.calls != 0 {
				t.Fatalf("service calls=%d for status=%d", svc.calls, out.Code)
			}
			if tc.origin == "" && tc.fetchSite != "" && !strings.Contains(out.Body.String(), "ORIGIN_FORBIDDEN") {
				t.Fatal("Chromium request did not encounter the production origin guard")
			}
			t.Logf("status=%d service_calls=%d", out.Code, svc.calls)
		})
	}
}

func TestFactoryRunConfirmationPrivateAuthority(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	authority, err := delegationauth.New(key)
	if err != nil {
		t.Fatal(err)
	}
	svc := &confirmedRunService{}
	router := chi.NewRouter()
	mountFactoryRunConfirmation(router, svc, authority)
	raw, _ := json.Marshal(map[string]any{"operation": "confirm", "runId": "run", "action": "advance", "expectedVersion": 7, "digest": strings.Repeat("a", 64), "nonce": "single-use-native-confirmation", "expires": time.Now().Add(9 * time.Second).UnixMilli()})
	sign := func(namespace string, body []byte) string {
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write(append([]byte(namespace), body...))
		return hex.EncodeToString(mac.Sum(nil))
	}
	invoke := func(body []byte, proof, origin string) int {
		request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:9999/internal/factory-run-confirmation", bytes.NewReader(body))
		request.Header.Set("X-AO-Delegation-MAC", proof)
		request.Header.Set("Origin", origin)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		return response.Code
	}
	for _, proof := range []string{"", strings.Repeat("a", 64), sign("journal-v1:", raw)} {
		if invoke(raw, proof, "") != 403 {
			t.Fatal("accepted forged/cross-purpose proof")
		}
	}
	proof := sign("factory-run-v1:", raw)
	if invoke(raw, proof, "http://localhost:5173") != 403 {
		t.Fatal("accepted renderer request")
	}
	modified := bytes.Replace(raw, []byte(`"expectedVersion":7`), []byte(`"expectedVersion":8`), 1)
	if invoke(modified, proof, "") != 403 {
		t.Fatal("accepted altered signed version")
	}
	if invoke(raw, proof, "") != 200 || svc.calls != 1 {
		t.Fatal("native request rejected")
	}
	if invoke(raw, proof, "") != 403 || svc.calls != 1 {
		t.Fatal("accepted replay")
	}
	expired := bytes.Replace(raw, []byte(`"single-use-native-confirmation"`), []byte(`"different-native-confirmation"`), 1)
	var fields map[string]any
	_ = json.Unmarshal(expired, &fields)
	fields["expires"] = time.Now().Add(-time.Second).UnixMilli()
	expired, _ = json.Marshal(fields)
	if invoke(expired, sign("factory-run-v1:", expired), "") != 403 {
		t.Fatal("accepted expired request")
	}
}

func (s *confirmedRunService) ResultContext(context.Context, string) (factoryrun.ResultContext, error) {
	return factoryrun.ResultContext{ProjectID: "p", SessionID: "s"}, nil
}
func (s *confirmedRunService) ImportResult(context.Context, string, factoryrun.ResultImportInput) (domain.RunDetail, error) {
	s.calls++
	return domain.RunDetail{}, nil
}

func TestResultImportRequiresPrivateExactReplayProtectedAuthority(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	authority, err := delegationauth.New(key)
	if err != nil {
		t.Fatal(err)
	}
	svc := &confirmedRunService{}
	router := chi.NewRouter()
	mountFactoryRunConfirmation(router, svc, authority)
	body, _ := json.Marshal(map[string]any{"operation": "result_import", "runId": "run", "resultImport": factoryrun.ResultImportInput{ExpectedVersion: 1}, "nonce": "single-use-native-result-import", "expires": time.Now().Add(9 * time.Second).UnixMilli()})
	sign := func(raw []byte) string {
		mac := hmac.New(sha256.New, key)
		_, _ = mac.Write(append([]byte("factory-run-v1:"), raw...))
		return hex.EncodeToString(mac.Sum(nil))
	}
	invoke := func(raw []byte, proof string) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:9999/internal/factory-run-confirmation", bytes.NewReader(raw))
		req.Header.Set("X-AO-Delegation-MAC", proof)
		out := httptest.NewRecorder()
		router.ServeHTTP(out, req)
		return out.Code
	}
	if invoke(body, "") != 403 || svc.calls != 0 {
		t.Fatal("unapproved result imported")
	}
	altered := bytes.Replace(body, []byte(`"expectedVersion":1`), []byte(`"expectedVersion":2`), 1)
	if invoke(altered, sign(body)) != 403 {
		t.Fatal("altered result import accepted")
	}
	if invoke(body, sign(body)) != 200 || svc.calls != 1 {
		t.Fatal("private native import rejected")
	}
	if invoke(body, sign(body)) != 403 || svc.calls != 1 {
		t.Fatal("replayed result imported")
	}
}
