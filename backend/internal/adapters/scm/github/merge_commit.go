package github

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// MergeCommit reads sha's parents and tree, headSHA's tree, and whether branch contains sha, using only GET requests.
func (p *Provider) MergeCommit(ctx context.Context, repo ports.SCMRepo, branch, sha, headSHA string) (ports.SCMMergeCommit, error) {
	if p == nil || p.client == nil {
		return ports.SCMMergeCommit{}, errors.Errorf("github scm: merge commit provider is not configured")
	}
	if !mergeHeadSHAPattern.MatchString(sha) || !mergeHeadSHAPattern.MatchString(headSHA) || strings.TrimSpace(branch) == "" {
		return ports.SCMMergeCommit{}, errors.Errorf("github scm: invalid merge commit, head or branch")
	}
	commit, err := p.gitCommit(ctx, repo, sha)
	if err != nil {
		return ports.SCMMergeCommit{}, err
	}
	head, err := p.gitCommit(ctx, repo, headSHA)
	if err != nil {
		return ports.SCMMergeCommit{}, err
	}
	out := ports.SCMMergeCommit{Parents: make([]string, 0, len(commit.Parents)), Tree: commit.Tree.SHA, HeadTree: head.Tree.SHA}
	for _, parent := range commit.Parents {
		out.Parents = append(out.Parents, parent.SHA)
	}
	segments := strings.Split(branch, "/")
	elems := append([]string{"compare", sha + "..." + segments[0]}, segments[1:]...)
	resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, elems...), url.Values{"per_page": {"1"}}, nil)
	if err != nil {
		return ports.SCMMergeCommit{}, errors.Errorf("github scm: compare branch: %w", err)
	}
	var compare struct {
		BehindBy *int `json:"behind_by"`
	}
	if err := json.Unmarshal(resp.Body, &compare); err != nil {
		return ports.SCMMergeCommit{}, errors.Errorf("github scm: decode comparison: %w", err)
	}
	if compare.BehindBy == nil {
		return ports.SCMMergeCommit{}, errors.New("github scm: comparison has no behind_by")
	}
	out.OnBranch = *compare.BehindBy == 0
	return out, nil
}

type gitCommit struct {
	Tree struct {
		SHA string `json:"sha"`
	} `json:"tree"`
	Parents []struct {
		SHA string `json:"sha"`
	} `json:"parents"`
}

func (p *Provider) gitCommit(ctx context.Context, repo ports.SCMRepo, sha string) (gitCommit, error) {
	var commit gitCommit
	resp, err := p.client.doREST(ctx, http.MethodGet, repoPath(repo.Owner, repo.Name, "git", "commits", sha), nil, nil)
	if err != nil {
		return commit, errors.Errorf("github scm: read commit: %w", err)
	}
	if err := json.Unmarshal(resp.Body, &commit); err != nil {
		return commit, errors.Errorf("github scm: decode commit: %w", err)
	}
	if commit.Tree.SHA == "" {
		return commit, errors.New("github scm: commit has no tree")
	}
	return commit, nil
}
