package factoryrun

import (
	"context"
	"reflect"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ShipReader reads merged pull request facts from the provider without writing to it.
type ShipReader interface {
	FetchPullRequests(context.Context, []ports.SCMPRRef) ([]ports.SCMObservation, error)
	ports.SCMMergeCommitReader
}

// SetShipReader supplies the provider read path used to verify ship receipts.
func (s *Service) SetShipReader(r ShipReader) { s.ship = r }

func validShip(in domain.RunShipReceipt) bool {
	return strings.TrimSpace(in.PRURL) != "" && len(in.PRURL) <= 2048 && strings.TrimSpace(in.ReviewReceiptID) != "" && len(in.ReviewReceiptID) <= 128 &&
		domain.FullCommit(in.ApprovedHeadSHA) && domain.FullCommit(in.MergeSHA) && (in.MergeMethod == "squash" || in.MergeMethod == "merge")
}

func (s *Service) verifyShip(ctx context.Context, run domain.FactoryRun, current []domain.RunEvidence, claim domain.RunShipReceipt) (domain.RunShipReceipt, []string, error) {
	claim.Verified = false
	claim.Observed = nil
	prefix := claim.RepoName + ":"
	blockers := []string{}
	referenced, err := s.evidence(ctx, run, claim.ReviewReceiptID, "review")
	if err != nil {
		return claim, nil, err
	}
	if referenced == nil || referenced.Review == nil || referenced.Review.RepoName != claim.RepoName || referenced.Review.Verdict != "approved" || referenced.Review.SHA != claim.ApprovedHeadSHA {
		blockers = append(blockers, prefix+"ship_approval_missing")
	}
	latest := slices.IndexFunc(current, func(e domain.RunEvidence) bool { return e.Review != nil && e.Review.RepoName == claim.RepoName })
	if latest < 0 || current[latest].Review.Verdict != "approved" || current[latest].Review.SHA != claim.ApprovedHeadSHA {
		blockers = append(blockers, prefix+"ship_approval_stale")
	}
	// An unconfirmed review is an agent claim; shipping on it would launder that claim
	// into a verified receipt. Confirmation appends a copy, so either event id may be referenced.
	if latest < 0 || !current[latest].Confirmed || referenced == nil || referenced.Review == nil || !reflect.DeepEqual(*current[latest].Review, *referenced.Review) {
		blockers = append(blockers, prefix+"ship_approval_unconfirmed")
	}
	binding := domain.RunRepoBinding{}
	if i := slices.IndexFunc(run.Repositories, func(b domain.RunRepoBinding) bool { return b.RepoName == claim.RepoName }); i >= 0 {
		binding = run.Repositories[i]
	}
	observed, ok, err := s.readShip(ctx, claim, binding.BaseSHA)
	if err != nil {
		return claim, nil, err
	}
	if !ok {
		return claim, append(blockers, prefix+"ship_pr_unavailable"), nil
	}
	// A base left unresolved at run creation (its remotes could not be read) is
	// resolved again here, so recording the ship later retries it.
	if binding.BaseBranch == "" && binding.BaseRef != "" {
		binding.BaseBranch, _ = s.baseBranch(ctx, binding.RepoPath, binding.BaseRef)
	}
	observed.BaseBranch = binding.BaseBranch
	if !observed.Merged {
		blockers = append(blockers, prefix+"ship_not_merged")
	}
	if observed.HeadSHA != claim.ApprovedHeadSHA {
		blockers = append(blockers, prefix+"ship_head_moved")
	}
	if observed.MergeCommitSHA != claim.MergeSHA {
		blockers = append(blockers, prefix+"ship_merge_sha_mismatch")
	}
	if !observed.OnTarget {
		blockers = append(blockers, prefix+"ship_merge_not_on_target")
	}
	if binding.Branch == "" || observed.SourceBranch != binding.Branch {
		blockers = append(blockers, prefix+"ship_branch_mismatch")
	}
	// The base is read from the run binding, not live ownership: archiving a merged
	// worker removes its worktree rows before the ship is usually recorded.
	if binding.BaseBranch == "" {
		blockers = append(blockers, prefix+"ship_base_unrecorded")
	} else if observed.TargetBranch != binding.BaseBranch {
		blockers = append(blockers, prefix+"ship_target_mismatch")
	}
	if !observed.BaseContained {
		blockers = append(blockers, prefix+"ship_base_not_ancestor")
	}
	parents := observed.MergeParents
	squash := len(parents) == 1 && claim.MergeSHA != claim.ApprovedHeadSHA
	merge := len(parents) == 2
	if (claim.MergeMethod == "squash" && !squash) || (claim.MergeMethod == "merge" && !merge) {
		blockers = append(blockers, prefix+"ship_merge_method_mismatch")
	}
	// GitHub's merged state, recorded head and target containment are the proof.
	// Tree equality and the second parent are recorded signals only: a squash of a
	// branch that was behind its target legitimately has a different tree.
	observed.TreeEqual = observed.MergeTree != "" && observed.MergeTree == observed.HeadTree
	observed.ApprovedHeadParent = merge && parents[1] == claim.ApprovedHeadSHA
	claim.Observed = &observed
	claim.Verified = len(blockers) == 0
	return claim, blockers, nil
}

type remoteLister interface {
	Remotes(context.Context, string) ([]string, error)
}

// baseBranch names the branch a base ref points at, resolving remote prefixes against
// the repository's configured remotes. It is "" when the base is only HEAD or a commit,
// and "" with ok=false when a remote-qualified ref cannot be resolved because the
// remotes could not be read; recording an unresolved remote ref would hold every ship.
func (s *Service) baseBranch(ctx context.Context, repoPath, ref string) (string, bool) {
	if ref == "" || ref == "HEAD" || domain.FullCommit(ref) {
		return "", true
	}
	if branch, ok := strings.CutPrefix(ref, "refs/heads/"); ok {
		return branch, true
	}
	if strings.HasPrefix(ref, "refs/") && !strings.HasPrefix(ref, "refs/remotes/") {
		return "", true
	}
	var remotes []string
	if lister, ok := s.repos.(remoteLister); ok {
		var err error
		if remotes, err = lister.Remotes(ctx, repoPath); err != nil {
			return "", false
		}
	}
	// Remote names may contain "/", so the longest configured remote wins.
	slices.SortFunc(remotes, func(a, b string) int { return len(b) - len(a) })
	if rest, ok := strings.CutPrefix(ref, "refs/remotes/"); ok {
		for _, remote := range remotes {
			if branch, ok := strings.CutPrefix(rest, remote+"/"); ok && branch != "" {
				return branch, true
			}
		}
		if _, branch, ok := strings.Cut(rest, "/"); ok {
			return branch, true
		}
		return "", true
	}
	for _, remote := range remotes {
		if branch, ok := strings.CutPrefix(ref, remote+"/"); ok && branch != "" {
			return branch, true
		}
	}
	return ref, true
}

func (s *Service) evidence(ctx context.Context, run domain.FactoryRun, id, kind string) (*domain.RunEvidence, error) {
	for after := int64(-1); after < run.Version; {
		page, err := s.store.PageRunEvidence(ctx, run.ID, after, 100)
		if err != nil {
			return nil, err
		}
		if len(page) == 0 {
			return nil, nil
		}
		for i := range page {
			if page[i].ID == id && page[i].Kind == kind {
				return &page[i], nil
			}
		}
		after = page[len(page)-1].Version
	}
	return nil, nil
}

func (s *Service) readShip(ctx context.Context, claim domain.RunShipReceipt, baseSHA string) (domain.RunShipObservation, bool, error) {
	if s.ship == nil || !domain.FullCommit(baseSHA) {
		return domain.RunShipObservation{}, false, nil
	}
	pr, ok, err := s.store.GetPR(ctx, claim.PRURL)
	if err != nil {
		return domain.RunShipObservation{}, false, err
	}
	owner, name, split := strings.Cut(pr.Repo, "/")
	if !ok || !split || pr.Number <= 0 {
		return domain.RunShipObservation{}, false, nil
	}
	repo := ports.SCMRepo{Provider: pr.Provider, Host: pr.Host, Owner: owner, Name: name, Repo: pr.Repo}
	observations, err := s.ship.FetchPullRequests(ctx, []ports.SCMPRRef{{Repo: repo, Number: pr.Number, URL: pr.URL}})
	if err != nil || len(observations) != 1 || !observations[0].Fetched {
		return domain.RunShipObservation{}, false, nil
	}
	live := observations[0].PR
	observed := domain.RunShipObservation{Merged: live.Merged, HeadSHA: live.HeadSHA, MergeCommitSHA: live.MergeCommitSHA, SourceBranch: live.SourceBranch, TargetBranch: live.TargetBranch, MergeParents: []string{}}
	if !live.Merged || !domain.FullCommit(live.MergeCommitSHA) || live.TargetBranch == "" {
		return observed, true, nil
	}
	commit, err := s.ship.MergeCommit(ctx, repo, ports.SCMMergeCommitQuery{Branch: live.TargetBranch, SHA: live.MergeCommitSHA, HeadSHA: claim.ApprovedHeadSHA, BaseSHA: baseSHA})
	if err != nil {
		return domain.RunShipObservation{}, false, nil
	}
	observed.MergeParents = append(observed.MergeParents, commit.Parents...)
	observed.MergeTree = commit.Tree
	observed.HeadTree = commit.HeadTree
	observed.OnTarget = commit.OnBranch
	observed.BaseContained = commit.BaseContained
	return observed, true, nil
}
