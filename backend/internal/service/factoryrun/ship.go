package factoryrun

import (
	"context"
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
	referenced, err := s.reviewEvidence(ctx, run, claim.ReviewReceiptID)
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
	observed, ok, err := s.readShip(ctx, claim)
	if err != nil {
		return claim, nil, err
	}
	if !ok {
		return claim, append(blockers, prefix+"ship_pr_unavailable"), nil
	}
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
	binding := slices.IndexFunc(run.Repositories, func(b domain.RunRepoBinding) bool { return b.RepoName == claim.RepoName })
	if binding < 0 || observed.SourceBranch != run.Repositories[binding].Branch {
		blockers = append(blockers, prefix+"ship_branch_mismatch")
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

func (s *Service) reviewEvidence(ctx context.Context, run domain.FactoryRun, id string) (*domain.RunEvidence, error) {
	for after := int64(-1); after < run.Version; {
		page, err := s.store.PageRunEvidence(ctx, run.ID, after, 100)
		if err != nil {
			return nil, err
		}
		if len(page) == 0 {
			return nil, nil
		}
		for i := range page {
			if page[i].ID == id && page[i].Kind == "review" {
				return &page[i], nil
			}
		}
		after = page[len(page)-1].Version
	}
	return nil, nil
}

func (s *Service) readShip(ctx context.Context, claim domain.RunShipReceipt) (domain.RunShipObservation, bool, error) {
	if s.ship == nil {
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
	commit, err := s.ship.MergeCommit(ctx, repo, live.TargetBranch, live.MergeCommitSHA, claim.ApprovedHeadSHA)
	if err != nil {
		return domain.RunShipObservation{}, false, nil
	}
	observed.MergeParents = append(observed.MergeParents, commit.Parents...)
	observed.MergeTree = commit.Tree
	observed.HeadTree = commit.HeadTree
	observed.OnTarget = commit.OnBranch
	return observed, true, nil
}
