//go:build !windows

package startupstatus

import (
	"os"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

func currentProcessStart() string {
	command := process.Command("ps", "-o", "lstart=", "-p", strconv.Itoa(os.Getpid()))
	command.Env = append(os.Environ(), "LC_ALL=C")
	start, _ := command.Output()
	return strings.TrimSpace(string(start))
}
