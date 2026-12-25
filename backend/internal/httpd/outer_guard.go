package httpd

import (
	"io"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/outer"
)

func outerGuard(router chi.Router, svc *outer.Service) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if svc == nil || !strings.HasPrefix(r.URL.Path, "/api/v1/") {
				next.ServeHTTP(w, r)
				return
			}
			b, found, err := svc.Binding(r.Context())
			if err != nil {
				envelope.WriteAPIError(w, r, 409, "conflict", "OUTER_HELD", "Outer policy unavailable", nil)
				return
			}
			if !found {
				next.ServeHTTP(w, r)
				return
			}
			ctx := r.Context()
			if token := r.Header.Get("X-AO-Scope-Credential"); token != "" {
				caller, err := svc.AuthenticateCaller(ctx, token)
				if err != nil {
					envelope.WriteAPIError(w, r, 409, "conflict", "OUTER_HELD", "Scoped session authority is stale or missing", nil)
					return
				}
				ctx = domain.WithOuterCaller(ctx, caller)
				r = r.WithContext(ctx)
			}
			read := r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions
			if read {
				if caller, ok := domain.OuterCallerFrom(ctx); ok && caller.ReviewResult != nil {
					envelope.WriteAPIError(w, r, 409, "conflict", "OUTER_HELD", "Reviewer credential is limited to the exact result receipt", nil)
					return
				}
				if caller, ok := domain.OuterCallerFrom(ctx); ok && caller.Outer && !strings.HasPrefix(r.URL.Path, "/api/v1/outer") {
					_ = svc.Deny(ctx, "outer.read", "use_bounded_outer_projection", "")
					envelope.WriteAPIError(w, r, 409, "conflict", "OUTER_HELD", "Use bounded selected-project facts", nil)
					return
				}
				// Session reads must never ensure or resume a controller.
				if strings.HasPrefix(r.URL.Path, "/api/v1/sessions") {
					q := r.URL.Query()
					q.Set("readOnly", "true")
					r.URL.RawQuery = q.Encode()
				}
				next.ServeHTTP(w, r)
				return
			}
			match := chi.NewRouteContext()
			if !router.Match(match, r.Method, r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}
			pattern := match.RoutePattern()
			op, classified := outerMutationManifest[r.Method+" "+pattern]
			if caller, ok := domain.OuterCallerFrom(ctx); ok && caller.ReviewResult != nil && r.Method == http.MethodPost && pattern == "/api/v1/sessions/{sessionId}/reviews/submit" {
				op = "review.result"
			}
			if !classified {
				op = "unclassified"
			}
			project, session, targetErr := resolveOuterRouteTarget(w, r, match, pattern, svc)
			err = targetErr
			if a, ok := domain.OuterNativeActionFrom(ctx); ok && ctx.Value(outerNativeRelayKey{}) == true {
				if project == a.ProjectID && session == a.SessionID {
					op = a.Operation
					classified = true
				}
			}
			if err == nil && classified {
				err = svc.AuthorizeOperation(ctx, op, project, session)
			} else {
				err = svc.Deny(ctx, op, "unresolved_or_unclassified_target", string(project))
			}
			if err != nil {
				if session != "" && string(project) == b.AnchorProjectID {
					// Retain the bounded incoming claim as inert evidence, never as a
					// conversation message or executable queue entry. Authorship in
					// this JSON remains an untrusted claim.
					incoming := "Held incoming route: " + r.Method + " " + pattern
					if r.Body != nil {
						if raw, readErr := io.ReadAll(io.LimitReader(r.Body, 60<<10)); readErr == nil {
							incoming += "\n" + string(raw)
						}
					}
					_ = svc.RetainIncoming(ctx, session, incoming)
				}
				envelope.WriteAPIError(w, r, 409, "conflict", "OUTER_HELD", "Action held; use a supported native control or a live project-local credential", nil)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

var outerMutationManifest = map[string]string{
	"DELETE /api/v1/access/tokens/{tokenId}":                                         "native_only",
	"DELETE /api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}":                  "native_only",
	"DELETE /api/v1/attention/{clientId}":                                            "native_only",
	"DELETE /api/v1/bots/{botId}":                                                    "native_only",
	"POST /api/v1/computer-use/lent/call":                                            "native_only",
	"PUT /api/v1/computer-use/remote/devices/{deviceId}":                             "native_only",
	"PATCH /api/v1/computer-use/remote/target":                                       "native_only",
	"POST /api/v1/devices/wireless-pairings":                                         "native_only",
	"DELETE /api/v1/devices/wireless-pairings/{pairingId}":                           "native_only",
	"PATCH /api/v1/projects/{id}/identity":                                           "native_only",
	"POST /api/v1/projects/{id}/move":                                                "native_only",
	"POST /api/v1/projects/{id}/orchestrator/ensure-chat":                            "native_only",
	"POST /api/v1/projects/{id}/repos":                                               "native_only",
	"DELETE /api/v1/projects/{id}/repos/{name}":                                      "native_only",
	"PATCH /api/v1/projects/{id}/repos/{name}":                                       "native_only",
	"POST /api/v1/projects/{id}/routines/{routineId}/pause":                          "native_only",
	"POST /api/v1/sessions/{sessionId}/conversation/fresh-session":                   "native_only",
	"POST /api/v1/sessions/{sessionId}/follow-ups":                                   "native_only",
	"POST /api/v1/sessions/{sessionId}/follow-ups/{followUpId}/cancel":               "native_only",
	"POST /api/v1/sessions/{sessionId}/read":                                         "native_only",
	"POST /api/v1/sessions/{sessionId}/wake/done":                                    "native_only",
	"POST /api/v1/settings/cloud-skills/pack":                                        "native_only",
	"POST /api/v1/repo-setup/apply":                                                  "native_only",
	"POST /api/v1/repo-setup/apply/stream":                                           "native_only",
	"POST /api/v1/repo-setup/check":                                                  "native_only",
	"POST /api/v1/repo-setup/plan":                                                   "native_only",
	"POST /api/v1/sessions/transfer/receive":                                         "native_only",
	"PUT /api/v1/sessions/transfer/{transferId}/archive":                             "native_only",
	"POST /api/v1/sessions/transfer/{transferId}/cancel":                             "native_only",
	"POST /api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/share-record": "native_only",
	"PUT /api/v1/sessions/{sessionId}/conversation/composer-draft":                   "native_only",
	"POST /api/v1/sessions/{sessionId}/move":                                         "native_only",
	"DELETE /api/v1/sessions/{sessionId}/move":                                       "native_only",
	"DELETE /api/v1/sessions/{sessionId}/move-request":                               "native_only",
	"POST /api/v1/sessions/{sessionId}/move-request":                                 "native_only",
	"POST /api/v1/sessions/{sessionId}/transfer/cancel":                              "native_only",
	"POST /api/v1/sessions/{sessionId}/transfer/commit":                              "native_only",
	"POST /api/v1/sessions/{sessionId}/transfer/prepare":                             "native_only",
	"PATCH /api/v1/settings/archive-on-merge":                                        "native_only",
	"PATCH /api/v1/settings/claude-in-chrome":                                        "native_only",
	"PATCH /api/v1/settings/orchestrator-mode":                                       "native_only",
	"PUT /api/v1/share-links":                                                        "native_only",
	"POST /api/v1/share-links/access":                                                "native_only",
	"POST /api/v1/share-links/adopt":                                                 "native_only",
	"POST /api/v1/share-links/sync":                                                  "native_only",
	"DELETE /api/v1/share-links/{shareId}":                                           "native_only",
	"DELETE /api/v1/computer-use/remote/target":                                      "native_only",
	"DELETE /api/v1/connectors/{connectorId}":                                        "native_only",
	"DELETE /api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}":            "native_only",
	"DELETE /api/v1/sessions/{sessionId}/owner":                                      "native_only",
	"DELETE /api/v1/webhook":                                                         "native_only",
	"PATCH /api/v1/bots/{botId}":                                                     "native_only",
	"PATCH /api/v1/connectors/{connectorId}":                                         "native_only",
	"PATCH /api/v1/projects/{id}/instructions":                                       "native_only",
	"PATCH /api/v1/settings/bots-experience":                                         "native_only",
	"PATCH /api/v1/settings/canvas":                                                  "native_only",
	"POST /api/v1/access/check":                                                      "native_only",
	"POST /api/v1/access/tokens":                                                     "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers":                                        "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers/enabled":                                "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers/remove":                                 "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers/sign-in":                                "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers/sign-ins/{signInId}/finish":             "native_only",
	"POST /api/v1/agents/{agent}/mcp-servers/sign-out":                               "native_only",
	"POST /api/v1/automations/{automationId}/run":                                    "native_only",
	"POST /api/v1/bots":                                                              "native_only",
	"POST /api/v1/bots/folders/init":                                                 "native_only",
	"POST /api/v1/bots/folders/inspect":                                              "native_only",
	"POST /api/v1/bots/folders/remote":                                               "native_only",
	"POST /api/v1/bots/repos/apply":                                                  "native_only",
	"POST /api/v1/bots/repos/apply/stream":                                           "native_only",
	"POST /api/v1/bots/repos/check":                                                  "native_only",
	"POST /api/v1/bots/repos/plan":                                                   "native_only",
	"POST /api/v1/connectors":                                                        "native_only",
	"POST /api/v1/connectors/import":                                                 "native_only",
	"POST /api/v1/connectors/proposals":                                              "native_only",
	"POST /api/v1/connectors/proposals/{proposalId}/approve":                         "native_only",
	"POST /api/v1/connectors/proposals/{proposalId}/decline":                         "native_only",
	"POST /api/v1/connectors/{connectorId}/connect":                                  "native_only",
	"POST /api/v1/connectors/{connectorId}/connect/finish":                           "native_only",
	"POST /api/v1/connectors/{connectorId}/disconnect":                               "native_only",
	"POST /api/v1/connectors/{connectorId}/test":                                     "native_only",
	"POST /api/v1/desktop/cloud-suggestions/requests/{requestId}/outcome":            "native_only",
	"POST /api/v1/desktop/cloud-suggestions/sessions/{sessionId}/requests":           "native_only",
	"POST /api/v1/remote-computer-use/call":                                          "native_only",
	"POST /api/v1/sessions/{sessionId}/artifact-snapshots":                           "native_only",
	"POST /api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/part-hashes":  "native_only",
	"POST /api/v1/sessions/{sessionId}/artifact-snapshots/{snapshotId}/uploads":      "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/comments":                              "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/comments/resolve":                      "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/comments/sent":                         "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/export":                                "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/frames":                                "native_only",
	"POST /api/v1/sessions/{sessionId}/canvas/frames/delete":                         "native_only",
	"POST /api/v1/sessions/{sessionId}/conversation/mcp/enabled":                     "native_only",
	"POST /api/v1/sessions/{sessionId}/conversation/mcp/sign-in":                     "native_only",
	"POST /api/v1/sessions/{sessionId}/conversation/mcp/sign-in/finish":              "native_only",
	"POST /api/v1/sessions/{sessionId}/media":                                        "native_only",
	"POST /api/v1/sessions/{sessionId}/media/{mediaId}/artifact":                     "native_only",
	"POST /api/v1/usage/report/cloud":                                                "native_only",
	"POST /api/v1/webhook/test":                                                      "native_only",
	"PUT /api/v1/attention/{clientId}":                                               "native_only",
	"PUT /api/v1/bots/{botId}/objective":                                             "native_only",
	"PUT /api/v1/bots/{botId}/repos":                                                 "native_only",
	"PUT /api/v1/computer-use/remote/allow":                                          "native_only",
	"PUT /api/v1/computer-use/remote/target":                                         "native_only",
	"PUT /api/v1/desktop/cloud-suggestions/state":                                    "native_only",
	"PUT /api/v1/sessions/{sessionId}/memory/file":                                   "native_only",
	"PUT /api/v1/sessions/{sessionId}/owner":                                         "native_only",
	"PUT /api/v1/webhook":                                                            "native_only",
	"POST /api/v1/agents/accounts/api-keys":                                          "native_only",
	"PUT /api/v1/agents/accounts/{accountId}/api-key":                                "native_only",
	"DELETE /api/v1/agents/provider-keys/{name}":                                     "native_only",
	"DELETE /api/v1/mobile/devices/{id}":                                             "native_only",
	"PATCH /api/v1/settings/account-handoff":                                         "native_only",
	"POST /api/v1/agents/provider-keys/{name}/check":                                 "native_only",
	"POST /api/v1/agents/{agent}/auth/operations/{operationId}/actions":              "native_only",
	"POST /api/v1/agents/{agent}/auth/signed-in":                                     "native_only",
	"POST /api/v1/attachment-uploads":                                                "native_only",
	"POST /api/v1/prs/{id}/comments":                                                 "native_only",
	"PUT /api/v1/devices/availability":                                               "native_only",
	"POST /api/v1/devices/setup":                                                     "native_only",
	"POST /api/v1/remote-host/update":                                                "native_only",
	"POST /api/v1/remote-host/update/check":                                          "native_only",
	"POST /api/v1/sessions/{sessionId}/device/button":                                "native_only",
	"POST /api/v1/sessions/{sessionId}/device/close":                                 "native_only",
	"POST /api/v1/sessions/{sessionId}/device/install":                               "native_only",
	"POST /api/v1/sessions/{sessionId}/device/launch":                                "native_only",
	"POST /api/v1/sessions/{sessionId}/device/open":                                  "native_only",
	"POST /api/v1/sessions/{sessionId}/device/quality":                               "native_only",
	"PATCH /api/v1/settings/commit-attribution":                                      "native_only",
	"PATCH /api/v1/agents/accounts/{accountId}":                                      "native_only",
	"PUT /api/v1/agents/{agent}/endpoint":                                            "native_only",
	"DELETE /api/v1/agents/{agent}/endpoint":                                         "native_only",
	"POST /api/v1/approvals/{id}/decision":                                           "native_only",
	"PUT /api/v1/approvals/policy":                                                   "native_only",
	"DELETE /api/v1/approvals/sites":                                                 "native_only",
	"POST /api/v1/browser/remote-commands":                                           "native_only",
	"POST /api/v1/sessions/{sessionId}/move/export":                                  "native_only",
	"POST /api/v1/sessions/move/import":                                              "native_only",
	"POST /api/v1/sessions/{sessionId}/move/complete":                                "native_only",
	"POST /api/v1/sessions/{sessionId}/move/abandon":                                 "native_only",
	"POST /api/v1/sessions/{sessionId}/attachments/leases":                           "native_only",
	"PATCH /api/v1/settings/skill-sharing":                                           "native_only",
	"POST /api/v1/prs/{id}/dequeue":                                                  "native_only",
	"POST /api/v1/prs/{id}/details":                                                  "native_only",
	"POST /api/v1/prs/{id}/stack":                                                    "native_only",
	"POST /api/v1/prs/{id}/stack/merge":                                              "native_only",
	"POST /api/v1/prs/{id}/state":                                                    "native_only",
	"POST /api/v1/search/reindex":                                                    "native_only",
	"POST /api/v1/session-import":                                                    "native_only",
	"POST /api/v1/sessions/{sessionId}/artifact-registrations":                       "native_only",
	"POST /api/v1/sessions/{sessionId}/fork":                                         "native_only",
	"POST /api/v1/sessions/{sessionId}/panes":                                        "native_only",
	"POST /api/v1/sessions/{sessionId}/panes/input":                                  "native_only",
	"POST /api/v1/sessions/{sessionId}/stop-turn":                                    "native_only",
	"POST /api/v1/sessions/{sessionId}/background-tasks/{taskId}/stop":               "native_only",
	"POST /api/v1/shell-terminals/{handleId}/reopen":                                 "native_only",
	"PUT /api/v1/agents/provider-keys/{name}":                                        "native_only",
	"PUT /api/v1/usage/limit-history":                                                "native_only",
	"PUT /api/v1/usage/prices":                                                       "native_only",

	"DELETE /api/v1/agents/{agent}/auth/operations/{operationId}":                                      "native_only",
	"POST /api/v1/agents/{agent}/auth/operations":                                                      "native_only",
	"POST /api/v1/agents/{agent}/auth/operations/{operationId}/code":                                   "native_only",
	"DELETE /api/v1/sessions/{sessionId}":                                                              "native_only",
	"PATCH /api/v1/settings/session-retention":                                                         "native_only",
	"POST /api/v1/sessions/{sessionId}/mailbox":                                                        "mailbox.scoped",
	"POST /api/v1/sessions/{sessionId}/mailbox/{messageId}/receipt":                                    "mailbox.scoped",
	"DELETE /api/v1/projects/{id}/permissions":                                                         "project.permissions",
	"POST /api/v1/sessions/{sessionId}/conversation/file-references/resolve":                           "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/auto-resume":                       "session.scoped",
	"POST /api/v1/sessions/{sessionId}/provider-switch":                                                "switch",
	"POST /api/v1/sessions/{sessionId}/workspace/history/selection":                                    "session.scoped",
	"POST /api/v1/agents/{agent}/chat/prewarm":                                                         "native_only",
	"POST /api/v1/browser/chrome":                                                                      "native_only",
	"DELETE /api/v1/browser/chrome":                                                                    "native_only",
	"POST /api/v1/computer-use/call":                                                                   "native_only",
	"POST /api/v1/computer-use/daemon/start":                                                           "native_only",
	"POST /api/v1/computer-use/permissions/grant":                                                      "native_only",
	"POST /api/v1/projects/clone/check":                                                                "native_only",
	"PATCH /api/v1/settings/computer-use":                                                              "native_only",
	"POST /api/v1/outer/plans":                                                                         "outer.plan.propose",
	"POST /api/v1/awake/downloads":                                                                     "native_only",
	"DELETE /api/v1/awake/history":                                                                     "native_only",
	"POST /api/v1/awake/low-power/authorize":                                                           "native_only",
	"POST /api/v1/awake/low-power/revoke":                                                              "native_only",
	"POST /api/v1/awake/recover":                                                                       "native_only",
	"POST /api/v1/awake/resume":                                                                        "native_only",
	"PUT /api/v1/awake/rules":                                                                          "native_only",
	"POST /api/v1/awake/sessions":                                                                      "session.scoped",
	"POST /api/v1/awake/sessions/{awakeId}/end":                                                        "session.scoped",
	"POST /api/v1/awake/sessions/{awakeId}/extend":                                                     "session.scoped",
	"PUT /api/v1/awake/settings":                                                                       "native_only",
	"POST /api/v1/awake/stop":                                                                          "native_only",
	"PATCH /api/v1/mobile/devices/{installId}":                                                         "native_only",
	"DELETE /api/v1/mobile/devices/{installId}":                                                        "native_only",
	"POST /api/v1/agents/accounts/login":                                                               "native_only",
	"POST /api/v1/agents/accounts/login/{operationId}/cancel":                                          "native_only",
	"POST /api/v1/agents/accounts/login/{operationId}/verify":                                          "native_only",
	"PUT /api/v1/agents/accounts/sessions/{sessionId}":                                                 "session.scoped",
	"DELETE /api/v1/agents/accounts/{accountId}":                                                       "native_only",
	"POST /api/v1/agents/accounts/{accountId}/default":                                                 "native_only",
	"POST /api/v1/agents/accounts/{accountId}/login":                                                   "native_only",
	"POST /api/v1/agents/accounts/{accountId}/reset-credit":                                            "native_only",
	"POST /api/v1/agents/codex/account-switches":                                                       "native_only",
	"POST /api/v1/agents/codex/accounts/ensure":                                                        "native_only",
	"POST /api/v1/agents/codex/accounts/login-operations/{operationId}/cancel":                         "native_only",
	"POST /api/v1/agents/codex/accounts/login-operations/{operationId}/verify":                         "native_only",
	"POST /api/v1/agents/codex/accounts/login-terminal":                                                "native_only",
	"DELETE /api/v1/agents/codex/accounts/{accountId}":                                                 "native_only",
	"POST /api/v1/agents/codex/accounts/{accountId}/login-terminal":                                    "native_only",
	"POST /api/v1/agents/codex/accounts/{accountId}/logout":                                            "native_only",
	"POST /api/v1/agents/codex/accounts/{accountId}/reset-credit/consume":                              "native_only",
	"POST /api/v1/agents/readiness/ensure":                                                             "native_only",
	"POST /api/v1/agents/refresh":                                                                      "native_only",
	"POST /api/v1/agents/{agent}/auth":                                                                 "native_only",
	"POST /api/v1/agents/{agent}/install":                                                              "native_only",
	"POST /api/v1/agents/{agent}/install/cancel":                                                       "native_only",
	"POST /api/v1/agents/{agent}/logout":                                                               "native_only",
	"POST /api/v1/agents/{agent}/models/refresh":                                                       "native_only",
	"POST /api/v1/agents/{agent}/probe":                                                                "native_only",
	"POST /api/v1/agents/{agent}/verify":                                                               "native_only",
	"POST /api/v1/automations":                                                                         "native_only",
	"PATCH /api/v1/automations/{automationId}":                                                         "native_only",
	"DELETE /api/v1/automations/{automationId}":                                                        "native_only",
	"POST /api/v1/browser/commands":                                                                    "native_only",
	"PATCH /api/v1/cues/{cueId}":                                                                       "native_only",
	"DELETE /api/v1/cues/{cueId}":                                                                      "native_only",
	"POST /api/v1/cues/{cueId}/invoke":                                                                 "native_only",
	"POST /api/v1/dev/import-projects":                                                                 "native_only",
	"DELETE /api/v1/github/pat":                                                                        "native_only",
	"PUT /api/v1/github/pat":                                                                           "native_only",
	"POST /api/v1/import":                                                                              "native_only",
	"POST /api/v1/imports/prepare-git":                                                                 "native_only",
	"POST /api/v1/imports/validate":                                                                    "native_only",
	"POST /api/v1/library/operations":                                                                  "native_only",
	"POST /api/v1/multica/restart":                                                                     "native_only",
	"POST /api/v1/multica/start":                                                                       "native_only",
	"POST /api/v1/multica/stop":                                                                        "native_only",
	"DELETE /api/v1/notifications":                                                                     "native_only",
	"POST /api/v1/notifications/clear-through":                                                         "native_only",
	"POST /api/v1/notifications/read-all":                                                              "native_only",
	"DELETE /api/v1/notifications/{id}":                                                                "native_only",
	"PATCH /api/v1/notifications/{id}":                                                                 "native_only",
	"POST /api/v1/orchestrators":                                                                       "session.scoped",
	"POST /api/v1/orchestrators/delegate":                                                              "session.scoped",
	"POST /api/v1/projects":                                                                            "project.scoped",
	"POST /api/v1/projects/clone":                                                                      "project.scoped",
	"POST /api/v1/projects/clone/cleanup":                                                              "project.scoped",
	"POST /api/v1/projects/clone/prepare":                                                              "project.scoped",
	"POST /api/v1/projects/clone/prepare/stream":                                                       "native_only",
	"POST /api/v1/projects/containers":                                                                 "project.scoped",
	"POST /api/v1/projects/initialize":                                                                 "project.scoped",
	"DELETE /api/v1/projects/{id}":                                                                     "project.scoped",
	"PUT /api/v1/projects/{id}":                                                                        "project.scoped",
	"PUT /api/v1/projects/{id}/config":                                                                 "project.scoped",
	"POST /api/v1/projects/{projectId}/cues":                                                           "project.scoped",
	"PATCH /api/v1/projects/{id}/permissions":                                                          "project.scoped",
	"POST /api/v1/projects/{id}/tasks/prepare":                                                         "project.scoped",
	"POST /api/v1/prs/{id}/merge":                                                                      "pr.scoped",
	"POST /api/v1/prs/{id}/resolve-comments":                                                           "pr.scoped",
	"POST /api/v1/push/devices":                                                                        "native_only",
	"DELETE /api/v1/push/devices/{token}":                                                              "native_only",
	"DELETE /api/v1/push/pairings/{id}":                                                                "native_only",
	"POST /api/v1/reports":                                                                             "report.scoped",
	"POST /api/v1/reports/{reportId}/resolve":                                                          "report.scoped",
	"POST /api/v1/reviews/{reviewSessionID}/activity":                                                  "review.scoped",
	"POST /api/v1/reviews/{reviewId}/conversation/approvals/{requestId}/resolve":                       "conversation.held",
	"POST /api/v1/reviews/{reviewId}/conversation/inputs/{requestId}/resolve":                          "conversation.held",
	"POST /api/v1/reviews/{reviewId}/conversation/interrupt":                                           "conversation.held",
	"POST /api/v1/reviews/{reviewId}/conversation/messages":                                            "conversation.held",
	"PATCH /api/v1/reviews/{reviewId}/conversation/settings":                                           "conversation.held",
	"POST /api/v1/runs":                                                                                "run.scoped",
	"POST /api/v1/runs/{runId}/advance":                                                                "run.scoped",
	"POST /api/v1/runs/{runId}/attention":                                                              "run.scoped",
	"POST /api/v1/runs/{runId}/evidence":                                                               "run.scoped",
	"POST /api/v1/runs/{runId}/monitor":                                                                "run.scoped",
	"POST /api/v1/sessions":                                                                            "session.scoped",
	"POST /api/v1/sessions/cleanup":                                                                    "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}":                                                               "session.scoped",
	"POST /api/v1/sessions/{sessionId}/activity":                                                       "session.scoped",
	"POST /api/v1/sessions/{sessionId}/activity/codewhale":                                             "session.scoped",
	"POST /api/v1/sessions/{sessionId}/agent-browser/*":                                                "session.scoped",
	"POST /api/v1/sessions/{sessionId}/agent-switches/{switchId}/handoff":                              "session.scoped",
	"POST /api/v1/sessions/{sessionId}/agent-switches/{switchId}/recover":                              "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/artifact-files":                                               "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/artifact-files":                                                  "session.scoped",
	"POST /api/v1/sessions/{sessionId}/artifact-versions/restore":                                      "session.scoped",
	"POST /api/v1/sessions/{sessionId}/artifact-versions/sync":                                         "session.scoped",
	"POST /api/v1/sessions/{sessionId}/attachments":                                                    "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}/auto-inject-ci":                                                "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}/auto-inject-review":                                            "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/auto-review":                                                     "session.scoped",
	"POST /api/v1/sessions/{sessionId}/chat-view":                                                      "session.scoped",
	"POST /api/v1/sessions/{sessionId}/conversation/approvals/{requestId}/resolve":                     "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/branches/{branchId}/activate":                      "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/compact":                                           "conversation.held",
	"PATCH /api/v1/sessions/{sessionId}/conversation/config-options/{configId}":                        "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/inputs/{requestId}/resolve":                        "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/interrupt":                                         "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/mcp/reload":                                        "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/messages":                                          "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/prompt-suggestion":                                 "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/queue/reorder":                                     "conversation.held",
	"PATCH /api/v1/sessions/{sessionId}/conversation/settings":                                         "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats":                                        "conversation.held",
	"DELETE /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}":                             "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/approvals/{requestId}/resolve": "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/compact":                       "conversation.held",
	"PUT /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/draft":                          "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/inputs/{requestId}/resolve":    "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/interrupt":                     "conversation.held",
	"PATCH /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/label":                        "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/messages":                      "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/recover":                       "conversation.held",
	"PATCH /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/settings":                     "conversation.held",
	"PATCH /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}":               "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/cancel":         "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/side-chats/{sideId}/turns/{turnId}/retry":          "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/skills/refresh":                                    "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/steer":                                             "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/steer-or-send":                                     "conversation.held",
	"PUT /api/v1/sessions/{sessionId}/conversation/title":                                              "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/cancel":                             "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/edit":                               "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/queue/edit":                         "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/retry":                              "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/rollback":                           "conversation.held",
	"POST /api/v1/sessions/{sessionId}/conversation/turns/{turnId}/steer":                              "conversation.held",
	"POST /api/v1/sessions/{sessionId}/exit-agent":                                                     "session.scoped",
	"POST /api/v1/sessions/{sessionId}/interface-transition":                                           "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/interface-transition":                                         "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement":      "session.scoped",
	"POST /api/v1/sessions/{sessionId}/kill":                                                           "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}/merge-policy":                                                  "session.scoped",
	"POST /api/v1/sessions/{sessionId}/multica-role-plans/proposal":                                    "session.scoped",
	"POST /api/v1/sessions/{sessionId}/pin":                                                            "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/pin":                                                          "session.scoped",
	"POST /api/v1/sessions/{sessionId}/pr/claim":                                                       "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/preview":                                                      "session.scoped",
	"POST /api/v1/sessions/{sessionId}/preview":                                                        "session.scoped",
	"POST /api/v1/sessions/{sessionId}/preview/app/*":                                                  "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/preview/app/*":                                                   "session.scoped",
	"PATCH /api/v1/sessions/{sessionId}/preview/app/*":                                                 "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/preview/app/*":                                                "session.scoped",
	"DELETE /api/v1/sessions/{sessionId}/preview/server":                                               "session.scoped",
	"POST /api/v1/sessions/{sessionId}/preview/server":                                                 "session.scoped",
	"POST /api/v1/sessions/{sessionId}/renders":                                                        "session.scoped",
	"POST /api/v1/sessions/{sessionId}/renders/check":                                                  "session.scoped",
	"POST /api/v1/sessions/{sessionId}/renders/{renderId}/artifact":                                    "session.scoped",
	"POST /api/v1/sessions/{sessionId}/restore":                                                        "session.scoped",
	"POST /api/v1/sessions/{sessionId}/resume-agent":                                                   "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/reviewer":                                                        "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/cancel":                                                 "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/comments/resolve":                                       "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/kill":                                                   "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/rerequest":                                              "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/restore":                                                "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/submit":                                                 "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/switch":                                                 "session.scoped",
	"POST /api/v1/sessions/{sessionId}/reviews/trigger":                                                "session.scoped",
	"POST /api/v1/sessions/{sessionId}/rollback":                                                       "session.scoped",
	"POST /api/v1/sessions/{sessionId}/send":                                                           "session.scoped",
	"POST /api/v1/sessions/{sessionId}/switch-agent":                                                   "session.scoped",
	"POST /api/v1/sessions/{sessionId}/workspace/diffs":                                                "session.scoped",
	"PUT /api/v1/sessions/{sessionId}/workspace/file":                                                  "session.scoped",
	"PATCH /api/v1/settings/chat-hibernation":                                                          "native_only",
	"PATCH /api/v1/settings/harness-defaults/{agent}":                                                  "native_only",
	"PATCH /api/v1/settings/session-interface":                                                         "native_only",
	"PATCH /api/v1/settings/version-refresh":                                                           "native_only",
	"PATCH /api/v1/settings/agent-asset-sources":                                                       "native_only",
	"POST /api/v1/shell-terminals":                                                                     "native_only",
	"PATCH /api/v1/shell-terminals/{handleId}":                                                         "native_only",
	"DELETE /api/v1/shell-terminals/{handleId}":                                                        "native_only",
	"POST /api/v1/side-chats/launch/claim":                                                             "native_only",
	"POST /api/v1/side-chats/launch/retire":                                                            "native_only",
	"POST /api/v1/side-chats/launch/state":                                                             "native_only",
	"POST /api/v1/system/github-auth/terminal":                                                         "native_only",
	"POST /api/v1/system/install/{target}":                                                             "native_only",
	"DELETE /api/v1/task-preparations/{token}":                                                         "native_only",
	"POST /api/v1/cloud-spawns":                                                                        "native_only",
	"POST /api/v1/dictation":                                                                           "native_only",
	"PATCH /api/v1/settings/notifications-revamp":                                                      "native_only",
	"PATCH /api/v1/settings/orchestrator-notifications":                                                "native_only",
	"PUT /api/v1/settings/standalone-default":                                                          "native_only",
	"PUT /api/v1/task-preparations/{token}/agent":                                                      "native_only",
	"DELETE /api/v1/task-preparations/{token}/agent":                                                   "native_only",
}
