import { create } from "zustand";
import { aoBridge } from "../lib/bridge";

type MulticaRoleRunsState = {
	enabled: boolean;
	/** Whether the person accepted that role runs let AO write to Multica. */
	writesAcknowledged: boolean;
	loaded: boolean;
	saving: boolean;
	saveError: boolean;
	load: () => Promise<void>;
	/** Turning on needs `writesAcknowledged`, or `acknowledgeWrites` from the disclosure. */
	setEnabled: (enabled: boolean, acknowledgeWrites?: boolean) => Promise<void>;
};

const DEFAULT_ENABLED = false;

let settingRevision = 0;
let pendingLoad: Promise<void> | undefined;

export const useMulticaRoleRunsStore = create<MulticaRoleRunsState>((set, get) => ({
	enabled: DEFAULT_ENABLED,
	writesAcknowledged: false,
	loaded: false,
	saving: false,
	saveError: false,
	load: async () => {
		if (get().loaded) return;
		if (pendingLoad) return pendingLoad;
		const revisionAtStart = settingRevision;
		pendingLoad = (async () => {
			let enabled = DEFAULT_ENABLED;
			let writesAcknowledged = false;
			try {
				const settings = await aoBridge.uiSettings.get();
				enabled = settings.multicaRoleRunsEnabled === true;
				writesAcknowledged = settings.multicaRoleRunsWritesAcknowledged === true;
			} catch {
				enabled = DEFAULT_ENABLED;
			}
			if (revisionAtStart === settingRevision) set({ enabled, writesAcknowledged, loaded: true });
		})();
		try {
			await pendingLoad;
		} finally {
			pendingLoad = undefined;
		}
	},
	setEnabled: async (enabled, acknowledgeWrites = false) => {
		const revision = ++settingRevision;
		set({ saving: true, saveError: false });
		try {
			const saved = await aoBridge.uiSettings.set(
				acknowledgeWrites ? { multicaRoleRunsEnabled: enabled, multicaRoleRunsWritesAcknowledged: true } : { multicaRoleRunsEnabled: enabled },
			);
			if (revision === settingRevision) {
				set({
					enabled: saved.multicaRoleRunsEnabled,
					writesAcknowledged: saved.multicaRoleRunsWritesAcknowledged,
					loaded: true,
					saving: false,
				});
			}
		} catch {
			if (revision === settingRevision) set({ saving: false, saveError: true });
		}
	},
}));
