// @vitest-environment node
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { collectBridgeInventory } from "./multica-bridge-inventory.mjs";

const compatibleKinds = { invoke: ["invoke"], send: ["send", "sendSync"], sendSync: ["sendSync"] };

describe("collectBridgeInventory", () => {
	it("records the real bridge surface and its IPC kinds", () => {
		const inventory = collectBridgeInventory();
		const kinds = Object.values(inventory.served);

		expect(kinds).toHaveLength(41);
		expect(kinds.filter((kind) => kind === "invoke")).toHaveLength(28);
		expect(kinds.filter((kind) => kind === "send")).toHaveLength(10);
		expect(kinds.filter((kind) => kind === "sendSync")).toHaveLength(3);
		expect(inventory.served["app:get-info"]).toBe("sendSync");
		expect(inventory.served["runtime-config:get"]).toBe("sendSync");
		expect(inventory.served["freeze:get-last"]).toBe("sendSync");
		expect(inventory.allowlist).toEqual(Object.keys(inventory.served));
		expect(inventory.issues).toEqual([]);
		expect(inventory.served["shell:openExternal"]).toBe("invoke");
		expect(inventory.served["notification:show"]).toBe("send");
		expect(inventory.served["daemon:start-log-stream"]).toBe("send");
		expect(inventory.served["locale:set"]).toBe("send");
		expect(inventory.served["window:foreground"]).toBe("invoke");
	});

	// The baseline is the preload surface of the Multica commit AO bundles. This
	// keeps a pin bump from shipping a preload channel the jail would refuse
	// without anyone deciding whether AO serves it or leaves it unserved.
	it("serves or deliberately leaves unserved every outbound channel of the pinned Multica preload", () => {
		const baseline = JSON.parse(fs.readFileSync(new URL("./multica-bridge-baseline.json", import.meta.url), "utf8"));
		const goMod = fs.readFileSync(new URL("../../backend/go.mod", import.meta.url), "utf8");
		const pin = goMod.match(/^replace github\.com\/multica-ai\/multica\/server => \S+ v\S+-([0-9a-f]{12})$/m)?.[1];
		const inventory = collectBridgeInventory();
		const unserved = new Set(inventory.unserved);

		expect(pin).toBeTruthy();
		expect(baseline.multicaCommit?.startsWith(pin)).toBe(true);
		const uncovered = baseline.entries
			.filter((entry) => entry.kind !== "on")
			.filter((entry) => !(compatibleKinds[entry.kind] ?? []).includes(inventory.served[entry.channel]) && !unserved.has(entry.channel))
			.map((entry) => `${entry.kind} ${entry.channel}`);
		expect(uncovered).toEqual([]);
		expect(inventory.issues).toEqual([]);
	});

	it("reports a channel that is both served and listed as unserved", () => {
		const bridge = {
			multicaBridgeChannels: () => ["both"],
			MULTICA_UNSERVED_CHANNELS: ["both", "other"],
			createMulticaDesktopBridge: ({ ipc }) => {
				ipc.handle("both", () => undefined);
				return { dispose: () => undefined };
			},
		};

		expect(collectBridgeInventory({ bridge }).issues).toEqual([
			{ code: "unserved-overlap", message: "Channels both served and listed as unserved: both" },
		]);
	});

	it("classifies injected invoke, send, and sendSync registrations", () => {
		let disposeCalls = 0;
		const bridge = {
			multicaBridgeChannels: () => ["sync", "plain", "invoke"],
			createMulticaDesktopBridge: ({ ipc }) => {
				ipc.handle("invoke", () => undefined);
				ipc.on("plain", () => undefined);
				ipc.on("sync", (event) => {
					event.returnValue = "ready";
				});
				return { dispose: () => disposeCalls++ };
			},
		};

		expect(collectBridgeInventory({ bridge })).toEqual({
			served: { invoke: "invoke", plain: "send", sync: "sendSync" },
			allowlist: ["invoke", "plain", "sync"],
			unserved: [],
			issues: [],
		});
		expect(disposeCalls).toBe(1);
	});

	it("reports allowlist channels on either side of a mismatch", () => {
		const bridge = {
			multicaBridgeChannels: () => ["allowed", "extra"],
			createMulticaDesktopBridge: ({ ipc }) => {
				ipc.handle("allowed", () => undefined);
				ipc.on("registered", () => undefined);
				return { dispose: () => undefined };
			},
		};

		const inventory = collectBridgeInventory({ bridge });
		expect(inventory.issues).toEqual([
			{
				code: "allowlist-mismatch",
				message: "Channels only in allowlist: extra; channels only registered: registered",
			},
		]);
	});

	it("treats a throwing listener as send and continues probing", () => {
		let disposeCalls = 0;
		const bridge = {
			multicaBridgeChannels: () => ["throws", "sync"],
			createMulticaDesktopBridge: ({ ipc }) => {
				ipc.on("throws", () => {
					throw new Error("probe failed");
				});
				ipc.on("sync", (event) => {
					event.returnValue = true;
				});
				return { dispose: () => disposeCalls++ };
			},
		};

		const inventory = collectBridgeInventory({ bridge });
		expect(inventory.served).toEqual({ throws: "send", sync: "sendSync" });
		expect(inventory.issues).toEqual([]);
		expect(disposeCalls).toBe(1);
	});

	it("reports factory errors with an empty served surface", () => {
		const bridge = {
			multicaBridgeChannels: () => ["expected"],
			createMulticaDesktopBridge: () => {
				throw new Error("factory failed");
			},
		};

		expect(collectBridgeInventory({ bridge })).toEqual({
			served: {},
			allowlist: ["expected"],
			unserved: [],
			issues: [{ code: "bridge-error", message: "factory failed" }],
		});
	});
});
