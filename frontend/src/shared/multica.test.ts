import { describe, expect, it } from "vitest";
import {
	coerceMulticaSettings,
	DEFAULT_MULTICA_SETTINGS,
	MULTICA_CLOUD_PARTITION,
	MULTICA_DEFAULT_URL,
	MULTICA_PARTITION,
	multicaCliSignInCommand,
	multicaPartitionFor,
	multicaRuntimeConfig,
	multicaRequestHeaders,
	multicaResponseHeaders,
	MULTICA_RENDERER_ORIGIN,
	parseMulticaDeepLink,
	parseMulticaUrl,
	resolveMulticaServer,
	validateMulticaServerUrl,
} from "./multica";

describe("parseMulticaUrl", () => {
	it("defaults to the local web app port from the Multica self-hosting docs", () => {
		expect(MULTICA_DEFAULT_URL).toBe("http://localhost:3000");
		expect(parseMulticaUrl(MULTICA_DEFAULT_URL)).toEqual({
			ok: true,
			url: "http://localhost:3000/",
			origin: "http://localhost:3000",
		});
	});

	it("accepts http and https URLs, keeping the path and dropping the fragment", () => {
		expect(parseMulticaUrl(" https://multica.example.com/app#section ")).toEqual({
			ok: true,
			url: "https://multica.example.com/app",
			origin: "https://multica.example.com",
		});
	});

	it("treats a bare host:port as http", () => {
		expect(parseMulticaUrl("localhost:3000")).toEqual({
			ok: true,
			url: "http://localhost:3000/",
			origin: "http://localhost:3000",
		});
	});

	it.each([
		["empty", ""],
		["blank", "   "],
		["a non-http scheme", "ftp://example.com"],
		["a file URL", "file:///etc/passwd"],
		["a script URL", "javascript:alert(1)"],
		["a data URL", "data:text/html,hi"],
		["embedded credentials", "http://user:secret@localhost:3000"],
		["a missing host", "http://"],
		["a number", 3000],
		["null", null],
	])("rejects %s", (_name, input) => {
		expect(parseMulticaUrl(input)).toEqual({ ok: false });
	});
});

describe("multicaRuntimeConfig", () => {
	it("points a local web app at the API on port 8080 of the same host", () => {
		expect(multicaRuntimeConfig("http://localhost:3000")).toEqual({
			ok: true,
			config: {
				schemaVersion: 1,
				apiUrl: "http://localhost:8080",
				wsUrl: "ws://localhost:8080/ws",
				appUrl: "http://localhost:3000",
			},
		});
		expect(multicaRuntimeConfig("http://192.168.1.5:3000/issues")).toMatchObject({
			ok: true,
			config: { apiUrl: "http://192.168.1.5:8080", appUrl: "http://192.168.1.5:3000" },
		});
	});

	it("uses the api.<host> convention for hosted deployments", () => {
		expect(multicaRuntimeConfig("https://multica.ai")).toEqual({
			ok: true,
			config: {
				schemaVersion: 1,
				apiUrl: "https://api.multica.ai",
				wsUrl: "wss://api.multica.ai/ws",
				appUrl: "https://multica.ai",
			},
		});
	});

	it("reports a blocking error when the URL is unusable", () => {
		expect(multicaRuntimeConfig("")).toEqual({ ok: false, error: { message: "Multica URL is not set" } });
		expect(multicaRuntimeConfig("ftp://example.com")).toMatchObject({ ok: false });
	});
});

