"use strict";

const assert = require("assert");
const fs = require("fs");
const { spawnSync } = require("child_process");
const lib = require("./entrypoint-lib");

const sel = (env) => lib.resolveSelection(env);

// Engine, platform and branch.
assert.deepStrictEqual(sel({ ENGINE: "unity", FRAMEWORK: "carbon-minimal", VERSION: "staging" }), {
	engine: "unity", ferrite: false, platform: "carbon", branch: "staging", minimal: true, moddingRoot: "carbon"
});
assert.deepStrictEqual(sel({ ENGINE: "Ferrite", FRAMEWORK: "Oxide", VERSION: "staging" }), {
	engine: "ferrite", ferrite: true, platform: "oxide", branch: "new-engine", minimal: false, moddingRoot: "oxide"
});
assert.strictEqual(sel({ FRAMEWORK: "vanilla", VERSION: "public" }).moddingRoot, "");
assert.strictEqual(sel({ FRAMEWORK: "carbon", VERSION: "aux01-staging" }).branch, "aux01-staging");
assert.strictEqual(sel({ FRAMEWORK: "carbon", VERSION: "aux03" }).branch, "aux03");
assert.strictEqual(sel({ FRAMEWORK: "carbon-staging" }).branch, "staging");
assert.strictEqual(sel({}).platform, "vanilla");

// FRAMEWORK as the startup line and wrapper see it.
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "Carbon-Minimal" })), "carbon-minimal");
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "OXIDE" })), "oxide");
assert.strictEqual(lib.normalizedFramework(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide" })), "oxide-ferrite");
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "vanilla" })), "vanilla");

// Validation.
assert.strictEqual(lib.validateSelection(sel({ FRAMEWORK: "oxide", VERSION: "aux02" })).errors.length, 1);
assert.deepStrictEqual(lib.validateSelection(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "aux02" })).errors, []);
assert.deepStrictEqual(lib.validateSelection(sel({ FRAMEWORK: "carbon", VERSION: "aux02" })).errors, []);

// Framework downloads.
const url = (env) => (lib.frameworkPackage(sel(env)) || {}).url;
const CARBON = "https://github.com/CarbonCommunity/Carbon/releases/download";
assert.strictEqual(url({ FRAMEWORK: "oxide", VERSION: "public" }),
	"https://github.com/OxideMod/Oxide.Rust/releases/latest/download/Oxide.Rust-linux.zip");
assert.strictEqual(url({ FRAMEWORK: "oxide", VERSION: "staging" }),
	"https://downloads.oxidemod.com/artifacts/Oxide.Rust/staging/Oxide.Rust-linux.zip");
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "public" }),
	"https://downloads.oxidemod.com/artifacts/Oxide.Rust/ferrite/Oxide.Rust-linux.zip");
assert.strictEqual(url({ FRAMEWORK: "oxide", VERSION: "aux02" }), undefined);
assert.strictEqual(url({ FRAMEWORK: "carbon", VERSION: "public" }), `${CARBON}/production_build/Carbon.Linux.Release.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon-minimal", VERSION: "public" }), `${CARBON}/production_build/Carbon.Linux.Minimal.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon", VERSION: "staging" }), `${CARBON}/rustbeta_staging_build/Carbon.Linux.Debug.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon", VERSION: "aux01-staging" }), `${CARBON}/rustbeta_aux01_build/Carbon.Linux.Debug.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon-minimal", VERSION: "aux02" }), `${CARBON}/rustbeta_aux02_build/Carbon.Linux.Minimal.tar.gz`);
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "carbon" }), `${CARBON}/edge_3.0_build/Carbon.Linux.Debug.Ferrite.tar.gz`);
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "carbon-minimal" }), `${CARBON}/edge_3.0_build/Carbon.Linux.Minimal.Ferrite.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "vanilla" }), undefined);

