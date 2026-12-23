package ports

import "context"

// SCMMergeCommit is what a provider reports about a commit and a branch.
type SCMMergeCommit struct {
	// Parents are the commit's full parent SHAs in provider order.
	Parents []string
	// OnBranch is true when the branch tip contains the commit.
	OnBranch bool
}

// SCMMergeCommitReader reads a commit's parents and branch containment without provider writes.
type SCMMergeCommitReader interface {
	MergeCommit(ctx context.Context, repo SCMRepo, branch, sha string) (SCMMergeCommit, error)
}