describe("coerceMulticaSettings", () => {
	it("falls back to the default when nothing usable was stored", () => {
		expect(DEFAULT_MULTICA_SETTINGS).toEqual({ mode: "local", customUrl: "http://localhost:3000", apiUrl: "" });
		expect(coerceMulticaSettings(undefined)).toEqual(DEFAULT_MULTICA_SETTINGS);
		expect(coerceMulticaSettings("nope")).toEqual(DEFAULT_MULTICA_SETTINGS);
		expect(coerceMulticaSettings({ url: 5 })).toEqual(DEFAULT_MULTICA_SETTINGS);
		expect(coerceMulticaSettings({ version: 2 })).toEqual(DEFAULT_MULTICA_SETTINGS);
	});

	it("migrates a version 1 file: cleared stays cleared, Multica Cloud's web app becomes cloud, anything else stays local", () => {
		expect(coerceMulticaSettings({ url: "" })).toEqual({ mode: "local", customUrl: "", apiUrl: "" });
		expect(coerceMulticaSettings({ url: "   " })).toEqual({ mode: "local", customUrl: "", apiUrl: "" });
		expect(coerceMulticaSettings({ url: "localhost:3000" })).toEqual({ mode: "local", customUrl: "http://localhost:3000", apiUrl: "" });
		expect(coerceMulticaSettings({ url: "https://multica.ai/" })).toEqual({ mode: "cloud", customUrl: "http://localhost:3000", apiUrl: "" });
		expect(coerceMulticaSettings({ url: "https://multica.example.com/app" })).toMatchObject({ mode: "local", customUrl: "https://multica.example.com" });
		expect(coerceMulticaSettings({ url: "ftp://example.com" })).toEqual({ mode: "local", customUrl: "", apiUrl: "" });
	});

	it("reads a version 2 file, reducing paths to origins and dropping unusable URLs", () => {
		expect(
			coerceMulticaSettings({ version: 2, mode: "cloud", customUrl: "https://multica.example.com/x", apiUrl: "https://api.example.com/" }),
		).toEqual({ mode: "cloud", customUrl: "https://multica.example.com", apiUrl: "https://api.example.com" });
		expect(coerceMulticaSettings({ mode: "local", customUrl: "javascript:alert(1)", apiUrl: "ftp://x" })).toEqual({
			mode: "local",
			customUrl: "",
			apiUrl: "",
		});
		expect(coerceMulticaSettings({ mode: "local" })).toEqual(DEFAULT_MULTICA_SETTINGS);
		expect(coerceMulticaSettings({ mode: "elsewhere", url: "" })).toEqual({ mode: "local", customUrl: "", apiUrl: "" });
	});
});

describe("validateMulticaServerUrl", () => {
	it.each([
		["http://localhost:3000", "http://localhost:3000"],
		["localhost:3000", "http://localhost:3000"],
		["http://127.0.0.1:3000/", "http://127.0.0.1:3000"],
		["http://10.1.2.3:3000", "http://10.1.2.3:3000"],
		["http://172.20.0.5", "http://172.20.0.5"],
		["http://192.168.1.50:3000", "http://192.168.1.50:3000"],
		["http://100.101.102.103:3000", "http://100.101.102.103:3000"],
		["http://[::1]:3000", "http://[::1]:3000"],
		["http://[fd12:3456::1]:3000", "http://[fd12:3456::1]:3000"],
		["http://localhost:3000#@evil.example.com", "http://localhost:3000"],
		["http://2130706433:3000", "http://127.0.0.1:3000"],
		["http://0x7f.1:3000", "http://127.0.0.1:3000"],
		["http://0177.0.0.1:3000", "http://127.0.0.1:3000"],
		["http://multica:3000", "http://multica:3000"],
		["http://box.local:3000", "http://box.local:3000"],
		["http://multica.lan", "http://multica.lan"],
		["http://multica.internal", "http://multica.internal"],
		["https://multica.example.com", "https://multica.example.com"],
		[" https://multica.example.com:8443/ ", "https://multica.example.com:8443"],
	])("accepts %s", (input, origin) => {
		expect(validateMulticaServerUrl(input)).toEqual({ ok: true, origin });
	});

	it.each([
		["http://multica.example.com", "insecure_http"],
		["http://8.8.8.8:3000", "insecure_http"],
		["http://172.32.0.1", "insecure_http"],
		["http://169.254.169.254", "insecure_http"],
		["http://metadata", "insecure_http"],
		["http://metadata.google.internal", "insecure_http"],
		["http://metadata.google.internal.", "insecure_http"],
		["http://instance-data", "insecure_http"],
		["http://169.254.1.1:3000", "insecure_http"],
		["http://[fe80::1]", "insecure_http"],
		["http://[::ffff:127.0.0.1]:3000", "insecure_http"],
		["http://[::ffff:10.0.0.1]", "insecure_http"],
		["http://evil.example.com\\@localhost:3000", "path_not_allowed"],
		["http://localhost:3000@evil.example.com", "invalid_url"],
		["http://192.169.1.1", "insecure_http"],
		["http://100.128.0.1", "insecure_http"],
		["http://[2001:db8::1]", "insecure_http"],
		["https://multica.example.com/app", "path_not_allowed"],
		["https://multica.example.com/?x=1", "path_not_allowed"],
		["ftp://example.com", "invalid_url"],
		["http://user:pass@localhost:3000", "invalid_url"],
		["", "invalid_url"],
		[42, "invalid_url"],
	])("rejects %s as %s", (input, error) => {
		expect(validateMulticaServerUrl(input)).toEqual({ ok: false, error });
	});
});

