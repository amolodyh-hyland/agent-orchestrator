package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// MulticaRolePlanRecord is one confirmed role plan: the plan the user approved
// (Intent, immutable) and how far the desktop runner has carried it out. The
// daemon stores it; the desktop main process is the only writer.
type MulticaRolePlanRecord struct {
	PlanID         string                     `json:"planId"`
	ProjectID      string                     `json:"projectId"`
	SessionID      string                     `json:"sessionId"`
	ConfirmationID string                     `json:"confirmationId"`
	ConfirmedBy    string                     `json:"confirmedBy"`
	ConfirmedAt    string                     `json:"confirmedAt"`
	Intent         MulticaRolePlanIntent      `json:"intent"`
	IntentHash     string                     `json:"intentHash"`
	Version        int64                      `json:"version"`
	State          string                     `json:"state"`
	PauseReason    string                     `json:"pauseReason"`
	Parent         MulticaRolePlanIssue       `json:"parent"`
	Steps          []MulticaRolePlanStep      `json:"steps"`
	Failures       []string                   `json:"failures"`
	Edits          []MulticaRolePlanEdit      `json:"edits"`
	Stop           *MulticaDelegationApproval `json:"stop"`
	// Amendments are the diff confirmations after the first one, oldest first.
	Amendments []MulticaRolePlanAmendment `json:"amendments"`
}

// MulticaRolePlanIntent is exactly what the user confirmed.
type MulticaRolePlanIntent struct {
	Binding struct {
		ServerKey   string `json:"serverKey"`
		Origin      string `json:"origin"`
		WorkspaceID string `json:"workspaceId"`
	} `json:"binding"`
	MulticaProjectID string                      `json:"multicaProjectId"`
	Title            string                      `json:"title"`
	Description      string                      `json:"description"`
	Steps            []MulticaRolePlanStepIntent `json:"steps"`
	Limits           MulticaRolePlanLimits       `json:"limits"`
}

// MulticaRolePlanStepIntent is one confirmed step: an issue assigned to an
// agent or squad, or a delegation to an agent on a runtime.
type MulticaRolePlanStepIntent struct {
	ID          string `json:"id"`
	Stage       int    `json:"stage"`
	Kind        string `json:"kind"`
	Role        string `json:"role"`
	TargetType  string `json:"targetType"`
	TargetID    string `json:"targetId"`
	TargetLabel string `json:"targetLabel"`
	RuntimeID   string `json:"runtimeId"`
	Title       string `json:"title"`
	Brief       string `json:"brief"`
}

// MulticaRolePlanLimits are confirmed with the plan.
type MulticaRolePlanLimits struct {
	MaxSteps             int `json:"maxSteps"`
	MaxConcurrentRuns    int `json:"maxConcurrentRuns"`
	FreeRetries          int `json:"freeRetries"`
	BreakerFailures      int `json:"breakerFailures"`
	BreakerWindowMinutes int `json:"breakerWindowMinutes"`
}

// MulticaRolePlanIssue tracks the plan's parent issue.
type MulticaRolePlanIssue struct {
	State      string `json:"state"`
	IssueID    string `json:"issueId"`
	Identifier string `json:"identifier"`
	Attempts   int    `json:"attempts"`
	// FirstAttemptAt is when the first create was journaled; an issue Multica
	// reports as a duplicate is adopted only if it was created after it.
	FirstAttemptAt string `json:"firstAttemptAt"`
}

// MulticaRolePlanStep tracks one step. Attempts counts create requests whose
// intent was journaled first; Retries counts free re-runs after a failure.
type MulticaRolePlanStep struct {
	ID                  string `json:"id"`
	State               string `json:"state"`
	IssueID             string `json:"issueId"`
	Identifier          string `json:"identifier"`
	DelegationRequestID string `json:"delegationRequestId"`
	Attempts            int    `json:"attempts"`
	Retries             int    `json:"retries"`
	LastRunID           string `json:"lastRunId"`
	FailureCode         string `json:"failureCode"`
	FirstAttemptAt      string `json:"firstAttemptAt"`
	// ReplacedBy names the step a diff confirmation put in place of this
	// failed or cancelled one; the ended step stays in the record.
	ReplacedBy string `json:"replacedBy"`
}

