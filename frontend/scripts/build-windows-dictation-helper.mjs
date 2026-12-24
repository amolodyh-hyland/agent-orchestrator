// Fork-owned: builds the Windows built-in dictation recognizer (ao-dictation.exe).
// Upstream's build-dictation-helper.mjs only builds the macOS helper, so this lives
// beside it and a sync never has to merge the two.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const WINDOWS_DICTATION_HELPER = path.join("dictation-helper", "ao-dictation.exe");

const SOURCES = ["CaptureBuffer.cs", "WaveInApi.cs", "WaveInCapture.cs", "Dictation.Stop.cs", "Dictation.cs"];

/** The system .NET Framework compiler and every capture/stop source; no download is involved. */
export function windowsDictationBuildOptions(arch, root = frontend, windowsDir = process.env.WINDIR || "C:\\Windows") {
  if (arch !== "x64") throw new Error(`Unsupported Windows dictation helper architecture: ${arch}`);
  const outputDir = path.join(root, "dictation-helper");
  const framework = path.win32.join(windowsDir, "Microsoft.NET", "Framework64", "v4.0.30319");
  return {
    command: path.win32.join(framework, "csc.exe"), outputDir,
    args: ["/nologo", "/target:exe", "/platform:x64", "/optimize+", `/out:${path.join(outputDir, "ao-dictation.exe")}`,
      `/reference:${path.win32.join(framework, "WPF", "System.Speech.dll")}`, "/reference:System.Web.Extensions.dll",
      ...SOURCES.map((name) => path.join(root, "native/dictation", name))],
  };
}

export function buildWindowsDictationHelper({ platform = process.platform, arch = process.arch, root = frontend,
  run = spawnSync, ensureDirectory = mkdirSync, remove = rmSync } = {}) {
  if (platform !== "win32") throw new Error("The Windows dictation helper must be compiled on Windows");
  const options = windowsDictationBuildOptions(arch, root);
  remove(options.outputDir, { recursive: true, force: true });
  ensureDirectory(options.outputDir, { recursive: true });
  const compile = run(options.command, options.args, { stdio: "inherit" });
  if (compile.error) throw compile.error;
  if (compile.status !== 0) throw new Error(`Windows dictation helper compilation failed (${compile.status})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--arch")) throw new Error("Usage: build-windows-dictation-helper.mjs [--arch x64]");
  buildWindowsDictationHelper({ arch: args[1] ?? process.arch });
}