// Loader and extension folders.
assert.strictEqual(lib.needsDoorstop(sel({ FRAMEWORK: "carbon" })), true);
assert.strictEqual(lib.needsDoorstop(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon" })), false);
assert.strictEqual(lib.needsDoorstop(sel({ FRAMEWORK: "oxide" })), false);
assert.strictEqual(lib.extensionDirectory(sel({ FRAMEWORK: "carbon" })), "carbon/extensions");
assert.strictEqual(lib.extensionDirectory(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon" })), "carbon/extensions");
assert.strictEqual(lib.extensionDirectory(sel({ FRAMEWORK: "oxide" })), "RustDedicated_Data/Managed");
assert.strictEqual(lib.extensionDirectory(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide" })), "oxide/.oxide");
assert.deepStrictEqual(lib.enabledExtensions({ CHAOS_EXT: "1", DISCORD_EXT: "0" }).map((e) => e.env), ["CHAOS_EXT"]);

// Steam arguments.
assert.deepStrictEqual(lib.steamCmdArgs("/home/container", "public", true),
	["+force_install_dir", "/home/container", "+login", "anonymous", "+app_update", "258550", "validate", "+quit"]);
assert.deepStrictEqual(lib.steamCmdArgs("/home/container", "new-engine", false),
	["+force_install_dir", "/home/container", "+login", "anonymous", "+app_update", "258550", "-beta", "new-engine", "+quit"]);
assert.deepStrictEqual(lib.depotDownloaderArgs("/x", "staging", true),
	["-app", "258550", "-dir", "/x", "-branch", "staging", "-validate"]);
assert.strictEqual(lib.isSteamDownloadCommand("/home/container/steamcmd/steamcmd.sh"), true);
assert.strictEqual(lib.isSteamDownloadCommand("/home/container/DepotDownloader/DepotDownloader"), true);
assert.strictEqual(lib.isSteamDownloadCommand("curl"), false);

assert.strictEqual(lib.maskSecrets("+rcon.password hunter22 x", ["hunter22"]), "+rcon.password ******** x");

// Custom map URL check: only a 2xx answer keeps the custom map.
for (const code of ["200", "206", " 200\n"]) assert.strictEqual(lib.mapUrlWorks(code), true, code);
for (const code of ["404", "403", "500", "301", "000", "", null, "abc"]) assert.strictEqual(lib.mapUrlWorks(code), false, String(code));
{
	const args = lib.mapUrlCheckArgs("https://maps.test/a.map?x=1&y=2");
	assert.strictEqual(args.at(-1), "https://maps.test/a.map?x=1&y=2");
	assert.ok(args.includes("-L") && args.includes("--max-time"));
	assert.deepStrictEqual(args.slice(args.indexOf("-r"), args.indexOf("-r") + 2), ["-r", "0-0"]);
	assert.ok(!args.includes("-f") && !args.includes("-fsSL"), "curl must print the HTTP code, not fail on it");
}
assert.match(fs.readFileSync("./entrypoint.js", "utf8").replace(/\r\n/g, "\n"), /await resolveAppPublicIp\(\);\n\tcheckMapUrl\(\);/);

// The egg's startup line through the real two-stage expansion: the entrypoint's
// eval + {{VAR}} rewrite, then the wrapper's `bash -lc`.
const bashCheck = spawnSync("bash", ["-c", "exit 0"]);
if (bashCheck.status === 0) {
	const egg = JSON.parse(fs.readFileSync("./eggs/evlaar-rust-2.4.json", "utf8"));
	const base = {
		SERVER_PORT: "28015", QUERY_PORT: "28017", RCON_PORT: "28016", APP_PORT: "28082",
		SERVER_IDENTITY: "rust", GAMEMODE: "vanilla", MAX_PLAYERS: "40", RCON_PASS: "pw", SAVEINTERVAL: "60",
		HOSTNAME: "Bob's $(echo PWNED) `id` server", DESCRIPTION: "Don't cheat\\n& have fun",
		SERVER_URL: "https://x.test/?a=1&b=2", SERVER_IMG: "", SERVER_LOGO: "",
		LEVEL: "Procedural Map", WORLD_SIZE: "3000", WORLD_SEED: "1", MAP_URL: "",
		APP_PUBLIC_IP: "", SERVER_TAGS: "", ADDITIONAL_ARGS: "+server.pve true"
	};
	const argvFor = (overrides) => {
		const env = { ...process.env, ...base, ...overrides, STARTUP: egg.startup };
		const expanded = spawnSync("bash", ["-c", lib.STARTUP_EXPAND_SCRIPT], { env, encoding: "utf8" });
		assert.strictEqual(expanded.status, 0, expanded.stderr);
		const startup = expanded.stdout.trim();
		assert.ok(startup.startsWith("./RustDedicated "), startup);
		const args = startup.slice("./RustDedicated ".length);
		const out = spawnSync("bash", ["-lc", `printf '%s\\0' ${args}`], { env, encoding: "utf8" });
		assert.strictEqual(out.status, 0, out.stderr);
		return out.stdout.split("\0").slice(0, -1);
	};
	const valueOf = (argv, flag) => {
		const i = argv.indexOf(flag);
		return i === -1 ? undefined : argv[i + 1];
	};

	let argv = argvFor({ FRAMEWORK: "carbon" });
	assert.strictEqual(valueOf(argv, "-carbon.rootdir"), "carbon");
	assert.ok(!argv.includes("+oxide.directory"));
	assert.strictEqual(valueOf(argv, "+server.hostname"), base.HOSTNAME);
	assert.strictEqual(valueOf(argv, "+server.description"), base.DESCRIPTION);
	assert.strictEqual(valueOf(argv, "+server.url"), base.SERVER_URL);
	assert.strictEqual(valueOf(argv, "+server.headerimage"), "");
	assert.strictEqual(valueOf(argv, "+server.queryport"), "28017");
	assert.strictEqual(valueOf(argv, "+server.level"), "Procedural Map");
	assert.strictEqual(valueOf(argv, "+server.worldsize"), "3000");
	assert.ok(!argv.includes("+server.levelurl"));
	assert.ok(!argv.includes("+app.publicip"));
	assert.ok(!argv.includes("+server.tags"));
	assert.strictEqual(valueOf(argv, "-logfile"), "-");
	assert.strictEqual(valueOf(argv, "+server.pve"), "true");

	for (const fw of ["oxide", "Oxide", "oxide-ferrite"]) {
		argv = argvFor({ FRAMEWORK: fw });
		assert.strictEqual(valueOf(argv, "+oxide.directory"), "oxide", fw);
		assert.ok(!argv.includes("-carbon.rootdir"), fw);
	}
	argv = argvFor({ FRAMEWORK: "vanilla" });
	assert.ok(!argv.includes("-carbon.rootdir") && !argv.includes("+oxide.directory"));
	argv = argvFor({ FRAMEWORK: "carbon-minimal" });
	assert.strictEqual(valueOf(argv, "-carbon.rootdir"), "carbon");

	argv = argvFor({ FRAMEWORK: "carbon", MAP_URL: "https://maps.test/a.map?x=1&y=2", APP_PUBLIC_IP: "1.2.3.4", SERVER_TAGS: "weekly,NA" });
	assert.strictEqual(valueOf(argv, "+server.levelurl"), "https://maps.test/a.map?x=1&y=2");
	assert.ok(!argv.includes("+server.level") && !argv.includes("+server.worldsize"));
	assert.strictEqual(valueOf(argv, "+app.publicip"), "1.2.3.4");
	assert.strictEqual(valueOf(argv, "+server.tags"), "weekly,NA");
} else {
	console.log("bash not found; skipped startup expansion checks");
}

// Image wiring.
const dockerfile = fs.readFileSync("./Dockerfile", "utf8");
assert.match(dockerfile, /^FROM debian:trixie-slim$/m);
assert.match(dockerfile, /ENTRYPOINT \["\/usr\/bin\/tini", "--"\]/);
const entrypoint = fs.readFileSync("./entrypoint.js", "utf8");
assert.match(entrypoint, /spawn\("node", \["\/wrapper\.js", startup\]/);
assert.match(entrypoint, /for \(const sig of \["SIGTERM", "SIGINT"\]\)/);
assert.match(fs.readFileSync("./.dockerignore", "utf8"), /^eggs$/m);

console.log("entrypoint tests passed");
