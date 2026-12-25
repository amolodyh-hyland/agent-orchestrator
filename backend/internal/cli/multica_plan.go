package cli

import (
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"strings"

	"github.com/spf13/cobra"
)

// newMulticaPlanCommand lets an agent propose a role plan and read plan status.
// Proposing never confirms: the user confirms a plan in the app.
func newMulticaPlanCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{Use: "plan", Short: "Propose Multica role plans and read their status"}
	var file, session string
	propose := &cobra.Command{
		Use:   "propose",
		Short: "Propose a role plan for the user to review and confirm in the app",
		Long: "Propose a role plan for this session's project from a JSON file with title, description, steps " +
			"(id, stage, role, title, brief) and optional limits. The plan stays pending: nothing runs until the " +
			"user reviews it in the session's Multica role plan dialog and confirms it. A new proposal replaces the pending one.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if file == "" {
				return usageError{err: errors.New("--file is required")}
			}
			sessionID, err := multicaPlanSession(session)
			if err != nil {
				return err
			}
			f, err := os.Open(file)
			if err != nil {
				return err
			}
			defer func() { _ = f.Close() }()
			data, err := io.ReadAll(io.LimitReader(f, (256<<10)+1))
			if err != nil {
				return err
			}
			if len(data) > 256<<10 {
				return usageError{err: errors.New("plan exceeds 256 KiB")}
			}
			var request map[string]json.RawMessage
			if err := json.Unmarshal(data, &request); err != nil || request == nil {
				return usageError{err: errors.New("the plan must be a JSON object")}
			}
			var result json.RawMessage
			if err := ctx.postJSON(cmd.Context(), "sessions/"+url.PathEscape(sessionID)+"/multica-role-plans/proposal", request, &result); err != nil {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), result)
		},
	}
	propose.Flags().StringVar(&file, "file", "", "Path to the plan JSON")
	propose.Flags().StringVar(&session, "session", "", "Session id (default: this session)")
	var statusSession string
	status := &cobra.Command{
		Use:   "status",
		Short: "Show a session's pending role plan proposal and its confirmed plans",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID, err := multicaPlanSession(statusSession)
			if err != nil {
				return err
			}
			var result json.RawMessage
			if err := ctx.getJSON(cmd.Context(), "sessions/"+url.PathEscape(sessionID)+"/multica-role-plans", &result); err != nil {
				return err
			}
			return writeJSON(cmd.OutOrStdout(), result)
		},
	}
	status.Flags().StringVar(&statusSession, "session", "", "Session id (default: this session)")
	cmd.AddCommand(markJSON(propose), markJSON(status))
	return cmd
}

func multicaPlanSession(flag string) (string, error) {
	if id := strings.TrimSpace(flag); id != "" {
		return id, nil
	}
	if id := strings.TrimSpace(os.Getenv("AO_SESSION_ID")); id != "" {
		return id, nil
	}
	return "", usageError{err: errors.New("--session is required outside an Orchestrator session")}
}
