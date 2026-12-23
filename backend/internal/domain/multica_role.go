package domain

import (
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// MulticaRole maps a project role name (developer, tester, a custom name) to
// the Multica agent, squad or Chief of Staff that should take work for it.
// The desktop app edits it in Project settings while the "Multica role runs"
// opt-in is on; role runs read it to pick who an issue is assigned to.
type MulticaRole struct {
	// Role is the role key: a built-in key (developer, tester, ux-designer) or
	// the name a user typed for a custom role.
	Role string `json:"role"`
	// Kind is what the role maps to; empty means not set yet.
	Kind MulticaRoleKind `json:"kind,omitempty"`
	// ServerKey, WorkspaceID and TargetID identify the Multica target.
	ServerKey   string `json:"serverKey,omitempty"`
	WorkspaceID string `json:"workspaceId,omitempty"`
	TargetID    string `json:"targetId,omitempty"`
	// Name is the target's name when it was picked, shown if Multica no longer lists it.
	Name string `json:"name,omitempty"`
}

// MulticaRoleKind is the kind of Multica target a role maps to.
type MulticaRoleKind string

// Multica role target kinds.
const (
	MulticaRoleAgent        MulticaRoleKind = "agent"
	MulticaRoleSquad        MulticaRoleKind = "squad"
	MulticaRoleChiefOfStaff MulticaRoleKind = "chief_of_staff"
)

// Bounds for the per-project role map.
const (
	MaxMulticaRoles                = 20
	MaxMulticaRoleNameCharacters   = 60
	MaxMulticaTargetNameCharacters = 100
	maxMulticaIdentifierBytes      = 256
)

// ValidateMulticaRoles rejects a role map with blank, duplicate or oversized
// roles, an unknown kind, or a target that is missing or set without a kind.
func ValidateMulticaRoles(roles []MulticaRole) error {
	if len(roles) > MaxMulticaRoles {
		return errors.Errorf("multicaRoles: at most %d roles", MaxMulticaRoles)
	}
	seen := make(map[string]bool, len(roles))
	for i, r := range roles {
		name := strings.TrimSpace(r.Role)
		if name == "" || name != r.Role {
			return errors.Errorf("multicaRoles[%d].role: must be non-empty without leading or trailing whitespace", i)
		}
		if utf8.RuneCountInString(name) > MaxMulticaRoleNameCharacters {
			return errors.Errorf("multicaRoles[%d].role: at most %d characters", i, MaxMulticaRoleNameCharacters)
		}
		folded := strings.ToLower(name)
		if seen[folded] {
			return errors.Errorf("multicaRoles[%d].role: duplicate role %q", i, name)
		}
		seen[folded] = true
		if utf8.RuneCountInString(r.Name) > MaxMulticaTargetNameCharacters {
			return errors.Errorf("multicaRoles[%d].name: at most %d characters", i, MaxMulticaTargetNameCharacters)
		}
		ids := []string{r.ServerKey, r.WorkspaceID, r.TargetID}
		switch r.Kind {
		case "":
			for _, id := range ids {
				if id != "" {
					return errors.Errorf("multicaRoles[%d]: a target needs a kind", i)
				}
			}
		case MulticaRoleAgent, MulticaRoleSquad, MulticaRoleChiefOfStaff:
			for _, id := range ids {
				if strings.TrimSpace(id) == "" || len(id) > maxMulticaIdentifierBytes {
					return errors.Errorf("multicaRoles[%d]: serverKey, workspaceId and targetId are required", i)
				}
			}
		default:
			return errors.Errorf("multicaRoles[%d].kind: unknown kind %q", i, r.Kind)
		}
	}
	return nil
}
