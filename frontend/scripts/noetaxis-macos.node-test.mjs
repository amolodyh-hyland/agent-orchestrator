import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fixtureRoot, fixtureSpawn as spawn, fixtureSpawnSync as spawnSync } from "./noetaxis-macos-fixture-registry.mjs";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyAgentBrowserLicenses } from "./agent-browser-license.mjs";
import { buildDiskImage, buildPackages, writeArtifactChecksums, writeManifest } from "./noetaxis-macos/package-artifacts.mjs";
import { latestBuild, runApp } from "./noetaxis-macos/app.mjs";
import { checkMulticaConfiguration, packagingSteps, prepareRegistry, progetAuth, registryBuildEnv, parseArgs, parseMulticaPin, stampVersion, validateRegistry, verifyBrowserResources } from "./noetaxis-macos/build.mjs";
import { makeBuildFixture } from "./noetaxis-macos-build-fixture.mjs";
import { copyFakeScripts } from "./noetaxis-macos-update-world.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../..");
const fakeScriptsDir = await mkdtemp(path.join(os.tmpdir(), "noetaxis-classic-scripts-"));
await copyFakeScripts(path.join(scriptDir, "noetaxis-macos"), fakeScriptsDir);
const installScript = path.join(fakeScriptsDir, "install.sh");
const rollbackScript = path.join(fakeScriptsDir, "rollback.sh");
after(async () => { await makeWritable(fakeScriptsDir); await rm(fakeScriptsDir, { recursive: true, force: true }); });
const revision = "8e2bc21fd5d95c525f536dc03b5e7b7f10b04c7c";
const version = "0.13.4-noetaxis.8e2bc21";
const registry = "https://proget.onbase.net/npm/npm";

function execute(command, args, options = {}) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) throw result.error;
	return result;
}

async function makeWritable(directory) {
	const details = await lstat(directory).catch(() => undefined);
	if (!details || details.isSymbolicLink()) return;
	await chmod(directory, details.isDirectory() ? 0o755 : 0o644).catch(() => {});
	if (details.isDirectory()) {
		for (const name of await readdir(directory)) await makeWritable(path.join(directory, name));
	}
}

async function testRoot(t, label, retain = false) {
	const retainedBase = process.env.NOETAXIS_TEST_ARTIFACTS;
	let root;
	if (retain && retainedBase) {
		await mkdir(retainedBase, { recursive: true });
		root = path.join(retainedBase, `${label}-${Date.now()}-${process.pid}`);
		await mkdir(root, { recursive: true });
		console.log(`Retained test artifacts: ${root}`);
		await fixtureRoot(t, label, { root, retain: true });
	} else {
		root = await fixtureRoot(t, `${label}-`);
	}
	return root;
}

// `sign` gives a build with no source revision the ad-hoc signature a real installed app has: rollback
// verifies the signature of the backup it restores, so a backup of the original app must carry one.
// Fixtures that exist to prove an unsigned or invalid app is refused leave it off.
async function makeApp(appPath, appVersion, sourceRevision = "", { sign = false } = {}) {
	const contents = path.join(appPath, "Contents");
	const resources = path.join(contents, "Resources");
	await mkdir(path.join(resources, "daemon"), { recursive: true });
	for (const directory of ["MacOS", "Frameworks", "Resources/acp-runtime/node/bin"]) await mkdir(path.join(contents, directory), { recursive: true });
	const versionProperties = sourceRevision ? `<key>NoetaxisSourceRevision</key><string>${sourceRevision}</string>` : "";
	const info = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.agent-orchestrator.desktop</string><key>CFBundleShortVersionString</key><string>${appVersion}</string><key>CFBundleVersion</key><string>${appVersion}</string><key>CFBundlePackageType</key><string>APPL</string><key>NoetaxisDatabaseSchema</key><string>190</string>${versionProperties}</dict></plist>`;
	await writeFile(path.join(contents, "Info.plist"), info);
	await writeFile(path.join(resources, "ao-updates-disabled"), "");
	const cli = `#!/bin/sh
case "$1" in
  version) printf 'dev\\n' ;;
  spawn) printf '  --effort string\\n' ;;
  project) printf '  --permission-fallback\\n' ;;
  status) printf 'ready\\n' ;;
  stop) echo "stop $*" >> "$(dirname "$0")/ao-stop-calls" ;;
esac
`;
	const cliPath = path.join(resources, "daemon/ao");
	await writeFile(cliPath, cli, { mode: 0o755 });
	await chmod(cliPath, 0o755);
	if (sourceRevision || sign) {
		const signed = execute("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath]);
		assert.equal(signed.status, 0, signed.stderr);
	}
	return appPath;
}

async function makeHandlerFixture(home) {
	const plist = path.join(home, "launch-services.plist");
	await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>LSHandlers</key><array><dict><key>LSHandlerURLScheme</key><string>ao-app</string><key>LSHandlerRoleAll</key><string>dev.agent-orchestrator.desktop</string></dict></array></dict></plist>`);
	return plist;
}

async function makeFakeBin(root, pgrepMode = "idle", psMode = "plain") {
	const bin = path.join(root, `bin-${pgrepMode}-${psMode}`);
	await mkdir(bin, { recursive: true });
	// Kind modes match only the pgrep pattern for that part of a running AO.
	const kindPatterns = { desktop: "*/Contents/MacOS/*", daemon: '*"ao daemon"*', "chat-host": '*"ao chat-host"*', other: "*/Contents/" };
	const pgrep = pgrepMode === "busy"
		? `#!/bin/sh
case "$*" in *ShipIt*) exit 1;; *) echo 4242; exit 0;; esac
`
		: pgrepMode === "shipit"
		? `#!/bin/sh
case "$*" in *ShipIt*) exit 0;; *) exit 1;; esac
`
		: kindPatterns[pgrepMode]
		? `#!/bin/sh
echo "$*" >> "$(dirname "$0")/pgrep-calls"
case "$*" in ${kindPatterns[pgrepMode]}) echo 4242; exit 0;; *) exit 1;; esac
`
		: "#!/bin/sh\nexit 1\n";
	await writeFile(path.join(bin, "pgrep"), pgrep, { mode: 0o755 });
	// Nothing in the install tooling may stop a process; any such call is recorded and asserted absent.
	for (const name of ["kill", "pkill", "killall", "osascript", "launchctl"]) {
		await writeFile(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "$(dirname "$0")/kill-calls"\nexit 0\n`, { mode: 0o755 });
	}
	const fixtureCommands = {
		busy: "Contents/MacOS/Agent Orchestrator",
		desktop: "Contents/MacOS/Agent Orchestrator",
		daemon: "Contents/Resources/daemon/ao daemon",
		"chat-host": "Contents/Resources/daemon/ao chat-host s1 /tmp/data /tmp/worktrees",
		other: "Contents/Resources/acp-runtime/node/bin/node helper",
	};
	const fixtureExecutables = { busy: "Contents/MacOS/Agent Orchestrator", desktop: "Contents/MacOS/Agent Orchestrator", daemon: "Contents/Resources/daemon/ao", "chat-host": "Contents/Resources/daemon/ao", other: "Contents/Resources/acp-runtime/node/bin/node" };
	await writeFile(path.join(bin, "executables"), `*|/bin/bash\n${fixtureExecutables[pgrepMode] ? `4242|<APP>/${fixtureExecutables[pgrepMode]}\n` : ""}`);
	const ps = psMode === "chain" || psMode === "cycle"
		? `#!/bin/bash
echo call >> "$(dirname "$0")/ps-calls"
last="\${@: -1}"
case "$*" in
  *command=*) echo zsh ;;
  *ppid=*) ${psMode === "chain" ? 'echo $((last + 1))' : 'if [ "$last" = 5000 ]; then echo 6000; else echo 5000; fi'} ;;
  *) exit 1 ;;
esac
`
		: psMode === "wrapped-ancestor"
		? `#!/bin/sh
case "$*" in *command=*"-p 4000000"*|*"-p 4000000"*command=*) printf '%s\\n' '/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao daemon';; *command=*) printf '%s\\n' 'zsh';; *ppid=*"-p 4000000"*) printf '1\\n';; *ppid=*) printf '4000000\\n';; *) exit 1;; esac
`
		: psMode === "ao-ancestor"
		? `#!/bin/sh
case "$*" in *command=*) printf '%s\\n' '/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao daemon';; *ppid=*) printf '1\\n';; *) exit 1;; esac
`
		: `#!/bin/bash
pid="\${@: -1}"
command='zsh'
if [[ "$pid" == 4242 && -n '${fixtureCommands[pgrepMode] ?? ""}' ]]; then command="$APPS_DIR/Agent Orchestrator.app/${fixtureCommands[pgrepMode] ?? ""}"; fi
case "$*" in
  *pid=*ppid=*lstart=*command=*) printf '%s 1 Mon Oct 12 00:00:00 2026 %s\\n' "$pid" "$command" ;;
  *command=*) printf '%s\\n' "$command" ;;
  *lstart=*) printf 'Mon Oct 12 00:00:00 2026\\n' ;;
  *ppid=*) printf '1\\n' ;;
  *) exit 1 ;;
esac
`;
	await writeFile(path.join(bin, "ps"), ps, { mode: 0o755 });
	return bin;
}

function installEnv({ home, appsDir, aoHome, handlerPlist, bin, extra = {} }) {
	return {
		HOME: home,
		APPS_DIR: appsDir,
		AO_HOME: aoHome,
		LS_SERVICES_PLIST: handlerPlist,
		PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
		// Hermetic: never look at the real machine's port 3001 unless a test installs a fake lsof.
		NOETAXIS_LSOF: path.join(bin, "no-lsof"),
		...extra,
	};
}

async function allFiles(root) {
	const result = [];
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const file = path.join(root, entry.name);
		if (entry.isDirectory()) result.push(...(await allFiles(file)));
		else result.push(file);
	}
	return result;
}

async function commandBuild(directory, modified = 1000) {
	await mkdir(path.join(directory, "installer"), { recursive: true });
	await writeFile(path.join(directory, "MANIFEST.sha256"), "fixture manifest\n");
	for (const name of ["install.sh", "update.sh"]) await writeFile(path.join(directory, "installer", name), "fixture installer\n");
	await writeArtifactChecksums(directory);
	await utimes(path.join(directory, "SHA256SUMS"), modified, modified);
	return directory;
}

test("root app scripts are explicit commands without npm install lifecycle hooks", async () => {
	const { scripts } = JSON.parse(await readFile(path.join(repoRoot, "package.json"), "utf8"));
	assert.equal(scripts["app:build"], "node frontend/scripts/noetaxis.mjs build");
	assert.equal(scripts["app:build:public"], `${scripts["app:build"]} --public-registry`);
	for (const action of ["install", "update"]) assert.equal(scripts[`app:${action}`], `node frontend/scripts/noetaxis.mjs ${action}`);
	for (const name of ["install", "preinstall", "postinstall", "prepare", "build"]) assert.equal(scripts[name], undefined);
});

test("app commands discover the latest checksummed build and pass installer options through", async (t) => {
	const home = await testRoot(t, "noetaxis-app-command");
	const builds = path.join(home, "ao-builds");
	await commandBuild(path.join(builds, "noetaxis-fffffff"), 1000);
	const latest = await commandBuild(path.join(builds, "noetaxis-aaaaaaa"), 2000);
	await mkdir(path.join(builds, "noetaxis-incomplete"));
	await commandBuild(path.join(builds, "other-build"), 3000);
	assert.equal(await latestBuild(builds), latest);
	for (const action of ["install", "update"]) {
		const extra = action === "update" ? ["--dry-run", "--yes", "--health-timeout", "300"] : ["--dry-run"];
		const env = { HOME: home };
		let calls = 0;
		const result = await runApp(action, extra, { home, env, run(command, args, options) {
			calls += 1;
			assert.equal(command, "/bin/bash");
			assert.deepEqual(args, [path.join(latest, "installer", `${action}.sh`), ...(action === "update" ? ["--fast"] : []), path.join(latest, "Applications", "Agent Orchestrator.app"), ...extra]);
			assert.deepEqual(options, { cwd: latest, env, stdio: "inherit" });
			return { status: 62 };
		} });
		assert.equal(calls, 1);
		assert.equal(result, 62);
	}
});

test("app commands accept an explicit build path with spaces without searching the default directory", async (t) => {
	const root = await testRoot(t, "noetaxis-app-explicit");
	const build = await commandBuild(path.join(root, "custom build"));
	for (const action of ["install", "update"]) {
		let calls = 0;
		assert.equal(await runApp(action, [path.relative(process.cwd(), build), "--dry-run"], { home: root, env: {}, run(command, args) {
			calls += 1;
			assert.equal(args[0], path.join(build, "installer", `${action}.sh`));
			assert.equal(args.at(-1), "--dry-run");
			return { status: 0 };
		} }), 0);
		assert.equal(calls, 1);
	}
	await assert.rejects(latestBuild(path.join(root, "ao-builds")), /No completed build found/);
});

test("checksum failures and missing manifest entries stop app commands before the installer", async (t) => {
	const root = await testRoot(t, "noetaxis-app-checksum");
	for (const action of ["install", "update"]) {
		const build = await commandBuild(path.join(root, action));
		const options = { env: {}, run() { assert.fail("installer must not run"); } };
		await writeFile(path.join(build, "installer", `${action}.sh`), "tampered\n");
		await assert.rejects(runApp(action, [build], options), /SHA256SUMS verification failed/);
		await writeFile(path.join(build, "SHA256SUMS"), "");
		await assert.rejects(runApp(action, [build], options), /SHA256SUMS is missing/);
		await writeFile(path.join(build, "SHA256SUMS"), "invalid\n");
		await assert.rejects(runApp(action, [build], options), /Invalid SHA256SUMS/);
		await rm(path.join(build, "SHA256SUMS"));
		await assert.rejects(runApp(action, [build], options), { code: "ENOENT" });
	}
});

test("app:update refuses an AO session before discovery even with override flags", async () => {
	for (const args of [[], ["--dry-run"], ["--detached", "--yes"], ["--allow-ao-session"]]) {
		await assert.rejects(runApp("update", args, { env: { AO_SESSION_ID: "fixture-session" }, run() { assert.fail("installer must not run"); } }), { exitCode: 20, message: /own Terminal outside AO/ });
	}
});

test("app command CLI invokes only the selected fixture installer and preserves its exit code", async (t) => {
	const root = await testRoot(t, "noetaxis-app-cli");
	for (const action of ["install", "update"]) {
		const build = await commandBuild(path.join(root, `${action} build`));
		await writeFile(path.join(build, "installer", `${action}.sh`), '#!/bin/bash\nprintf "%s\\n" "$@" > "$HOME/installer-args"\nexit 62\n');
		await writeArtifactChecksums(build);
		const result = execute(process.execPath, [path.join(scriptDir, "noetaxis-macos/app.mjs"), action, build, "--dry-run"], { env: { HOME: root, PATH: "/usr/bin:/bin" } });
		assert.equal(result.status, 62, result.stderr);
		assert.equal(await readFile(path.join(root, "installer-args"), "utf8"), `${action === "update" ? "--fast\n" : ""}${path.join(build, "Applications", "Agent Orchestrator.app")}\n--dry-run\n`);
	}
	const guard = execute(process.execPath, [path.join(scriptDir, "noetaxis-macos/app.mjs"), "update"], { env: { HOME: root, AO_SESSION_ID: "fixture-session" } });
	assert.equal(guard.status, 20);
	assert.match(guard.stderr, /own Terminal outside AO/);
});

test("build metadata pins Multica, restricts npm, and stamps the selected revision", () => {
	const pin = parseMulticaPin(`module example/backend\nreplace github.com/multica-ai/multica/server => github.com/amolodyh-hyland/multica/server v0.0.0-20261007172956-730184d835ff\n`);
	assert.deepEqual(pin, {
		repository: "github.com/amolodyh-hyland/multica",
		version: "v0.0.0-20261007172956-730184d835ff",
		shortRevision: "730184d835ff",
	});
	assert.equal(stampVersion("0.13.4", revision), version);
	assert.equal(validateRegistry(registry), registry);
	assert.throws(() => validateRegistry("https://registry.npmjs.org"), /public registries are blocked/);
});

function setBuildEnv(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
		t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
	}
}

test("registry selection keeps ProGet as the default and requires explicit public opt-in", (t) => {
	setBuildEnv(t, { NOETAXIS_NPM_REGISTRY: undefined });
	assert.deepEqual(parseArgs([]), { ref: "HEAD", baseVersion: "0.13.4", registry });
	assert.equal(validateRegistry(`${registry}/`), registry);
	const publicUrl = "https://registry.npmjs.org/";
	assert.deepEqual(parseArgs(["--public-registry"]), { ref: "HEAD", baseVersion: "0.13.4", registry: publicUrl, publicRegistry: true });
	assert.equal(validateRegistry(publicUrl, true), publicUrl);
	assert.equal(validateRegistry(publicUrl.slice(0, -1), true), publicUrl);
	process.env.NOETAXIS_NPM_REGISTRY = publicUrl;
	assert.throws(() => validateRegistry(parseArgs([]).registry), /public registries are blocked/);
	process.env.NOETAXIS_NPM_REGISTRY = registry;
	assert.equal(parseArgs(["--public-registry"]).registry, publicUrl);
	for (const args of [["--registry", publicUrl, "--public-registry"], ["--public-registry", "--registry", publicUrl]]) assert.equal(validateRegistry(parseArgs(args).registry, true), publicUrl);
	assert.throws(() => validateRegistry(parseArgs(["--public-registry", "--registry", registry]).registry, true), /requires https/);
});

test("registry validation rejects all other endpoints and URL decorations in either mode", () => {
	for (const url of ["http://registry.npmjs.org/", "https://registry.yarnpkg.com/", "https://example.com/", "not a URL", "https://registry.npmjs.org.evil/", "https://registry.npmjs.org/path", "https://registry.npmjs.org:8443/", "https://registry.npmjs.org:443/", "https://user:password@registry.npmjs.org/", "https://registry.npmjs.org/?token=x", "https://registry.npmjs.org/#x", "https://registry.npmjs.org/?", "https://registry.npmjs.org/#", `${registry}?token=x`, `${registry}#x`, "https://user:password@proget.onbase.net/npm/npm", "https://proget.onbase.net:8443/npm/npm"]) {
		for (const optIn of [false, true]) assert.throws(() => validateRegistry(url, optIn), /[Rr]egistry/);
	}
});