// MulticaRolePlanEdit records a teammate's change to a plan issue. The runner
// respects it and never reverts it.
type MulticaRolePlanEdit struct {
	StepID string `json:"stepId"`
	Field  string `json:"field"`
	Value  string `json:"value"`
	At     string `json:"at"`
}

// MulticaRolePlanAmendment is one user-confirmed change of a running plan:
// who confirmed it, when, and the intent hash it replaced.
type MulticaRolePlanAmendment struct {
	ConfirmationID string `json:"confirmationId"`
	ConfirmedBy    string `json:"confirmedBy"`
	ConfirmedAt    string `json:"confirmedAt"`
	PreviousHash   string `json:"previousHash"`
}

// MulticaRolePlanRetryRequested marks a step whose free retry was journaled
// before it was sent, so the runner can resend it after a crash.
const MulticaRolePlanRetryRequested = "retry_requested"

// Bounds of a role plan record.
const (
	MaxMulticaRolePlanCreateAttempts = 3
	maxMulticaRolePlanTitleRunes     = 500
	maxMulticaRolePlanTextBytes      = 16 * 1024
	maxMulticaRolePlanLabelRunes     = 100
	maxMulticaRolePlanFailures       = 100
	maxMulticaRolePlanEdits          = 50
	maxMulticaRolePlanAmendments     = 20
	maxMulticaRolePlanDocumentBytes  = 200000
)

