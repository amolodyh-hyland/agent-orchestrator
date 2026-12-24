package runrepo

import (
	"context"
	"os"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// Remotes names a registered repository's configured remotes from its own config only.
func (Reader) Remotes(ctx context.Context, repoPath string) ([]string, error) {
	repo, err := canonical(repoPath)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := process.CommandContext(ctx, "git", append(append(inspectionOptions(), "-C", repo), "remote")...)
	env := []string{}
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "GIT_") {
			env = append(env, entry)
		}
	}
	cmd.Env = append(env, "GIT_TERMINAL_PROMPT=0", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull)
	var output boundedBuffer
	cmd.Stdout = &output
	if err := cmd.Run(); err != nil {
		return nil, errors.Errorf("repository remotes unavailable: %w", err)
	}
	return strings.Fields(output.String()), nil
}
