import type { ForgeConfig } from "@electron-forge/shared-types";
import { AutoUnpackNativesPlugin } from "@electron-forge/plugin-auto-unpack-natives";
import { VitePlugin } from "@electron-forge/plugin-vite";
import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { FuseV1Options, FuseVersion } from "@electron/fuses";
import { rebuild } from "@electron/rebuild";
import electronPackage from "electron/package.json";
import appPackage from "./package.json";
import MakerNSIS from "./makers/maker-nsis";
import MakerDMG, { isSigningConfigured, sealDmg, verifyDmg, verifyMacArtifact } from "./makers/maker-dmg";
import { machoHasX86_64Slice } from "./makers/macho-archs";
import MakerAppImage from "./makers/maker-appimage";
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { MULTICA_DESKTOP_STAGE_DIR, stageMulticaDesktop } from "./scripts/stage-multica-desktop.mjs";
// @ts-expect-error The staging helper is tested as an ESM script and intentionally has no declaration file in this unit.
import { MULTICA_CLI_STAGE_DIR, stageMulticaCli } from "./scripts/stage-multica-cli.mjs";
import { BUNDLED_TMUX_VERSION } from "./scripts/tmux-version.mjs";
import { UPDATES_DISABLED_MARKER } from "./src/main/updates-disabled";
import { checkMacDmgLayout } from "./scripts/build-mac-dmg.mjs";
import { assertPackagingNode } from "./scripts/packaging-node-guard.mjs";

// Before anything else: a Node newer than 24 makes `electron-forge package`
// stop silently with no app and exit 0. See scripts/packaging-node-guard.mjs.
assertPackagingNode();

// Default GitHub release target (production). Releases land on Untrivial-ai
// (the org the repo was transferred to in July 2026; AgentWrapper and aoagents
// are prior homes). Builds cut by CI must NOT rely on this fallback: the
// workflows set AO_RELEASE_REPO to the repo they run in, and build-artifacts.yml
// asserts the baked app-update.yml matches it, so a future org/repo rename
// fails the build instead of stranding the fleet on a redirect (#3523).
const DEFAULT_RELEASE_REPO = "Untrivial-ai/agent-orchestrator";

// The packaged binary name (no extension). Single source of truth: the packager
// names the exe/ELF from this, and the NSIS + deb makers must point their
// shortcut/launcher at the SAME name. Drift here means a broken Start menu
// shortcut on Windows (#2414) or "could not find the Electron app binary" on deb.
const EXECUTABLE_NAME = "agent-orchestrator";
export const WINDOWS_DISPLAY_NAME = "Orchestrator.inc";
const AUTH_PROTOCOL = {
	name: "Orchestrator authentication callback",
	schemes: ["ao-app"],
};
const AUTH_PROTOCOL_MIME_TYPE = "x-scheme-handler/ao-app";
// Linux app menu metadata (#7834). The .desktop Comment= and the deb/rpm package
// description come from package.json "description", which KDE/GNOME show in the
// app menu, so keep that string user-facing. The menu category is set here:
// without it the deb/rpm makers default to "GNOME;GTK;Utility;" and
// electron-builder (AppImage) to "Utility". The AppImage maker takes one main
// category; deb/rpm take a list.
const LINUX_DESKTOP_MAIN_CATEGORY = "Development";
const LINUX_DESKTOP_CATEGORIES = [LINUX_DESKTOP_MAIN_CATEGORY];
// ao://sessions/{project}/{session} opens a session from outside the app.
const SESSION_PROTOCOL = {
	name: "Orchestrator session link",
	schemes: ["ao"],
};
const SESSION_PROTOCOL_MIME_TYPE = "x-scheme-handler/ao";
const PACKAGED_EXTERNAL_DEPENDENCIES = [
	"/node_modules/better-sqlite3",
	"/node_modules/bindings",
	"/node_modules/file-uri-to-path",
];

function ignoreFromVitePackage(file: string): boolean {
	if (!file) return false;
	// Release source maps are uploaded to Sentry, never shipped (vite.sentry.ts).
	if (file.startsWith("/.vite")) return file.endsWith(".map");
	if (file === "/node_modules") return false;
	return !PACKAGED_EXTERNAL_DEPENDENCIES.some(
		(dependency) => file === dependency || file.startsWith(`${dependency}/`),
	);
}

async function prepareNativeDependencies(platform: NodeJS.Platform, arch: string): Promise<void> {
	// Rebuild in the source tree, where prebuild-install and its helper packages
	// are available. The Vite package intentionally carries only the resulting
	// native runtime, not the install-time download toolchain.
	await rebuild({
		buildPath: process.cwd(),
		electronVersion: electronPackage.version,
		platform,
		arch,
		onlyModules: ["better-sqlite3"],
		force: true,
	});
}