test("build help describes the two modes without running the build", () => {
	const help = execute(process.execPath, [path.join(scriptDir, "noetaxis-macos/build.mjs"), "--help"]);
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /--public-registry/);
	assert.match(help.stdout, /Default: https:\/\/proget\.onbase\.net\/npm\/npm/);
	assert.match(help.stdout, /https:\/\/registry\.npmjs\.org\//);
});

test("both build modes use owned configuration and preserve build metadata", async (t) => {
	setBuildEnv(t, { NOETAXIS_NPM_REGISTRY: undefined, "npm_config_@foreign:registry": "https://user:fixture-secret@foreign.example/", COREPACK_NPM_TOKEN: "foreign-secret", PNPM_CONFIG_REGISTRY: "https://foreign.example/", npm_config_workspace_dir: "/foreign-workspace", NPM_CONFIG_WORKSPACE_DIR: "/foreign-workspace", pnpm_config_workspace_dir: "/foreign-workspace", npm_config_global_pnpmfile: "/foreign-hook.cjs", NPM_CONFIG_GLOBAL_PNPMFILE: "/foreign-hook.cjs", npm_config_ignore_scripts: "false", NPM_CONFIG_IGNORE_SCRIPTS: "false" });
	for (const publicMode of [false, true]) {
		const selected = publicMode ? "https://registry.npmjs.org/" : registry;
		const f = await makeBuildFixture(t, { userNpmrc: '@foreign:registry=https://user:fixture-secret@foreign.example/\n//foreign.example/:_authToken=foreign-secret\n//proget.onbase.net/npm/npm/:_authToken=proget-secret\n' });
		await f.run(publicMode ? ["--public-registry"] : []);
		const steps = f.calls.filter(({ command }) => ["npm", "corepack"].includes(command) || command.endsWith("/electron-forge"));
		assert.equal(steps.length, 13);
		for (const { command, args, options, configs, configModes, snapshot } of steps) {
			assert.equal(options.env.npm_config_registry, selected);
			assert.equal(options.env.NPM_CONFIG_REGISTRY, selected);
			assert.equal(options.env.npm_config_ignore_scripts, "true");
			assert.equal(options.env.NPM_CONFIG_IGNORE_SCRIPTS, "true");
			assert.equal(options.env.COREPACK_NPM_REGISTRY, selected.replace(/\/$/, ""));
			assert.equal(options.env.COREPACK_ENABLE_ENV_FILE, "0");
			assert.equal(options.env.npm_config_ignore_pnpmfile, "true");
			assert.equal(options.env.npm_config_manage_package_manager_versions, "false");
			assert.equal(options.env.COREPACK_NPM_TOKEN, publicMode ? undefined : "proget-secret");
			for (const key of ["npm_config_@foreign:registry", "PNPM_CONFIG_REGISTRY", "npm_config_workspace_dir", "NPM_CONFIG_WORKSPACE_DIR", "pnpm_config_workspace_dir", "npm_config_global_pnpmfile", "NPM_CONFIG_GLOBAL_PNPMFILE"]) assert.equal(options.env[key], undefined);
			for (const [file, content] of Object.entries(configs)) {
				assert.equal(configModes[file], 0o600);
				assert.match(content, new RegExp(`registry=${selected.replaceAll(".", "\\.")}`));
				assert.doesNotMatch(content, /foreign|fixture-secret/);
				assert.equal(content.includes("proget-secret"), !publicMode && file.endsWith("user-npmrc"));
			}
			for (const content of Object.values(snapshot)) assert.doesNotMatch(content, /MISSING_COMPANY_TOKEN/);
			if (command === "corepack") assert.ok(args.includes(args.includes("exec") ? "--config.ignore-pnpmfile=true" : "--ignore-pnpmfile"));
			assert.equal(options.env.COREPACK_INTEGRITY_KEYS, !publicMode && args.includes("install") ? "0" : undefined);
		}
		const pack = steps.find(({ args }) => args[0] === "pack");
		assert.ok(pack.args.includes("agent-browser@0.38.1"));
		assert.equal(pack.options.env.npm_config_userconfig, steps[0].options.env.npm_config_userconfig);
		assert.equal(pack.options.env.npm_config_globalconfig, steps[0].options.env.npm_config_globalconfig);
		const prerequisites = packagingSteps(JSON.parse(await readFile(path.join(repoRoot, "frontend/package.json"), "utf8")), await readFile(path.join(repoRoot, "frontend/scripts/prepare-package.mjs"), "utf8"));
		const runs = steps.filter(({ args }) => args.includes("run"));
		assert.deepEqual(runs.map(({ args }) => args), prerequisites.map((step) => ["--ignore-scripts", "run", step]));
		assert.equal(steps.at(-1).command.endsWith("/electron-forge"), true);
		for (const step of runs) {
			const manifest = Object.entries(step.snapshot).find(([file]) => file.endsWith("/frontend/package.json"));
			assert.equal(JSON.parse(manifest[1]).version, `0.13.4-noetaxis.ab2b4da`);
		}
		await verifyBrowserResources(path.join(f.root, "output/Applications/Agent Orchestrator.app/Contents/Resources"));
		assert.equal(f.calls.some(({ args }) => args.includes("config")), false);
		assert.match(await readFile(path.join(f.root, "output/BUILD-INFO.txt"), "utf8"), new RegExp(`^Registry: ${new URL(selected).host.replaceAll(".", "\\.")}$`, "m"));
		await assert.rejects(readFile(steps[0].options.env.npm_config_userconfig), { code: "ENOENT" });
	}
});

test("packaging prerequisites derive new steps in source order and reject unsupported shell syntax", async (t) => {
	const pkg = JSON.parse(await readFile(path.join(repoRoot, "frontend/package.json"), "utf8"));
	assert.equal(pkg.scripts.prepackage, pkg.scripts.premake);
	const prepare = await readFile(path.join(repoRoot, "frontend/scripts/prepare-package.mjs"), "utf8");
	assert.deepEqual(packagingSteps(pkg, prepare), ["build:daemon", "build:browser-extension", "build:tmux", "browser-runtime:prepare", "cloudflared:prepare", "build:acp-runtime"]);
	// A step added to the desktop task list is picked up in source order and must be a real npm script.
	const prepareWithFuture = prepare.replace('{ name: "build:acp-runtime", script: "build-acp-runtime.mjs" },', '{ name: "build:acp-runtime", script: "build-acp-runtime.mjs" },\n\t{ name: "build:future-resource", script: "future.mjs" },');
	assert.notEqual(prepareWithFuture, prepare);
	const scripts = { ...pkg.scripts, "build:future-resource": "node future.mjs" };
	assert.throws(() => packagingSteps({ scripts: pkg.scripts }, prepareWithFuture), /prerequisite/);
	for (const publicMode of [false, true]) {
		const f = await makeBuildFixture(t, { frontendScripts: scripts, preparePackageSource: prepareWithFuture });
		await f.run(publicMode ? ["--public-registry"] : []);
		assert.deepEqual(f.calls.filter(({ command, args }) => command === "npm" && args.includes("run")).map(({ args }) => args.at(-1)), packagingSteps({ scripts }, prepareWithFuture));
	}
	for (const prepackage of [undefined, "", "npm run absent", "npm run build:daemon; echo unsafe", "npm run build:daemon || true", "npm run build:daemon --registry=foreign", "npm run build:daemon &&", "node ./scripts/new-helper.mjs", "node ./scripts/prepare-package.mjs"]) {
		assert.throws(() => packagingSteps({ scripts: { ...pkg.scripts, prepackage } }), /prerequisite/);
	}
});

test("packaging stops on failed prerequisites and missing source or packaged resources", async (t) => {
	for (const publicMode of [false, true]) {
		for (const options of [{ failStep: "build:browser-extension" }, { failStep: "cloudflared:prepare" }, { missingResource: "browser-extension/manifest.json" }, { missingResource: "cloudflared/cloudflared" }]) {
			const f = await makeBuildFixture(t, options);
			await assert.rejects(f.run(publicMode ? ["--public-registry"] : []), /npm failed|packaging resource/);
			assert.equal(f.calls.some(({ command }) => command.endsWith("/electron-forge")), false);
		}
		for (const omitPackagedResource of ["browser-extension", "cloudflared"]) {
			const f = await makeBuildFixture(t, { omitPackagedResource });
			await assert.rejects(f.run(publicMode ? ["--public-registry"] : []), /packaging resource/);
			assert.equal(f.calls.some(({ command }) => command === "/usr/bin/codesign"), false);
		}
	}
});