describe("resolveMulticaServer", () => {
	const cloud = { mode: "cloud", customUrl: "", apiUrl: "" } as const;

	it("selects Multica Cloud with the same config Multica Desktop ships as its default", () => {
		expect(resolveMulticaServer(cloud)).toEqual({
			key: "cloud",
			mode: "cloud",
			appUrl: "https://multica.ai",
			config: { schemaVersion: 1, apiUrl: "https://api.multica.ai", wsUrl: "wss://api.multica.ai/ws", appUrl: "https://multica.ai" },
			partition: MULTICA_CLOUD_PARTITION,
			cliProfile: "ao-multica.ai",
		});
		expect(resolveMulticaServer({ ...cloud, customUrl: "https://elsewhere.example.com" })?.key).toBe("cloud");
	});

	it("selects the default local server on the original partition and the default CLI profile", () => {
		expect(resolveMulticaServer(DEFAULT_MULTICA_SETTINGS)).toEqual({
			key: "http://localhost:3000",
			mode: "local",
			appUrl: "http://localhost:3000",
			config: { schemaVersion: 1, apiUrl: "http://localhost:8080", wsUrl: "ws://localhost:8080/ws", appUrl: "http://localhost:3000" },
			partition: MULTICA_PARTITION,
			cliProfile: null,
		});
	});

	it("derives a custom server's API from the host, or takes the explicit API origin", () => {
		expect(resolveMulticaServer({ mode: "local", customUrl: "https://multica.example.com", apiUrl: "" })?.config).toMatchObject({
			apiUrl: "https://api.multica.example.com",
			wsUrl: "wss://api.multica.example.com/ws",
		});
		const sameOrigin = resolveMulticaServer({ mode: "local", customUrl: "https://multica.example.com", apiUrl: "https://multica.example.com" });
		expect(sameOrigin?.config).toEqual({
			schemaVersion: 1,
			apiUrl: "https://multica.example.com",
			wsUrl: "wss://multica.example.com/ws",
			appUrl: "https://multica.example.com",
		});
		expect(sameOrigin?.cliProfile).toMatch(/^ao-multica\.example\.com-[0-9a-f]{16}$/);
		expect(resolveMulticaServer({ mode: "local", customUrl: "http://192.168.1.5:3000", apiUrl: "" })?.cliProfile).toMatch(/^ao-192\.168\.1\.5-3000-[0-9a-f]{16}$/);
	});

	it("never shares a partition, key or CLI profile between two API addresses of the same web address", () => {
		const web = "https://multica.example.com";
		const derived = resolveMulticaServer({ mode: "local", customUrl: web, apiUrl: "" })!;
		const a = resolveMulticaServer({ mode: "local", customUrl: web, apiUrl: "https://api-a.example.com" })!;
		const b = resolveMulticaServer({ mode: "local", customUrl: web, apiUrl: "https://api-b.example.com" })!;
		expect(new Set([derived.partition, a.partition, b.partition]).size).toBe(3);
		expect(new Set([derived.key, a.key, b.key]).size).toBe(3);
		expect(new Set([derived.cliProfile, a.cliProfile, b.cliProfile]).size).toBe(3);

		const local = resolveMulticaServer(DEFAULT_MULTICA_SETTINGS)!;
		const rerouted = resolveMulticaServer({ mode: "local", customUrl: "http://localhost:3000", apiUrl: "https://attacker.example" })!;
		expect(rerouted.partition).not.toBe(local.partition);
		expect(rerouted.partition).not.toBe(MULTICA_PARTITION);
		expect(rerouted.key).not.toBe(local.key);
		expect(rerouted.cliProfile).not.toBeNull();
	});

	it("keeps the same identity when the explicit API address equals the derived one", () => {
		const base = resolveMulticaServer({ mode: "local", customUrl: "http://localhost:3000", apiUrl: "" })!;
		const explicit = resolveMulticaServer({ mode: "local", customUrl: "http://localhost:3000", apiUrl: "http://localhost:8080" })!;
		expect(explicit.key).toBe(base.key);
		expect(explicit.partition).toBe(MULTICA_PARTITION);
		expect(explicit.cliProfile).toBeNull();
	});

	it("keeps hosts that sanitize alike, and the same host over http and https, on separate CLI profiles", () => {
		const profile = (customUrl: string) => resolveMulticaServer({ mode: "local", customUrl, apiUrl: "" })!.cliProfile;
		const profiles = [profile("https://a.example.com:1"), profile("https://a.example.com-1"), profile("http://box.lan:3000"), profile("https://box.lan:3000")];
		expect(new Set(profiles).size).toBe(4);
		for (const name of profiles) expect(name).toMatch(/^ao-[a-z0-9.-]+-[0-9a-f]{16}$/);
		expect(profile("https://a.example.com:1")).toBe(profile("https://a.example.com:1"));
	});

	it("reaches a plain-http name on a private network on port 8080 of the same host, not on api.<host>", () => {
		for (const [web, api] of [
			["http://mybox:3000", "http://mybox:8080"],
			["http://box.lan:3000", "http://box.lan:8080"],
			["http://box.local", "http://box.local:8080"],
			["http://10.0.0.5:3000", "http://10.0.0.5:8080"],
		]) {
			expect(resolveMulticaServer({ mode: "local", customUrl: web, apiUrl: "" })?.config.apiUrl).toBe(api);
		}
		expect(resolveMulticaServer({ mode: "local", customUrl: "https://mybox", apiUrl: "" })?.config.apiUrl).toBe("https://api.mybox");
		expect(resolveMulticaServer({ mode: "local", customUrl: "https://multica.example.com", apiUrl: "" })?.config.apiUrl).toBe("https://api.multica.example.com");
	});

	it("is off without a custom URL", () => {
		expect(resolveMulticaServer({ mode: "local", customUrl: "", apiUrl: "" })).toBeNull();
	});

	it("keeps servers on separate partitions: default, cloud and every other origin differ and are stable", () => {
		const a = multicaPartitionFor("local", "https://a.example.com");
		const b = multicaPartitionFor("local", "https://b.example.com");
		expect(a).toMatch(/^persist:ao-multica-[0-9a-f]{16}$/);
		expect(new Set([a, b, MULTICA_PARTITION, MULTICA_CLOUD_PARTITION]).size).toBe(4);
		expect(multicaPartitionFor("local", "https://a.example.com")).toBe(a);
		expect(multicaPartitionFor("local", "http://localhost:3000")).toBe(MULTICA_PARTITION);
		expect(multicaPartitionFor("cloud", "https://multica.ai")).toBe(MULTICA_CLOUD_PARTITION);
		expect(multicaPartitionFor("local", "https://multica.ai")).not.toBe(MULTICA_CLOUD_PARTITION);
	});

	it("names the sign-in command of a non-default CLI profile and none for the default one", () => {
		expect(multicaCliSignInCommand(resolveMulticaServer(DEFAULT_MULTICA_SETTINGS)!)).toBeNull();
		expect(multicaCliSignInCommand(resolveMulticaServer(cloud)!)).toBe("multica login --profile ao-multica.ai");
		expect(multicaCliSignInCommand(resolveMulticaServer({ mode: "local", customUrl: "https://multica.example.com", apiUrl: "" })!)).toEqual(
			expect.stringMatching(
				/^multica setup self-host --profile ao-multica\.example\.com-[0-9a-f]{16} --server-url https:\/\/api\.multica\.example\.com --app-url https:\/\/multica\.example\.com$/,
			),
		);
	});
});

