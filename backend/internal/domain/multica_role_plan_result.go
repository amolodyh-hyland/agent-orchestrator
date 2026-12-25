package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MulticaRolePlanResult is the bounded result of one ended issue step: the
// step agent's final comment and the pull requests linked to the step issue,
// read under the plan confirmation. The text is untrusted data. A result is
// imported once and never changes.
type MulticaRolePlanResult struct {
	PlanID       string                       `json:"planId"`
	StepID       string                       `json:"stepId"`
	IssueID      string                       `json:"issueId"`
	Status       string                       `json:"status"`
	Reason       string                       `json:"reason"`
	CommentID    string                       `json:"commentId"`
	Text         string                       `json:"text"`
	Digest       string                       `json:"digest"`
	ByteCount    int                          `json:"byteCount"`
	PullRequests []MulticaRolePlanPullRequest `json:"pullRequests"`
	ReadAt       string                       `json:"readAt"`
	Untrusted    bool                         `json:"untrusted"`
}

// MulticaRolePlanPullRequest is a pull request linked to a step issue.
type MulticaRolePlanPullRequest struct {
	URL   string `json:"url"`
	State string `json:"state"`
}

// Result statuses: the text was imported, withheld for a reason, or the step
// agent left no final comment.
const (
	MulticaRolePlanResultImported = "imported"
	MulticaRolePlanResultWithheld = "withheld"
	MulticaRolePlanResultAbsent   = "absent"
)

const maxMulticaRolePlanPullRequests = 10

func rolePlanPullRequestURL(value string) bool {
	if len(value) > 2048 || strings.ContainsAny(value, " \t\r\n<>()[]\"'`\\") {
		return false
	}
	if !strings.HasPrefix(value, "https://") || unsafeSpecialistText.MatchString(strings.TrimPrefix(value, "https://")) {
		return false
	}
	parsed, err := url.Parse(value)
	return err == nil && parsed.Scheme == "https" && parsed.Host != "" && parsed.User == nil && parsed.Fragment == "" && parsed.RawQuery == "" && parsed.Opaque == ""
}

// rolePlanResultUnsafe matches credential-like values and the link schemes a
// step result may not carry: script, inline data, local file and Multica
// mention links. Paths and http(s) links stay as inert text.
var rolePlanResultUnsafe = regexp.MustCompile(`(?i)(\b(?:javascript|vbscript|mention):|\b(?:data|file):\S|` + credentialLikeText + `)`)

// RolePlanResultTextSafe reports whether an untrusted step result is bounded
// text: at most 32768 UTF-8 bytes, not blank, no control characters other than
// line breaks and tabs, no credential-like values and no unsafe link schemes.
// Unlike SpecialistTextSafe it allows paths and http(s) links, because the
// text is only ever quoted inside a labelled untrusted block.
func RolePlanResultTextSafe(text string) bool {
	if len(text) > 32768 || strings.TrimSpace(text) == "" || !utf8.ValidString(text) || rolePlanResultUnsafe.MatchString(text) {
		return false
	}
	for _, ch := range text {
		if unicode.IsControl(ch) && ch != '\n' && ch != '\r' && ch != '\t' {
			return false
		}
	}
	return true
}

// Validate checks the result's bounds, its text and digest, and its links.
func (r MulticaRolePlanResult) Validate() error {
	if !rolePlanUUID.MatchString(r.PlanID) || !rolePlanStepID.MatchString(r.StepID) || !rolePlanUUID.MatchString(r.IssueID) || !r.Untrusted || !rolePlanTime(r.ReadAt) {
		return ErrDelegationInvalid
	}
	switch r.Status {
	case MulticaRolePlanResultImported:
		sum := sha256.Sum256([]byte(r.Text))
		if r.Reason != "" || !rolePlanUUID.MatchString(r.CommentID) || !RolePlanResultTextSafe(r.Text) || r.ByteCount != len(r.Text) || r.Digest != hex.EncodeToString(sum[:]) {
			return ErrDelegationInvalid
		}
	case MulticaRolePlanResultWithheld:
		switch r.Reason {
		case "too_large", "credential_like", "unsupported_text":
		default:
			return ErrDelegationInvalid
		}
		if !rolePlanUUID.MatchString(r.CommentID) || r.Text != "" || r.Digest != "" || r.ByteCount != 0 {
			return ErrDelegationInvalid
		}
	case MulticaRolePlanResultAbsent:
		if r.Reason != "" || r.CommentID != "" || r.Text != "" || r.Digest != "" || r.ByteCount != 0 {
			return ErrDelegationInvalid
		}
	default:
		return ErrDelegationInvalid
	}
	if len(r.PullRequests) > maxMulticaRolePlanPullRequests {
		return ErrDelegationInvalid
	}
	for _, pr := range r.PullRequests {
		switch pr.State {
		case "open", "draft", "merged", "closed":
		default:
			return ErrDelegationInvalid
		}
		if !rolePlanPullRequestURL(pr.URL) {
			return ErrDelegationInvalid
		}
	}
	data, err := json.Marshal(r)
	if err != nil || delegationHasSecret(data) {
		return ErrDelegationInvalid
	}
	return nil
}

// ValidateFor checks the result against its plan: the step is an issue step
// of the plan whose issue is the result's issue, and it has not ended yet.
func (r MulticaRolePlanResult) ValidateFor(plan MulticaRolePlanRecord) error {
	if err := r.Validate(); err != nil {
		return err
	}
	if r.PlanID != plan.PlanID || !plan.RolePlanActive() {
		return ErrDelegationInvalid
	}
	for n, step := range plan.Steps {
		if step.ID == r.StepID {
			if plan.Intent.Steps[n].Kind != "issue" || step.IssueID != r.IssueID || step.State != "running" {
				return ErrDelegationInvalid
			}
			return nil
		}
	}
	return ErrDelegationInvalid
}

// Normalize validates the result and replaces an absent list with an empty one.
func (r MulticaRolePlanResult) Normalize() (MulticaRolePlanResult, error) {
	if r.PullRequests == nil {
		r.PullRequests = []MulticaRolePlanPullRequest{}
	}
	return r, r.Validate()
}