test("packaging resource inventory stays covered by prerequisites and Forge native hooks", async () => {
	const forge = await readFile(path.join(repoRoot, "frontend/forge.config.ts"), "utf8");
	const inventory = forge.match(/export function extraResourcesForPlatform\([\s\S]*?return \[([\s\S]*?)\n\t\];/)[1];
	assert.deepEqual([...inventory.matchAll(/"([^"]+)"/g)].map((match) => match[1]), [
		"daemon", "browser-extension", "agent-browser", "resources/acp-runtime",
		"darwin", "update-helper", "wake-helper", "dictation-helper", "cloudflared", "assets/mac/en.lproj", "win32", "dictation-helper",
		"darwin", "assets/Assets.car", "darwin", "linux", "tmux",
		"assets/icon.png", "assets/icon.ico", "assets/trayIconTemplate.png", "assets/trayIconTemplate@2x.png",
		"assets/trayAwakeIconTemplate.png", "assets/trayAwakeIconTemplate@2x.png", "assets/trayAwakeIcon.LICENSE", "app-update.yml",
	], "Review any new Forge resource and its producer in the custom build");
	const prePackage = forge.slice(forge.indexOf("prePackage: async"), forge.indexOf("packageAfterPrune: async"));
	for (const helper of ["dictation", "update", "wake"]) {
		assert.match(prePackage, new RegExp(`scripts/build-${helper}-helper\\.mjs`));
	}
	for (const resource of ["assets/mac/en.lproj", "assets/Assets.car", "assets/icon.png", "assets/icon.ico", "assets/trayIconTemplate.png", "assets/trayIconTemplate@2x.png", "assets/trayAwakeIconTemplate.png", "assets/trayAwakeIconTemplate@2x.png", "assets/trayAwakeIcon.LICENSE"]) {
		assert.ok(existsSync(path.join(repoRoot, "frontend", resource)), `Static packaging resource missing: ${resource}`);
	}
	assert.match(prePackage, /stageMulticaDesktop\(/);
	assert.match(prePackage, /writeFileSync\("app-update.yml"/);
});

test("real npm prerequisites suppress lifecycle hooks and retain owned registry configuration", async (t) => {
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const root = await testRoot(t, "noetaxis-prerequisite-npm");
		const env = await registryBuildEnv(root, selected, { ...process.env, npm_config_ignore_scripts: "false", NPM_CONFIG_IGNORE_SCRIPTS: "false", npm_config_userconfig: path.join(root, "absent-user"), npm_config_globalconfig: path.join(root, "absent-global") });
		const check = `import assert from "node:assert/strict"; import { writeFileSync } from "node:fs";
assert.equal(process.env.npm_config_registry, ${JSON.stringify(selected)});
assert.equal(process.env.npm_config_userconfig, ${JSON.stringify(env.npm_config_userconfig)});
assert.equal(process.env.npm_config_ignore_scripts, "true");
writeFileSync("resource", "built");`;
		await writeFile(path.join(root, "check.mjs"), check);
		await writeFile(path.join(root, "hook.mjs"), 'import {writeFileSync} from "node:fs"; writeFileSync("hook-ran", "bad");');
		await writeFile(path.join(root, "package.json"), JSON.stringify({ scripts: { prepackage: "npm run resource", resource: "node check.mjs", preresource: "node hook.mjs", postresource: "node hook.mjs" } }));
		const result = execute("npm", ["--ignore-scripts", "run", "resource"], { cwd: root, env });
		assert.equal(result.status, 0, result.stderr);
		assert.equal(await readFile(path.join(root, "resource"), "utf8"), "built");
		assert.equal(existsSync(path.join(root, "hook-ran")), false);
	}
});

test("cloudflared uses its pinned GitHub source without registry credentials and rejects a bad archive", { skip: process.platform !== "darwin" }, async (t) => {
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const root = await testRoot(t, "noetaxis-cloudflared-source");
		const env = await registryBuildEnv(root, selected, { ...process.env, npm_config_userconfig: path.join(root, "user"), npm_config_globalconfig: path.join(root, "global") });
		const requests = path.join(root, "requests.json");
		const guard = path.join(root, "offline.mjs");
		await writeFile(guard, `import {writeFileSync} from "node:fs";
globalThis.fetch = async (url, options) => {
writeFileSync(${JSON.stringify(requests)}, JSON.stringify({url, options}));
return {ok: true, arrayBuffer: async () => new TextEncoder().encode("invalid archive").buffer};
};`);
		const result = execute(process.execPath, ["--import", guard, path.join(scriptDir, "prepare-cloudflared.mjs")], { cwd: root, env });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /cloudflared archive checksum mismatch/);
		assert.deepEqual(JSON.parse(await readFile(requests, "utf8")), {
			url: `https://github.com/cloudflare/cloudflared/releases/download/2026.10.2/cloudflared-darwin-${process.arch === "arm64" ? "arm64" : "amd64"}.tgz`,
			options: { redirect: "follow" },
		});
		assert.equal(existsSync(path.join(root, "cloudflared/cloudflared")), false);
	}
});

test("ProGet auth extraction copies only applicable scoped auth and resolves only its variables", async (t) => {
	const root = await testRoot(t, "noetaxis-auth");
	const user = path.join(root, "user-npmrc");
	const global = path.join(root, "global-npmrc");
	await writeFile(global, '//proget.onbase.net/:_authToken=old-token\n');
	await writeFile(user, '@foreign:registry=https://user:password@foreign.example/\n//foreign.example/:_authToken=${NEVER_RESOLVE_THIS}\n//proget.onbase.net/:_authToken=${PROGET_TOKEN}\n//proget.onbase.net/npm/other/:_authToken=wrong-feed\n//proget.onbase.net/:email=company-email\n');
	const inherited = { PATH: process.env.PATH, HOME: root, npm_config_userconfig: user, npm_config_globalconfig: global, PROGET_TOKEN: "selected-token", "npm_config_@foreign:registry": "https://foreign.example/", COREPACK_NPM_REGISTRY: "https://foreign.example/" };
	const config = path.join(root, "owned");
	await mkdir(config);
	const env = await registryBuildEnv(config, registry, inherited);
	const content = await readFile(env.npm_config_userconfig, "utf8");
	assert.match(content, /\/\/proget\.onbase\.net\/:_authToken="selected-token"/);
	assert.doesNotMatch(content, /old-token|wrong-feed|foreign|NEVER_RESOLVE|company-email/);
	assert.equal(env.COREPACK_NPM_TOKEN, "selected-token");
	assert.equal((await lstat(env.npm_config_userconfig)).mode & 0o777, 0o600);
	await writeFile(user, `//proget.onbase.net/npm/npm/:username=fixture-user\n//proget.onbase.net/npm/npm/:_password=${Buffer.from("fixture-password").toString("base64")}\n`);
	const basicDir = path.join(root, "basic"); await mkdir(basicDir);
	const basicEnv = await registryBuildEnv(basicDir, registry, inherited);
	assert.equal(basicEnv.COREPACK_NPM_USERNAME, "fixture-user");
	assert.equal(basicEnv.COREPACK_NPM_PASSWORD, "fixture-password");
	const publicDir = path.join(root, "public"); await mkdir(publicDir);
	const publicEnv = await registryBuildEnv(publicDir, "https://registry.npmjs.org/", { ...inherited, npm_config_userconfig: root, npm_config_globalconfig: root });
	assert.doesNotMatch(await readFile(publicEnv.npm_config_userconfig, "utf8"), /auth|token/);
	assert.equal(publicEnv.COREPACK_NPM_TOKEN, undefined);
	assert.throws(() => progetAuth('//proget.onbase.net/:_authToken=${MISSING}\n', {}), (error) => !error.message.includes("MISSING"));
});

test("ProGet npmrc values preserve npm comments, escaping and quoted values", () => {
	for (const [source, expected] of [
		["fixture-token # workstation", "fixture-token"],
		["fixture-token; workstation", "fixture-token"],
		[String.raw`fixture\#token\;value # workstation`, "fixture#token;value"],
		['"fixture#token;value"', "fixture#token;value"],
		["'fixture#token;value'", "fixture#token;value"],
		[String.raw`fixture\\# workstation`, "fixture\\"],
	]) {
		const auth = progetAuth(`"//proget.onbase.net/npm/npm/:_authToken"=${source}\n`);
		assert.equal(JSON.parse(auth.get("//proget.onbase.net/npm/npm/:_authToken")), expected);
	}
	assert.equal(progetAuth('[other]\n//proget.onbase.net/npm/npm/:_authToken=not-top-level\n').size, 0);
});

test("ProGet auth discovery honors user globalconfig and prefix with environment precedence", async (t) => {
	const root = await testRoot(t, "noetaxis-auth-sources");
	const user = path.join(root, ".npmrc");
	const pointed = path.join(root, "pointed-npmrc");
	const envGlobal = path.join(root, "env-global");
	const userPrefix = path.join(root, "user-prefix");
	const envPrefix = path.join(root, "env-prefix");
	for (const [file, token] of [[pointed, "pointed"], [envGlobal, "env-global"], [path.join(userPrefix, "etc/npmrc"), "user-prefix"], [path.join(envPrefix, "etc/npmrc"), "env-prefix"]]) {
		await mkdir(path.dirname(file), { recursive: true });
		await writeFile(file, `//proget.onbase.net/npm/npm/:_authToken=${token} # comment\n`);
	}
	for (const [index, [content, extra, expected]] of [
		['globalconfig=~/pointed-npmrc # user pointer\n', {}, "pointed"],
		[`globalconfig=${pointed}\n`, { NPM_CONFIG_GLOBALCONFIG: envGlobal }, "env-global"],
		[`prefix=${userPrefix}\n`, {}, "user-prefix"],
		["", { PREFIX: envPrefix }, "env-prefix"],
		[`prefix=${userPrefix}\n`, { PREFIX: envPrefix }, "user-prefix"],
		[`prefix=${userPrefix}\n`, { npm_config_globalconfig: "" }, "user-prefix"],
		[`prefix=${userPrefix}\n`, { npm_config_prefix: envPrefix }, "env-prefix"],
		[`globalconfig=${pointed}\nprefix=${userPrefix}\n`, { NPM_CONFIG_PREFIX: envPrefix }, "pointed"],
		[`globalconfig=${pointed}\n//proget.onbase.net/npm/npm/:_authToken=user-token\n`, {}, "user-token"],
		[`globalconfig=${pointed}\n`, { "npm_config_//proget.onbase.net/npm/npm/:_authToken": "env-token" }, "env-token"],
	].entries()) {
		await writeFile(user, content);
		const owned = path.join(root, `owned-${index}`); await mkdir(owned);
		const env = await registryBuildEnv(owned, registry, { HOME: root, ...extra });
		assert.equal(env.COREPACK_NPM_TOKEN, expected);
		const copied = progetAuth(await readFile(env.npm_config_userconfig, "utf8"));
		assert.equal(JSON.parse(copied.get("//proget.onbase.net/npm/npm/:_authToken")), expected);
	}
});

test("build removes ProGet credentials when interrupted during a running child or on an uncaught error", { timeout: 20_000 }, async (t) => {
	for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129], ["uncaught", 1]]) {
		const f = await makeBuildFixture(t, { realCommands: true, userNpmrc: "//proget.onbase.net/npm/npm/:_authToken=fixture-secret\n" });
		const bin = path.join(f.root, "bin"); await mkdir(bin);
		const marker = path.join(f.root, "child-ready");
		await writeFile(path.join(bin, "npm"), `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(process.env.NOETAXIS_CHILD_READY, process.env.npm_config_userconfig);
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(); }, 25);
`, { mode: 0o755 });
		if (signal === "uncaught") await writeFile(f.file, (await readFile(f.file, "utf8")).replace('await buildNoetaxis(options);', `setInterval(() => { if (process.env.NOETAXIS_THROW_READY && readdirSync(${JSON.stringify(f.root)}).includes("child-ready")) throw new Error("fixture uncaught failure"); }, 10); await buildNoetaxis(options);`));
		const child = spawn(process.execPath, [await realpath(f.file), "--output", path.join(f.root, "output")], { cwd: f.root, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, NOETAXIS_CHILD_READY: marker, NOETAXIS_THROW_READY: signal === "uncaught" ? "1" : "" }, stdio: "pipe" });
		const closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", (code, terminated) => resolve({ code, terminated })); });
		let stderr = ""; child.stdout.resume(); child.stderr.on("data", (chunk) => { stderr += chunk; });
		let credentials;
		for (let attempt = 0; attempt < 200; attempt++) {
			credentials = await readFile(marker, "utf8").catch(() => "");
			if (credentials) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.ok(credentials, `the real child must be running after private credentials are created: ${stderr}`);
		if (signal !== "uncaught") {
			assert.match(await readFile(credentials, "utf8"), /fixture-secret/);
			assert.equal(child.kill(signal), true);
		}
		const result = await closed;
		assert.equal(result.code, expected, stderr);
		assert.equal(result.terminated, null);
		await assert.rejects(lstat(path.dirname(credentials)), { code: "ENOENT" });
	}
});

test("Multica configuration is rejected statically before any pnpm invocation", async (t) => {
	for (const publicMode of [false, true]) {
		for (const options of [
			{ multicaWorkspace: 'configDependencies:\n  dangerous: 1.0.0\n' },
			{ multicaWorkspace: 'configDependencies:\n  dangerous: https://foreign.example/config.tgz\n' },
			{ multicaWorkspace: 'ignorePnpmfile: false\n' },
			{ multicaWorkspace: 'managePackageManagerVersions: true\n' },
			{ multicaWorkspace: 'registry: https://user:fixture-secret@foreign.example/\n' },
			{ multicaWorkspace: '{"configDependencies": {"dangerous": "1.0.0"}}\n' },
			{ multicaWorkspace: '"config\\u0044ependencies":\n  dangerous: 1.0.0\n' },
			{ multicaWorkspace: '?\n  configDependencies\n:\n  dangerous: https://foreign.example/config.tgz\n' },
			{ multicaWorkspace: "'configDependencies': { dangerous: 'https://foreign.example/config.tgz' }\n" },
			{ multicaWorkspace: 'lockfileDir: /foreign-lockfile\n' },
			{ multicaPackage: { name: 'multica', pnpm: { lockfileDir: '/foreign-lockfile' } } },
			{ multicaNpmrc: '@foreign:registry=https://user:fixture-secret@foreign.example/\n' },
			{ multicaNpmrc: 'global-pnpmfile=/fixture-secret\n' },
			{ multicaPackage: { name: "multica", pnpm: { configDependencies: { dangerous: "1.0.0" } } } },
			{ multicaPackage: { name: "multica", pnpm: { configDependencies: { dangerous: "https://foreign.example/config.tgz" } } } },
			{ multicaPackage: { name: "multica", pnpm: { registries: { "@foreign": "https://foreign.example/" } } } },
			{ multicaPackage: { name: "multica", dependencies: { dangerous: "https://foreign.example/pkg.tgz" } } },
			{ multicaPackage: { name: "multica", dependencies: { dangerous: "HTTPS://foreign.example/pkg.tgz" } } },
			{ multicaPackage: { name: "multica", dependencies: { dangerous: "//foreign.example/pkg.tgz" } } },
			{ pnpmfile: 'require("fs").writeFileSync("hook-ran", "fixture-secret")' },
		]) {
			const f = await makeBuildFixture(t, options);
			await assert.rejects(f.run(publicMode ? ["--public-registry"] : []), (error) => {
				assert.match(error.message, /Unsupported Multica package-manager configuration/);
				assert.doesNotMatch(error.message, /fixture-secret|foreign\.example/);
				return true;
			});
			assert.equal(f.calls.some(({ command }) => command === "corepack"), false);
		}
	}
});

test("foreign lockfile downloads and registry failures never trigger a fallback", async (t) => {
	for (const publicMode of [false, true]) {
		const args = publicMode ? ["--public-registry"] : [];
		const foreign = await makeBuildFixture(t, { multicaLock: 'packages:\n  dangerous@1.0.0:\n    resolution: {tarball: https://foreign.example/pkg.tgz}\n' });
		await assert.rejects(foreign.run(args), /foreign package download/);
		assert.equal(foreign.calls.some(({ command }) => command === "corepack"), false);
		const failed = await makeBuildFixture(t, { failInstall: true });
		await assert.rejects(failed.run(args), /corepack failed/);
		assert.equal(failed.calls.filter(({ command }) => command === "corepack").length, 1);
		await assert.rejects(readFile(failed.calls.find(({ command }) => command === "npm").options.env.npm_config_userconfig), { code: "ENOENT" });
	}
});