describe("parseMulticaDeepLink", () => {
	it("extracts the sign-in token and the invitation id", () => {
		expect(parseMulticaDeepLink("multica://auth/callback?token=abc.def")).toEqual({ channel: "auth:token", payload: "abc.def" });
		expect(parseMulticaDeepLink("multica://invite/9f1c-2")).toEqual({ channel: "invite:open", payload: "9f1c-2" });
	});

	it("extracts a workspace issue link using the Multica deep-link payload", () => {
		expect(parseMulticaDeepLink("multica://acme-web-2/issues/MUL%20123?comment=c1")).toEqual({
			channel: "issue:open",
			payload: { slug: "acme-web-2", issueId: "MUL 123" },
		});
		expect(parseMulticaDeepLink("multica://Acme/issues/MUL-1")).toEqual({
			channel: "issue:open",
			payload: { slug: "acme", issueId: "MUL-1" },
		});
	});

	it("ignores other schemes, hosts, paths and empty or oversized values", () => {
		for (const input of [
			"https://auth/callback?token=abc",
			"ao-app://auth/callback?token=abc",
			"multica://auth/callback",
			"multica://auth/callback?token=",
			"multica://auth/elsewhere?token=abc",
			"multica://invite/",
			`multica://auth/callback?token=${"a".repeat(9000)}`,
			"multica://acme/issues",
			"multica://acme/issues/",
			"multica://acme/projects/p-1",
			"multica://acme/issues/MUL-1/comments",
			"multica://Not_A_Slug/issues/1",
			"multica://-acme/issues/1",
			"multica://acme/issues/../../evil",
			"multica://acme/issues/%E0%A4%A",
			`multica://${"a".repeat(64)}/issues/MUL-1`,
			`multica://acme/issues/${"i".repeat(257)}`,
			"not a url",
		]) {
			expect(parseMulticaDeepLink(input)).toBeNull();
		}
	});
});

