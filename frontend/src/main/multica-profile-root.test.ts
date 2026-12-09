// @vitest-environment node
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProfileConfigReader } from "./multica-awareness-env";
import { createMulticaDaemonService, type ExecFileLike } from "./multica-daemon-cli";
import { healthPortForProfile, listRunningMulticaDaemons } from "./multica-daemon-guard";
import { isMulticaHostingEnabled } from "./multica-daemon-hosted";
import { buildDaemonEnv } from "../shared/shell-env";
import { constrainMulticaDaemonEnvironment, constrainMulticaProfileEnvironment, scopedMulticaProfileDirectory, selectMulticaProfileRoot } from "./multica-profile-root";
import { createLocalMulticaRuntimeResolver } from "./multica-runtime-provenance";

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return { ...actual, open: vi.fn(actual.open) };
});

const temporary: string[] = [];
const binding = { serverKey: "local", origin: "http://127.0.0.1:8380", workspaceId: "10000000-0000-4000-8000-000000000001" };
const runtime = "20000000-0000-4000-8000-000000000002";
afterEach(async () => {
	await Promise.all(temporary.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

async function fixture() {
	const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "ao-profile-root-")));
	temporary.push(base);
	const directory = path.join(base, "selected-root");
	const profile = "rehearsal";
	const selected = path.join(directory, "profiles", profile);
	const home = path.join(base, "home");
	for (const dir of [selected, path.join(directory, "profiles", "sibling"), path.join(home, ".multica", "profiles", "legacy")]) await mkdir(dir, { recursive: true, mode: 0o700 });
	await writeFile(path.join(selected, "config.json"), '{"label":"selected"}', { mode: 0o600 });
	await writeFile(path.join(directory, "config.json"), '{"label":"root-default"}', { mode: 0o600 });
	await writeFile(path.join(directory, "profiles", "sibling", "config.json"), '{"label":"sibling"}', { mode: 0o600 });
	await writeFile(path.join(home, ".multica", "config.json"), '{"label":"home-default"}', { mode: 0o600 });
	await writeFile(path.join(home, ".multica", "profiles", "legacy", "config.json"), '{"label":"legacy"}', { mode: 0o600 });
	const env = { MULTICA_TASK_CONFIG_ROOT: directory, AO_MULTICA_PROFILE: profile };
	const root = selectMulticaProfileRoot(env, false, isMulticaHostingEnabled)!;
	return { base, directory, profile, selected, home, env, root };
}