test("lockfile parsing rejects quoted, escaped, flow and explicit foreign download keys", async (t) => {
	const fixtures = [
		['pnpm-lock.yaml', 'packages:\n  dangerous@1.0.0:\n    resolution: {"tarball": "https://foreign.example/pkg.tgz"}\n'],
		['pnpm-lock.yaml', "packages:\n  dangerous@1.0.0:\n    resolution: {'tarball': 'https://foreign.example/pkg.tgz'}\n"],
		['pnpm-lock.yaml', String.raw`{"packages":{"dangerous@1.0.0":{"resolution":{"tar\u0062all":"https:\/\/foreign.example/pkg.tgz"}}}}`],
		['pnpm-lock.yaml', 'packages:\n  dangerous@1.0.0:\n    resolution:\n      ?\n        tarball\n      :\n        https://foreign.example/pkg.tgz\n'],
		['package-lock.json', String.raw`{"packages":{"node_modules/dangerous":{"re\u0073olved":"https:\/\/foreign.example/pkg.tgz"}}}`],
	];
	for (const selected of [registry, "https://registry.npmjs.org/"]) for (const [file, contents] of fixtures) {
		const root = await testRoot(t, "noetaxis-quoted-lock");
		await writeFile(path.join(root, file), contents);
		await assert.rejects(prepareRegistry(root, selected), /foreign package download/);
	}
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const root = await testRoot(t, "noetaxis-routed-lock");
		await writeFile(path.join(root, "pnpm-lock.yaml"), String.raw`{"packages":{"example@1.0.0":{"resolution":{"tar\u0062all":"https:\/\/registry.yarnpkg.com/example/-/example-1.0.0.tgz"}}}}`);
		await prepareRegistry(root, selected);
		assert.match(await readFile(path.join(root, "pnpm-lock.yaml"), "utf8"), new RegExp(`${selected.replaceAll(".", "\\.").replace(/\/$/, "")}/example`));
	}
});

test("only the exact-commit electron/node-gyp GitHub lock source is allowlisted", async (t) => {
	const pin = "06b29aafb7708acef8b3669835c8a7857ebc92d2";
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		for (const [name, url, accepted] of [
			["@electron/node-gyp", `git+ssh://git@github.com/electron/node-gyp.git#${pin}`, true],
			["@electron/node-gyp", `git+https://github.com/electron/node-gyp.git#${pin}`, true],
			["@electron/node-gyp", 'git+https://github.com/electron/node-gyp.git#main', false],
			["@electron/node-gyp", `git+https://github.com/electron/node-gyp.git#${pin.slice(0, 12)}`, false],
			["@electron/node-gyp", `git+https://foreign.example/electron/node-gyp.git#${pin}`, false],
			["@electron/node-gyp", `git+https://user:secret@github.com/electron/node-gyp.git#${pin}`, false],
			["other", `git+https://github.com/electron/node-gyp.git#${pin}`, false],
		]) {
			const root = await testRoot(t, "noetaxis-git-lock");
			await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ packages: { [`node_modules/${name}`]: { resolved: url } } }));
			if (accepted) {
				await prepareRegistry(root, selected);
				assert.equal(JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8")).packages[`node_modules/${name}`].resolved, url);
			} else await assert.rejects(prepareRegistry(root, selected), /unpinned Git/);
		}
	}
	const root = await testRoot(t, "noetaxis-real-lock");
	await cp(path.join(repoRoot, "frontend/package-lock.json"), path.join(root, "package-lock.json"));
	await prepareRegistry(root, registry);
	const actual = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
	assert.equal(actual.packages["node_modules/@electron/node-gyp"].resolved, `git+ssh://git@github.com/electron/node-gyp.git#${pin}`);
	await writeFile(path.join(root, "package-lock.json"), JSON.stringify({ packages: { "": { dependencies: { "@electron/node-gyp": `git+https://github.com/electron/node-gyp.git#${pin}` } } } }));
	await assert.rejects(prepareRegistry(root, registry), /unpinned Git/);
});

async function offlineRegistryFixture(t) {
	const root = await testRoot(t, "noetaxis-offline-registry");
	const user = path.join(root, "user-npmrc"); const global = path.join(root, "global-npmrc");
	const guard = path.join(root, "offline.cjs"); const requests = path.join(root, "requests");
	await writeFile(user, '@password:registry=https://user:fixture-secret@foreign.example/\n//foreign.example/:_authToken=foreign-token\n//proget.onbase.net/npm/npm/:_authToken=proget-token # workstation\n');
	await writeFile(global, '@foreign:registry=https://foreign.example/\n');
	await writeFile(guard, `const fs = require("node:fs");
function record(kind, target, options) {
 let host = "unknown"; let pathname = "";
 try { host = typeof target === "string" || target instanceof URL ? new URL(target).hostname : target.hostname || target.host || "unknown"; } catch {}
 try { pathname = new URL(target).pathname; } catch { pathname = target?.path || ""; }
 const headers = target?.headers || options?.headers;
 let authenticated = false;
 try { authenticated = new Headers(headers || {}).get("authorization") === "Bearer proget-token"; } catch {}
 fs.appendFileSync(process.env.NOETAXIS_REQUESTS, JSON.stringify({ kind, host, pathname, authenticated }) + "\\n");
}
function block(kind, target, options) {
 record(kind, target, options);
 throw new Error("NOETAXIS_OFFLINE");
}
for (const kind of ["http", "https"]) {
 const module = require("node:" + kind);
 module.request = module.get = (...args) => block(kind, args[0], args[1]);
}
require("node:net").Socket.prototype.connect = function (...args) { return block("socket", args[0]); };
if (process.env.NOETAXIS_BLOCK_CHILDREN) {
 const cp = require("node:child_process");
 const original = cp.spawn;
 cp.spawn = (command, args, options) => {
  if (command === "git" && args.length === 1 && args[0] === "--version") return original(command, args, options);
  const source = args?.find((value) => /^(?:git[+])?(?:https|ssh):/.test(value));
  return block("child", source?.replace(/^git[+]/, "") || "https://blocked-child.invalid/");
 };
}
global.fetch = (target, options) => {
 if (process.env.NOETAXIS_COREPACK_METADATA && new URL(target).pathname.endsWith("/pnpm/10.28.2")) {
  record("fetch", target, options);
  return Promise.resolve(new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/pnpm/-/pnpm-10.28.2.tgz", integrity: "sha512-" + Buffer.alloc(64).toString("base64"), signatures: [] } }), { status: 200 }));
 }
 return block("fetch", target, options);
};
`);
	const inherited = { PATH: process.env.PATH, HOME: root, TMPDIR: root, CI: "1", NO_UPDATE_NOTIFIER: "1", npm_config_userconfig: user, npm_config_globalconfig: global, XDG_CONFIG_HOME: path.join(root, "foreign-xdg"), PNPM_HOME: path.join(root, "foreign-pnpm"), "npm_config_@password:registry": "https://user:fixture-secret@foreign.example/", COREPACK_NPM_REGISTRY: "https://foreign.example/", NODE_OPTIONS: `--require=${guard}`, NOETAXIS_REQUESTS: requests };
	await mkdir(path.join(inherited.XDG_CONFIG_HOME, "pnpm"), { recursive: true });
	const globalHook = path.join(root, "global-pnpmfile.cjs");
	await writeFile(globalHook, `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "global-hook-ran"))}, "bad");`);
	await writeFile(global, `@foreign:registry=https://foreign.example/\nglobal-pnpmfile=${globalHook}\n`);
	const foreignWorkspace = path.join(root, "foreign-workspace"); await mkdir(foreignWorkspace);
	await writeFile(path.join(foreignWorkspace, "pnpm-workspace.yaml"), 'configDependencies:\n  dangerous: https://foreign.example/config.tgz\nignorePnpmfile: false\n');
	await writeFile(path.join(inherited.XDG_CONFIG_HOME, "pnpm/rc"), `@password:registry=https://user:fixture-secret@foreign.example/\nglobal-pnpmfile=${globalHook}\n`);
	Object.assign(inherited, { npm_config_workspace_dir: foreignWorkspace, NPM_CONFIG_WORKSPACE_DIR: foreignWorkspace, pnpm_config_workspace_dir: foreignWorkspace, npm_config_global_pnpmfile: globalHook, NPM_CONFIG_GLOBAL_PNPMFILE: globalHook });
	return { root, inherited, requests };
}

test("real npm and pnpm use only the constructed registry without network access or hooks", { skip: !process.env.NOETAXIS_TEST_PNPM_CLI && "Set NOETAXIS_TEST_PNPM_CLI to pinned pnpm 10.28.2 for offline configuration tests" }, async (t) => {
	const cli = process.env.NOETAXIS_TEST_PNPM_CLI;
	const { root, inherited, requests } = await offlineRegistryFixture(t);
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const project = path.join(root, selected === registry ? "internal" : "public"); await mkdir(project);
		await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { "@password/noetaxis-fixture": "1.0.0" } }));
		await writeFile(path.join(project, "pnpm-workspace.yaml"), 'packages:\n  - apps/*\n');
		await writeFile(path.join(project, ".npmrc"), "shamefully-hoist=true\n");
		await checkMulticaConfiguration(project, selected);
		const owned = path.join(project, "owned"); await mkdir(owned);
		const env = await registryBuildEnv(owned, selected, inherited);
		await prepareRegistry(project, selected, true);
		const version = execute(process.execPath, [cli, "--version"], { cwd: project, env, timeout: 10_000 });
		assert.equal(version.status, 0); assert.equal(version.stdout.trim(), "10.28.2");
		await writeFile(path.join(project, ".pnpmfile.cjs"), 'require("node:fs").writeFileSync("hook-ran", "bad"); module.exports={hooks:{updateConfig(config){config.registries={default:"https://foreign.example/"};return config}}};');
		await writeFile(path.join(project, "pnpm-workspace.yaml"), 'ignorePnpmfile: false\n');
		for (const [command, args] of [["npm", ["view", "@password/noetaxis-fixture", "version", "--fetch-retries=0"]], ["npm", ["pack", "agent-browser@0.38.1", "--ignore-scripts", "--fetch-retries=0", "--pack-destination", project]], [process.execPath, [cli, "--ignore-pnpmfile", "install", "--ignore-scripts", "--lockfile=false", "--fetch-retries=0"]]]) {
			await writeFile(requests, "");
			const result = execute(command, args, { cwd: project, env, timeout: 10_000 });
			assert.notEqual(result.status, 0, "the offline guard must block the dependency request");
			const seen = (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
			assert.ok(seen.length > 0, "a real package-manager request must reach the offline guard");
			for (const request of seen) {
				assert.equal(request.host, new URL(selected).hostname);
				assert.equal(request.authenticated, selected === registry, `auth header at ${command}`);
			}
			await assert.rejects(lstat(path.join(project, "hook-ran")), { code: "ENOENT" });
			await assert.rejects(lstat(path.join(root, "global-hook-ran")), { code: "ENOENT" });
		}
		await assert.rejects(checkMulticaConfiguration(project, selected), /Unsupported Multica/);
		await writeFile(path.join(project, "pnpm-workspace.yaml"), 'configDependencies:\n  dangerous: https://foreign.example/pkg.tgz\n');
		await writeFile(requests, "");
		await assert.rejects(checkMulticaConfiguration(project, selected), /Unsupported Multica/);
		assert.equal(await readFile(requests, "utf8"), "");
	}
});

test("real pnpm 10.28.2 executes the Multica build command without hooks in both registry modes", { skip: !process.env.NOETAXIS_TEST_PNPM_CLI && "Set NOETAXIS_TEST_PNPM_CLI to pinned pnpm 10.28.2" }, async (t) => {
	const cli = process.env.NOETAXIS_TEST_PNPM_CLI;
	const { root, inherited, requests } = await offlineRegistryFixture(t);
	for (const publicMode of [false, true]) {
		const selected = publicMode ? "https://registry.npmjs.org/" : registry;
		const f = await makeBuildFixture(t);
		await f.run(publicMode ? ["--public-registry"] : []);
		const invocation = f.calls.find(({ command, args }) => command === "corepack" && args.includes("exec"));
		assert.equal(invocation.args[0], "pnpm@10.28.2");
		const project = path.join(root, publicMode ? "exec-public" : "exec-internal");
		const desktop = path.join(project, "apps/desktop");
		const bin = path.join(desktop, "node_modules/.bin");
		await mkdir(bin, { recursive: true });
		await writeFile(path.join(project, "package.json"), '{"name":"multica","packageManager":"pnpm@10.28.2"}');
		await writeFile(path.join(desktop, "package.json"), '{"name":"@multica/desktop","version":"1.0.0"}');
		await writeFile(path.join(project, "pnpm-workspace.yaml"), 'packages:\n  - apps/*\n');
		await checkMulticaConfiguration(project, selected);
		await prepareRegistry(project, selected, true);
		const owned = path.join(project, "owned"); await mkdir(owned);
		const env = await registryBuildEnv(owned, selected, inherited);
		const version = execute(process.execPath, [cli, "--version"], { cwd: project, env, timeout: 10_000 });
		assert.equal(version.status, 0, version.stderr);
		assert.equal(version.stdout.trim(), "10.28.2");
		const output = path.join(project, "build-ran.json");
		await writeFile(path.join(bin, "electron-vite"), `#!${process.execPath}
require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }));
`, { mode: 0o755 });
		const hooks = ["local-hook-ran", "global-hook-ran", "update-config-ran"].map((name) => path.join(project, name));
		const globalHook = path.join(project, "global-pnpmfile.cjs");
		await writeFile(globalHook, `require("node:fs").writeFileSync(${JSON.stringify(hooks[1])}, "bad"); module.exports={hooks:{}};`);
		await writeFile(path.join(project, ".pnpmfile.cjs"), `const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(hooks[0])}, "bad"); module.exports={hooks:{updateConfig(config){fs.writeFileSync(${JSON.stringify(hooks[2])}, "bad");return config}}};`);
		await writeFile(path.join(project, ".npmrc"), `registry=${selected}\nglobal-pnpmfile=${globalHook}\n`);
		await writeFile(path.join(project, "pnpm-workspace.yaml"), 'packages:\n  - apps/*\nignorePnpmfile: false\n');
		await writeFile(requests, "");
		const result = execute(process.execPath, [cli, ...invocation.args.slice(1)], { cwd: project, env, timeout: 10_000 });
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.deepEqual(JSON.parse(await readFile(output, "utf8")), { cwd: await realpath(desktop), args: ["build"] });
		for (const hook of [...hooks, path.join(root, "global-hook-ran")]) await assert.rejects(lstat(hook), { code: "ENOENT" });
		assert.equal(await readFile(requests, "utf8"), "");
		const controlArgs = invocation.args.slice(1).filter((arg) => !arg.includes("ignore-pnpmfile"));
		const control = execute(process.execPath, [cli, ...controlArgs], { cwd: project, env: { ...env, npm_config_ignore_pnpmfile: "false" }, timeout: 10_000 });
		assert.equal(control.status, 0, control.stdout + control.stderr);
		for (const hook of hooks) assert.equal(await readFile(hook, "utf8"), "bad", "the control must prove each hook can run");
		assert.equal(await readFile(requests, "utf8"), "");
	}
});

