package mcpserver

import (
	"os"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
)

// The package's tests run as a session started with the design canvas on;
// TestMCPHasNoCanvasToolsWithoutIt covers it off. They run without a browser
// capability unless a test sets one, even when go test runs inside an AO
// session that exports its own.
func TestMain(m *testing.M) {
	_ = os.Setenv(config.EnvCanvas, "1")
	_ = os.Unsetenv("AO_SHELL_TERMINAL")
	_ = os.Unsetenv("AO_BROWSER_CAPABILITY")
	os.Exit(m.Run())
}
