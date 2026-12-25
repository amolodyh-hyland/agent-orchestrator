import { create } from "zustand";

// The plan the role plan dialog should open in change mode. The role run panel's Change plan button
// sets it; the session's single mounted dialog takes it when the project and session match.
export type RolePlanChangeTarget = { projectId: string; sessionId: string; planId: string };
type RolePlanChangeState = {
	target: RolePlanChangeTarget | null;
	openChange: (target: RolePlanChangeTarget) => void;
	clear: () => void;
};

export const useRolePlanChangeStore = create<RolePlanChangeState>((set) => ({
	target: null,
	openChange: (target) => set({ target }),
	clear: () => set({ target: null }),
}));