describe.skipIf(process.getuid === undefined)("explicit Multica profile root", () => {
	it("preserves default and named profile behavior when no root was supplied", async () => {
		const f = await fixture();
		expect(selectMulticaProfileRoot({}, false, isMulticaHostingEnabled)).toBeUndefined();
		const read = createProfileConfigReader(() => f.home);
		expect(await read(null)).toBe('{"label":"home-default"}');
		expect(await read("legacy")).toBe('{"label":"legacy"}');
		expect(await read("missing")).toBeNull();
		const env = { AO_MULTICA_PROFILE: "legacy" };
		expect(constrainMulticaProfileEnvironment(undefined, env, { profile: "legacy" })).toBe(env);
	});

	it("keeps an ordinary unscoped launch working when only the login shell exports Multica variables", async () => {
		const f = await fixture();
		const snapshot = { profile: undefined };
		const processEnv = { PATH: "/usr/bin" };
		const shellEnv = { PATH: "/usr/bin", AO_MULTICA_PROFILE: "from-shell-profile", MULTICA_TASK_CONFIG_ROOT: "/from/shell/profile" };
		// Real POSIX merge (as daemonEnv builds it) and the Windows merge expression from main.ts.
		for (const merged of [buildDaemonEnv(processEnv, shellEnv, { AO_PORT: "1" }), { ...processEnv, ...shellEnv, AO_PORT: "1" }]) {
			const built = constrainMulticaDaemonEnvironment(undefined, processEnv, merged, snapshot);
			expect(built).toBe(merged);
			expect(built.AO_MULTICA_PROFILE).toBe("from-shell-profile");
			expect(built.MULTICA_TASK_CONFIG_ROOT).toBe("/from/shell/profile");
		}
		const merged = buildDaemonEnv(processEnv, shellEnv, {});
		// The launch environment itself must still not introduce a profile after the snapshot.
		expect(() => constrainMulticaDaemonEnvironment(undefined, { AO_MULTICA_PROFILE: "introduced" }, merged, snapshot)).toThrow("multica_profile_root_unavailable");
		// A scoped root still constrains the whole merged environment, including shell overlays.
		for (const overlay of [{ MULTICA_TASK_CONFIG_ROOT: "/private/other" }, { AO_MULTICA_PROFILE: "sibling" }, { AO_MULTICA_DAEMON: "on" }]) {
			expect(() => constrainMulticaDaemonEnvironment(f.root, f.env, { ...f.env, ...overlay }, { profile: f.profile })).toThrow("multica_profile_root_unavailable");
		}
		expect(constrainMulticaDaemonEnvironment(f.root, f.env, { ...f.env, PATH: "/usr/bin" }, { profile: f.profile })).toEqual({ ...f.env, PATH: "/usr/bin" });
	});

	it("reads only the exact selected profile without consulting home, default or siblings", async () => {
		const f = await fixture();
		const home = vi.fn(() => { throw new Error("outside home reached"); });
		const read = createProfileConfigReader(home, f.root);
		expect(await read(f.profile)).toBe('{"label":"selected"}');
		for (const other of [null, "sibling", "../legacy", ""]) await expect(read(other)).rejects.toThrow("multica_profile_root_unavailable");
		expect(home).not.toHaveBeenCalled();
		expect(scopedMulticaProfileDirectory(f.root)).toBe(f.selected);
	});

	it.each(["", "relative/root", "/"])("rejects invalid root %s without fallback", directory => {
		expect(() => selectMulticaProfileRoot({ MULTICA_TASK_CONFIG_ROOT: directory, AO_MULTICA_PROFILE: "rehearsal" }, false, isMulticaHostingEnabled)).toThrow("multica_profile_root_unavailable");
	});
	it.each([undefined, "", ".", "..", "../sibling", "nested/profile", "/profile"])("rejects missing or escaping profile %s", profile => {
		expect(() => selectMulticaProfileRoot({ MULTICA_TASK_CONFIG_ROOT: "/private/scratch", AO_MULTICA_PROFILE: profile }, false, isMulticaHostingEnabled)).toThrow("multica_profile_root_unavailable");
	});

	it("rejects a packaged root and every supported hosted-enable value before operations", async () => {
		const f = await fixture();
		const operation = vi.fn();
		for (const [packaged, flag] of [[true, undefined], [false, "1"], [false, " TRUE "], [false, "on"]] as const) {
			expect(() => { selectMulticaProfileRoot({ ...f.env, AO_MULTICA_DAEMON: flag }, packaged, isMulticaHostingEnabled); operation(); }).toThrow("multica_profile_root_unavailable");
		}
		expect(operation).not.toHaveBeenCalled();
	});

	it("rejects conflicting shell root, profile and hosting overlays without changing the environment", async () => {
		const f = await fixture();
		for (const overlay of [{ MULTICA_TASK_CONFIG_ROOT: "/private/other" }, { AO_MULTICA_PROFILE: "sibling" }, { AO_MULTICA_DAEMON: "on" }]) {
			expect(() => constrainMulticaProfileEnvironment(f.root, { ...f.env, ...overlay })).toThrow("multica_profile_root_unavailable");
		}
		expect(() => constrainMulticaProfileEnvironment(undefined, f.env)).toThrow("multica_profile_root_unavailable");
		expect(() => constrainMulticaProfileEnvironment(undefined, { AO_MULTICA_PROFILE: "introduced" }, { profile: undefined })).toThrow("multica_profile_root_unavailable");
		const overlay = { ...f.env, AO_MULTICA_DAEMON: "off", OTHER: "retained" };
		expect(constrainMulticaProfileEnvironment(f.root, overlay)).toEqual(overlay);
		expect(f.env).toEqual({ MULTICA_TASK_CONFIG_ROOT: f.directory, AO_MULTICA_PROFILE: f.profile });
	});

	it.each(["missing root", "missing profile", "symlink config"])("holds all consumers before outside operations for %s", async mode => {
		const f = await fixture();
		if (mode === "missing root") await rm(f.directory, { recursive: true });
		if (mode === "missing profile") await rm(f.selected, { recursive: true });
		if (mode === "symlink config") {
			await rm(path.join(f.selected, "config.json"));
			await symlink(path.join(f.home, ".multica", "config.json"), path.join(f.selected, "config.json"));
		}
		const outside = vi.fn(async () => null);
		const discover = vi.fn(async () => []);
		const find = vi.fn(() => "/fixture/multica");
		const exec = vi.fn<ExecFileLike>();
		const home = vi.fn(() => f.home);
		vi.mocked(open).mockClear();
		await expect(createProfileConfigReader(home, f.root)(f.profile)).rejects.toThrow("multica_profile_root_unavailable");
		expect(await listRunningMulticaDaemons({ homeDirectory: f.home, profileRoot: f.root, readFile: outside, probeHealth: outside, isPidAlive: () => false, profileFs: { readdir: discover, realpath, stat: async () => ({ isDirectory: () => true }) } })).toEqual({ state: "unknown" });
		const inspect = vi.fn(async () => null);
		const resolve = createLocalMulticaRuntimeResolver({ homeDirectory: f.home, profileRoot: f.root, inspectListener: inspect, probeHealth: outside });
		expect(await resolve(binding, runtime)).toBe("unknown");
		const cli = createMulticaDaemonService({ emit: vi.fn(), findBinary: find, execFile: exec, logPath: "/outside/daemon.log", profileRoot: f.root, profile: f.profile });
		try {
			await cli.getStatus();
			expect(await cli.start()).toEqual({ success: false, error: "multica_profile_root_unavailable" });
			expect(await cli.isInstalled()).toBe(false);
		} finally { cli.dispose(); }
		for (const spy of [outside, discover, find, exec, home, inspect, vi.mocked(open)]) expect(spy).not.toHaveBeenCalled();
	});

	it("scans and probes only the selected named profile", async () => {
		const f = await fixture();
		const outsideRead = vi.fn(async () => null);
		const enumerate = vi.fn(async () => []);
		const probe = vi.fn(async () => null);
		expect(await listRunningMulticaDaemons({ homeDirectory: f.home, profileRoot: f.root, readFile: outsideRead, probeHealth: probe, isPidAlive: () => false, profileFs: { readdir: enumerate, realpath, stat: async () => ({ isDirectory: () => true }) } })).toEqual({ state: "known", daemons: [] });
		expect(probe).toHaveBeenCalledExactlyOnceWith(healthPortForProfile(f.profile), 1000);
		expect(enumerate).not.toHaveBeenCalled();
		expect(outsideRead).not.toHaveBeenCalled();
	});

	it("does not read the root/default daemon ID or grant locality from root selection", async () => {
		const f = await fixture();
		const inspect = vi.fn(async () => null), probe = vi.fn(async () => null);
		vi.mocked(open).mockClear();
		const resolve = createLocalMulticaRuntimeResolver({ homeDirectory: f.home, profileRoot: f.root, inspectListener: inspect, probeHealth: probe });
		expect(await resolve(binding, runtime)).toBe("unknown");
		expect(vi.mocked(open).mock.calls.length).toBeGreaterThan(0);
		for (const [file] of vi.mocked(open).mock.calls) expect(path.dirname(String(file))).toBe(f.selected);
		expect(inspect).not.toHaveBeenCalled();
		expect(probe).not.toHaveBeenCalled();
	});

	it("refuses a selected PID symlink before probing another profile", async () => {
		const f = await fixture();
		await symlink(path.join(f.home, ".multica", "config.json"), path.join(f.selected, "daemon.pid"));
		const outside = vi.fn(async () => null);
		expect(await listRunningMulticaDaemons({ homeDirectory: f.home, profileRoot: f.root, readFile: outside, probeHealth: outside, isPidAlive: () => false })).toEqual({ state: "unknown" });
		expect(outside).not.toHaveBeenCalled();
	});

	it("passes the selected root and profile to every CLI operation without global environment changes", async () => {
		const f = await fixture();
		vi.stubEnv("MULTICA_TASK_CONFIG_ROOT", f.directory);
		vi.stubEnv("AO_MULTICA_PROFILE", f.profile);
		vi.stubEnv("AO_MULTICA_DAEMON", "off");
		const original = { home: process.env.HOME, codex: process.env.CODEX_HOME, root: process.env.MULTICA_TASK_CONFIG_ROOT, profile: process.env.AO_MULTICA_PROFILE };
		const exec = vi.fn<ExecFileLike>((_file, _args, _options, callback) => {
			queueMicrotask(() => callback(null, JSON.stringify({ status: "running", pid: 31337, profile: f.profile, workspaces: [] }), ""));
		});
		const cli = createMulticaDaemonService({ emit: vi.fn(), findBinary: () => "/fixture/multica", execFile: exec, logPath: path.join(f.selected, "daemon.log"), profileRoot: f.root, profile: f.profile, isOwnedDaemon: async () => true, isPidAlive: () => false, listRunningDaemons: async () => ({ state: "known", daemons: [] }) });
		try {
			await cli.getStatus(); await cli.probeRuntimes(); await cli.start(); await cli.restart(); await cli.stop();
			expect(exec.mock.calls.some(([, args]) => args.includes("start"))).toBe(true);
			for (const [, args, options] of exec.mock.calls) {
				expect(args.slice(0, 2)).toEqual(["--profile", f.profile]);
				expect({ root: options.env?.MULTICA_TASK_CONFIG_ROOT, profile: options.env?.AO_MULTICA_PROFILE }).toEqual({ root: f.directory, profile: f.profile });
			}
		} finally { cli.dispose(); }
		expect(process.env.HOME === original.home && process.env.CODEX_HOME === original.codex && process.env.MULTICA_TASK_CONFIG_ROOT === original.root && process.env.AO_MULTICA_PROFILE === original.profile).toBe(true);
	});

	it("wires one trusted selection into all main-process profile consumers and the final daemon environment", () => {
		const source = readFileSync(path.resolve(process.cwd(), "src/main.ts"), "utf8");
		expect(source).toContain("selectMulticaProfileRoot(process.env, app.isPackaged, isMulticaHostingEnabled)");
		expect(source).toContain("createProfileConfigReader(() => os.homedir(), multicaProfileRoot)");
		expect(source).toContain("runtimeProvenance: { profileRoot: multicaProfileRoot }");
		expect(source).toContain("if (multicaProfileRoot) return cli;");
		expect(source).toContain("constrainMulticaDaemonEnvironment(multicaProfileRoot, process.env, buildDaemonEnv(");
		expect(source).toContain("), multicaProfileSnapshot);");
	});
});
