import type { AppShortcutId, ShortcutCategory } from "../../shared/shortcuts";
import type { MulticaSyncReason, MulticaSyncState } from "../../shared/multica-status-sync";
import type { MulticaStatusCategory } from "../../shared/multica-status-writer";
import type { MessageKey } from "./messages";

/** Exhaustive mappings keep dynamic domain identifiers inside the typed catalog. */
export const shortcutLabelKeys: Record<AppShortcutId, MessageKey> = {
	"find-in-chat": "shortcut.find-in-chat-or-board",
	"add-selection-to-chat": "shortcut.add-selection-to-chat",
	"new-session": "shortcut.new-session",
	"new-shell-terminal": "shortcut.new-shell-terminal",
	"split-shell-terminal": "shortcut.split-shell-terminal",
	"split-shell-terminal-down": "shortcut.split-shell-terminal-down",
	"close-shell-terminal": "shortcut.close-shell-terminal",
	"reopen-closed-tab": "shortcut.reopen-closed-tab",
	"keyboard-shortcuts": "shortcut.keyboard-shortcuts",
	"command-palette": "shortcut.command-palette",
	"quick-open-file": "shortcut.quick-open-file",
	"open-settings": "shortcut.open-settings",
	"toggle-sidebar": "shortcut.toggle-sidebar",
	"toggle-inspector": "shortcut.toggle-inspector",
	"toggle-terminal": "shortcut.toggle-terminal",
	"toggle-diff": "shortcut.toggle-diff",
	"jump-to-session": "shortcut.jump-to-session",
	"previous-session": "shortcut.previous-session",
	"next-session": "shortcut.next-session",
	"previous-attention-session": "shortcut.previous-attention-session",
	"next-attention-session": "shortcut.next-attention-session",
	"history-back": "shortcut.history-back",
	"history-forward": "shortcut.history-forward",
	"previous-tab": "shortcut.previous-tab",
	"next-tab": "shortcut.next-tab",
	"archive-session": "shortcut.archive-session",
	"open-in-editor": "shortcut.open-in-editor",
	"copy-session-path": "shortcut.copy-session-path",
	"model-picker": "shortcut.model-picker",
	dictate: "shortcut.dictate",
	"open-orchestrator": "shortcut.open-orchestrator",
	"format-inline-code": "shortcut.format-inline-code",
	"format-code-block": "shortcut.format-code-block",
	"toggle-browser-devtools": "titlebar.devtools",
	"toggle-multica": "shortcut.toggle-multica",
};

export function shortcutLabelKey(id: AppShortcutId, orchestratorV2: boolean): MessageKey {
	return orchestratorV2 && id === "jump-to-session" ? "shortcut.jump-to-orchestrator" : shortcutLabelKeys[id];
}

export const shortcutCategoryLabelKeys: Record<ShortcutCategory, MessageKey> = {
	General: "shortcut.category.general",
	Navigation: "shortcut.category.navigation",
	Session: "shortcut.category.session",
	Panels: "shortcut.category.panels",
};

export const multicaSyncStateKeys: Record<MulticaSyncState, MessageKey> = {
	off: "multica.sync.state.off",
	synced: "multica.sync.state.synced",
	pending: "multica.sync.state.pending",
	paused: "multica.sync.state.paused",
	refused: "multica.sync.state.refused",
	error: "multica.sync.state.error",
};

export const multicaSyncReasonKeys: Record<MulticaSyncReason, MessageKey> = {
	master_off: "multica.sync.reason.master_off",
	kill_switch: "multica.sync.reason.kill_switch",
	changed_in_multica: "multica.sync.reason.changed_in_multica",
	closed_in_multica: "multica.sync.reason.closed_in_multica",
	blocked_in_multica: "multica.sync.reason.blocked_in_multica",
	driven_by_multica: "multica.sync.reason.driven_by_multica",
	triage: "multica.sync.reason.triage",
	identity_changed: "multica.sync.reason.identity_changed",
	would_start_run: "multica.sync.reason.would_start_run",
	secondary_link: "multica.sync.reason.secondary_link",
	observer: "multica.sync.reason.observer",
	sub_issue_parent: "multica.sync.reason.sub_issue_parent",
	signed_out: "multica.sync.reason.signed_out",
	unavailable: "multica.sync.reason.unavailable",
	unreachable: "multica.sync.reason.unreachable",
	no_access: "multica.sync.reason.no_access",
	orphaned: "multica.sync.reason.orphaned",
	rate_limited: "multica.sync.reason.rate_limited",
	ao_offline: "multica.sync.reason.ao_offline",
};

/** The seven built-in Multica statuses; a custom status has no entry and is shown by its own name. */
export const multicaSyncStatusKeys: Record<MulticaStatusCategory, MessageKey> = {
	backlog: "multica.sync.status.backlog",
	todo: "multica.sync.status.todo",
	in_progress: "multica.sync.status.in_progress",
	in_review: "multica.sync.status.in_review",
	done: "multica.sync.status.done",
	blocked: "multica.sync.status.blocked",
	cancelled: "multica.sync.status.cancelled",
};
