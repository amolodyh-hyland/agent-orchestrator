import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

export type MulticaProfileRoot = Readonly<{
	directory: string;
	profile: string;
	validate: () => Promise<void>;
	environment: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
}>;

const unavailable = () => new Error("multica_profile_root_unavailable");

export function selectMulticaProfileRoot(env: NodeJS.ProcessEnv, packaged: boolean, hostingEnabled: (env: NodeJS.ProcessEnv) => boolean): MulticaProfileRoot | undefined {
	if (env.MULTICA_TASK_CONFIG_ROOT === undefined) return undefined;
	const directory = env.MULTICA_TASK_CONFIG_ROOT.trim();
	const profile = env.AO_MULTICA_PROFILE?.trim() ?? "";
	const uid = process.getuid?.();
	if (packaged || hostingEnabled(env) || uid === undefined ||
		!path.isAbsolute(directory) || path.resolve(directory) !== directory || directory === path.parse(directory).root ||
		!directory || directory.includes("\0") || !/^[A-Za-z0-9._-]{1,80}$/.test(profile) || profile === "." || profile === "..") throw unavailable();
	const profileDirectory = path.join(directory, "profiles", profile);
	return Object.freeze({ directory, profile, environment: (current: NodeJS.ProcessEnv) => {
		if (hostingEnabled(current) || current.MULTICA_TASK_CONFIG_ROOT !== undefined && current.MULTICA_TASK_CONFIG_ROOT.trim() !== directory ||
			current.AO_MULTICA_PROFILE !== undefined && current.AO_MULTICA_PROFILE.trim() !== profile) throw unavailable();
		return { ...current, MULTICA_TASK_CONFIG_ROOT: directory, AO_MULTICA_PROFILE: profile };
	}, validate: async () => {
		try {
			for (const current of [directory, path.join(directory, "profiles"), profileDirectory]) {
				const info = await lstat(current);
				if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o022) !== 0 || await realpath(current) !== current) throw unavailable();
			}
			const config = await lstat(path.join(profileDirectory, "config.json"));
			if (!config.isFile() || config.isSymbolicLink() || config.uid !== uid || (config.mode & 0o022) !== 0 || config.size > 256 * 1024) throw unavailable();
		} catch { throw unavailable(); }
	} });
}

export function scopedMulticaProfileDirectory(root: MulticaProfileRoot): string {
	return path.join(root.directory, "profiles", root.profile);
}

export function constrainMulticaProfileEnvironment(root: MulticaProfileRoot | undefined, env: NodeJS.ProcessEnv, snapshot?: { profile: string | undefined }): NodeJS.ProcessEnv {
	if (!root) {
		if (env.MULTICA_TASK_CONFIG_ROOT !== undefined || snapshot && env.AO_MULTICA_PROFILE !== snapshot.profile) throw unavailable();
		return env;
	}
	return root.environment(env);
}

/**
 * Final daemon environment. A scoped root constrains the whole merged environment,
 * so a login-shell overlay cannot widen or redirect it. Without a root the launch
 * contract never selected a profile, so a shell profile exporting AO_MULTICA_PROFILE
 * or MULTICA_TASK_CONFIG_ROOT keeps its compatible pass-through; only the process
 * environment itself is checked against the launch snapshot.
 */
export function constrainMulticaDaemonEnvironment(root: MulticaProfileRoot | undefined, processEnv: NodeJS.ProcessEnv, merged: NodeJS.ProcessEnv, snapshot: { profile: string | undefined }): NodeJS.ProcessEnv {
	if (root) return root.environment(merged);
	constrainMulticaProfileEnvironment(undefined, processEnv, snapshot);
	return merged;
}

export async function readScopedMulticaProfile(root: MulticaProfileRoot, profile: string | null): Promise<string | null> {
	if (profile !== root.profile) throw unavailable();
	return readScopedMulticaState(root, "config.json");
}

export async function readScopedMulticaState(root: MulticaProfileRoot, name: "config.json" | "daemon.pid"): Promise<string | null> {
	await root.validate();
	try {
		const file = await open(path.join(scopedMulticaProfileDirectory(root), name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const before = await file.stat();
			if (!before.isFile() || before.uid !== process.getuid?.() || (before.mode & 0o022) !== 0 || before.size > 256 * 1024) throw unavailable();
			const buffer = Buffer.alloc(before.size + 1);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
			const after = await file.stat();
			if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) throw unavailable();
			await root.validate();
			return buffer.subarray(0, bytesRead).toString("utf8");
		} finally { await file.close(); }
	} catch (error) {
		if (name === "daemon.pid" && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw unavailable();
	}
}
