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
		"script link":    func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("[open](JavaScript:alert(1))") },
		"data link":      func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("see data:text/html,hi") },
		"file link":      func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("see file:///etc/hosts") },
		"mention link":   func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("[@lead](Mention://agent/1)") },
		"mention all":    func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("ping mention://all/workspace") },
		"control":        func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture("done\x1b[2J") },
		"blank":          func(r *MulticaRolePlanResult) { *r = rolePlanResultFixture(" \n\t") },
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
	for _, text := range []string{
		"Updated src/app/export.ts and added tests in src\\app\\export.test.ts.",
		"Works on iOS and/or Android.",
		"Fixed the bug in the date picker (12/24).",
		"Opened PR https://github.com/acme/app/pull/12 and see http://localhost:3000/export.",
		"Data: migrated. The metadata: unchanged.",
		"Fixed the auth flow in src/app/login.ts.",
		"The cache keys are rebuilt on save.",
		"Added token refresh handling and tests.",
		"Renamed format_date to formatDate.",
		"Handled the disk-full case and the task-runner retry.",
		"See [MUL-12](mention://issue/d0000000-0000-4000-8000-000000000001) for context.",
		"Set the token: short and the key = id.",
	} {
		if err := rolePlanResultFixture(text).Validate(); err != nil {
			t.Errorf("%q = %v", text, err)
		}
		if SpecialistTextSafe(text) && strings.ContainsAny(text, "/\\") {
			t.Errorf("specialist rule accepts %q", text)
		}
	}
	for _, text := range []string{
		"token: abcdef123456",
		"api_key=\"Zx81kq0LmN3p\"",
		"Use sk-abcdefghijklmnopqrst to call it.",
		"ghp_abcdefghijklmnopqrstuvwxyz0123456789 works",
		"github_pat_11ABCDEFG0123456789_abcdefghij",
		"xoxb-1234567890-abcdef",
		"Authorization: Bearer abcdefghijklmnop1234",
		"-----BEGIN OPENSSH PRIVATE KEY-----",
		"AKIAABCDEFGHIJKLMNOP",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
		"mul_abcdefghijklmnop1234",
	} {
		if err := rolePlanResultFixture(text).Validate(); err == nil {
			t.Errorf("secret %q accepted", text)
		}
	}
	for name, mutate := range cases {
		result := rolePlanResultFixture("Design done.")
		mutate(&result)
		if err := result.Validate(); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

// The desktop app checks the same table in multica-role-plan-results.test.ts. Token fixtures are split so
// the repository's secret scan does not flag them.
func TestMulticaRolePlanResultCredentialShapes(t *testing.T) {
	for _, tc := range []struct {
		name     string
		text     string
		withheld bool
	}{
		{"azure account key", "DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==;EndpointSuffix=core.windows.net", true},
		{"azure shared access key", "Endpoint=sb://acme.servicebus.windows.net/;SharedAccessKeyName=root;SharedAccessKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA=", true},
		{"azure placeholder", "AccountKey=<redacted> stays in Key Vault; SharedAccessKeyName=root is set.", false},
		{"url credentials", "Connect with postgres://app:s3cr3t@db.internal:5432/orders.", true},
		{"url short credentials", "postgres://u:p@localhost/db", true},
		{"git url credentials", "Pushed to https://deploy:hunter2@github.com/acme/app.git", true},
		{"url user only", "Connect with postgres://app@localhost:5432/orders or git@github.com:acme/app.git.", false},
		{"url with port", "See http://localhost:3000/export and https://github.com/acme/app/pull/12.", false},
		{"slack webhook", "Posted to https://hooks.slack.com/services/" + "T0123ABCD/B0123ABCDE/" + "abcdefghijklmnopqrstuvwx", true},
		{"slack docs", "See https://api.slack.com/messaging/webhooks and hooks.slack.com/services for setup.", false},
		{"stripe live key", "Use sk_" + "live_" + "abcdefghijklmnopqrstuvwx1234 in prod.", true},
		{"stripe restricted key", "rk_" + "live_" + "abcdefghijklmnopqrstuvwx1234", true},
		{"stripe prose", "Live keys start with sk_live_ in Stripe.", false},
		{"google api key", "key AI" + "za" + "SyA1234567890abcdefghijklmnopqrstuv", true},
		{"google prose", "Google API keys begin with AIza.", false},
		{"gitlab token", "gl" + "pat-" + "abcdefghij1234567890", true},
		{"gitlab prose", "Rotate the glpat- token in the vault.", false},
		{"slack app token", "xa" + "pp-1-A0123ABCD-1234567890123-abcdef0123456789", true},
		{"slack app prose", "Slack app tokens use the xapp- prefix.", false},
		{"password with symbols", "password: P@ssw0rd!", true},
		{"env password with symbols", "DB_PASSWORD=\"S3cr3t#2024\"", true},
		{"client secret with symbols", "client_secret: a$B9!kQ2zz", true},
		{"password prose", "Added a password reset link; the password policy needs symbols like @ and !.", false},
		{"masked password", "Set password: ******** in the form.", false},
		{"password placeholder", "password: <redacted> and secret: ${DB_SECRET}", false},
		{"placeholder url password word", "Set DATABASE_URL=postgres://user:password@localhost:5432/app", false},
		{"placeholder url variables", "DATABASE_URL=postgres://${DB_USER}:${DB_PASS}@db:5432/app", false},
		{"placeholder url angle brackets", "postgres://<user>:<password>@host/db", false},
		{"placeholder url mask", "https://user:***@example.com and redis://admin:xxxx@cache:6379", false},
		{"url same user and password", "postgres://postgres:postgres@localhost/db", true},
		{"url empty user", "redis://:p4ss@cache:6379", true},
		{"url empty user placeholder", "redis://:${REDIS_PASSWORD}@cache:6379", false},
		{"password prose with comma", "password: updated, see the vault", false},
		{"password parenthetical", "password: (required)", false},
		{"secret prose with period", "Secret: rotated. Admin password: rotated.", false},
		{"password with digits and period", "password: hunter22.", true},
		{"password after non-breaking spaces", "password:\u00a0abc\u00a0defghij", true},
		{"data link after non-breaking space", "See data:\u00a0text", true},
		{"second assignment after a short value", "key=x;secret=abcdefghijkl", true},
		{"password after a basic auth value", "auth=basic;password=Abcdef1!", true},
		{"client secret after an api key", "api_key=foo&client_secret=Zx9Qw8Er7Ty6", true},
		{"password after an empty token", "token=,password=Hunter22!", true},
		{"password spelled with long s", "pa\u017f\u017fword: abcdefghij", true},
		{"key spelled with the Kelvin sign", "\u212aey: abcdefghijkl", true},
		{"script link spelled with long s", "java\u017fcript:alert(1)", true},
	} {
		if got := !RolePlanResultTextSafe(tc.text); got != tc.withheld {
			t.Errorf("%s: withheld = %v, want %v", tc.name, got, tc.withheld)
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

func TestMulticaRolePlanResultOnlyForRunningStep(t *testing.T) {
	result := rolePlanResultFixture("Design done.")
	for _, state := range []string{"pending", "succeeded", "failed", "cancelled", "replaced"} {
		plan := rolePlanFixture(t)
		plan.Steps[0].State, plan.Steps[0].IssueID = state, result.IssueID
		if err := result.ValidateFor(plan); err == nil {
			t.Errorf("result accepted for a %s step", state)
		}
	}
	plan := rolePlanFixture(t)
	plan.Steps[0].State, plan.Steps[0].IssueID = "running", result.IssueID
	if err := result.ValidateFor(plan); err != nil {
		t.Fatalf("running step = %v", err)
	}
	handover := handoverRolePlan(t)
	handover.Parent = MulticaRolePlanIssue{State: "created", IssueID: result.IssueID, Identifier: "MUL-1", Attempts: 1, FirstAttemptAt: "2026-12-24T09:00:00Z"}
	handover.Steps[0] = MulticaRolePlanStep{ID: handover.Steps[0].ID, State: "running", IssueID: result.IssueID, Identifier: "MUL-1"}
	if err := result.ValidateFor(handover); err != nil {
		t.Fatalf("running hand-over step = %v", err)
	}
}
