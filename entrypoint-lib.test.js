"use strict";

const assert = require("assert");
const fs = require("fs");
const { spawnSync } = require("child_process");
const lib = require("./entrypoint-lib");

const sel = (env) => lib.resolveSelection(env);

// Engine, platform and branch.
assert.deepStrictEqual(sel({ ENGINE: "unity", FRAMEWORK: "carbon-minimal", VERSION: "staging" }), {
	engine: "unity", ferrite: false, platform: "carbon", branch: "staging", version: "staging", minimal: true, moddingRoot: "carbon"
});
assert.deepStrictEqual(sel({ ENGINE: "Ferrite", FRAMEWORK: "Oxide", VERSION: "Public" }), {
	engine: "ferrite", ferrite: true, platform: "oxide", branch: "new-engine", version: "public", minimal: false, moddingRoot: "oxide"
});
assert.strictEqual(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon", VERSION: "staging" }).branch, "new-engine-staging");
assert.strictEqual(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon", VERSION: "release" }).branch, "new-engine");
assert.strictEqual(sel({ FRAMEWORK: "vanilla", VERSION: "public" }).moddingRoot, "");
assert.strictEqual(sel({ FRAMEWORK: "carbon", VERSION: "aux01-staging" }).branch, "public");
assert.strictEqual(sel({ FRAMEWORK: "carbon", VERSION: "aux03" }).branch, "public");
assert.strictEqual(sel({ FRAMEWORK: "carbon-staging" }).branch, "staging");
assert.strictEqual(sel({}).platform, "vanilla");

// A Version switch updates game and framework whatever the toggles say.
{
	const plan = (state, env) => lib.branchUpdatePlan(state, sel(env), env);
	const off = { FRAMEWORK: "oxide", VERSION: "staging", AUTO_UPDATE: "0", FRAMEWORK_UPDATE: "0" };
	assert.deepStrictEqual(plan({ gameBranch: "public", frameworkBranch: "public" }, off),
		{ game: true, framework: true, gameSwitched: true, frameworkSwitched: true, frameworkChanged: false });
	// Same branch, toggles off: nothing.
	assert.deepStrictEqual(plan({ gameBranch: "staging", frameworkBranch: "staging" }, off),
		{ game: false, framework: false, gameSwitched: false, frameworkSwitched: false, frameworkChanged: false });
	// No record yet (first boot on this egg): never forced, so a scheduled wipe can't update by surprise.
	assert.deepStrictEqual(plan(null, off), { game: false, framework: false, gameSwitched: false, frameworkSwitched: false, frameworkChanged: false });
	assert.deepStrictEqual(plan({}, off), { game: false, framework: false, gameSwitched: false, frameworkSwitched: false, frameworkChanged: false });
	// Toggles on still update on the same branch.
	assert.deepStrictEqual(plan({ gameBranch: "staging", frameworkBranch: "staging" }, { ...off, AUTO_UPDATE: "1", FRAMEWORK_UPDATE: "1" }),
		{ game: true, framework: true, gameSwitched: false, frameworkSwitched: false, frameworkChanged: false });
	// A failed framework update earlier leaves frameworkBranch behind: only the framework is retried.
	assert.deepStrictEqual(plan({ gameBranch: "staging", frameworkBranch: "public" }, off),
		{ game: false, framework: true, gameSwitched: false, frameworkSwitched: true, frameworkChanged: false });
	// Ferrite release -> staging.
	const fer = { ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "staging" };
	assert.deepStrictEqual(plan({ gameBranch: "new-engine", frameworkBranch: "new-engine" }, fer),
		{ game: true, framework: true, gameSwitched: true, frameworkSwitched: true, frameworkChanged: false });
	// Vanilla has no framework to update.
	assert.deepStrictEqual(plan({ gameBranch: "public" }, { FRAMEWORK: "vanilla", VERSION: "staging" }),
		{ game: true, framework: false, gameSwitched: true, frameworkSwitched: false, frameworkChanged: false });
}

// A Framework switch on the same branch installs the new framework once, whatever the toggle says.
{
	const env = (FRAMEWORK, extra) => ({ FRAMEWORK, VERSION: "public", AUTO_UPDATE: "0", FRAMEWORK_UPDATE: "0", ...extra });
	const plan = (state, e) => lib.branchUpdatePlan(state, sel(e), e);
	const start = (state, e) => lib.startingState(state, sel(e));
	const on = (framework) => ({ gameBranch: "public", frameworkBranch: "public", framework });
	assert.deepStrictEqual(plan(on("carbon"), env("oxide")),
		{ game: false, framework: true, gameSwitched: false, frameworkSwitched: false, frameworkChanged: true });
	assert.strictEqual(plan(on("carbon"), env("carbon-minimal")).framework, true);
	assert.strictEqual(plan(on("oxide"), env("oxide")).framework, false);
	// Until the install succeeds the old framework stays recorded, so it is retried.
	assert.strictEqual(start(on("carbon"), env("oxide")).framework, "carbon");
	// Records from before the framework was stored adopt the current one without updating.
	const old = { gameBranch: "public", frameworkBranch: "public" };
	assert.strictEqual(plan(old, env("oxide")).framework, false);
	assert.deepStrictEqual(start(old, env("oxide")), on("oxide"));
	assert.deepStrictEqual(start(null, env("oxide")), on("oxide"));
	// Oxide -> Vanilla -> Oxide: Vanilla removed the Oxide files, so they are installed again.
	const vanilla = start(on("oxide"), env("vanilla"));
	assert.strictEqual(plan(on("oxide"), env("vanilla")).framework, false);
	assert.strictEqual(vanilla.framework, "vanilla");
	assert.strictEqual(plan(vanilla, env("oxide")).framework, true);
	// A server first started as Vanilla installs a framework chosen later.
	assert.strictEqual(plan(start(null, env("vanilla")), env("carbon")).framework, true);
}

// FRAMEWORK as the startup line and wrapper see it.
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "Carbon-Minimal" })), "carbon-minimal");
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "OXIDE" })), "oxide");
assert.strictEqual(lib.normalizedFramework(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide" })), "oxide-ferrite");
assert.strictEqual(lib.normalizedFramework(sel({ FRAMEWORK: "vanilla" })), "vanilla");

// Validation.
const check = (env) => lib.validateSelection(sel(env));
// Steam removed the aux branches: warn and use public/release.
assert.deepStrictEqual(check({ FRAMEWORK: "oxide", VERSION: "aux02" }).errors, []);
assert.match(check({ FRAMEWORK: "oxide", VERSION: "aux02" }).warnings.join(" "), /no longer has the aux02 branch; using public/);
// Oxide has a Ferrite staging build; Carbon warns and installs its release build.
assert.deepStrictEqual(check({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "staging" }), { errors: [], warnings: [] });
assert.strictEqual(lib.frameworkPackage(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "staging" })).url,
	"https://downloads.oxidemod.com/artifacts/Oxide.Rust/ferrite-staging/Oxide.Rust-linux.zip");