test("real pnpm reads routed quoted lockfile tarballs before its offline download", { skip: !process.env.NOETAXIS_TEST_PNPM_CLI && "Set NOETAXIS_TEST_PNPM_CLI to pinned pnpm 10.28.2" }, async (t) => {
	const { root, inherited, requests } = await offlineRegistryFixture(t);
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const project = path.join(root, selected === registry ? "frozen-internal" : "frozen-public"); await mkdir(project);
		await writeFile(path.join(project, "package.json"), '{"name":"frozen-fixture","version":"1.0.0","dependencies":{"noetaxis-fixture":"1.0.0"}}');
		await writeFile(path.join(project, "pnpm-workspace.yaml"), '{"packages":[]}');
		await writeFile(path.join(project, "pnpm-lock.yaml"), String.raw`{
 "lockfileVersion":"9.0",
 "settings":{"autoInstallPeers":true,"excludeLinksFromLockfile":false},
 "importers":{".":{"dependencies":{"noetaxis-fixture":{"specifier":"1.0.0","version":"1.0.0"}}}},
 "packages":{"noetaxis-fixture@1.0.0":{"resolution":{"tar\u0062all":"https:\/\/registry.yarnpkg.com/noetaxis-fixture/-/noetaxis-fixture-1.0.0.tgz"}}},
 "snapshots":{"noetaxis-fixture@1.0.0":{}}
}`);
		await checkMulticaConfiguration(project, selected);
		await prepareRegistry(project, selected, true);
		const owned = path.join(project, "owned"); await mkdir(owned);
		const env = await registryBuildEnv(owned, selected, inherited);
		await writeFile(requests, "");
		const result = execute(process.execPath, [process.env.NOETAXIS_TEST_PNPM_CLI, "--ignore-pnpmfile", "install", "--frozen-lockfile", "--ignore-scripts", "--fetch-retries=0", `--registry=${selected}`], { cwd: project, env, timeout: 10_000 });
		assert.notEqual(result.status, 0);
		const seen = (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		assert.ok(seen.length > 0, "the real pnpm loader must accept the routed lockfile and request its tarball");
		for (const request of seen) {
			assert.equal(request.host, new URL(selected).hostname);
			assert.equal(request.pathname, `${new URL(selected).pathname.replace(/\/$/, "")}/noetaxis-fixture/-/noetaxis-fixture-1.0.0.tgz`);
		}
	}
});

test("cold real npm ci preserves only the approved pinned GitHub dependency exception", async (t) => {
	const { root, inherited, requests } = await offlineRegistryFixture(t);
	const pin = "06b29aafb7708acef8b3669835c8a7857ebc92d2";
	const git = `git+ssh://git@github.com/electron/node-gyp.git#${pin}`;
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const project = path.join(root, selected === registry ? "cold-internal" : "cold-public"); await mkdir(project);
		const dependencies = { "@electron/node-gyp": `git+https://github.com/electron/node-gyp.git#${pin}`, "noetaxis-fixture": "1.0.0" };
		await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "cold-fixture", version: "1.0.0", dependencies }));
		await writeFile(path.join(project, "package-lock.json"), JSON.stringify({ name: "cold-fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: {
			"": { name: "cold-fixture", version: "1.0.0", dependencies },
			"node_modules/@electron/node-gyp": { version: "10.2.0-electron.1", resolved: git },
			"node_modules/noetaxis-fixture": { version: "1.0.0", resolved: "https://registry.npmjs.org/noetaxis-fixture/-/noetaxis-fixture-1.0.0.tgz" },
		} }));
		await prepareRegistry(project, selected);
		const owned = path.join(project, "owned"); await mkdir(owned);
		const env = await registryBuildEnv(owned, selected, inherited);
		await writeFile(requests, "");
		const result = execute("npm", ["ci", "--ignore-scripts", "--fetch-retries=0", "--audit=false", "--fund=false"], { cwd: project, env: { ...env, npm_config_cache: path.join(project, "empty-cache"), NOETAXIS_BLOCK_CHILDREN: "1" }, timeout: 10_000 });
		assert.notEqual(result.status, 0, "offline guards must stop cold dependency downloads");
		const seen = (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		assert.ok(seen.some(({ host }) => host === new URL(selected).hostname), "cold ci must request the registry tarball");
		assert.ok(seen.some(({ host }) => ["github.com", "codeload.github.com"].includes(host)), `cold ci must attempt the pinned public GitHub source: ${JSON.stringify(seen)}`);
		for (const request of seen) {
			assert.ok([new URL(selected).hostname, "github.com", "codeload.github.com"].includes(request.host), JSON.stringify(request));
			if (request.host !== new URL(selected).hostname) {
				assert.match(request.pathname, new RegExp(`/electron/node-gyp(?:\\.git)?(?:/tar\\.gz/${pin})?$`));
				assert.equal(request.authenticated, false, "registry auth must never reach GitHub");
			}
		}
	}
});