var (
	rolePlanUUID   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	rolePlanStepID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	rolePlanHash   = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// MulticaRolePlanIntentHash is SHA-256 over the confirmed fields in a fixed
// order, each prefixed by its UTF-8 byte length and a colon, so the Go and
// TypeScript sides agree without depending on JSON spelling.
func MulticaRolePlanIntentHash(intent MulticaRolePlanIntent) string {
	values := []string{intent.Binding.ServerKey, intent.Binding.Origin, intent.Binding.WorkspaceID, intent.MulticaProjectID, intent.Title, intent.Description}
	for _, s := range intent.Steps {
		values = append(values, s.ID, strconv.Itoa(s.Stage), s.Kind, s.Role, s.TargetType, s.TargetID, s.TargetLabel, s.RuntimeID, s.Title, s.Brief)
	}
	l := intent.Limits
	for _, n := range []int{l.MaxSteps, l.MaxConcurrentRuns, l.FreeRetries, l.BreakerFailures, l.BreakerWindowMinutes} {
		values = append(values, strconv.Itoa(n))
	}
	var input strings.Builder
	for _, value := range values {
		input.WriteString(strconv.Itoa(len(value)))
		input.WriteByte(':')
		input.WriteString(value)
	}
	sum := sha256.Sum256([]byte(input.String()))
	return hex.EncodeToString(sum[:])
}

func rolePlanTime(value string) bool {
	_, err := time.Parse(time.RFC3339Nano, value)
	return err == nil
}

func rolePlanText(value string, maxRunes int, required bool) bool {
	return (!required || strings.TrimSpace(value) != "") && utf8.ValidString(value) && utf8.RuneCountInString(value) <= maxRunes
}

func (l MulticaRolePlanLimits) valid() bool {
	return l.MaxSteps >= 1 && l.MaxSteps <= 12 && l.MaxConcurrentRuns >= 1 && l.MaxConcurrentRuns <= 6 &&
		l.FreeRetries >= 0 && l.FreeRetries <= 3 && l.BreakerFailures >= 1 && l.BreakerFailures <= 10 &&
		l.BreakerWindowMinutes >= 1 && l.BreakerWindowMinutes <= 1440
}

func (i MulticaRolePlanIntent) validate() bool {
	b := i.Binding
	if b.ServerKey == "" || len(b.ServerKey) > 256 || b.Origin == "" || len(b.Origin) > 2048 || !rolePlanUUID.MatchString(b.WorkspaceID) {
		return false
	}
	if i.MulticaProjectID != "" && !rolePlanUUID.MatchString(i.MulticaProjectID) {
		return false
	}
	if !rolePlanText(i.Title, maxMulticaRolePlanTitleRunes, true) || len(i.Description) > maxMulticaRolePlanTextBytes || !utf8.ValidString(i.Description) {
		return false
	}
	if !i.Limits.valid() || len(i.Steps) == 0 || len(i.Steps) > i.Limits.MaxSteps {
		return false
	}
	// A hand-over gives the whole plan to one agent: its only step is the parent issue itself,
	// so the step carries the parent's title and the brief is the parent's description.
	if i.Steps[0].Kind == "handover" {
		s := i.Steps[0]
		return len(i.Steps) == 1 && i.Description == "" && s.Title == i.Title && s.Stage == 1 && s.TargetType == "agent" && s.RuntimeID == "" &&
			rolePlanStepID.MatchString(s.ID) && rolePlanText(s.Role, MaxMulticaRoleNameCharacters, true) &&
			rolePlanText(s.TargetLabel, maxMulticaRolePlanLabelRunes, true) && !strings.ContainsAny(s.TargetLabel, "[]()\r\n") &&
			strings.TrimSpace(s.Brief) != "" && len(s.Brief) <= maxMulticaRolePlanTextBytes && utf8.ValidString(s.Brief) && rolePlanUUID.MatchString(s.TargetID)
	}
	ids := map[string]bool{}
	titles := map[string]bool{strings.ToLower(i.Title): true}
	stage := 1
	for n, s := range i.Steps {
		if !rolePlanStepID.MatchString(s.ID) || ids[s.ID] || titles[strings.ToLower(s.Title)] {
			return false
		}
		ids[s.ID], titles[strings.ToLower(s.Title)] = true, true
		if (n == 0 && s.Stage != 1) || (n > 0 && s.Stage != stage && s.Stage != stage+1) {
			return false
		}
		stage = s.Stage
		if !rolePlanText(s.Role, MaxMulticaRoleNameCharacters, true) || !rolePlanText(s.TargetLabel, maxMulticaRolePlanLabelRunes, true) || strings.ContainsAny(s.TargetLabel, "[]()\r\n") {
			return false
		}
		if !rolePlanText(s.Title, maxMulticaRolePlanTitleRunes, true) || strings.TrimSpace(s.Brief) == "" || len(s.Brief) > maxMulticaRolePlanTextBytes || !utf8.ValidString(s.Brief) || !rolePlanUUID.MatchString(s.TargetID) {
			return false
		}
		switch s.Kind {
		case "issue":
			if (s.TargetType != "agent" && s.TargetType != "squad") || s.RuntimeID != "" {
				return false
			}
		case "delegation":
			if s.TargetType != "agent" || !rolePlanUUID.MatchString(s.RuntimeID) {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func rolePlanFirstAttempt(attempts int, at string) bool {
	if attempts == 0 {
		return at == ""
	}
	return rolePlanTime(at)
}

func rolePlanStepTerminal(state string) bool {
	return state == "succeeded" || state == "failed" || state == "cancelled"
}

// Validate checks the confirmed intent, its hash and that the progress is
// consistent: later stages start only after every earlier step ended, at most
// MaxConcurrentRuns steps are in flight and retries stay within the limit.
func (r MulticaRolePlanRecord) Validate() error {
	if !rolePlanUUID.MatchString(r.PlanID) || r.ProjectID == "" || len(r.ProjectID) > 256 || r.SessionID == "" || len(r.SessionID) > 256 ||
		r.ConfirmationID == "" || len(r.ConfirmationID) > 200 || r.ConfirmedBy == "" || len(r.ConfirmedBy) > 256 || !rolePlanTime(r.ConfirmedAt) || r.Version < 0 {
		return ErrDelegationInvalid
	}
	if !r.Intent.validate() || MulticaRolePlanIntentHash(r.Intent) != r.IntentHash {
		return ErrDelegationInvalid
	}
	limits := r.Intent.Limits
	p := r.Parent
	switch p.State {
	case "pending":
		if p.IssueID != "" || p.Identifier != "" || p.Attempts != 0 {
			return ErrDelegationInvalid
		}
	case "creating":
		if p.IssueID != "" || p.Identifier != "" || p.Attempts < 1 {
			return ErrDelegationInvalid
		}
	case "created":
		if !rolePlanUUID.MatchString(p.IssueID) || !rolePlanText(p.Identifier, 40, true) || p.Attempts < 1 {
			return ErrDelegationInvalid
		}
	default:
		return ErrDelegationInvalid
	}
	if p.Attempts > MaxMulticaRolePlanCreateAttempts || len(r.Steps) != len(r.Intent.Steps) || !rolePlanFirstAttempt(p.Attempts, p.FirstAttemptAt) {
		return ErrDelegationInvalid
	}
	inFlight, allEnded, allSucceeded := 0, true, true
	openBefore := map[int]bool{}
	for n, s := range r.Steps {
		intent := r.Intent.Steps[n]
		if s.ID != intent.ID || s.Attempts < 0 || s.Attempts > MaxMulticaRolePlanCreateAttempts || s.Retries < 0 || s.Retries > limits.FreeRetries || len(s.LastRunID) > 256 || len(s.FailureCode) > 64 || !rolePlanFirstAttempt(s.Attempts, s.FirstAttemptAt) {
			return ErrDelegationInvalid
		}
		if (s.IssueID != "" && (intent.Kind != "issue" || !rolePlanUUID.MatchString(s.IssueID)) && (intent.Kind != "handover" || s.IssueID != p.IssueID)) || (s.DelegationRequestID != "" && (intent.Kind != "delegation" || len(s.DelegationRequestID) > 256)) || len(s.Identifier) > 40 || (s.Identifier != "" && s.IssueID == "") {
			return ErrDelegationInvalid
		}
		started := s.IssueID != "" || s.DelegationRequestID != ""
		switch s.State {
		case "pending":
			if started || s.Attempts != 0 {
				return ErrDelegationInvalid
			}
		case "creating":
			if s.IssueID != "" || s.Attempts < 1 {
				return ErrDelegationInvalid
			}
		case "running":
			if !started {
				return ErrDelegationInvalid
			}
		case "succeeded":
			if !started {
				return ErrDelegationInvalid
			}
		case "failed", "cancelled":
		default:
			return ErrDelegationInvalid
		}
		if s.State != "pending" && (p.State != "created" || openBefore[intent.Stage]) {
			if s.State != "cancelled" || started || s.Attempts != 0 {
				return ErrDelegationInvalid
			}
		}
		if s.State == "creating" || s.State == "running" {
			inFlight++
		}
		if !rolePlanStepTerminal(s.State) {
			allEnded = false
			for later := intent.Stage + 1; later <= r.Intent.Steps[len(r.Intent.Steps)-1].Stage; later++ {
				openBefore[later] = true
			}
		}
		if s.ReplacedBy != "" {
			replacement := -1
			for m := range r.Steps {
				if r.Steps[m].ID == s.ReplacedBy {
					replacement = m
				}
			}
			if (s.State != "failed" && s.State != "cancelled") || replacement <= n || r.Intent.Steps[replacement].Stage < intent.Stage {
				return ErrDelegationInvalid
			}
		}
		if s.State != "succeeded" && s.ReplacedBy == "" {
			allSucceeded = false
		}
	}
	if inFlight > limits.MaxConcurrentRuns {
		return ErrDelegationInvalid
	}
	if r.Stop != nil && (r.Stop.ID == "" || len(r.Stop.ID) > 256 || r.Stop.UserID == "" || len(r.Stop.UserID) > 256 || !rolePlanTime(r.Stop.At)) {
		return ErrDelegationInvalid
	}
	switch r.State {
	case "running":
		if r.Stop != nil || r.PauseReason != "" {
			return ErrDelegationInvalid
		}
	case "paused":
		switch r.PauseReason {
		case "breaker", "step_failed", "step_cancelled", "target_changed", "parent_failed":
		default:
			return ErrDelegationInvalid
		}
		if r.Stop != nil {
			return ErrDelegationInvalid
		}
	case "stopping":
		if r.Stop == nil || r.PauseReason != "" {
			return ErrDelegationInvalid
		}
	case "stopped":
		if r.Stop == nil || r.PauseReason != "" || !allEnded {
			return ErrDelegationInvalid
		}
	case "completed":
		if r.Stop != nil || r.PauseReason != "" || !allSucceeded {
			return ErrDelegationInvalid
		}
	default:
		return ErrDelegationInvalid
	}
	if len(r.Failures) > maxMulticaRolePlanFailures || len(r.Edits) > maxMulticaRolePlanEdits || len(r.Amendments) > maxMulticaRolePlanAmendments {
		return ErrDelegationInvalid
	}
	confirmations := map[string]bool{r.ConfirmationID: true}
	for _, a := range r.Amendments {
		if a.ConfirmationID == "" || len(a.ConfirmationID) > 200 || confirmations[a.ConfirmationID] || a.ConfirmedBy == "" || len(a.ConfirmedBy) > 256 || !rolePlanTime(a.ConfirmedAt) || !rolePlanHash.MatchString(a.PreviousHash) {
			return ErrDelegationInvalid
		}
		confirmations[a.ConfirmationID] = true
	}
	for _, at := range r.Failures {
		if !rolePlanTime(at) {
			return ErrDelegationInvalid
		}
	}
	for _, e := range r.Edits {
		if (e.Field != "assignee" && e.Field != "status" && e.Field != "deleted") || !rolePlanTime(e.At) || len(e.Value) > 256 {
			return ErrDelegationInvalid
		}
		found := false
		for _, s := range r.Steps {
			found = found || s.ID == e.StepID
		}
		if !found {
			return ErrDelegationInvalid
		}
	}
	data, err := json.Marshal(r)
	if err != nil || len(data) > maxMulticaRolePlanDocumentBytes || delegationHasSecret(data) {
		return ErrDelegationInvalid
	}
	return nil
}

// RolePlanActive reports whether the runner still has work for the plan.
func (r MulticaRolePlanRecord) RolePlanActive() bool {
	return r.State == "running" || r.State == "paused" || r.State == "stopping"
}

// SameIntent compares the immutable user-approved fields.
func (r MulticaRolePlanRecord) SameIntent(other MulticaRolePlanRecord) bool {
	return r.PlanID == other.PlanID && r.ProjectID == other.ProjectID && r.SessionID == other.SessionID &&
		r.ConfirmationID == other.ConfirmationID && r.ConfirmedBy == other.ConfirmedBy && r.ConfirmedAt == other.ConfirmedAt &&
		r.IntentHash == other.IntentHash && reflect.DeepEqual(r.Intent, other.Intent) && sameAmendments(r.Amendments, other.Amendments)
}

func sameAmendments(a, b []MulticaRolePlanAmendment) bool {
	if len(a) != len(b) {
		return false
	}
	for n := range a {
		if a[n] != b[n] {
			return false
		}
	}
	return true
}

// FollowsRolePlan reports whether next is an allowed successor of r: created
// issues, ended steps, the stop approval and recorded failures and edits are
// kept, attempt counters never go back, and only a proven amendment may
// replace a step.
func (r MulticaRolePlanRecord) FollowsRolePlan(next MulticaRolePlanRecord) bool {
	if !r.SameIntent(next) || !r.RolePlanActive() || len(r.Steps) != len(next.Steps) {
		return false
	}
	if r.Stop != nil && (next.Stop == nil || *r.Stop != *next.Stop) {
		return false
	}
	if next.Parent.Attempts < r.Parent.Attempts || (r.Parent.IssueID != "" && next.Parent != r.Parent) || (r.Parent.FirstAttemptAt != "" && next.Parent.FirstAttemptAt != r.Parent.FirstAttemptAt) {
		return false
	}
	for n, before := range r.Steps {
		after := next.Steps[n]
		if (rolePlanStepTerminal(before.State) && after != before) || after.ReplacedBy != before.ReplacedBy {
			return false
		}
		if after.Attempts < before.Attempts || after.Retries < before.Retries || (before.FirstAttemptAt != "" && after.FirstAttemptAt != before.FirstAttemptAt) || (before.IssueID != "" && (after.IssueID != before.IssueID || after.Identifier != before.Identifier)) {
			return false
		}
		if before.DelegationRequestID != "" && after.DelegationRequestID != before.DelegationRequestID && after.Retries == before.Retries && before.FailureCode != MulticaRolePlanRetryRequested {
			return false
		}
	}
	if len(next.Failures) < len(r.Failures) || !reflect.DeepEqual(next.Failures[:len(r.Failures)], r.Failures) {
		return false
	}
	return len(next.Edits) >= len(r.Edits) && reflect.DeepEqual(next.Edits[:len(r.Edits)], r.Edits)
}

// AmendsRolePlan reports whether next is r changed by one diff confirmation.
// The binding, project, parent issue and everything already started or ended
// stay as they are: only pending steps may change or go, new steps start
// pending, limits stay in bounds, and a failed or cancelled step may be
// replaced by a new one. A paused plan may resume with the change, except one
// whose parent could not be created: a change cannot fix the parent, so that
// plan can only be stopped. A hand-over is never changed: the Chief of Staff
// owns its plan.
func (r MulticaRolePlanRecord) AmendsRolePlan(next MulticaRolePlanRecord) bool {
	if (r.State != "running" && r.State != "paused") || r.PauseReason == "parent_failed" || (len(r.Intent.Steps) > 0 && r.Intent.Steps[0].Kind == "handover") || (next.State != r.State && next.State != "running") || r.Stop != nil || next.Stop != nil {
		return false
	}
	if r.PlanID != next.PlanID || r.ProjectID != next.ProjectID || r.SessionID != next.SessionID || r.ConfirmationID != next.ConfirmationID ||
		r.ConfirmedBy != next.ConfirmedBy || r.ConfirmedAt != next.ConfirmedAt || r.IntentHash == next.IntentHash {
		return false
	}
	before, after := r.Intent, next.Intent
	if before.Binding != after.Binding || before.MulticaProjectID != after.MulticaProjectID || before.Title != after.Title || before.Description != after.Description {
		return false
	}
	if next.Parent != r.Parent || !reflect.DeepEqual(next.Failures, r.Failures) || !reflect.DeepEqual(next.Edits, r.Edits) {
		return false
	}
	if len(next.Amendments) != len(r.Amendments)+1 || !sameAmendments(next.Amendments[:len(r.Amendments)], r.Amendments) || next.Amendments[len(r.Amendments)].PreviousHash != r.IntentHash {
		return false
	}
	type entry struct {
		intent MulticaRolePlanStepIntent
		step   MulticaRolePlanStep
	}
	old := map[string]entry{}
	for n, s := range r.Steps {
		old[s.ID] = entry{r.Intent.Steps[n], s}
	}
	kept := map[string]bool{}
	for n, s := range next.Steps {
		prior, existed := old[s.ID]
		kept[s.ID] = true
		switch {
		case !existed || prior.step.State == "pending":
			if s != (MulticaRolePlanStep{ID: s.ID, State: "pending"}) {
				return false
			}
		case prior.step.ReplacedBy == "" && s.ReplacedBy != "":
			unchanged := s
			unchanged.ReplacedBy = ""
			if unchanged != prior.step || after.Steps[n] != prior.intent {
				return false
			}
			if _, reused := old[s.ReplacedBy]; reused {
				return false
			}
		default:
			if s != prior.step || after.Steps[n] != prior.intent {
				return false
			}
		}
	}
	for id, prior := range old {
		if !kept[id] && prior.step.State != "pending" {
			return false
		}
	}
	return true
}

// Normalize validates the record and replaces absent lists with empty ones.
func (r MulticaRolePlanRecord) Normalize() (MulticaRolePlanRecord, error) {
	if r.Steps == nil {
		r.Steps = []MulticaRolePlanStep{}
	}
	if r.Failures == nil {
		r.Failures = []string{}
	}
	if r.Edits == nil {
		r.Edits = []MulticaRolePlanEdit{}
	}
	if r.Amendments == nil {
		r.Amendments = []MulticaRolePlanAmendment{}
	}
	return r, r.Validate()
}