// Oxide replaces Assembly-CSharp.dll, so each Steam branch needs the Oxide build made for it:
// new-engine <-> ferrite, new-engine-staging <-> ferrite-staging. A wrong pair crashes at boot.
for (const [VERSION, branch, build] of [["public", "new-engine", "ferrite"], ["release", "new-engine", "ferrite"], ["staging", "new-engine-staging", "ferrite-staging"]]) {
	const pair = sel({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION });
	assert.strictEqual(pair.branch, branch);
	assert.strictEqual(lib.frameworkPackage(pair).url, `https://downloads.oxidemod.com/artifacts/Oxide.Rust/${build}/Oxide.Rust-linux.zip`);
}
// Nothing in the selection stops the server: no build for a branch is only a warning.
for (const env of [{ FRAMEWORK: "oxide", VERSION: "aux02" }, { ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "staging" }, { ENGINE: "ferrite", FRAMEWORK: "carbon-minimal", VERSION: "staging" }]) {
	assert.deepStrictEqual(check(env).errors, [], JSON.stringify(env));
}
{
	const noBuild = lib.validateSelection({ engine: "unity", ferrite: false, platform: "carbon", branch: "aux09", version: "", minimal: false, moddingRoot: "carbon" });
	assert.deepStrictEqual(noBuild.errors, []);
	assert.match(noBuild.warnings.join(" "), /no Carbon build for the aux09 branch; starting with the installed framework files/);
}
assert.match(fs.readFileSync("./entrypoint.js", "utf8"), /Could not update \$\{pkg\.label\}/);
assert.deepStrictEqual(check({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "public" }), { errors: [], warnings: [] });
assert.deepStrictEqual(check({ ENGINE: "ferrite", FRAMEWORK: "carbon", VERSION: "staging" }).errors, []);
assert.match(check({ ENGINE: "ferrite", FRAMEWORK: "carbon", VERSION: "staging" }).warnings.join(" "), /made for new-engine/);
assert.match(check({ ENGINE: "ferrite", FRAMEWORK: "carbon-minimal", VERSION: "public" }).warnings.join(" "), /no Minimal build for Ferrite/);
assert.deepStrictEqual(check({ ENGINE: "ferrite", FRAMEWORK: "carbon", VERSION: "public" }), { errors: [], warnings: [] });
assert.deepStrictEqual(check({ FRAMEWORK: "oxide", VERSION: "staging" }), { errors: [], warnings: [] });

