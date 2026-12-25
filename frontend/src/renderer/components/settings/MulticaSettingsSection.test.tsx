import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MulticaSetSettingsRequest, MulticaSetSettingsResult, MulticaSettings } from "../../../shared/multica";
import { EMPTY_MULTICA_SYNC_SNAPSHOT, type MulticaSyncSnapshot } from "../../../shared/multica-status-sync";
import { coerceUiSettings, DEFAULT_UI_SETTINGS, type UiSettings } from "../../../shared/ui-locale";
import { useMulticaRoleRunsStore } from "../../stores/multica-role-runs-store";
import { resetMulticaSyncStoreSubscription, useMulticaSyncStore } from "../../stores/multica-sync-store";
import { installDelegationUserAction } from "../../../shared/multica-delegation-user-action";
import { MulticaSettingsSection } from "./MulticaSettingsSection";

type Bridge = NonNullable<typeof window.ao>;

const LOCAL: MulticaSettings = { mode: "local", customUrl: "http://localhost:3000", apiUrl: "" };

describe("MulticaSettingsSection", () => {
	let original: Bridge["multica"];

	const acceptAll = () =>
		vi.fn(
			async (request: MulticaSetSettingsRequest): Promise<MulticaSetSettingsResult> => ({
				ok: true,
				settings: { mode: request.mode, customUrl: request.customUrl, apiUrl: request.apiUrl ?? "" },
			}),
		);

	beforeEach(() => {
		original = { ...window.ao!.multica };
		window.ao!.multica.getSettings = vi.fn(async () => LOCAL);
		window.ao!.multica.setSettings = acceptAll();
	});

	afterEach(() => {
		Object.assign(window.ao!.multica, original);
	});

	async function open() {
		render(<MulticaSettingsSection />);
		await screen.findByText("http://localhost:3000");
	}

	async function chooseMode(label: string) {
		await userEvent.click(screen.getByRole("button", { name: "Server" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: label }));
	}

	async function editUrl(value: string) {
		await userEvent.click(screen.getByRole("button", { name: "Edit Multica URL" }));
		const input = screen.getByRole("textbox", { name: "Multica URL" });
		await userEvent.clear(input);
		await userEvent.type(input, `${value}{Enter}`);
	}

	it("renders default-off delegation and rejects scripted enable clicks", async () => {
		const invoke = vi.fn(async () => undefined);
		installDelegationUserAction(document, invoke);
		await open();
		const setting = screen.getByRole("switch", { name: "Confirmed delegation" });
		expect(setting).toHaveAttribute("aria-checked", "false");
		expect(setting).toHaveAttribute("data-delegation-enabled", "true");
		expect(screen.getByText(/Without an AO delegation rule, managed devices allow only loopback servers with local runtimes; any managed rule still applies\./)).toBeInTheDocument();
		await userEvent.click(setting);
		expect(invoke).not.toHaveBeenCalled();
		expect(setting).toHaveAttribute("aria-checked", "false");
	});

	it("shows the saved server under a Multica heading, local by default with its address", async () => {
		await open();

		expect(screen.getByRole("heading", { name: "Multica" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Server" })).toHaveTextContent("Self-hosted (local or remote)");
		expect(screen.getByText(/If it can send email, sign in with its email code/)).toBeInTheDocument();
		expect(screen.getByText(/Google sign-in opens in your browser and can't finish inside AO yet/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Server" }));
		expect(await screen.findByRole("menuitem", { name: "Multica Cloud (official)" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Self-hosted (local or remote)" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Save and switch" })).not.toBeInTheDocument();
	});

	it("switches to Multica Cloud only after the change is applied, and warns about sign-in and data first", async () => {
		await open();

		await chooseMode("Multica Cloud (official)");

		expect(window.ao!.multica.setSettings).not.toHaveBeenCalled();
		expect(screen.getByText(/selected server has its own accounts and data/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit Multica URL" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		await waitFor(() =>
			expect(window.ao!.multica.setSettings).toHaveBeenCalledExactlyOnceWith({ mode: "cloud", customUrl: "http://localhost:3000", apiUrl: "" }),
		);
		await waitFor(() => expect(screen.queryByRole("button", { name: "Save and switch" })).not.toBeInTheDocument());
		expect(screen.getByRole("button", { name: "Server" })).toHaveTextContent("Multica Cloud (official)");
		expect(screen.getByText(/multica login --profile ao-multica\.ai/)).toBeInTheDocument();
	});

	it("explains what a switch leaves behind, in a polite live region the buttons are described by", async () => {
		await open();

		await chooseMode("Multica Cloud (official)");

		const notes = screen.getByText(/selected server has its own accounts and data/).closest("[role='status']")!;
		expect(notes).toHaveAttribute("aria-live", "polite");
		expect(notes).toHaveTextContent("Links from the server you're leaving stay hidden");
		expect(notes).toHaveTextContent("keeps running");
		expect(notes).toHaveTextContent("hosted daemon only serves the default local Multica server");
		expect(screen.getByRole("button", { name: "Save and switch" })).toHaveAttribute("aria-describedby", notes.id);
	});

	it("warns when only the API address of the same web address changes, since that is another server", async () => {
		await open();

		await userEvent.click(screen.getByRole("button", { name: "Edit API URL (optional)" }));
		const input = screen.getByRole("textbox", { name: "API URL (optional)" });
		await userEvent.type(input, "https://api.other.example.com{Enter}");

		expect(screen.getByText(/selected server has its own accounts and data/)).toBeInTheDocument();
	});

	it("announces that the server is being checked", async () => {
		let finish!: (result: MulticaSetSettingsResult) => void;
		window.ao!.multica.setSettings = vi.fn(() => new Promise<MulticaSetSettingsResult>((resolve) => (finish = resolve)));
		await open();
		await chooseMode("Multica Cloud (official)");

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		expect(screen.getAllByRole("status").some((node) => node.textContent === "Checking the server…")).toBe(true);
		finish({ ok: true, settings: { mode: "cloud", customUrl: "http://localhost:3000", apiUrl: "" } });
		await waitFor(() => expect(screen.queryByRole("button", { name: "Save and switch" })).not.toBeInTheDocument());
	});

	it("applies a custom URL and shows the CLI sign-in command for that server", async () => {
		await open();

		await editUrl("https://multica.example.com");
		expect(screen.getByText(/multica setup self-host --profile ao-multica\.example\.com/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		await waitFor(() =>
			expect(window.ao!.multica.setSettings).toHaveBeenCalledExactlyOnceWith({
				mode: "local",
				customUrl: "https://multica.example.com",
				apiUrl: "",
			}),
		);
		expect(await screen.findByText("https://multica.example.com")).toBeInTheDocument();
	});

	it("drops a stale API URL when the server address changes", async () => {
		window.ao!.multica.getSettings = vi.fn(async () => ({ mode: "local" as const, customUrl: "https://multica.example.com", apiUrl: "https://multica.example.com" }));
		render(<MulticaSettingsSection />);
		await screen.findAllByText("https://multica.example.com");

		await editUrl("https://other.example.com");
		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		await waitFor(() =>
			expect(window.ao!.multica.setSettings).toHaveBeenCalledExactlyOnceWith({ mode: "local", customUrl: "https://other.example.com", apiUrl: "" }),
		);
	});

	it("turns Multica off when the address is cleared", async () => {
		await open();

		await editUrl("");

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));
		await waitFor(() => expect(window.ao!.multica.setSettings).toHaveBeenCalledExactlyOnceWith({ mode: "local", customUrl: "", apiUrl: "" }));
		expect(await screen.findByText("Not set")).toBeInTheDocument();
	});

	it.each([
		["insecure_http", "Use https:// for a server on the internet. Plain http:// is only allowed for localhost and private networks."],
		["path_not_allowed", "Enter the server address without a path."],
		["invalid_url", "Enter a valid http:// or https:// address."],
	] as const)("shows %s as an error that cannot be forced", async (error, message) => {
		window.ao!.multica.setSettings = vi.fn(async () => ({ ok: false as const, error, forceable: false }));
		await open();
		await editUrl("http://multica.example.com");

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		expect(await screen.findByRole("alert")).toHaveTextContent(message);
		expect(screen.queryByRole("button", { name: "Save anyway" })).not.toBeInTheDocument();
	});

	it("offers to save anyway when the check failed, and saves with force", async () => {
		const setSettings = vi
			.fn<(request: MulticaSetSettingsRequest) => Promise<MulticaSetSettingsResult>>()
			.mockResolvedValueOnce({ ok: false, error: "unreachable", forceable: true })
			.mockImplementation(acceptAll());
		window.ao!.multica.setSettings = setSettings;
		await open();
		await editUrl("https://multica.example.com");

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Can't reach the server. Check the address and that it is running.");
		await userEvent.click(screen.getByRole("button", { name: "Save anyway" }));

		await waitFor(() => expect(setSettings).toHaveBeenLastCalledWith(expect.objectContaining({ customUrl: "https://multica.example.com", force: true })));
		await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	});

	it("reports a failed save", async () => {
		window.ao!.multica.setSettings = vi.fn(async () => {
			throw new Error("disk full");
		});
		await open();
		await editUrl("http://localhost:3100");

		await userEvent.click(screen.getByRole("button", { name: "Save and switch" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save the Multica URL.");
	});

	it("discards the pending change on cancel", async () => {
		await open();
		await chooseMode("Multica Cloud (official)");

		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

		expect(screen.getByRole("button", { name: "Server" })).toHaveTextContent("Self-hosted (local or remote)");
		expect(window.ao!.multica.setSettings).not.toHaveBeenCalled();
	});

	describe("status sync", () => {
		let originalSync: Bridge["multicaSync"];
		const snapshot = (settings: Partial<MulticaSyncSnapshot["settings"]> = {}, killSwitch = false): MulticaSyncSnapshot => ({
			settings: { enabled: false, moveOutOfBacklog: false, ...settings },
			killSwitch,
			links: [],
		});
		const withSync = (next: MulticaSyncSnapshot) => {
			window.ao!.multicaSync.getState = vi.fn(async () => next);
			useMulticaSyncStore.setState({ snapshot: next });
		};

		beforeEach(() => {
			originalSync = { ...window.ao!.multicaSync };
			resetMulticaSyncStoreSubscription();
			useMulticaSyncStore.setState({ snapshot: EMPTY_MULTICA_SYNC_SNAPSHOT });
			window.ao!.multicaSync.setSettings = vi.fn(async () => snapshot({ enabled: true }));
		});

		afterEach(() => {
			Object.assign(window.ao!.multicaSync, originalSync);
		});

		it("is off by default, with the Backlog move disabled until the master switch is on", async () => {
			withSync(snapshot());
			await open();

			expect(screen.getByRole("switch", { name: "Update Multica ticket status" })).not.toBeChecked();
			expect(screen.getByRole("switch", { name: "Move tickets out of Backlog" })).toBeDisabled();
			expect(window.ao!.multicaSync.setSettings).not.toHaveBeenCalled();
		});

		it("shows the Backlog move off by default, and says it is off by default and why", async () => {
			withSync({ settings: { enabled: true, moveOutOfBacklog: false }, killSwitch: false, links: [] });
			await open();
			expect(screen.getByRole("switch", { name: "Move tickets out of Backlog" })).not.toBeChecked();
			expect(screen.getByText(/Off by default\. When on, starting a session on a ticket in Backlog moves it to In progress\. A ticket in Triage can look like Backlog/)).toBeInTheDocument();
		});

		it("explains what it does and never does", async () => {
			withSync(snapshot());
			await open();

			expect(screen.getByText(/never to Backlog, Blocked or Cancelled, and never changes who it is assigned to/)).toBeInTheDocument();
			expect(screen.getByText(/Each link is switched on separately/)).toBeInTheDocument();
		});

		it("warns that Multica's Triage cannot be seen, so sync should only be turned on for accepted tickets", async () => {
			withSync(snapshot());
			await open();
			expect(screen.getByText(/cannot see whether a ticket is still in Multica’s Triage/)).toBeInTheDocument();
			expect(screen.getByText(/only for tickets that have been accepted/)).toBeInTheDocument();
		});

		it("turns the master switch on", async () => {
			withSync(snapshot());
			await open();

			await userEvent.click(screen.getByRole("switch", { name: "Update Multica ticket status" }));

			expect(window.ao!.multicaSync.setSettings).toHaveBeenCalledExactlyOnceWith({ enabled: true });
		});

		it("turns the Backlog move on only when asked, once the master switch is on, and off again", async () => {
			withSync(snapshot({ enabled: true }));
			await open();
			const toggle = screen.getByRole("switch", { name: "Move tickets out of Backlog" });
			expect(toggle).not.toBeChecked();

			await userEvent.click(toggle);
			expect(window.ao!.multicaSync.setSettings).toHaveBeenLastCalledWith({ moveOutOfBacklog: true });
		});

		it("turns the Backlog move off again when it was on", async () => {
			withSync(snapshot({ enabled: true, moveOutOfBacklog: true }));
			await open();
			await userEvent.click(screen.getByRole("switch", { name: "Move tickets out of Backlog" }));
			expect(window.ao!.multicaSync.setSettings).toHaveBeenLastCalledWith({ moveOutOfBacklog: false });
		});

		it("disables both switches and says why while AO_MULTICA_SYNC=0 is set", async () => {
			withSync(snapshot({ enabled: true }, true));
			await open();

			expect(screen.getByRole("switch", { name: "Update Multica ticket status" })).toBeDisabled();
			expect(screen.getByRole("switch", { name: "Move tickets out of Backlog" })).toBeDisabled();
			expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Turned off for this run by AO_MULTICA_SYNC=0.");
		});
	});

	describe("role runs", () => {
		let originalUiSettings: Bridge["uiSettings"];
		let stored: UiSettings;

		beforeEach(() => {
			originalUiSettings = { ...window.ao!.uiSettings };
			window.ao!.uiSettings.set = vi.fn(async (patch: Partial<UiSettings>) => {
				stored = coerceUiSettings({ ...stored, ...patch });
				return stored;
			});
		});

		afterEach(() => {
			Object.assign(window.ao!.uiSettings, originalUiSettings);
			useMulticaRoleRunsStore.setState({ enabled: false, writesAcknowledged: false, loaded: false, saving: false, saveError: false });
		});

		const withRoleRuns = (settings: Partial<UiSettings>) => {
			stored = { ...DEFAULT_UI_SETTINGS, ...settings };
			useMulticaRoleRunsStore.setState({ enabled: stored.multicaRoleRunsEnabled, writesAcknowledged: stored.multicaRoleRunsWritesAcknowledged, loaded: true });
		};

		it("says that role runs let AO write to Multica with the connected account", async () => {
			withRoleRuns({});
			await open();

			expect(screen.getByText(/AO can write to Multica with your connected account, only within plans you confirm\./)).toBeInTheDocument();
		});

		it("shows the write disclosure before turning role runs on, and leaves them off when it is cancelled", async () => {
			withRoleRuns({});
			await open();

			await userEvent.click(screen.getByRole("switch", { name: "Multica role runs" }));

			const dialog = await screen.findByRole("dialog", { name: "Let AO write to Multica?" });
			expect(dialog).toHaveTextContent("create issues and comments and to start or cancel runs, only within plans you confirm");
			expect(dialog).toHaveTextContent("AO only reads from Multica, except to stop a plan you confirmed earlier, when you ask it to.");
			expect(window.ao!.uiSettings.set).not.toHaveBeenCalled();
			await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
			await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
			expect(window.ao!.uiSettings.set).not.toHaveBeenCalled();
			expect(screen.getByRole("switch", { name: "Multica role runs" })).not.toBeChecked();
		});

		it("turns role runs on and records the acknowledgement once the disclosure is accepted", async () => {
			withRoleRuns({});
			await open();

			await userEvent.click(screen.getByRole("switch", { name: "Multica role runs" }));
			await userEvent.click(await screen.findByRole("button", { name: "Turn on role runs" }));

			await waitFor(() => expect(screen.getByRole("switch", { name: "Multica role runs" })).toBeChecked());
			expect(window.ao!.uiSettings.set).toHaveBeenCalledExactlyOnceWith({ multicaRoleRunsEnabled: true, multicaRoleRunsWritesAcknowledged: true });

			await userEvent.click(screen.getByRole("switch", { name: "Multica role runs" }));
			await waitFor(() => expect(screen.getByRole("switch", { name: "Multica role runs" })).not.toBeChecked());
			await userEvent.click(screen.getByRole("switch", { name: "Multica role runs" }));
			await waitFor(() => expect(screen.getByRole("switch", { name: "Multica role runs" })).toBeChecked());
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(window.ao!.uiSettings.set).toHaveBeenLastCalledWith({ multicaRoleRunsEnabled: true });
		});

		it("shows the disclosure to someone who turned role runs on before it existed", async () => {
			stored = { ...DEFAULT_UI_SETTINGS };
			window.ao!.uiSettings.get = vi.fn(async () => coerceUiSettings({ multicaRoleRunsEnabled: true }));
			await useMulticaRoleRunsStore.getState().load();
			await open();

			expect(screen.getByRole("switch", { name: "Multica role runs" })).not.toBeChecked();
			await userEvent.click(screen.getByRole("switch", { name: "Multica role runs" }));
			expect(await screen.findByRole("dialog", { name: "Let AO write to Multica?" })).toBeInTheDocument();
			expect(window.ao!.uiSettings.set).not.toHaveBeenCalled();
		});
	});
});