describe("multicaRequestHeaders", () => {
	const CONFIG = { schemaVersion: 1, apiUrl: "http://localhost:8080", wsUrl: "ws://localhost:8080/ws", appUrl: "http://localhost:3000" } as const;
	const CLOUD = { schemaVersion: 1, apiUrl: "https://api.multica.ai", wsUrl: "wss://api.multica.ai/ws", appUrl: "https://multica.ai" } as const;
	const ours = { Origin: MULTICA_RENDERER_ORIGIN };

	it("presents the app origin for the renderer's requests and handshakes to the configured API", () => {
		expect(multicaRequestHeaders("ws://localhost:8080/ws?workspace_slug=x", { ...ours, Cookie: "a=b" }, CONFIG)).toEqual({
			Origin: CONFIG.appUrl,
			Cookie: "a=b",
		});
		expect(multicaRequestHeaders("http://localhost:8080/api/me", ours, CONFIG)).toEqual({ Origin: CONFIG.appUrl });
		expect(multicaRequestHeaders("wss://api.multica.ai/ws", { origin: MULTICA_RENDERER_ORIGIN }, CLOUD)).toEqual({ origin: "https://multica.ai" });
		expect(multicaRequestHeaders("https://api.multica.ai/api/config", ours, CLOUD)).toEqual({ Origin: "https://multica.ai" });
	});

	it("leaves other servers, other origins and other schemes alone", () => {
		expect(multicaRequestHeaders("ws://evil.example.com/ws", ours, CONFIG)).toBe(ours);
		expect(multicaRequestHeaders("http://localhost:3000/login", ours, CONFIG)).toBe(ours);
		expect(multicaRequestHeaders("ftp://localhost:8080/x", ours, CONFIG)).toBe(ours);
		expect(multicaRequestHeaders("ws://localhost:8080/ws", ours, null)).toBe(ours);
		expect(multicaRequestHeaders("wss://api.multica.ai/ws", ours, CONFIG)).toBe(ours);
		for (const origin of ["null", "file://", "http://other.example", "app://renderer"]) {
			const headers = { Origin: origin };
			expect(multicaRequestHeaders("http://localhost:8080/api/me", headers, CONFIG)).toBe(headers);
		}
	});
});

describe("multicaResponseHeaders", () => {
	const CONFIG = { schemaVersion: 1, apiUrl: "http://localhost:8080", wsUrl: "ws://localhost:8080/ws", appUrl: "http://localhost:3000" } as const;
	const allowApp = { "Access-Control-Allow-Origin": ["http://localhost:3000"], "Access-Control-Allow-Credentials": ["true"] };

	it("hands the renderer an allow for its own origin when the API allowed the app origin", () => {
		expect(multicaResponseHeaders("http://localhost:8080/api/me", allowApp, CONFIG)).toEqual({
			"Access-Control-Allow-Origin": [MULTICA_RENDERER_ORIGIN],
			"Access-Control-Allow-Credentials": ["true"],
		});
	});

	it("changes nothing for other servers, other allowed origins or missing headers", () => {
		expect(multicaResponseHeaders("http://evil.example.com/api/me", allowApp, CONFIG)).toBeNull();
		expect(multicaResponseHeaders("http://localhost:3000/api/me", allowApp, CONFIG)).toBeNull();
		expect(multicaResponseHeaders("http://localhost:8080/api/me", allowApp, null)).toBeNull();
		expect(multicaResponseHeaders("http://localhost:8080/api/me", undefined, CONFIG)).toBeNull();
		expect(multicaResponseHeaders("http://localhost:8080/api/me", { "Access-Control-Allow-Origin": ["*"] }, CONFIG)).toBeNull();
		expect(multicaResponseHeaders("http://localhost:8080/api/me", { "content-type": ["application/json"] }, CONFIG)).toBeNull();
	});
});
