package runrepo

import (
	"context"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Branches reads the local branch and its remote-tracking copies for each configured
// remote, from the repository's own refs only. It never fetches or writes.
func (r Reader) Branches(ctx context.Context, repoPath, branch string) ([]domain.RunBranchRef, error) {
	if branch == "" || strings.HasPrefix(branch, "-") || strings.ContainsAny(branch, "*?[\\") {
		return nil, errors.New("invalid branch name")
	}
	repo, err := canonical(repoPath)
	if err != nil {
		return nil, err
	}
	remotes, err := r.Remotes(ctx, repo)
	if err != nil {
		return nil, err
	}
	patterns := []string{"refs/heads/" + branch}
	for _, remote := range remotes {
		patterns = append(patterns, "refs/remotes/"+remote+"/"+branch)
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	args := append(append(inspectionOptions(), "-C", repo, "for-each-ref", "--format=%(refname)%00%(objectname)", "--"), patterns...)
	cmd := process.CommandContext(ctx, "git", args...)
	env := []string{}
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			env = append(env, entry)
		}
	}
	cmd.Env = append(env, "GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull, "GIT_NO_LAZY_FETCH=1")
	var output boundedBuffer
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		return nil, errors.Errorf("repository branches unavailable: %w", err)
	}
	wanted := map[string]bool{}
	for _, pattern := range patterns {
		wanted[pattern] = true
	}
	out := []domain.RunBranchRef{}
	for _, line := range strings.Split(output.String(), "\n") {
		ref, sha, ok := strings.Cut(line, "\x00")
		if ok && wanted[ref] && domain.FullCommit(sha) {
			out = append(out, domain.RunBranchRef{Ref: ref, SHA: sha})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Ref < out[j].Ref })
	return out, nil
}
