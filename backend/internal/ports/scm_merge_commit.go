package ports

import "context"

// SCMMergeCommitQuery names the merge commit to read and the commits it is checked against.
type SCMMergeCommitQuery struct {
	// Branch is the target branch that must contain SHA.
	Branch string
	// SHA is the merge commit.
	SHA string
	// HeadSHA is the merged head whose tree is read.
	HeadSHA string
	// BaseSHA must be an ancestor of SHA.
	BaseSHA string
}

// SCMMergeCommit is what a provider reports about a merge commit, its branch, the merged head and the base.
type SCMMergeCommit struct {
	// Parents are the commit's full parent SHAs in provider order.
	Parents []string
	// Tree is the commit's tree SHA.
	Tree string
	// HeadTree is the merged head commit's tree SHA.
	HeadTree string
	// OnBranch is true when the branch tip contains the commit.
	OnBranch bool
	// BaseContained is true when the commit contains BaseSHA.
	BaseContained bool
}

// SCMMergeCommitReader reads a merge commit's parents and tree, the merged head's tree,
// branch containment and base ancestry without provider writes.
type SCMMergeCommitReader interface {
	MergeCommit(ctx context.Context, repo SCMRepo, q SCMMergeCommitQuery) (SCMMergeCommit, error)
}