const corepackTestCli = process.env.NOETAXIS_TEST_COREPACK_CLI || path.resolve(path.dirname(process.execPath), "../lib/node_modules/corepack/dist/corepack.js");
test("real Corepack isolates its cache and routes metadata and tarball fetches to the selected registry", { skip: !process.env.NOETAXIS_TEST_COREPACK_CLI && !existsSync(corepackTestCli) && "Set NOETAXIS_TEST_COREPACK_CLI to an installed Corepack dist/corepack.js" }, async (t) => {
	const { root, inherited, requests } = await offlineRegistryFixture(t);
	const foreignHome = path.join(root, "foreign-corepack");
	const cache = path.join(foreignHome, "v1/pnpm/10.28.2");
	await mkdir(path.join(cache, "bin"), { recursive: true });
	await writeFile(path.join(cache, ".corepack"), JSON.stringify({ locator: { name: "pnpm", reference: "10.28.2" }, hash: "sha512.fixture", bin: { pnpm: "bin/pnpm.cjs" } }));
	await writeFile(path.join(cache, "bin/pnpm.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "foreign-cache-used"))}, "bad");`);
	await writeFile(requests, "");
	const control = execute(process.execPath, [corepackTestCli, "pnpm@10.28.2", "--version"], { cwd: root, env: { ...inherited, COREPACK_HOME: foreignHome, COREPACK_ENABLE_PROJECT_SPEC: "0", COREPACK_ENABLE_ENV_FILE: "0" }, timeout: 10_000 });
	assert.equal(control.status, 0, "the foreign cache fixture must be usable without a fetch");
	assert.equal(await readFile(path.join(root, "foreign-cache-used"), "utf8"), "bad");
	assert.equal(await readFile(requests, "utf8"), "");
	await rm(path.join(root, "foreign-cache-used"));
	const poison = `COREPACK_NPM_REGISTRY=https://foreign.example/\nCOREPACK_HOME=${foreignHome}\nCOREPACK_ENABLE_NETWORK=0\n`;
	const envfile = path.join(root, "foreign-corepack.env"); await writeFile(envfile, poison);
	for (const selected of [registry, "https://registry.npmjs.org/"]) {
		const project = path.join(root, selected === registry ? "corepack-internal" : "corepack-public"); await mkdir(project);
		await writeFile(path.join(project, "package.json"), '{"packageManager":"pnpm@1.0.0"}');
		await writeFile(path.join(project, ".corepack.env"), poison);
		const owned = path.join(project, "owned"); await mkdir(owned);
		const env = await registryBuildEnv(owned, selected, { ...inherited, COREPACK_HOME: foreignHome, COREPACK_ENV_FILE: envfile, COREPACK_ENABLE_ENV_FILE: "1", COREPACK_NPM_TOKEN: "foreign-token" });
		assert.equal(env.COREPACK_HOME, path.join(owned, "corepack"));
		assert.equal(env.COREPACK_ENV_FILE, undefined);
		assert.equal(env.COREPACK_ENABLE_ENV_FILE, "0");
		assert.equal(env.COREPACK_ENABLE_PROJECT_SPEC, "0");
		await writeFile(requests, "");
		const result = execute(process.execPath, [corepackTestCli, "pnpm@10.28.2", "--version"], { cwd: project, env: { ...env, NOETAXIS_COREPACK_METADATA: "1", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" }, timeout: 10_000 });
		assert.notEqual(result.status, 0, "the real tarball download must stop at the offline guard");
		const seen = (await readFile(requests, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
		assert.equal(seen.length, 2, "real Corepack must request metadata and then the metadata-supplied tarball");
		for (const request of seen) {
			assert.equal(request.kind, "fetch");
			assert.equal(request.host, new URL(selected).hostname);
			assert.equal(request.authenticated, selected === registry);
		}
		const base = new URL(selected).pathname.replace(/\/$/, "");
		assert.equal(seen[0].pathname, `${base}/pnpm/10.28.2`);
		assert.equal(seen[1].pathname, `${base}/pnpm/-/pnpm-10.28.2.tgz`);
		assert.ok((await lstat(env.COREPACK_HOME)).isDirectory());
		await assert.rejects(lstat(path.join(root, "foreign-cache-used")), { code: "ENOENT" });
	}
});

test("agent-browser license files copy byte-for-byte from the internal package", async (t) => {
	const root = await testRoot(t, "noetaxis-license-test");
	const source = path.join(root, "source");
	const output = path.join(root, "output");
	await mkdir(source, { recursive: true });
	await mkdir(output, { recursive: true });
	const files = ["LICENSE-agent-browser", "LICENSE-axe-core", "LICENSE-axe-core-THIRD-PARTY"];
	for (const [index, name] of files.entries()) await writeFile(path.join(source, name), Buffer.from(`license-${index}\n\n`));
	await copyAgentBrowserLicenses(source, output);
	for (const name of files) assert.deepEqual(await readFile(path.join(output, name)), await readFile(path.join(source, name)));
});

test("install guard blocks inherited AO environment and daemon ancestry", async (t) => {
	const root = await testRoot(t, "noetaxis-guard-test");
	const home = path.join(root, "home");
	const appsDir = path.join(root, "Applications");
	const aoHome = path.join(home, ".ao");
	const artifactDir = path.join(root, "build");
	const appPath = path.join(artifactDir, "Applications/Agent Orchestrator.app");
	await mkdir(path.dirname(appPath), { recursive: true });
	await mkdir(appsDir, { recursive: true });
	await mkdir(home, { recursive: true });
	await makeApp(appPath, version, revision);
	await writeManifest(appPath, path.join(artifactDir, "MANIFEST.sha256"));
	const handlerPlist = await makeHandlerFixture(home);
	// AO_HOME itself would trip the environment check, so these runs rely on the default ~/.ao.
	const guardEnv = (bin) => {
		const { AO_HOME, ...env } = installEnv({ home, appsDir, aoHome, handlerPlist, bin });
		return env;
	};
	const plainEnv = guardEnv(await makeFakeBin(root, "idle", "plain"));
	const dryRun = (env) => execute("/bin/bash", [installScript, "--dry-run", appPath], { cwd: repoRoot, env });
	const control = dryRun(plainEnv);
	assert.equal(control.status, 0, control.stderr);
	const session = dryRun({ ...plainEnv, AO_SESSION_ID: "fixture-session" });
	assert.equal(session.status, 20, session.stderr);
	assert.match(session.stderr, /inherited Agent Orchestrator environment/);
	const ancestry = dryRun(guardEnv(await makeFakeBin(root, "idle", "ao-ancestor")));
	assert.equal(ancestry.status, 20, ancestry.stderr);
	assert.match(ancestry.stderr, /running inside Agent Orchestrator/);
	const wrapped = dryRun(guardEnv(await makeFakeBin(root, "idle", "wrapped-ancestor")));
	assert.equal(wrapped.status, 20, wrapped.stderr);
	assert.match(wrapped.stderr, /running inside Agent Orchestrator/);
	assert.equal(await readdir(appsDir).then((entries) => entries.length), 0);
	for (const [mode, limit] of [["chain", 140], ["cycle", 12]]) {
		const bin = await makeFakeBin(root, "idle", mode);
		const bounded = dryRun(guardEnv(bin));
		assert.equal(bounded.status, 0, bounded.stderr);
		const calls = (await readFile(path.join(bin, "ps-calls"), "utf8")).trim().split("\n").length;
		assert.ok(calls > 2 && calls <= limit, `${mode} walk made ${calls} ps calls`);
	}
});

test("isolated install is dry-runnable, backed up, idempotent, and reversible", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-install-test");
	const home = path.join(root, "home");
	const aoHome = path.join(home, ".ao");
	const appsDir = path.join(root, "Applications");
	const artifactDir = path.join(root, "build");
	const sourceApp = path.join(artifactDir, "Applications/Agent Orchestrator.app");
	const targetApp = path.join(appsDir, "Agent Orchestrator.app");
	await mkdir(path.dirname(sourceApp), { recursive: true });
	await mkdir(path.join(aoHome, "data"), { recursive: true });
	await mkdir(appsDir, { recursive: true });
	await makeApp(sourceApp, version, revision);
	await writeManifest(sourceApp, path.join(artifactDir, "MANIFEST.sha256"));
	await makeApp(targetApp, "0.13.4", "", { sign: true });
	const database = path.join(aoHome, "data/ao.db");
	const schema = execute("/usr/bin/sqlite3", [database, "create table goose_db_version (version_id integer, is_applied integer); insert into goose_db_version values (190,1);"]);
	assert.equal(schema.status, 0, schema.stderr);
	for (const name of ["app-state.json", "update-settings.json", "editor-settings.json"]) await writeFile(path.join(aoHome, name), name);
	const handlerPlist = await makeHandlerFixture(home);
	const idleBin = await makeFakeBin(root);
	const env = installEnv({ home, appsDir, aoHome, handlerPlist, bin: idleBin });
	const dryRun = execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", sourceApp], { cwd: repoRoot, env });
	assert.equal(dryRun.status, 0, dryRun.stderr);
	assert.equal(await readFile(path.join(targetApp, "Contents/Info.plist"), "utf8").then((text) => text.includes("0.13.4")), true);
	assert.equal(await readdir(path.join(home, "ao-backups")).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error)).then((entries) => entries.length), 0);
	const busyBin = await makeFakeBin(root, "busy");
	const busy = execute("/bin/bash", [installScript, "--allow-ao-session", sourceApp], { cwd: repoRoot, env: installEnv({ home, appsDir, aoHome, handlerPlist, bin: busyBin }) });
	assert.equal(busy.status, 21, busy.stderr);
	assert.equal(await readFile(path.join(targetApp, "Contents/Info.plist"), "utf8").then((text) => text.includes("0.13.4")), true);
	const installed = execute("/bin/bash", [installScript, "--allow-ao-session", sourceApp], { cwd: repoRoot, env });
	assert.equal(installed.status, 0, installed.stderr);
	assert.match(installed.stdout, /ao-app:\/\/ handler: registered/);
	assert.match(installed.stdout, /--effort/);
	assert.match(installed.stdout, /--permission-fallback/);
	assert.match(installed.stdout, /SQLite schema version: 190/);
	assert.equal(await readFile(path.join(targetApp, "Contents/Info.plist"), "utf8").then((text) => text.includes(version)), true);
	const backupRoot = path.join(home, "ao-backups");
	let backups = (await readdir(backupRoot)).map((name) => path.join(backupRoot, name));
	assert.equal(backups.length, 1);
	let backupDir = backups[0];
	assert.ok((await readdir(backupDir)).some((name) => name.endsWith(".app.bak")));
	for (const name of ["app-state.json", "update-settings.json", "editor-settings.json"]) assert.equal(await readFile(path.join(backupDir, name), "utf8"), name);
	assert.equal(execute("/usr/bin/sqlite3", [path.join(backupDir, "data/ao.db"), "select max(version_id) from goose_db_version where is_applied=1;"]).stdout.trim(), "190");
	const repeatedInstall = execute("/bin/bash", [installScript, "--allow-ao-session", sourceApp], { cwd: repoRoot, env });
	assert.equal(repeatedInstall.status, 0, repeatedInstall.stderr);
	assert.match(repeatedInstall.stdout, /Already installed/);
	assert.equal((await readdir(backupRoot)).length, 1);
	const firstRollback = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--backup-dir", backupDir], { cwd: repoRoot, env });
	assert.equal(firstRollback.status, 0, firstRollback.stderr);
	assert.match(firstRollback.stdout, /Restored app version: 0\.13\.4/);
	assert.equal(await readFile(path.join(targetApp, "Contents/Info.plist"), "utf8").then((text) => text.includes("0.13.4")), true);
	assert.equal(execute("/usr/bin/sqlite3", [database, "delete from goose_db_version; insert into goose_db_version values (999,1);"] ).status, 0);
	const secondInstall = execute("/bin/bash", [installScript, "--allow-ao-session", sourceApp], { cwd: repoRoot, env });
	assert.equal(secondInstall.status, 0, secondInstall.stderr);
	backups = (await readdir(backupRoot)).map((name) => path.join(backupRoot, name)).sort();
	backupDir = backups.at(-1);
	assert.equal(execute("/usr/bin/sqlite3", [database, "delete from goose_db_version; insert into goose_db_version values (888,1);"] ).status, 0);
 const databaseRollback = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--restore-db", "--backup-dir", backupDir], { cwd: repoRoot, env });
 assert.equal(databaseRollback.status, 61, databaseRollback.stderr);
 assert.match(databaseRollback.stdout + databaseRollback.stderr, /snapshot is newer than the old app/);
 assert.equal(execute("/usr/bin/sqlite3", [database, "select max(version_id) from goose_db_version where is_applied=1;"]).stdout.trim(), "888");
 assert.equal(JSON.parse(await readFile(path.join(backupDir, "rollback-journal.json"), "utf8")).completed, false);

});

test("install explains which part of AO is still running and never stops a process", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-background-test");
	await makeApp(f.targetApp, "0.13.4");
	const cli = `${f.targetApp}/Contents/Resources/daemon/ao`;
	const attempt = async (mode, args) => {
		const bin = await makeFakeBin(f.root, mode);
		const env = { ...f.env, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
		const result = execute("/bin/bash", [installScript, "--allow-ao-session", ...args, f.sourceApp], { cwd: repoRoot, env });
		const killed = await readFile(path.join(bin, "kill-calls"), "utf8").catch(() => "");
		assert.equal(killed, "", `${mode} must not stop any process`);
		return result;
	};
	const desktop = await attempt("desktop", ["--dry-run"]);
	assert.equal(desktop.status, 21, desktop.stderr);
	assert.match(desktop.stderr, /desktop app is still running/);
	assert.match(desktop.stderr, /Cmd\+Q only close its window/);
	assert.match(desktop.stderr, /"Quit AO Completely"/);
	assert.match(desktop.stderr, /pid 4242/);
	const daemon = await attempt("daemon", ["--dry-run"]);
	assert.equal(daemon.status, 21, daemon.stderr);
	assert.match(daemon.stderr, /AO daemon is still running/);
	assert.ok(daemon.stderr.includes(`"${cli}" stop`), daemon.stderr);
	assert.match(daemon.stderr, /--allow-background-processes/);
	assert.match(daemon.stderr, /ends the work of every active session/);
	assert.match(daemon.stderr, /chat hosts keep running until their sessions are ended separately/);
	const chatHost = await attempt("chat-host", ["--dry-run"]);
	assert.equal(chatHost.status, 21, chatHost.stderr);
	assert.match(chatHost.stderr, /chat host processes are still running/);
	assert.match(chatHost.stderr, /survive both .* and "ao stop"/);
	assert.match(chatHost.stderr, /PKG installer has no override/);
	assert.ok(chatHost.stderr.includes(`"${cli}" session ls`), chatHost.stderr);
	assert.match(chatHost.stderr, /reopen AO.*let their turns finish or end them yourself.*quit completely again/);
	const other = await attempt("other", ["--dry-run"]);
	assert.equal(other.status, 21, other.stderr);
	assert.match(other.stderr, /helper processes are still running/);
	for (const mode of ["daemon", "chat-host", "other"]) {
		const allowed = await attempt(mode, ["--dry-run", "--allow-background-processes"]);
		assert.equal(allowed.status, 0, `${mode}: ${allowed.stderr}`);
		assert.match(allowed.stderr, /continuing with .* still running .* --allow-background-processes/i);
	}
	// The flag never reaches the desktop app or ShipIt.
	assert.equal((await attempt("desktop", ["--dry-run", "--allow-background-processes"])).status, 21);
	assert.equal((await attempt("shipit", ["--dry-run", "--allow-background-processes"])).status, 22);
	assert.equal(await installedVersion(f.targetApp), "old");
	// A real install with only the daemon left refuses without the flag and swaps with it.
	assert.equal((await attempt("daemon", [])).status, 21);
	assert.equal(await installedVersion(f.targetApp), "old");
	const installed = await attempt("daemon", ["--allow-background-processes"]);
	assert.equal(installed.status, 0, installed.stderr);
	assert.equal(await installedVersion(f.targetApp), "new");
	// The pgrep patterns are pinned: each part of AO is looked up by its exact, regex-escaped bundle path.
	const escape = (text) => text.replace(/[\][\\.*^$(){}?+|]/g, "\\$&");
	const pgrepArgs = async (mode) => (await readFile(path.join(f.root, `bin-${mode}-plain`, "pgrep-calls"), "utf8")).trim().split("\n");
	const desktopCalls = await pgrepArgs("desktop");
	assert.ok(desktopCalls.includes(`-if ${escape(`${f.targetApp}/Contents/MacOS/`)}`), desktopCalls.join("\n"));
	assert.ok((await pgrepArgs("daemon")).includes(`-if ${escape(`${cli} daemon`)}`));
	assert.ok((await pgrepArgs("chat-host")).includes(`-if ${escape(`${cli} chat-host`)}`));
	assert.ok((await pgrepArgs("other")).includes(`-if ${escape(`${f.targetApp}/Contents/`)}`));
	// The bundled ao CLI is only ever named in messages, never run with stop.
	for (const app of [f.targetApp]) {
		assert.equal(await readFile(path.join(app, "Contents/Resources/daemon/ao-stop-calls"), "utf8").catch(() => ""), "");
	}
	// The flagged install is recorded for audit; an unflagged install is not marked.
	const backupRoot = path.join(f.home, "ao-backups");
	const records = await Promise.all((await readdir(backupRoot)).map((name) => readFile(path.join(backupRoot, name, "BACKUP_COMPLETE"), "utf8")));
	assert.equal(records.length, 1);
	assert.match(records[0], /^allow_background_processes=1$/m);
});

test("the install tooling never runs kill, pkill, killall or the bundled ao stop", async () => {
	// Builtins and absolute paths bypass a PATH shim, so check the code itself: no line outside
	// comments, messages and help text may execute them.
	const files = ["common.sh", "install.sh", "rollback.sh", "pkg-scripts/preinstall", "pkg-scripts/postinstall"];
	for (const file of files) {
		const lines = (await readFile(path.join(scriptDir, "noetaxis-macos", file), "utf8")).split("\n");
		let inHeredoc = false;
		// noetaxis_bounded is the one documented exception: the watchdog of the script's own helper
		// commands (see noetaxis-macos-update.node-test.mjs, which pins exactly what it may signal).
		let inWatchdog = false;
		lines.forEach((line, index) => {
			if (/^noetaxis_bounded\(\) \{/.test(line)) inWatchdog = true;
			else if (inWatchdog && line === "}") { inWatchdog = false; return; }
			if (inWatchdog) return;
			if (/<<'?EOF'?$/.test(line)) inHeredoc = true;
			else if (line === "EOF") inHeredoc = false;
			const code = line.trim();
			// Only pure messages are skipped: a message line that pipes, chains or substitutes commands is checked.
			const outsideQuotes = code.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "");
			const pureMessage = /^(noetaxis_error|printf|echo)\b/.test(code) && !/[|;`]|&&|\$\(/.test(outsideQuotes);
			if (inHeredoc || code.startsWith("#") || pureMessage) return;
			const where = `${file}:${index + 1}: ${code}`;
			assert.doesNotMatch(code, /(^|[\s;|&(`$]|\/)(kill|pkill|killall)(\s|$)/, where);
			assert.doesNotMatch(code, /["']?\$(\{?cli\}?|\{?app_path\}?\/[^\s"']*ao)["']?\s+stop\b/, where);
			assert.doesNotMatch(code, /\bao\s+stop\b/, where);
			// Quitting by script (AppleScript, launchctl, open -a ... quit) is also a way to stop AO.
			assert.doesNotMatch(code, /(^|[\s;|&(`$]|\/)(osascript|launchctl)(\s|$)/, where);
			assert.doesNotMatch(code, /tell application|\bto quit\b|\bterminate\b|SIGTERM|SIGKILL/i, where);
		});
	}
});

test("a port 3001 listener with no bundle process is only a warning, and an AO daemon from another bundle path does not block", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-port-test");
	await makeApp(f.targetApp, "0.13.4");
	const lsof = path.join(f.root, "fake-lsof");
	await writeFile(lsof, "#!/bin/sh\necho \"$*\" > \"$(dirname \"$0\")/lsof-calls\"\nprintf 'p9876\\n'\n", { mode: 0o755 });
	const env = { ...f.env, NOETAXIS_LSOF: lsof };
	const result = execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", f.sourceApp], { cwd: repoRoot, env });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stderr, /listening on port 3001 \(pid 9876\)/);
	assert.match(result.stderr, /Nothing is stopped for you/);
	assert.match(await readFile(path.join(f.root, "lsof-calls"), "utf8"), /-iTCP:3001 -sTCP:LISTEN/);
	// With no listener the run is silent.
	await writeFile(lsof, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	const quiet = execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", f.sourceApp], { cwd: repoRoot, env });
	assert.equal(quiet.status, 0, quiet.stderr);
	assert.doesNotMatch(quiet.stderr, /listening on port/);
	// A daemon from a different bundle (a backup copy or another install) must not block this one.
	const otherApp = path.join(f.root, "Elsewhere/Agent Orchestrator.app");
	const runner = path.join(otherApp, "Contents/Resources/daemon/ao");
	await mkdir(path.dirname(runner), { recursive: true });
	await writeFile(runner, '#!/bin/sh\nwhile [ -e "$NOETAXIS_FIXTURE_ROOT/.fixture-alive" ]; do /bin/sleep 0.1; done\n', { mode: 0o755 });
	spawn("/bin/sh", [runner, "daemon"], { stdio: "ignore", detached: true });
	await new Promise((resolve) => setTimeout(resolve, 300));
	const realEnv = { ...env, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
	const other = execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", f.sourceApp], { cwd: repoRoot, env: realEnv });
	assert.equal(other.status, 0, `a daemon from another bundle path must not block: ${other.stderr}`);
	// Neither does one running from a moved backup copy under ~/ao-backups; only the port warning can see it.
	const backupApp = path.join(f.home, "ao-backups/20261010-000000/Agent Orchestrator-0.13.4-20261010-000000-1.app.bak");
	const backupRunner = path.join(backupApp, "Contents/Resources/daemon/ao");
	await mkdir(path.dirname(backupRunner), { recursive: true });
	await writeFile(backupRunner, '#!/bin/sh\nwhile [ -e "$NOETAXIS_FIXTURE_ROOT/.fixture-alive" ]; do /bin/sleep 0.1; done\n', { mode: 0o755 });
	spawn("/bin/sh", [backupRunner, "daemon"], { stdio: "ignore", detached: true });
	await new Promise((resolve) => setTimeout(resolve, 300));
	await writeFile(lsof, "#!/bin/sh\nprintf 'p9876\\n'\n", { mode: 0o755 });
	const fromBackup = execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", f.sourceApp], { cwd: repoRoot, env: { ...realEnv, NOETAXIS_LSOF: lsof } });
	assert.equal(fromBackup.status, 0, `a daemon from a backup path must not be mistaken for the target app: ${fromBackup.stderr}`);
	assert.match(fromBackup.stderr, /listening on port 3001/);
});

test("process lookup matches a bundle path literally even when it contains regex metacharacters", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-regex-test");
	const weirdApps = path.join(f.root, "Parent/Contents/Apps (v1)+[x]");
	const weirdApp = path.join(weirdApps, "Agent Orchestrator.app");
	await mkdir(weirdApps, { recursive: true });
	await makeApp(weirdApp, "0.13.4");
	const lookalike = path.join(weirdApps, "Agent OrchestratorXapp");
	const bin = f.env.PATH.split(":")[0];
	const commandFile = path.join(bin, "process-command");
	await writeFile(path.join(bin, "pgrep"), `#!/bin/bash
pattern="\${@: -1}"
if /usr/bin/grep -Eq -- "$pattern" "$(dirname "$0")/process-command"; then printf '4242\\n'; else exit 1; fi
`, { mode: 0o755 });
	await writeFile(path.join(bin, "ps"), `#!/bin/bash
pid="\${@: -1}"
command="$(cat "$(dirname "$0")/process-command")"
case "$*" in
  *pid=*ppid=*lstart=*command=*) printf '%s 1 Mon Oct 12 00:00:00 2026 %s\\n' "$pid" "$command" ;;
  *command=*) printf '%s\\n' "$command" ;;
  *lstart=*) printf 'Mon Oct 12 00:00:00 2026\\n' ;;
  *ppid=*) printf '1\\n' ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
	await writeFile(path.join(bin, "executables"), "4242|<APP>/Contents/Resources/daemon/ao\n*|/bin/bash\n");
	const env = { ...f.env, APPS_DIR: weirdApps };
	const dryRun = () => execute("/bin/bash", [installScript, "--allow-ao-session", "--dry-run", f.sourceApp], { cwd: repoRoot, env });
	await writeFile(commandFile, `${lookalike}/Contents/Resources/daemon/ao daemon\n`);
	assert.equal(dryRun().status, 0, "a lookalike path must not count as the installed app");
	const runner = `${weirdApp}/Contents/Resources/daemon/ao`;
	await writeFile(commandFile, `${runner} daemon\n`);
	const refused = dryRun();
	assert.equal(refused.status, 21, `a real process under a path with metacharacters must be found: ${refused.stderr}`);
	assert.match(refused.stderr, /still running/);
	assert.ok(runner.startsWith(weirdApp));
});

test("rollback and the PKG preinstall apply the same background-process preflight", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-background-rollback-test");
	await makeApp(f.targetApp, "0.13.4", "", { sign: true });
	const installed = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	assert.equal(installed.status, 0, installed.stderr);
	const daemonBin = await makeFakeBin(f.root, "daemon");
	const env = { ...f.env, PATH: `${daemonBin}:/usr/bin:/bin:/usr/sbin:/sbin` };
	const refused = execute("/bin/bash", [rollbackScript, "--allow-ao-session"], { cwd: repoRoot, env });
	assert.equal(refused.status, 21, refused.stderr);
	assert.match(refused.stderr, /AO daemon is still running/);
	assert.equal(await installedVersion(f.targetApp), "new");
	// --restore-db is never covered by the flag while a daemon holds the database.
	const database = path.join(f.aoHome, "data/ao.db");
	await writeFile(database, "live");
	const restoreRefused = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--allow-background-processes", "--restore-db"], { cwd: repoRoot, env });
	assert.equal(restoreRefused.status, 21, restoreRefused.stderr);
	assert.match(restoreRefused.stderr, /--restore-db cannot run while the AO daemon is running/);
	assert.equal(await readFile(database, "utf8"), "live");
	assert.equal(await installedVersion(f.targetApp), "new");
	const allowed = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--allow-background-processes"], { cwd: repoRoot, env });
	assert.equal(allowed.status, 61, allowed.stderr);
 assert.equal(await installedVersion(f.targetApp), "new");
	// A daemon from an earlier flagged install is invisible to the process check; its port listener still blocks --restore-db.
	const lsof = path.join(f.root, "fake-lsof");
	await writeFile(lsof, "#!/bin/sh\nprintf 'p9876\\n'\n", { mode: 0o755 });
	const idleBin = await makeFakeBin(f.root);
	const listenerEnv = { ...f.env, PATH: `${idleBin}:/usr/bin:/bin:/usr/sbin:/sbin`, NOETAXIS_LSOF: lsof };
	await writeFile(database, "live");
	const portRefused = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--restore-db"], { cwd: repoRoot, env: listenerEnv });
	assert.equal(portRefused.status, 21, portRefused.stderr);
	assert.match(portRefused.stderr, /--restore-db cannot run while something listens on port 3001 \(pid 9876\)/);
	assert.equal(await readFile(database, "utf8"), "live");
	const portAppOnly = execute("/bin/bash", [rollbackScript, "--allow-ao-session"], { cwd: repoRoot, env: listenerEnv });
	assert.equal(portAppOnly.status, 61, portAppOnly.stderr);
	const desktopBin = await makeFakeBin(f.root, "desktop");
	const desktop = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--allow-background-processes"], { cwd: repoRoot, env: { ...f.env, PATH: `${desktopBin}:/usr/bin:/bin:/usr/sbin:/sbin` } });
	assert.equal(desktop.status, 21, desktop.stderr);
	// The PKG preinstall has no flag: a surviving daemon always stops it before anything is backed up.
	const preinstall = path.join(fakeScriptsDir, "pkg-scripts/preinstall");
	const packaged = path.join(f.root, "pkg-scripts");
	await mkdir(packaged, { recursive: true });
	await cp(preinstall, path.join(packaged, "preinstall"));
	await cp(path.join(fakeScriptsDir, "common.sh"), path.join(packaged, "common.sh"));
	delete env.AO_HOME;
	const pkg = execute("/bin/bash", [path.join(packaged, "preinstall")], { cwd: repoRoot, env });
	assert.equal(pkg.status, 21, pkg.stderr);
	assert.match(pkg.stderr, /Resources\/daemon\/ao" stop/);
	// Every refusal above, and the rollback that is blocked (61) because no authenticated quit exists, leaves
	// the installed app exactly as it was: the new one. Nothing in this test restores the old app.
	assert.equal(await installedVersion(f.targetApp), "new");
});

test("schema check reads a WAL database that has no -wal/-shm files and never fails", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-schema-test");
	const dataDir = path.join(root, "data");
	await mkdir(dataDir);
	const database = path.join(dataDir, "ao.db");
	const setup = execute("/usr/bin/sqlite3", [database, "pragma journal_mode=wal; create table goose_db_version (version_id integer, is_applied integer); insert into goose_db_version values (190,1);"]);
	assert.equal(setup.status, 0, setup.stderr);
	await rm(`${database}-wal`, { force: true });
	await rm(`${database}-shm`, { force: true });
	const check = (target) => execute("/bin/bash", ["-c", 'source "$1"; noetaxis_print_schema_version "$2"', "check", path.join(scriptDir, "noetaxis-macos/common.sh"), target], { env: { ...process.env, TMPDIR: root } });
	const readable = check(database);
	assert.equal(readable.status, 0, readable.stderr);
	assert.match(readable.stdout, /SQLite schema version: 190/);
	assert.deepEqual((await readdir(dataDir)).sort(), ["ao.db"]);
	const unreadable = check(path.join(root, "missing.db"));
	assert.equal(unreadable.status, 0, unreadable.stderr);
	assert.match(unreadable.stdout, /could not be read/);
});

test("install refuses to run as root without a console user", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-root-test");
	const bin = path.join(root, "bin");
	await mkdir(bin, { recursive: true });
	await writeFile(path.join(bin, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
	const check = execute("/bin/bash", ["-c", 'source "$1"; noetaxis_require_human_user', "check", path.join(scriptDir, "noetaxis-macos/common.sh")], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SUDO_USER: "root", USER: "root" } });
	assert.equal(check.status, 29);
	assert.match(check.stderr, /without a console user/);
	const human = execute("/bin/bash", ["-c", 'source "$1"; noetaxis_require_human_user', "check", path.join(scriptDir, "noetaxis-macos/common.sh")], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SUDO_USER: "someone" } });
	assert.equal(human.status, 0, human.stderr);
});

async function installFixture(t, label) {
	const root = await testRoot(t, label);
	const home = path.join(root, "home");
	const aoHome = path.join(home, ".ao");
	const appsDir = path.join(root, "Applications");
	const artifactDir = path.join(root, "build");
	const sourceApp = path.join(artifactDir, "Applications/Agent Orchestrator.app");
	const targetApp = path.join(appsDir, "Agent Orchestrator.app");
	await mkdir(path.dirname(sourceApp), { recursive: true });
	await mkdir(path.join(aoHome, "data"), { recursive: true });
	await mkdir(appsDir, { recursive: true });
	await makeApp(sourceApp, version, revision);
	await writeManifest(sourceApp, path.join(artifactDir, "MANIFEST.sha256"));
	const bin = await makeFakeBin(root);
	const env = installEnv({ home, appsDir, aoHome, handlerPlist: await makeHandlerFixture(home), bin });
	return { root, home, aoHome, appsDir, artifactDir, sourceApp, targetApp, bin, env };
}

const installedVersion = (app) => readFile(path.join(app, "Contents/Info.plist"), "utf8").then((text) => text.includes(version) ? "new" : "old");

test("install refuses an app that fails manifest or signature verification and leaves the current app alone", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-verify-test");
	await makeApp(f.targetApp, "0.13.4");
	const run = () => execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	await writeFile(path.join(f.sourceApp, "Contents/Resources/extra-file"), "not in the manifest");
	const extra = run();
	assert.equal(extra.status, 24, extra.stderr);
	assert.match(extra.stderr, /Not in manifest: \.\/Contents\/Resources\/extra-file/);
	await rm(path.join(f.sourceApp, "Contents/Resources/extra-file"));
	await writeFile(path.join(f.sourceApp, "Contents/Resources/ao-updates-disabled"), "tampered");
	const tampered = run();
	assert.equal(tampered.status, 24, tampered.stderr);
	await writeFile(path.join(f.sourceApp, "Contents/Resources/ao-updates-disabled"), "");
	await rm(path.join(f.artifactDir, "MANIFEST.sha256"));
	const missing = run();
	assert.equal(missing.status, 24, missing.stderr);
	await rm(path.join(f.sourceApp, "Contents/_CodeSignature"), { recursive: true, force: true });
	await writeManifest(f.sourceApp, path.join(f.artifactDir, "MANIFEST.sha256"));
	const unsigned = run();
	assert.equal(unsigned.status, 31, unsigned.stderr);
	assert.match(unsigned.stderr, /Code signature verification failed/);
	assert.equal(await installedVersion(f.targetApp), "old");
	assert.deepEqual((await readdir(f.appsDir)).sort(), ["Agent Orchestrator.app"]);
	assert.equal(await readdir(path.join(f.home, "ao-backups")).catch(() => []).then((entries) => entries.length), 0);
});