// Carbon on Ferrite starts through RustCarbonDedicated with the same arguments.
assert.strictEqual(lib.serverLauncher(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon" })), "RustCarbonDedicated");
assert.strictEqual(lib.serverLauncher(sel({ ENGINE: "ferrite", FRAMEWORK: "carbon-minimal" })), "RustCarbonDedicated");
assert.strictEqual(lib.serverLauncher(sel({ ENGINE: "ferrite", FRAMEWORK: "oxide" })), "RustDedicated");
assert.strictEqual(lib.serverLauncher(sel({ ENGINE: "unity", FRAMEWORK: "carbon" })), "RustDedicated");
assert.strictEqual(lib.withLauncher("./RustDedicated -batchmode +x", "RustCarbonDedicated"), "./RustCarbonDedicated -batchmode +x");
assert.strictEqual(lib.withLauncher("./RustDedicated -batchmode", "RustDedicated"), "./RustDedicated -batchmode");
assert.strictEqual(lib.withLauncher("./RustDedicatedX -a", "RustCarbonDedicated"), "./RustDedicatedX -a");

// Framework downloads.
const url = (env) => (lib.frameworkPackage(sel(env)) || {}).url;
const CARBON = "https://github.com/CarbonCommunity/Carbon/releases/download";
assert.strictEqual(url({ FRAMEWORK: "oxide", VERSION: "public" }),
	"https://github.com/OxideMod/Oxide.Rust/releases/latest/download/Oxide.Rust-linux.zip");
assert.strictEqual(url({ FRAMEWORK: "oxide", VERSION: "staging" }),
	"https://downloads.oxidemod.com/artifacts/Oxide.Rust/staging/Oxide.Rust-linux.zip");
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "oxide", VERSION: "public" }),
	"https://downloads.oxidemod.com/artifacts/Oxide.Rust/ferrite/Oxide.Rust-linux.zip");
assert.strictEqual(url({ FRAMEWORK: "carbon", VERSION: "public" }), `${CARBON}/production_build/Carbon.Linux.Release.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon-minimal", VERSION: "public" }), `${CARBON}/production_build/Carbon.Linux.Minimal.tar.gz`);
assert.strictEqual(url({ FRAMEWORK: "carbon", VERSION: "staging" }), `${CARBON}/rustbeta_staging_build/Carbon.Linux.Debug.tar.gz`);
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "carbon" }), `${CARBON}/ferrite_new_engine_build/Carbon.Linux.Debug.Ferrite.tar.gz`);
assert.strictEqual(url({ ENGINE: "ferrite", FRAMEWORK: "carbon-minimal", VERSION: "staging" }), `${CARBON}/ferrite_new_engine_build/Carbon.Linux.Debug.Ferrite.tar.gz`);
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
assert.deepStrictEqual(lib.steamCmdArgs("/home/container", "new-engine-staging", false),
	["+force_install_dir", "/home/container", "+login", "anonymous", "+app_update", "258550", "-beta", "new-engine-staging", "+quit"]);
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
	const egg = JSON.parse(fs.readFileSync("./eggs/evlaar-rust-2.5.json", "utf8"));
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
assert.match(entrypoint, /lib\.withLauncher\(expandStartup\(\), serverLauncher\(sel\)\)/);
assert.match(entrypoint, /HarmonyMods", "Carbon\.Ferrite\.dll"/);
assert.match(entrypoint, /for \(const sig of \["SIGTERM", "SIGINT"\]\)/);
assert.match(fs.readFileSync("./.dockerignore", "utf8"), /^eggs$/m);

// Roll Back keeps no copy when Engine moves between Unity and Ferrite.
assert.strictEqual(lib.engineSwitched("public", "new-engine"), true);
assert.strictEqual(lib.engineSwitched("new-engine-staging", "staging"), true);
assert.strictEqual(lib.engineSwitched("public", "staging"), false);
assert.strictEqual(lib.engineSwitched("new-engine", "new-engine-staging"), false);
assert.strictEqual(lib.engineSwitched(undefined, "new-engine"), false);

console.log("entrypoint tests passed");
