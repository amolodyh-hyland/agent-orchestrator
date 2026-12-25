package domain

import (
	"errors"
	"strings"
	"unicode/utf8"
)

// MulticaRolePlanProposal is a role plan an agent drafted for the human. It is
// only a draft: it names roles, not targets, binds nothing and runs nothing.
// The human loads it into the plan dialog, where main maps roles to targets
// and confirms through the native dialog. A session holds at most one.
type MulticaRolePlanProposal struct {
	ProjectID   string                        `json:"projectId"`
	SessionID   string                        `json:"sessionId"`
	Title       string                        `json:"title"`
	Description string                        `json:"description"`
	Steps       []MulticaRolePlanProposalStep `json:"steps"`
	Limits      MulticaRolePlanLimits         `json:"limits"`
	ProposedAt  string                        `json:"proposedAt"`
}

// MulticaRolePlanProposalStep is one proposed step, as the dialog drafts it.
type MulticaRolePlanProposalStep struct {
	ID    string `json:"id"`
	Stage int    `json:"stage"`
	Role  string `json:"role"`
	Title string `json:"title"`
	Brief string `json:"brief"`
}

// DefaultMulticaRolePlanLimits are the dialog's defaults, used when a proposal
// names no limits.
var DefaultMulticaRolePlanLimits = MulticaRolePlanLimits{MaxSteps: 6, MaxConcurrentRuns: 3, FreeRetries: 1, BreakerFailures: 3, BreakerWindowMinutes: 15}

var ErrInvalidMulticaRolePlanProposal = errors.New("invalid role plan proposal")

// Validate applies the rules a confirmed plan's steps must meet that do not
// depend on the role map, so a proposal the dialog loads can be confirmed
// once the human maps its roles.
func (p MulticaRolePlanProposal) Validate() error {
	if p.ProjectID == "" || len(p.ProjectID) > 256 || p.SessionID == "" || len(p.SessionID) > 256 || !rolePlanTime(p.ProposedAt) {
		return ErrInvalidMulticaRolePlanProposal
	}
	if !rolePlanText(p.Title, maxMulticaRolePlanTitleRunes, true) || len(p.Description) > maxMulticaRolePlanTextBytes || !utf8.ValidString(p.Description) {
		return ErrInvalidMulticaRolePlanProposal
	}
	if !p.Limits.valid() || len(p.Steps) == 0 || len(p.Steps) > p.Limits.MaxSteps {
		return ErrInvalidMulticaRolePlanProposal
	}
	ids := map[string]bool{}
	titles := map[string]bool{strings.ToLower(p.Title): true}
	stage := 1
	for n, s := range p.Steps {
		if !rolePlanStepID.MatchString(s.ID) || ids[s.ID] || titles[strings.ToLower(s.Title)] {
			return ErrInvalidMulticaRolePlanProposal
		}
		ids[s.ID], titles[strings.ToLower(s.Title)] = true, true
		if (n == 0 && s.Stage != 1) || (n > 0 && s.Stage != stage && s.Stage != stage+1) {
			return ErrInvalidMulticaRolePlanProposal
		}
		stage = s.Stage
		if !rolePlanText(s.Role, MaxMulticaRoleNameCharacters, true) || !rolePlanText(s.Title, maxMulticaRolePlanTitleRunes, true) ||
			strings.TrimSpace(s.Brief) == "" || len(s.Brief) > maxMulticaRolePlanTextBytes || !utf8.ValidString(s.Brief) {
			return ErrInvalidMulticaRolePlanProposal
		}
	}
	return nil
}