test("rollback ignores a backup that has no BACKUP_COMPLETE record", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-incomplete-backup-test");
	await makeApp(f.targetApp, "0.13.4", "", { sign: true });
	const install = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	assert.equal(install.status, 0, install.stderr);
	const backupRoot = path.join(f.home, "ao-backups");
	const [complete] = await readdir(backupRoot);
	const incomplete = path.join(backupRoot, `${complete}-zz-incomplete`);
	await mkdir(incomplete, { recursive: true });
	await makeApp(path.join(incomplete, "Agent Orchestrator.app.bak"), "0.0.1");
	const rollback = execute("/bin/bash", [rollbackScript, "--allow-ao-session"], { cwd: repoRoot, env: f.env });
	assert.equal(rollback.status, 0, rollback.stderr);
	assert.match(rollback.stdout, /Restored app version: 0\.13\.4/);
	assert.equal(await installedVersion(f.targetApp), "old");
	const noComplete = execute("/bin/bash", [rollbackScript, "--allow-ao-session", "--backup-dir", incomplete], { cwd: repoRoot, env: f.env });
	assert.equal(noComplete.status, 40, noComplete.stderr);
});

test("an interrupted install restores the previous app when /Applications has none", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-restore-test");
	const oldApp = path.join(f.root, "backup/Agent Orchestrator.app.bak");
	await mkdir(path.dirname(oldApp), { recursive: true });
	await makeApp(oldApp, "0.13.4");
	const restore = () => execute("/bin/bash", ["-c", 'source "$1"; noetaxis_restore_previous_app "$2" "$3"', "check", path.join(scriptDir, "noetaxis-macos/common.sh"), f.targetApp, oldApp], { env: f.env });
	const restored = restore();
	assert.equal(restored.status, 0, restored.stderr);
	assert.equal(await installedVersion(f.targetApp), "old");
	assert.equal(await lstat(oldApp).catch(() => undefined), undefined);
	await makeApp(oldApp, "0.0.1");
	const keptNew = restore();
	assert.equal(keptNew.status, 0, keptNew.stderr);
	assert.ok(await lstat(oldApp), "an installed app must not be replaced by the backup");
});

test("PKG preinstall backs up state before moving the app, and postinstall verifies the installed app", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-pkg-scripts-test");
	delete f.env.AO_HOME;
	await makeApp(f.targetApp, "0.13.4");
	await writeFile(path.join(f.aoHome, "app-state.json"), "state");
	const packaged = path.join(f.root, "pkg-scripts");
	await mkdir(packaged, { recursive: true });
	for (const [from, name] of [["pkg-scripts/preinstall", "preinstall"], ["pkg-scripts/postinstall", "postinstall"], ["common.sh", "common.sh"]]) {
		await cp(path.join(fakeScriptsDir, from), path.join(packaged, name));
	}
	const pre = path.join(packaged, "preinstall");
	const post = path.join(packaged, "postinstall");
	const idBin = path.join(f.root, "root-bin");
	await mkdir(idBin, { recursive: true });
	await writeFile(path.join(idBin, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 });
	const noUser = execute("/bin/bash", [pre], { cwd: repoRoot, env: { ...f.env, PATH: `${idBin}:${f.env.PATH}`, SUDO_USER: "root", USER: "root" } });
	assert.equal(noUser.status, 29, noUser.stderr);
	assert.equal(await installedVersion(f.targetApp), "old");
	assert.equal(await readdir(path.join(f.home, "ao-backups")).catch(() => []).then((entries) => entries.length), 0);
	const ran = execute("/bin/bash", [pre], { cwd: repoRoot, env: f.env });
	assert.equal(ran.status, 0, ran.stderr);
	const backupRoot = path.join(f.home, "ao-backups");
	const [backup] = await readdir(backupRoot);
	const backupDir = path.join(backupRoot, backup);
	assert.match(await readFile(path.join(backupDir, "BACKUP_COMPLETE"), "utf8"), /app_backup=Agent Orchestrator-0\.13\.4-[^\n]*\.app\.bak\napp_version=0\.13\.4/);
	assert.equal(await readFile(path.join(backupDir, "app-state.json"), "utf8"), "state");
	assert.equal(await lstat(f.targetApp).catch(() => undefined), undefined);
	const missing = execute("/bin/bash", [post], { cwd: repoRoot, env: f.env });
	assert.notEqual(missing.status, 0);
	await cp(f.sourceApp, f.targetApp, { recursive: true, verbatimSymlinks: true });
	const verified = execute("/bin/bash", [post], { cwd: repoRoot, env: f.env });
	assert.equal(verified.status, 0, verified.stderr);
	assert.match(verified.stdout, /Installed 0\.13\.4-noetaxis\.8e2bc21/);
	await rm(path.join(f.targetApp, "Contents/Resources/ao-updates-disabled"));
	const broken = execute("/bin/bash", [post], { cwd: repoRoot, env: f.env });
	assert.notEqual(broken.status, 0);
});

