package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"testing"
)

func rolePlanResultFixture(text string) MulticaRolePlanResult {
	sum := sha256.Sum256([]byte(text))
	return MulticaRolePlanResult{
		PlanID: "8d0f5d8e-3c1a-4c55-9a43-0b7f4e2a9c11", StepID: "design", IssueID: "77777777-7777-4777-8777-777777777777",
		Status: MulticaRolePlanResultImported, CommentID: "88888888-8888-4888-8888-888888888888", Text: text,
		Digest: hex.EncodeToString(sum[:]), ByteCount: len(text), ReadAt: "2026-12-24T10:00:00Z", Untrusted: true,
		PullRequests: []MulticaRolePlanPullRequest{{URL: "https://github.com/acme/app/pull/7", State: "open"}},
	}
}

func TestMulticaRolePlanResultValidate(t *testing.T) {
	if err := rolePlanResultFixture("Design done. Export button has three states.").Validate(); err != nil {
		t.Fatalf("valid result = %v", err)
	}
	withheld := rolePlanResultFixture("")
	withheld.Status, withheld.Reason, withheld.Digest, withheld.ByteCount = MulticaRolePlanResultWithheld, "credential_like", "", 0
	if err := withheld.Validate(); err != nil {
		t.Fatalf("withheld result = %v", err)
	}
	absent := withheld
	absent.Status, absent.Reason, absent.CommentID = MulticaRolePlanResultAbsent, "", ""
	if err := absent.Validate(); err != nil {
		t.Fatalf("absent result = %v", err)
	}
	cases := map[string]func(*MulticaRolePlanResult){
		"trusted":        func(r *MulticaRolePlanResult) { r.Untrusted = false },
		"oversized":      func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture(strings.Repeat("a", 32769)) },
		"credential":     func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("token: abcdef123456") },
		"link":           func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("see https:example") },
		"path":           func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("edited src/app.ts") },
		"digest":         func(r *MulticaRolePlanResult) { r.Digest = strings.Repeat("0", 64) },
		"byte count":     func(r *MulticaRolePlanResult) { r.ByteCount++ },
		"withheld text":  func(r *MulticaRolePlanResult) { r.Status, r.Reason = MulticaRolePlanResultWithheld, "too_large" },
		"unknown reason": func(r *MulticaRolePlanResult) { *r = withheld; r.Reason = "other" },
		"http pr":        func(r *MulticaRolePlanResult) { r.PullRequests[0].URL = "http://github.com/acme/app/pull/7" },
		"pr userinfo":    func(r *MulticaRolePlanResult) { r.PullRequests[0].URL = "https://user:pw@github.com/acme/app/pull/7" },
		"pr query":       func(r *MulticaRolePlanResult) { r.PullRequests[0].URL = "https://github.com/acme/app/pull/7?token=x" },
		"pr state":       func(r *MulticaRolePlanResult) { r.PullRequests[0].State = "unknown" },
		"too many prs":   func(r *MulticaRolePlanResult) { r.PullRequests = make([]MulticaRolePlanPullRequest, 11) },
		"secret in pr path": func(r *MulticaRolePlanResult) {
			r.PullRequests[0].URL = "https://github.com/ghp_abcdefghijklmnop/app/pull/7"
		},
	}
	for name, mutate := range cases {
		result := rolePlanResultFixture("Design done.")
		mutate(&result)
		if err := result.Validate(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

// The desktop app builds the same result in multica-role-plan-results.test.ts; the daemon must accept it as is.
func TestMulticaRolePlanResultSharedFixture(t *testing.T) {
	data, err := os.ReadFile("testdata/multica-role-plan-result.json")
	if err != nil {
		t.Fatal(err)
	}
	var result MulticaRolePlanResult
	if err := StrictDelegationJSON(data, &result); err != nil {
		t.Fatal(err)
	}
	if err := result.Validate(); err != nil {
		t.Fatalf("shared fixture = %v", err)
	}
	plan := rolePlanFixture(t)
	plan.Steps[0].State, plan.Steps[0].IssueID = "running", result.IssueID
	if err := result.ValidateFor(plan); err != nil {
		t.Fatalf("shared fixture for plan = %v", err)
	}
}
