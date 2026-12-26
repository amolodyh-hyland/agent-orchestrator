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

// rolePlanResultUnsafe matches the credential-like values and link schemes a
// step result may not carry. Credentials are matched by shape: an Azure
// account or shared access key, a Slack webhook, a known token prefix with a
// long body, a Google API key, a bearer header, a private key block, an AWS key
// id or a JWT. The token shapes follow the repository's gitleaks rules. Links to
// scripts, inline data, local files and Multica mentions that act (agent,
// squad, member, all) are refused. Paths, http(s) links and prose such as "auth
// flow" stay. Secret assignments and links with a password are checked by
// rolePlanCredentialLike. Whitespace is ASCII only (\s in RE2), and the desktop
// app's ROLE_PLAN_CREDENTIAL and ROLE_PLAN_UNSAFE_LINK use the same classes.
var rolePlanResultUnsafe = regexp.MustCompile(`(?i)(` +
	`\b(?:AccountKey|SharedAccessKey)\s*=\s*[a-z0-9+/]{20,}` +
	`|\bhooks\.slack\.com/services/T[a-z0-9_]{8,}/B[a-z0-9_]{8,}/[a-z0-9_]{20,}` +
	`|\b(?:mul_|mat_|mcn_|mpi_|mpc_|gh[pousr]_|github_pat_|npm_|sk-|[sr]k_live_|glpat-|xapp-)[a-z0-9_-]{16,}` +
	`|\bAIza[a-z0-9_-]{35}` +
	`|\bxox[baprs]-[a-z0-9-]{10,}` +
	`|\bbearer\s+[a-z0-9+/_.=-]{16,}` +
	`|-----BEGIN` +
	`|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b` +
	`|\beyJ[a-z0-9_-]{10,}\.[a-z0-9_-]+\.[a-z0-9_-]+` +
	`|\b(?:javascript|vbscript):|\b(?:data|file):\S|\bmention://(?:agent|squad|member|all)/)`)

// rolePlanSecretAssignment finds a secret keyword assigned a value; the
// keyword is group 1 and the value group 2.
var rolePlanSecretAssignment = regexp.MustCompile(`(?i)\b(?:[a-z0-9]+[_.-])*(password|passwd|pwd|passphrase|secrets?|tokens?|keys?|auth|authorization|credentials?|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret|private[_ -]?key|connection[_ -]?string)["']?\s*[:=]\s*["']?([^\s"']+)`)

var rolePlanPasswordKeyword = regexp.MustCompile(`(?i)^(?:password|passwd|pwd|passphrase|secrets?|client[_ -]?secret)$`)

var rolePlanLongValue = regexp.MustCompile(`(?i)^[a-z0-9+/_.-]{8,}`)

// rolePlanURLCredential finds a link with a password; the password is group 1.
var rolePlanURLCredential = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s/:@]*:([^\s/@]+)@`)

var rolePlanPlaceholderPassword = regexp.MustCompile(`(?i)^(?:[<${*].*|x+|password|pass|pwd|secret|changeme)$`)

// rolePlanFold maps the only non-ASCII letters that (?i) folds onto ASCII
// letters (long s and the Kelvin sign) to those letters before the rules run,
// so word boundaries and case folding agree with the desktop app's rule.
var rolePlanFold = strings.NewReplacer("\u017f", "s", "\u212a", "k")

// rolePlanCredentialLike reports whether a step result carries a credential:
// one of the rolePlanResultUnsafe shapes, a secret keyword assigned a long
// value, a password or secret assigned a value with a digit or symbol, or a
// link with a password. Placeholders (<…>, ${…}, {…}, *…, x… masks) and
// parenthetical values are not credentials, and trailing punctuation does not
// count towards a value. The scan resumes after each keyword, so a second
// assignment inside a value (key=x;secret=…) is still checked. The desktop
// app's rolePlanCredentialLike matches the same.
func rolePlanCredentialLike(text string) bool {
	text = rolePlanFold.Replace(text)
	if rolePlanResultUnsafe.MatchString(text) {
		return true
	}
	for pos := 0; pos < len(text); {
		loc := rolePlanSecretAssignment.FindStringSubmatchIndex(text[pos:])
		if loc == nil {
			break
		}
		keyword, raw := text[pos+loc[2]:pos+loc[3]], text[pos+loc[4]:pos+loc[5]]
		pos += loc[3]
		if len(raw) < 8 || strings.ContainsAny(raw[:1], "*<{$(") {
			continue
		}
		value := strings.TrimRight(raw, ".,;:!?)")
		if rolePlanLongValue.MatchString(value) || rolePlanPasswordKeyword.MatchString(keyword) && strings.ContainsFunc(value, rolePlanNotLetter) {
			return true
		}
	}
	for _, m := range rolePlanURLCredential.FindAllStringSubmatch(text, -1) {
		if !rolePlanPlaceholderPassword.MatchString(m[1]) {
			return true
		}
	}
	return false
}

func rolePlanNotLetter(r rune) bool {
	return !('a' <= r && r <= 'z' || 'A' <= r && r <= 'Z')
}

// RolePlanResultTextSafe reports whether an untrusted step result is bounded
// text: at most 32768 UTF-8 bytes, not blank, no control characters other than
// line breaks and tabs, no credential-like values and no unsafe link schemes.
// Unlike SpecialistTextSafe it allows paths and http(s) links, because the
// text is only ever quoted inside a labelled untrusted block.
func RolePlanResultTextSafe(text string) bool {
	if len(text) > 32768 || strings.TrimSpace(text) == "" || !utf8.ValidString(text) || rolePlanCredentialLike(text) {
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
	// The text was checked above with the role-plan rule; every other field gets the delegation secret scan.
	scanned := r
	scanned.Text = ""
	data, err := json.Marshal(scanned)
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
			if kind := plan.Intent.Steps[n].Kind; (kind != "issue" && kind != "handover") || step.IssueID != r.IssueID || step.State != "running" {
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