// Packager app name. It sets the bundle filename ("<name>.app"), which the
// installed path, updater, and `ao start` keep using, so it is not the label
// people see in Finder.
const PACKAGER_NAME = "Agent Orchestrator";

// Finder uses the localized label only when the base display name matches the
// bundle filename, but the packager defaults it to the executable name. Set it,
// then copy the localized label into every regional lproj Finder might pick.
// Must run before signing so the plist and localized strings are sealed.
// Throws on failure so the Forge hook can pass it to its callback.
export function labelMacBundle(
	buildPath: string,
	setDisplayName: (plistPath: string, name: string) => void = setPlistDisplayName,
): void {
	const contents = path.join(buildPath, `${PACKAGER_NAME}.app`, "Contents");
	setDisplayName(path.join(contents, "Info.plist"), PACKAGER_NAME);
	const resources = path.join(contents, "Resources");
	const label = readFileSync(path.join(resources, "en.lproj", "InfoPlist.strings"));
	for (const locale of readdirSync(resources).filter((entry) => entry.endsWith(".lproj"))) {
		writeFileSync(path.join(resources, locale, "InfoPlist.strings"), label);
	}
}

function setPlistDisplayName(plistPath: string, name: string): void {
	const result = spawnSync("plutil", ["-replace", "CFBundleDisplayName", "-string", name, plistPath], {
		encoding: "utf8",
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Setting macOS display name failed: ${result.stderr}`);
}

export function multicaDesktopOutDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.AO_MULTICA_DESKTOP_OUT?.trim() || undefined;
}

export function multicaCliBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.AO_MULTICA_CLI_BIN?.trim() || undefined;
}

export function multicaNoticeDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.AO_MULTICA_NOTICE_DIR?.trim() || undefined;
}

function runHelperBuild(script: string, arch: string, label: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [path.resolve(script), "--arch", arch], { stdio: "inherit" });
		child.on("error", reject);
		child.on("close", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`${label} failed (${code ?? signal})`));
		});
	});
}

function macHelpersPresent(arch: string): boolean {
	const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x86_64" : undefined;
	if (!cpu) return false;
	const binaries = [
		"update-helper/ao-update-progress",
		"wake-helper/ao-wake",
		"dictation-helper/Orchestrator.app/Contents/MacOS/Orchestrator",
	];
	if (!binaries.every((rel) => existsSync(path.resolve(rel)))) return false;
	for (const rel of binaries) {
		const check = spawnSync("lipo", ["-archs", path.resolve(rel)], { encoding: "utf8" });
		if (check.status !== 0 || !check.stdout.trim().split(/\s+/).includes(cpu)) return false;
	}
	const seal = spawnSync("codesign", ["--verify", "--strict", path.resolve("dictation-helper/Orchestrator.app")], {
		stdio: "ignore",
	});
	return seal.status === 0;
}

export function extraResourcesForPlatform(
	platform: NodeJS.Platform,
	bundleMultica = multicaDesktopOutDir() !== undefined,
	bundleMulticaCli = multicaCliBin() !== undefined,
): string[] {
	return [
		"daemon",
		// AO Browser Bridge (Chrome extension); the daemon finds it beside daemon/.
		"browser-extension",
		"agent-browser",
		"resources/acp-runtime",
		...(bundleMultica ? [MULTICA_DESKTOP_STAGE_DIR, UPDATES_DISABLED_MARKER] : []),
		...(bundleMulticaCli ? [MULTICA_CLI_STAGE_DIR] : []),
		...(platform === "darwin" ? ["update-helper", "wake-helper", "dictation-helper", "cloudflared", "assets/mac/en.lproj"] : []),
		// The Windows built-in recognizer (ao-dictation.exe), an engine choice beside upstream's downloaded models.
		...(platform === "win32" ? ["dictation-helper"] : []),
		// macOS 26+ Liquid Glass app icon (CFBundleIconName below), precompiled
		// from assets/brand/AO.icon by scripts/generate-brand-assets.swift.
		...(platform === "darwin" ? ["assets/Assets.car"] : []),
		...(platform === "darwin" || platform === "linux" ? ["tmux"] : []),
		"assets/icon.png",
		"assets/icon.ico",
		"assets/trayIconTemplate.png",
		"assets/trayIconTemplate@2x.png",
		"assets/trayAwakeIconTemplate.png",
		"assets/trayAwakeIconTemplate@2x.png",
		"assets/trayAwakeIcon.LICENSE",
		"app-update.yml",
	];
}

export function writeMulticaCliSha256(stageDir: string, platform: NodeJS.Platform): string {
	const binaryName = platform === "win32" ? "multica.exe" : "multica";
	const binaryPath = path.join(stageDir, binaryName);
	const digest = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
	const checksumPath = path.join(stageDir, "multica.sha256");
	writeFileSync(checksumPath, `${digest}  ${binaryName}\n`);
	return checksumPath;
}

export function isMulticaCliSigningConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.APPLE_SIGNING_IDENTITY?.trim() || env.CSC_LINK?.trim());
}

function hasExecutableMagic(contents: Buffer, platform: NodeJS.Platform): boolean {
	const magic = contents.subarray(0, 4).toString("hex").toLowerCase();
	if (platform === "darwin") {
		return new Set(["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]).has(magic);
	}
	if (platform === "linux") return magic === "7f454c46";
	if (platform === "win32") return magic.startsWith("4d5a");
	return false;
}

export function verifyMulticaCliResources(
	cliDirectory: string,
	platform: NodeJS.Platform,
	options: { compareDigest?: boolean } = {},
): void {
	const binaryName = platform === "win32" ? "multica.exe" : "multica";
	const binaryPath = path.join(cliDirectory, binaryName);
	const checksumPath = path.join(cliDirectory, "multica.sha256");
	const binaryStat = lstatSync(binaryPath);
	if (!binaryStat.isFile() || binaryStat.isSymbolicLink()) throw new Error(`Multica CLI binary is not a regular file: ${binaryPath}`);
	if (binaryStat.size === 0) throw new Error(`Multica CLI binary is empty: ${binaryPath}`);
	if (!hasExecutableMagic(readFileSync(binaryPath), platform)) throw new Error(`Multica CLI binary has the wrong executable format for ${platform}: ${binaryPath}`);
	if (platform !== "win32") {
		try {
			accessSync(binaryPath, constants.X_OK);
		} catch {
			throw new Error(`Multica CLI binary is not executable: ${binaryPath}`);
		}
	}
	const checksumStat = lstatSync(checksumPath);
	if (!checksumStat.isFile() || checksumStat.isSymbolicLink()) throw new Error(`Multica CLI checksum is not a regular file: ${checksumPath}`);
	const checksum = readFileSync(checksumPath, "utf8");
	const match = /^([\da-fA-F]{64})  ([^\r\n]+)\r?\n?$/.exec(checksum);
	if (!match || match[2] !== binaryName) throw new Error(`Multica CLI checksum is malformed or names the wrong binary: ${checksumPath}`);
	if (options.compareDigest !== false) {
		const actualDigest = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
		if (actualDigest.toLowerCase() !== match[1].toLowerCase()) throw new Error(`Multica CLI SHA-256 does not match ${binaryName}`);
	}
	for (const name of ["LICENSE", "NOTICE"]) {
		const file = path.join(cliDirectory, name);
		const fileStat = lstatSync(file);
		if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error(`Multica CLI ${name} is not a regular file: ${file}`);
		if (fileStat.size === 0) throw new Error(`Multica CLI ${name} is empty: ${file}`);
	}
}

export function verifyPackagedMulticaCli(
	resourcesPath: string,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv = process.env,
	options: { verifyCodeSignature?: (binaryPath: string) => void } = {},
): void {
	const cliDirectory = path.join(resourcesPath, "multica-cli");
	const signedMacBuild = platform === "darwin" && isMulticaCliSigningConfigured(env);
	if (signedMacBuild) {
		const binaryPath = path.join(cliDirectory, "multica");
		(options.verifyCodeSignature ?? ((file) => execFileSync("codesign", ["--verify", "--strict", file], { stdio: "pipe" })))(binaryPath);
	}
	verifyMulticaCliResources(cliDirectory, platform, {
		compareDigest: !signedMacBuild,
	});
}

export function missingMulticaCliResources(
	resourcesPath: string,
	platform: NodeJS.Platform,
	exists: (file: string) => boolean = existsSync,
): string[] {
	const binaryName = platform === "win32" ? "multica.exe" : "multica";
	const files = [
		`multica-cli/${binaryName}`,
		"multica-cli/LICENSE",
		"multica-cli/NOTICE",
		"multica-cli/multica.sha256",
	];
	return files.filter((file) => !exists(path.join(resourcesPath, file)));
}

const ACP_RUNTIME_NODE_PATH = "/Contents/Resources/acp-runtime/node/bin/node";
// V8 uses MAP_JIT on arm64 and mprotect on x64. electron-osx-sign's default
// allows only the former, so its re-signing makes the bundled Node crash on
// Intel (#3879). Which entitlements a file needs is a property of its bytes,
// not of the signing machine: @electron/osx-sign hands optionsForFile only the
// path, and one signing host may sign both the arm64 and the x64 artifact —
// the canonical release signer does exactly that. So the selector below keys
// off the Mach-O header of the file being signed (thin x64, or a universal
// carrying an x64 slice), never off process.arch. The public CI build stays
// unsigned, so this hook runs for locally signed builds and stands as the
// reference implementation the canonical signer mirrors; see
// frontend/docs/desktop-release.md.
const ACP_RUNTIME_NODE_ENTITLEMENTS = [
	"com.apple.security.cs.allow-jit",
	"com.apple.security.cs.allow-unsigned-executable-memory",
];

// The dictation helper records the microphone itself, and the hardened runtime
// blocks audio input without this entitlement. Its disclaim only helps dev and
// terminal launches: signed and nested here, macOS checks the app's usage
// strings instead (see extendInfo). osx-sign signs its executable, then its bundle.
const DICTATION_HELPER_PATHS = [
	"/Contents/Resources/dictation-helper/Orchestrator.app",
	"/Contents/Resources/dictation-helper/Orchestrator.app/Contents/MacOS/Orchestrator",
];
// Fork policy: dictation is on-device speech recognition, so the helper also keeps the speech-recognition entitlement.
const DICTATION_HELPER_ENTITLEMENTS = ["com.apple.security.device.audio-input", "com.apple.security.personal-information.speech-recognition"];

export function macSignOptionsForFile(filePath: string): { entitlements?: string[] } {
	if (DICTATION_HELPER_PATHS.some((helper) => filePath.endsWith(helper))) return { entitlements: DICTATION_HELPER_ENTITLEMENTS };
	if (!filePath.endsWith(ACP_RUNTIME_NODE_PATH)) return {};
	// Fail closed: an unreadable or unparseable binary throws out of
	// optionsForFile and aborts the signing pass. Never fall back to
	// process.arch or to "no entitlements" — silently signing the Intel Node
	// without allow-unsigned-executable-memory is exactly the #3879 crash.
	return machoHasX86_64Slice(filePath) ? { entitlements: ACP_RUNTIME_NODE_ENTITLEMENTS } : {};
}

export function missingMulticaResources(
	resourcesPath: string,
	exists: (file: string) => boolean = existsSync,
): string[] {
	const rendererIndex = `${MULTICA_DESKTOP_STAGE_DIR}/renderer/index.html`;
	const preloadIndex = `${MULTICA_DESKTOP_STAGE_DIR}/preload/index.js`;
	const preloadCommonJS = `${MULTICA_DESKTOP_STAGE_DIR}/preload/index.cjs`;
	const missing: string[] = [];
	if (!exists(path.join(resourcesPath, rendererIndex))) missing.push(rendererIndex);
	if (!exists(path.join(resourcesPath, preloadIndex)) && !exists(path.join(resourcesPath, preloadCommonJS))) {
		missing.push(preloadIndex);
	}
	if (!exists(path.join(resourcesPath, UPDATES_DISABLED_MARKER))) missing.push(UPDATES_DISABLED_MARKER);
	return missing;
}

// parseReleaseRepo turns an "owner/repo" string (from AO_RELEASE_REPO) into the
// publisher-github { owner, name } shape, falling back to the production default
// when unset or malformed.
function parseReleaseRepo(value: string | undefined): { owner: string; name: string } {
	const [owner, name] = (value || DEFAULT_RELEASE_REPO).split("/");
	if (!owner || !name) {
		const [defOwner, defName] = DEFAULT_RELEASE_REPO.split("/");
		return { owner: defOwner, name: defName };
	}
	return { owner, name };
}

const config: ForgeConfig = {
	packagerConfig: {
		asar: true,
		// The Vite plugin normally packages only .vite. better-sqlite3 must stay
		// external so Electron can load its native binary, so include its minimal
		// runtime dependency tree explicitly; AutoUnpackNativesPlugin then places
		// the .node binary outside app.asar.
		ignore: ignoreFromVitePackage,
		appBundleId: "dev.agent-orchestrator.desktop",

		name: PACKAGER_NAME,
		executableName: EXECUTABLE_NAME,
		// Match the Windows installer without changing the executable name.
		win32metadata: {
			FileDescription: WINDOWS_DISPLAY_NAME,
			InternalName: WINDOWS_DISPLAY_NAME,
			ProductName: WINDOWS_DISPLAY_NAME,
		},
		extendInfo: {
			// macOS 26+ draws the Icon Composer icon from Resources/Assets.car;
			// older macOS keeps using CFBundleIconFile (assets/icon.icns).
			CFBundleIconName: "AppIcon",
			LSHasLocalizedDisplayName: true,
			CFBundleDevelopmentRegion: "en",
			// In a signed build, macOS checks the dictation helper's speech and
			// microphone requests against this app's Info.plist, despite the
			// helper's own usage strings and its disclaim. Without the speech key
			// it kills the helper. The microphone string also covers terminals and
			// agents, which macOS attributes to this app.
			NSSpeechRecognitionUsageDescription: "Orchestrator turns your speech into message text.",
			NSMicrophoneUsageDescription: "Orchestrator uses the microphone for dictation and for tools you run in it.",
		},
		protocols: [AUTH_PROTOCOL, SESSION_PROTOCOL],
		appCategoryType: "public.app-category.developer-tools",
		// App icon. electron-packager appends the per-platform extension
		// (.icns on macOS, .ico on Windows); Linux menu icons come from the
		// deb/rpm makers below, and the runtime window icon from src/main.ts.
		// Keep the .icon bundle out of assets/: packager compiles an
		// assets/icon.icon itself, which fails on macOS 15 build hosts. The
		// precompiled Assets.car ships as an extra resource instead.
		icon: "assets/icon",
		extraResource: extraResourcesForPlatform(process.platform),
		afterCopyExtraResources: [(buildPath, _version, platform, _arch, callback) => {
			if (platform !== "darwin") return callback();
			try {
				labelMacBundle(buildPath);
				callback();
			} catch (error) {
				callback(error as Error);
			}
		}],
		// Notarization. Two paths:
		//  - CI: an App Store Connect API key. APPLE_API_KEY is a PATH to the .p8
		//    (the workflow decodes APPLE_API_KEY_BASE64 to a temp file), plus the
		//    key id + issuer uuid. Matches the proven local runbook creds.
		//  - Local: AO_NOTARY_PROFILE, a notarytool keychain profile created with
		//    `notarytool store-credentials`. See ao-macos-signed-release runbook.
		// Both are valid NotaryToolCredentials, so no cast is needed.
		osxSign: process.env.APPLE_SIGNING_IDENTITY
			? {
					identity: process.env.APPLE_SIGNING_IDENTITY,
					optionsForFile: macSignOptionsForFile,
				}
			: process.env.CSC_LINK
				? { optionsForFile: macSignOptionsForFile }
				: undefined,
		osxNotarize: process.env.AO_NOTARY_PROFILE
			? { keychainProfile: process.env.AO_NOTARY_PROFILE }
			: process.env.APPLE_API_KEY
				? {
						appleApiKey: process.env.APPLE_API_KEY,
						appleApiKeyId: process.env.APPLE_API_KEY_ID!,
						appleApiIssuer: process.env.APPLE_API_ISSUER!,
					}
				: undefined,
	},
	hooks: {
		// electron-forge does not generate app-update.yml (electron-builder does);
		// electron-updater reads it from the app's Resources dir at runtime to know
		// which GitHub repo to pull from, else it throws ENOENT during download.
		// Generate it in prePackage (BEFORE osxSign) and ship it via extraResource
		// above, so it is copied into the bundle and SIGNED as part of the seal.
		// Writing it after signing (a postPackage hook) adds an unsealed resource
		// and macOS reports the app as "damaged". owner/repo are baked from
		// AO_RELEASE_REPO at build time.
		prePackage: async (_forgeConfig, platform, arch) => {
			const outDir = multicaDesktopOutDir();
			if (outDir) {
				stageMulticaDesktop(path.resolve(outDir), path.resolve(MULTICA_DESKTOP_STAGE_DIR));
				// Write the marker before signing, like app-update.yml, so Multica builds are sealed and cannot self-update to an official AO release.
				writeFileSync(UPDATES_DISABLED_MARKER, "");
			}
			const cliBin = multicaCliBin();
			if (cliBin) {
				stageMulticaCli(cliBin, multicaNoticeDir(), path.resolve(MULTICA_CLI_STAGE_DIR), platform as NodeJS.Platform);
				const cliStageDir = path.resolve(MULTICA_CLI_STAGE_DIR);
				writeMulticaCliSha256(cliStageDir, platform as NodeJS.Platform);
				verifyMulticaCliResources(cliStageDir, platform as NodeJS.Platform);
			}
			await prepareNativeDependencies(platform as NodeJS.Platform, arch);
			if (platform === "darwin") {
				if (process.env.AO_MAC_HELPERS_CACHED !== "1" || !macHelpersPresent(arch)) {
					await Promise.all([
						runHelperBuild("scripts/build-update-helper.mjs", arch, "macOS update helper build"),
						runHelperBuild("scripts/build-wake-helper.mjs", arch, "macOS wake helper build"),
						runHelperBuild("scripts/build-dictation-helper.mjs", arch, "macOS dictation helper build"),
					]);
				}
			}
			if (platform === "win32") {
				if (platform !== process.platform) throw new Error("The Windows dictation helper must be compiled on Windows");
				await runHelperBuild("scripts/build-windows-dictation-helper.mjs", arch, "Windows dictation helper build");
			}
			const { owner, name } = parseReleaseRepo(process.env.AO_RELEASE_REPO);
			const yml = [
				"provider: github",
				`owner: ${owner}`,
				`repo: ${name}`,
				"updaterCacheDirName: agent-orchestrator-updater",
				"",
			].join("\n");
			writeFileSync("app-update.yml", yml);
		},
		packageAfterPrune: async (_forgeConfig, buildPath) => {
			const nativeModule = path.join(
				buildPath,
				"node_modules",
				"better-sqlite3",
				"build",
				"Release",
				"better_sqlite3.node",
			);
			if (!existsSync(nativeModule)) {
				throw new Error("Packaged app is missing the better-sqlite3 native runtime");
			}
		},
		// Assert the native resource survived Electron Packager's copy/asar/sign
		// pipeline. A source build succeeding is not enough: a missing extraResource
		// would otherwise publish an app that silently fell back to machine tmux.
		postPackage: async (_forgeConfig, packageResult) => {
			const verifyMulticaCli = multicaCliBin() !== undefined;
			if (packageResult.platform !== "darwin" && packageResult.platform !== "linux") {
				if (verifyMulticaCli) {
					for (const outputPath of packageResult.outputPaths) {
						const resourcesPath = path.join(outputPath, "resources");
						const missing = missingMulticaCliResources(resourcesPath, packageResult.platform as NodeJS.Platform);
						if (missing.length > 0) {
							throw new Error(`packaged Multica CLI resources missing from ${resourcesPath}: ${missing.join(", ")}`);
						}
						verifyPackagedMulticaCli(resourcesPath, packageResult.platform as NodeJS.Platform);
					}
				}
				return;
			}
			for (const outputPath of packageResult.outputPaths) {
				let resourcesPath = path.join(outputPath, "resources");
				if (packageResult.platform === "darwin") {
					const appBundle = readdirSync(outputPath).find((entry) => entry.endsWith(".app"));
					if (!appBundle) throw new Error(`packaged macOS app bundle missing from ${outputPath}`);
					resourcesPath = path.join(outputPath, appBundle, "Contents", "Resources");
					const helper = path.join(resourcesPath, "update-helper", "ao-update-progress");
					if (!existsSync(helper)) throw new Error(`packaged macOS update helper missing from ${helper}`);
					if (!existsSync(path.join(resourcesPath, "wake-helper", "ao-wake"))) throw new Error(`packaged macOS wake helper missing from ${resourcesPath}`);
					if (!existsSync(path.join(resourcesPath, "Assets.car"))) throw new Error(`packaged macOS app icon catalog missing from ${resourcesPath}`);
					if (!existsSync(path.join(resourcesPath, "dictation-helper", "Orchestrator.app", "Contents", "MacOS", "Orchestrator"))) throw new Error(`packaged macOS dictation helper missing from ${resourcesPath}`);
					// Run it: remote access depends on this signed copy starting, not just existing.
					const cloudflared = path.join(resourcesPath, "cloudflared", "cloudflared");
					if (!existsSync(cloudflared)) throw new Error(`packaged cloudflared missing from ${cloudflared}`);
					const cloudflaredVersion = spawnSync(cloudflared, ["--version"], { encoding: "utf8", timeout: 10_000 });
					if (cloudflaredVersion.status !== 0) throw new Error(`packaged cloudflared failed to run at ${cloudflared}: ${cloudflaredVersion.error?.message || cloudflaredVersion.stderr}`);
				}
				if (multicaDesktopOutDir()) {
					const missing = missingMulticaResources(resourcesPath);
					if (missing.length > 0) {
						throw new Error(`packaged Multica resources missing from ${resourcesPath}: ${missing.join(", ")}`);
					}
				}
				if (verifyMulticaCli) {
					const missing = missingMulticaCliResources(resourcesPath, packageResult.platform as NodeJS.Platform);
					if (missing.length > 0) {
						throw new Error(`packaged Multica CLI resources missing from ${resourcesPath}: ${missing.join(", ")}`);
					}
					verifyPackagedMulticaCli(resourcesPath, packageResult.platform as NodeJS.Platform);
				}
				const binary = path.join(resourcesPath, "tmux", "bin", "tmux");
				if (!existsSync(binary)) throw new Error(`packaged tmux missing from ${binary}`);
				const version = spawnSync(binary, ["-V"], { encoding: "utf8" });
				if (version.status !== 0 || version.stdout.trim() !== `tmux ${BUNDLED_TMUX_VERSION}`) {
					throw new Error(`packaged tmux failed verification at ${binary}: ${version.stderr || version.stdout}`);
				}
				const socket = path.join(tmpdir(), `ao-tmux-smoke-${process.pid}.sock`);
				const smoke = spawnSync(binary, ["-S", socket, "-f", "/dev/null", "new-session", "-d", "true"], {
					encoding: "utf8",
					timeout: 5_000,
				});
				try {
					if (smoke.error || smoke.status !== 0) {
						const detail = smoke.error?.message || smoke.stderr || smoke.stdout;
						throw new Error(`packaged tmux could not create a session at ${binary}: ${detail}`);
					}
				} finally {
					spawnSync(binary, ["-S", socket, "kill-server"], { stdio: "ignore" });
					rmSync(socket, { force: true });
				}
			}
		},
		// The dmg container is NOT signed, notarized or stapled by any maker
		// (neither Forge's maker-dmg nor app-builder-lib's dmg target does it), and
		// the .app's own stapled ticket does not propagate through an unsealed
		// container. So seal it here, after the maker has produced it, reusing the
		// same credentials packagerConfig already consumes (#3267 decision 3).
		// The .app inside was already signed + notarized + stapled by
		// packagerConfig above, before any maker ran; nothing here touches it.
		//
		// Then PROVE the seal. sealDmg exiting 0 only says three commands ran on
		// this machine; it does not say Gatekeeper accepts the published bytes with
		// a stapled ticket, or that a bundled nested executable (the Intel ACP
		// Node, #3879) actually runs. verify-mac-artifact.sh is the canonical gate
		// for both (#3288 workstreams 1 and 2; #3879 for the nested-Node check),
		// and #3267 decision 3 step 4 asks for exactly this check on the dmg. Run
		// only when sealDmg actually sealed: an unsigned local or desktop-testing
		// build has nothing to verify and must keep producing its dmg.
		//
		// The zip needs the SAME nested-Node check but no separate sealing step:
		// its inner .app was already signed/notarized/stapled by packagerConfig
		// above, so verifying it only needs the same "was this build actually
		// signed" gate sealDmg uses (isSigningConfigured), not a seal call of its
		// own. Without this, the dmg-only check left the maker-zip artifact — the
		// one electron-updater actually installs auto-updates from, per
		// makers/maker-dmg.ts's ERR_UPDATER_ZIP_FILE_NOT_FOUND note, and per-arch
		// the artifact CI ships for x64 — completely unverified: a regression of
		// exactly the crash #3879 fixed could ship without any automated gate
		// catching it.
		//
		// Before any of that, fail the build if the dmg lost its install window
		// layout (.DS_Store, background, icon positions). Without them Finder
		// shows a large plain window with two small icons in a corner, and
		// nothing else would notice. Runs on unsigned builds too.
		postMake: async (_forgeConfig, makeResults) => {
			for (const result of makeResults) {
				if (result.platform !== "darwin") continue;
				for (const artifact of result.artifacts) {
					if (artifact.endsWith(".dmg")) {
						await checkMacDmgLayout(artifact);
						if (await sealDmg(artifact)) await verifyDmg(artifact);
					} else if (artifact.endsWith(".zip") && isSigningConfigured()) {
						await verifyMacArtifact(artifact);
					}
				}
			}
			return makeResults;
		},
	},
	rebuildConfig: {},
	makers: [
		// Windows installer: NSIS via electron-builder (see makers/maker-nsis.ts).
		// Replaces Squirrel.Windows, which only does per-user installs with no
		// custom install dir or proper uninstaller (issue #401).
		new MakerNSIS(
			{
				appId: "dev.agent-orchestrator.desktop",
				// The name shown in the installer, the updater, the shortcuts, and
				// Windows Apps. It matches the app's display name in main.ts.
				productName: WINDOWS_DISPLAY_NAME,
				// Match the packaged binary name so the Start menu shortcut targets
				// the real "agent-orchestrator.exe" (not "Agent Orchestrator.exe").
				executableName: EXECUTABLE_NAME,
				icon: "assets/icon.ico",
				// The maker owns the installer file name: it keeps the existing x64
				// name and appends -arm64 for the ARM64 build, which the shared
				// Windows update feed needs to tell the two installers apart.
			},
			["win32"],
		),
		// macOS auto-update artifact. This entry can NEVER be removed:
		// MacUpdater.doDownloadUpdate looks for a "zip" and explicitly excludes
		// .pkg/.dmg, throwing ERR_UPDATER_ZIP_FILE_NOT_FOUND otherwise, so the zip
		// and latest-mac.yml must keep publishing forever (#3267 decision 2).
		{ name: "@electron-forge/maker-zip", platforms: ["darwin"], config: {} },
		// macOS FIRST-INSTALL artifact, additive to the zip above: a dmg has no
		// user-driven extraction step, so a third-party unzip tool can no longer
		// break the signature seal on the way in (see makers/maker-dmg.ts, #3267).
		new MakerDMG(
			{
				appId: "dev.agent-orchestrator.desktop",
				productName: "Agent Orchestrator",
			},
			["darwin"],
		),
		// Linux fetch-and-run artifact for `ao start`: a single self-contained
		// AppImage the Go bootstrapper downloads and runs directly (see
		// makers/maker-appimage.ts). The deb/rpm makers below stay for users who
		// prefer a system package.
		new MakerAppImage(
			{
				appId: "dev.agent-orchestrator.desktop",
				productName: "Orchestrator",
				appImage: { artifactName: "Agent Orchestrator-${version}.${ext}" },
				icon: "assets/icon.png",
				category: LINUX_DESKTOP_MAIN_CATEGORY,
				protocols: [AUTH_PROTOCOL, SESSION_PROTOCOL],
			},
			["linux"],
		),
		{
			name: "@electron-forge/maker-deb",
			config: {
				options: {
					// Must match packagerConfig.executableName, or the deb maker
					// looks for the package name and fails with "could not find
					// the Electron app binary". (Both are "agent-orchestrator".)
					bin: EXECUTABLE_NAME,
					icon: "assets/icon.png",
					categories: LINUX_DESKTOP_CATEGORIES,
					maintainer: appPackage.author,
					homepage: "https://github.com/aoagents/agent-orchestrator",
					mimeType: [AUTH_PROTOCOL_MIME_TYPE, SESSION_PROTOCOL_MIME_TYPE],
				},
			},
		},
		{
			name: "@electron-forge/maker-rpm",
			config: {
				options: {
					icon: "assets/icon.png",
					categories: LINUX_DESKTOP_CATEGORIES,
					// rpmbuild rejects a spec with an empty License field.
					license: "MIT",
					homepage: "https://github.com/aoagents/agent-orchestrator",
					mimeType: [AUTH_PROTOCOL_MIME_TYPE, SESSION_PROTOCOL_MIME_TYPE],
				},
			},
		},
	],
	publishers: [
		{
			name: "@electron-forge/publisher-github",
			// Release target is build-time overridable so a fork run publishes to the
			// fork without a source edit. AO_RELEASE_REPO is "owner/repo"; it defaults
			// to the production target. The dev/test loop sets
			// AO_RELEASE_REPO=harshitsinghbhandari/agent-orchestrator (spec §1.1, §8).
			// Note: aoagents/agent-orchestrator and AgentWrapper/agent-orchestrator
			// are prior homes and intentionally NOT the default; releases land on
			// Untrivial-ai.
			config: {
				repository: parseReleaseRepo(process.env.AO_RELEASE_REPO),
				prerelease: process.env.AO_RELEASE_PRERELEASE === "true",
				draft: false,
				// Ask GitHub to compose the body from the PRs merged since the last
				// release. Without it the publisher creates the release with an empty
				// body, and the app's new "what's new" section has nothing to show:
				// electron-updater reads release notes from the release body, so an
				// empty body means users get told nothing about what changed.
				generateReleaseNotes: true,
			},
		},
	],
	plugins: [
		new AutoUnpackNativesPlugin({}),
		new VitePlugin({
			build: [
				{ entry: "src/main.ts", config: "vite.main.config.ts", target: "main" },
				{ entry: "src/preload.ts", config: "vite.preload.config.ts", target: "preload" },
				{ entry: "src/annotate-preload.ts", config: "vite.preload.config.ts", target: "preload" },
				{ entry: "src/privacy-guide-preload.ts", config: "vite.preload.config.ts", target: "preload" },
			],
			renderer: [{ name: "main_window", config: "vite.renderer.config.ts" }],
		}),
		// Harden the packaged Electron binary. Flipped at package time, so dev
		// (electron-forge start) and Playwright e2e, which launch the unfused
		// node_modules/electron binary, are unaffected.
		new FusesPlugin({
			version: FuseVersion.V1,
			// The app never re-execs itself as Node (no ELECTRON_RUN_AS_NODE /
			// fork / utilityProcess); acp-runtime ships its own Node binary.
			[FuseV1Options.RunAsNode]: false,
			// Left on: with this fuse off Electron unsets NODE_OPTIONS from its own
			// environment at startup, so the daemon, agents and terminals it spawns
			// would silently lose a user's NODE_OPTIONS (Windows system env,
			// launchctl setenv). Disabling it needs its own change.
			[FuseV1Options.EnableNodeOptionsEnvironmentVariable]: true,
			[FuseV1Options.EnableNodeCliInspectArguments]: false,
			// Enforced on macOS and Windows; Electron does not validate ASAR
			// integrity on Linux.
			[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
			[FuseV1Options.OnlyLoadAppFromAsar]: true,
			[FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
		}),
	],
};

export default config;
