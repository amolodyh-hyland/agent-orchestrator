package domain

// RunCleanupItem is one resource a run left behind, classified for a person's decision.
type RunCleanupItem struct {
	Kind           string `json:"kind" enum:"worktree,local_branch,remote_branch,build_dir,session"`
	RepoName       string `json:"repoName,omitempty"`
	Target         string `json:"target"`
	SHA            string `json:"sha,omitempty"`
	Classification string `json:"classification" enum:"ao-owned+expired,ao-owned+active,not-ao-owned"`
	Reason         string `json:"reason"`
}

// RunCleanupInventory lists a run's leftover resources; it never removes any of them.
type RunCleanupInventory struct {
	RunID      string           `json:"runId"`
	RunVersion int64            `json:"runVersion"`
	Items      []RunCleanupItem `json:"items"`
}

// RunBranchRef is one branch ref and the commit it points at.
type RunBranchRef struct {
	Ref string `json:"ref"`
	SHA string `json:"sha"`
}
