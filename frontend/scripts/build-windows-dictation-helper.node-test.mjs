import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { buildWindowsDictationHelper, windowsDictationBuildOptions } from "./build-windows-dictation-helper.mjs";

describe("Windows dictation helper packaging", () => {
  it("uses the system compiler and every robust capture/stop source", () => {
    const options = windowsDictationBuildOptions("x64", "/project/frontend", "C:\\Windows");
    assert.match(options.command, /Framework64\\v4.0.30319\\csc.exe$/);
    assert.ok(options.args.some((arg) => arg.endsWith("WPF\\System.Speech.dll")));
    assert.ok(options.args.some((arg) => arg.endsWith("ao-dictation.exe")));
    for (const name of ["CaptureBuffer.cs", "WaveInApi.cs", "WaveInCapture.cs", "Dictation.Stop.cs", "Dictation.cs"]) {
      assert.ok(options.args.includes(path.join("/project/frontend/native/dictation", name)));
    }
    assert.throws(() => windowsDictationBuildOptions("arm64"), /Unsupported/);
  });

  it("compiles once into the helper directory and refuses other hosts", () => {
    const calls = [];
    buildWindowsDictationHelper({ platform: "win32", arch: "x64", root: "/project/frontend", ensureDirectory() {}, remove() {}, run: (...args) => { calls.push(args); return { status: 0 }; } });
    assert.equal(calls.length, 1);
    assert.throws(() => buildWindowsDictationHelper({ platform: "darwin" }), /on Windows/);
    assert.throws(() => buildWindowsDictationHelper({ platform: "win32", arch: "x64", root: "/p", ensureDirectory() {}, remove() {}, run: () => ({ status: 1 }) }), /compilation failed/);
  });
});