async function makeBuild(root, name, buildVersion, buildRevision) {
	const artifactDir = path.join(root, name);
	const appPath = path.join(artifactDir, "Applications/Agent Orchestrator.app");
	await mkdir(path.dirname(appPath), { recursive: true });
	await makeApp(appPath, buildVersion, buildRevision);
	await writeManifest(appPath, path.join(artifactDir, "MANIFEST.sha256"));
	return appPath;
}

// Starts install.sh paused at `point`, runs `atPause`, delivers `signal` and resolves with the exit code.
async function interruptInstall(f, sourceApp, point, signal, atPause) {
	const marker = path.join(f.root, `pause-${point}-${signal}`);
	const child = spawn("/bin/bash", [installScript, "--allow-ao-session", sourceApp], {
		cwd: repoRoot,
		env: { ...f.env, NOETAXIS_TEST_PAUSE_AT: point, NOETAXIS_TEST_PAUSE_MARKER: marker },
		stdio: "ignore",
	});
	const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve(code ?? sig)));
	for (let waited = 0; waited < 300; waited += 1) {
		if (await lstat(marker).catch(() => undefined)) break;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.ok(await lstat(marker).catch(() => undefined), `install never reached ${point}`);
	await atPause();
	child.kill(signal);
	return exited;
}

const backupEntries = async (f) => {
	const root = path.join(f.home, "ao-backups");
	const dirs = await readdir(root).catch(() => []);
	return Promise.all(dirs.map(async (name) => ({ dir: path.join(root, name), files: await readdir(path.join(root, name)) })));
};

for (const [point, signal, code] of [["after-staged", "SIGTERM", 143], ["after-record", "SIGTERM", 143], ["after-old-moved", "SIGTERM", 143], ["after-old-moved", "SIGINT", 130], ["after-old-moved", "SIGHUP", 129]]) {
	test(`${signal} at ${point} leaves the previous app installed and the backup marked aborted`, { skip: process.platform !== "darwin" }, async (t) => {
		const f = await installFixture(t, "noetaxis-signal-test");
		await makeApp(f.targetApp, "0.13.4");
		const atPause = async () => {
			if (point === "after-staged") {
				assert.equal((await backupEntries(f)).length, 0);
				assert.ok((await readdir(f.appsDir)).some((name) => name.startsWith(".Agent-Orchestrator-installing-")));
			}
			if (point === "after-record") {
				const [backup] = await backupEntries(f);
				assert.ok(backup.files.includes("BACKUP_COMPLETE"), "the record must exist before the old app moves");
				assert.equal(await installedVersion(f.targetApp), "old");
			}
			if (point === "after-old-moved") {
				assert.equal(await lstat(f.targetApp).catch(() => undefined), undefined);
				const [backup] = await backupEntries(f);
				assert.ok(backup.files.includes("BACKUP_COMPLETE") && backup.files.some((name) => name.endsWith(".app.bak")));
			}
		};
		assert.equal(await interruptInstall(f, f.sourceApp, point, signal, atPause), code);
		assert.equal(await installedVersion(f.targetApp), "old");
		assert.deepEqual((await readdir(f.appsDir)).sort(), ["Agent Orchestrator.app"]);
		for (const backup of await backupEntries(f)) {
			assert.ok(!backup.files.includes("BACKUP_COMPLETE"));
			assert.ok(backup.files.includes("BACKUP_ABORTED") || point === "after-staged");
		}
	});
}

test("SIGTERM between the swap and the completion flag keeps the new app and its completed backup", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-signal-window-test");
	await makeApp(f.targetApp, "0.13.4");
	assert.equal(await interruptInstall(f, f.sourceApp, "after-swap", "SIGTERM", async () => {}), 143);
	assert.equal(await installedVersion(f.targetApp), "new");
	const [backup] = await backupEntries(f);
	assert.ok(backup.files.includes("BACKUP_COMPLETE") && !backup.files.includes("BACKUP_ABORTED"));
});

test("SIGTERM after the new app is in place keeps it and its completed backup", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-signal-installed-test");
	await makeApp(f.targetApp, "0.13.4");
	assert.equal(await interruptInstall(f, f.sourceApp, "after-installed", "SIGTERM", async () => {}), 143);
	assert.equal(await installedVersion(f.targetApp), "new");
	assert.deepEqual((await readdir(f.appsDir)).sort(), ["Agent Orchestrator.app"]);
	const [backup] = await backupEntries(f);
	assert.ok(backup.files.includes("BACKUP_COMPLETE") && !backup.files.includes("BACKUP_ABORTED"));
});

test("good install, interrupted install, then rollback still restores the original app", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-aborted-rollback-test");
	await makeApp(f.targetApp, "0.13.4", "", { sign: true });
	const first = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	assert.equal(first.status, 0, first.stderr);
	const secondApp = await makeBuild(f.root, "build-two", "0.13.4-noetaxis.1234567", `1234567${"0".repeat(33)}`);
	assert.equal(await interruptInstall(f, secondApp, "after-old-moved", "SIGTERM", async () => {}), 143);
	assert.equal(await installedVersion(f.targetApp), "new");
	const rollback = execute("/bin/bash", [rollbackScript, "--allow-ao-session"], { cwd: repoRoot, env: f.env });
	assert.equal(rollback.status, 0, rollback.stderr);
	assert.match(rollback.stdout, /Restored app version: 0\.13\.4/);
	assert.doesNotMatch(rollback.stdout, /already restored/i);
	assert.equal(await installedVersion(f.targetApp), "old");
});

test("rollback refuses a backup whose app is unsigned (exit 42) and leaves the installed app alone", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-unsigned-backup-test");
	await makeApp(f.targetApp, "0.13.4"); // the original app carries no signature
	const installed = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	assert.equal(installed.status, 0, installed.stderr);
	assert.equal(await installedVersion(f.targetApp), "new");
	const rollback = execute("/bin/bash", [rollbackScript, "--allow-ao-session"], { cwd: repoRoot, env: f.env });
	assert.equal(rollback.status, 42, rollback.stdout + rollback.stderr);
	assert.match(rollback.stderr, /Backup app signature verification failed/);
	assert.equal(await installedVersion(f.targetApp), "new", "a refused rollback must not replace the installed app");
});

test("a bundled CLI that fails its post-install checks produces labelled warnings, not a failed install", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-warning-test");
	await writeFile(path.join(f.sourceApp, "Contents/Resources/daemon/ao"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	execute("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", f.sourceApp]);
	await writeManifest(f.sourceApp, path.join(f.artifactDir, "MANIFEST.sha256"));
	const install = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: f.env });
	assert.equal(install.status, 0, install.stderr);
	assert.match(install.stdout, /WARNING: "ao version" failed/);
	assert.match(install.stdout, /WARNING: the bundled ao CLI does not list spawn --effort/);
	assert.match(install.stdout, /WARNING: the bundled ao CLI does not list project set-config --permission-fallback/);
	assert.equal(await installedVersion(f.targetApp), "new");
});

test("backup record hands a root-made backup to the console user without following symlinks", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-chown-test");
	const bin = path.join(root, "bin");
	const backup = path.join(root, "backup");
	const outside = path.join(root, "outside");
	await mkdir(bin, { recursive: true });
	await mkdir(backup, { recursive: true });
	await writeFile(outside, "x");
	await symlink(outside, path.join(backup, "link"));
	await writeFile(path.join(backup, "ao.db"), "db");
	// Fake root for `id -u` only; `id -u <name>` and `id -g <name>` fall through to the real id.
	await writeFile(path.join(bin, "id"), '#!/bin/sh\nif [ "$*" = "-u" ]; then echo 0; else exec /usr/bin/id "$@"; fi\n', { mode: 0o755 });
	const me = os.userInfo().username;
	const run = execute("/bin/bash", ["-c", 'source "$1"; noetaxis_write_backup_record "$2" NONE NONE', "check", path.join(scriptDir, "noetaxis-macos/common.sh"), backup], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SUDO_USER: me } });
	assert.equal(run.status, 0, run.stderr);
	assert.match(await readFile(path.join(backup, "BACKUP_COMPLETE"), "utf8"), /app_backup=NONE/);
	assert.equal(await readFile(outside, "utf8"), "x");
});

test("install removes stale staging directories of dead processes only", { skip: process.platform !== "darwin" }, async (t) => {
	const f = await installFixture(t, "noetaxis-stale-staging-test");
	const stale = path.join(f.appsDir, ".Agent-Orchestrator-installing-20200101-000000-99999999.app");
	const live = path.join(f.appsDir, `.Agent-Orchestrator-installing-20200101-000000-${process.pid}.app`);
	const unrelated = path.join(f.appsDir, "Other.app");
	// pid 1 is alive but owned by root: kill -0 would report EPERM and wrongly call it dead.
	const otherUser = path.join(f.appsDir, ".Agent-Orchestrator-installing-20200101-000000-1.app");
	const outside = path.join(f.root, "outside");
	const link = path.join(f.appsDir, ".Agent-Orchestrator-installing-20200101-000000-99999998.app");
	for (const dir of [stale, live, unrelated, otherUser, outside]) await mkdir(dir, { recursive: true });
	await writeFile(path.join(outside, "keep"), "keep");
	await symlink(outside, link);
	const fakePs = path.join(f.root, "staging-ps");
	await writeFile(fakePs, `#!/bin/sh\ncase "$2" in 1|${process.pid}) printf 'PID\\n%s\\n' "$2"; exit 0;; *) exit 1;; esac\n`, { mode: 0o755 });
	const install = execute("/bin/bash", [installScript, "--allow-ao-session", f.sourceApp], { cwd: repoRoot, env: { ...f.env, NOETAXIS_PS: fakePs } });
	assert.equal(install.status, 0, install.stderr);
	assert.deepEqual((await readdir(f.appsDir)).sort(), [path.basename(live), path.basename(otherUser), path.basename(link), "Agent Orchestrator.app", "Other.app"].sort());
	assert.equal(await readFile(path.join(outside, "keep"), "utf8"), "keep");
});

test("native PKG structure is verifiable without running Installer", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-packaging-test", true);
	const sourceApp = path.join(root, "source/Applications/Agent Orchestrator.app");
	const outputDir = path.join(root, "artifacts");
	await mkdir(path.dirname(sourceApp), { recursive: true });
	await makeApp(sourceApp, version, revision);
	const artifacts = await buildPackages({ appPath: sourceApp, outputDir, version, revision, createDiskImage: false });
	assert.ok(artifacts.fileCount >= 3);
	assert.equal(artifacts.installerDir, path.join(outputDir, "installer"));
	assert.equal(artifacts.checksumsPath, path.join(outputDir, "SHA256SUMS"));
	assert.deepEqual(await readFile(path.join(artifacts.installerDir, "survivors.sh")), await readFile(path.join(scriptDir, "noetaxis-macos/survivors.sh")));
	assert.match(await readFile(artifacts.checksumsPath, "utf8"), new RegExp(path.basename(artifacts.pkgPath).replaceAll(".", "\\.")));
	const signature = execute("/usr/sbin/pkgutil", ["--check-signature", artifacts.pkgPath]);
	assert.match(`${signature.stdout}\n${signature.stderr}`, /no signature|not signed|unsigned/i);
	const expanded = path.join(root, "expanded");
	const expansion = execute("/usr/sbin/pkgutil", ["--expand-full", artifacts.pkgPath, expanded]);
	assert.equal(expansion.status, 0, expansion.stderr);
	const payload = execute("/usr/sbin/pkgutil", ["--payload-files", artifacts.pkgPath]);
	assert.equal(payload.status, 0, payload.stderr);
	assert.match(payload.stdout, /Agent Orchestrator\.app\/Contents\/Info\.plist/);
	assert.match(payload.stdout, /Agent Orchestrator\.app\/Contents\/Resources\/ao-updates-disabled/);
	const expandedFiles = await allFiles(expanded);
	assert.ok(expandedFiles.some((file) => file.includes(path.join("Payload", "Agent Orchestrator.app", "Contents", "Info.plist"))));
	assert.ok(expandedFiles.some((file) => path.basename(file) === "preinstall"));
	assert.ok(expandedFiles.some((file) => path.basename(file) === "postinstall"));
	const packageInfo = await Promise.all(expandedFiles.filter((file) => path.basename(file) === "PackageInfo").map((file) => readFile(file, "utf8")));
	assert.ok(packageInfo.some((text) => /relocatable="false"/.test(text) && /<upgrade-bundle>/.test(text) && /<bundle-version\/>/.test(text)), packageInfo.join("\n"));
	assert.equal(artifacts.dmgPath, "");
});

test("native DMG is mounted read-only, inspected, and detached", { skip: process.platform !== "darwin" }, async (t) => {
	const root = await testRoot(t, "noetaxis-dmg-test", true);
	const sourceApp = path.join(root, "source/Applications/Agent Orchestrator.app");
	const outputDir = path.join(root, "artifacts");
	await mkdir(path.dirname(sourceApp), { recursive: true });
	await mkdir(outputDir, { recursive: true });
	await makeApp(sourceApp, version, revision);
	let dmgPath;
	try {
		dmgPath = await buildDiskImage({ appPath: sourceApp, outputDir, version });
	} catch (error) {
		if (/Device not configured/i.test(error.message)) {
			await makeWritable(root);
			await rm(root, { recursive: true, force: true });
			t.skip("Host denied hdiutil virtual disk creation (Device not configured)");
			return;
		}
		throw error;
	}
	const mountPoint = path.join(root, "dmg-mount");
	await mkdir(mountPoint, { recursive: true });
	const mounted = execute("/usr/bin/hdiutil", ["attach", dmgPath, "-readonly", "-nobrowse", "-mountpoint", mountPoint]);
	assert.equal(mounted.status, 0, mounted.stderr);
	try {
		assert.equal(await lstat(path.join(mountPoint, "Agent Orchestrator.app")).then((details) => details.isDirectory()), true);
		assert.equal(await readlink(path.join(mountPoint, "Applications")), "/Applications");
		assert.match(await readFile(path.join(mountPoint, "Read Me.txt"), "utf8"), /ad-hoc signature/);
	} finally {
		const detached = execute("/usr/bin/hdiutil", ["detach", mountPoint]);
		assert.equal(detached.status, 0, detached.stderr);
	}
});
