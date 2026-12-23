package ports

import "context"

// SCMMergeCommit is what a provider reports about a merge commit, its branch and the merged head.
type SCMMergeCommit struct {
	// Parents are the commit's full parent SHAs in provider order.
	Parents []string
	// Tree is the commit's tree SHA.
	Tree string
	// HeadTree is the merged head commit's tree SHA.
	HeadTree string
	// OnBranch is true when the branch tip contains the commit.
	OnBranch bool
}

// SCMMergeCommitReader reads a merge commit's parents and tree, the merged head's tree,
// and branch containment without provider writes.
type SCMMergeCommitReader interface {
	MergeCommit(ctx context.Context, repo SCMRepo, branch, sha, headSHA string) (SCMMergeCommit, error)
}
