"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const engine = require("./engine");

async function main() {

function bash(script, env) {
	const result = spawnSync("bash", ["-lc", script], {
		env: { ...process.env, ...env },
		encoding: "utf8"
	});
	return result;
}

function assertChoiceRule(rules, choices) {
	assert.match(rules, /^required\|in:/);
	assert.doesNotMatch(rules, /regex:/);
	const listed = rules.slice("required|in:".length).split(",");
	assert.deepStrictEqual(listed, choices);
}

function extractMarked(script, name) {
	const start = script.indexOf(name + "() {");
	const endMarker = "# end " + name;
	const end = script.indexOf(endMarker, start);
	assert.ok(start !== -1 && end !== -1, "missing " + name);
	return script.slice(start, end);
}

const eggs = fs.readdirSync(".").filter((name) => name.startsWith("evlaar-rust") && name.endsWith(".json"));
assert.ok(eggs.length > 0);

const cases = [
	[{ ENGINE: "ferrite", VERSION: "public", FRAMEWORK: "oxide" }, "new-engine"],
	[{ ENGINE: "Ferrite", VERSION: "staging", FRAMEWORK: "carbon" }, "new-engine"],
	[{ ENGINE: "new-engine", VERSION: "public", FRAMEWORK: "vanilla" }, "new-engine"],
	[{ ENGINE: "unity", VERSION: "public", FRAMEWORK: "carbon" }, "public"],
	[{ ENGINE: "unity", VERSION: "release", FRAMEWORK: "oxide" }, "public"],
	[{ ENGINE: "unity", VERSION: "staging", FRAMEWORK: "oxide" }, "staging"],
	[{ ENGINE: "unity", VERSION: "aux01-staging", FRAMEWORK: "carbon" }, "aux01-staging"],
	[{ ENGINE: "unity", VERSION: "aux02", FRAMEWORK: "carbon" }, "aux02"],
	[{ ENGINE: "", VERSION: "", FRAMEWORK: "oxide-staging" }, "staging"],
	[{}, "public"]
];

for (const [env, branch] of cases) {
	assert.strictEqual(engine.resolveServerBranch(env), branch, JSON.stringify(env));
}

assert.strictEqual(engine.oxideLinuxUrl({ ENGINE: "unity", VERSION: "public", FRAMEWORK: "oxide" }), engine.OXIDE_LINUX.unity);
assert.strictEqual(engine.oxideLinuxUrl({ ENGINE: "unity", VERSION: "staging", FRAMEWORK: "Oxide" }), engine.OXIDE_LINUX.staging);
assert.strictEqual(engine.oxideLinuxUrl({ ENGINE: "ferrite", VERSION: "staging", FRAMEWORK: "oxide" }), engine.OXIDE_LINUX.ferrite);
assert.strictEqual(engine.oxideLinuxUrl({ ENGINE: "ferrite", FRAMEWORK: "vanilla" }), "");
assert.strictEqual(engine.oxideExtensionDirectory("oxide"), "RustDedicated_Data/Managed");
assert.strictEqual(engine.oxideExtensionDirectory("oxide-staging"), "RustDedicated_Data/Managed");
assert.strictEqual(engine.oxideExtensionDirectory(engine.FERRITE_FRAMEWORK), "oxide/.oxide");
assert.strictEqual(engine.oxideExtensionDirectory("carbon"), "");

assert.deepStrictEqual(engine.oxideUpdatePlan({ FRAMEWORK_UPDATE: "0", FRAMEWORK: "oxide-ferrite" }), { action: "upstream" });
assert.strictEqual(engine.oxideUpdatePlan({ FRAMEWORK_UPDATE: "1", FRAMEWORK: "oxide" }).action, "upstream");
const ferritePlan = engine.oxideUpdatePlan({ FRAMEWORK_UPDATE: "1", FRAMEWORK: "oxide-ferrite" });
assert.strictEqual(ferritePlan.url, engine.OXIDE_LINUX.ferrite);

assert.deepStrictEqual(engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "0", ENGINE: "ferrite", FRAMEWORK: "carbon" }), { action: "upstream" });
assert.strictEqual(engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "unity", FRAMEWORK: "carbon" }).action, "upstream");
assert.strictEqual(engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "ferrite", FRAMEWORK: "oxide-ferrite" }).action, "upstream");
assert.match(engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "ferrite", FRAMEWORK: "oxide-ferrite" }).skipped, /leaves the Carbon files unchanged/);
assert.match(engine.oxideUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "ferrite", FRAMEWORK: "carbon" }).skipped, /leaves the Oxide files unchanged/);
assert.strictEqual(engine.oxideUpdatePlan({ FRAMEWORK_UPDATE: "1", FRAMEWORK: "oxide" }).skipped, undefined);
assert.strictEqual(engine.readManagedVersion(Buffer.from("2.0.4163.0 Version=2.0.3809.0")), "2.0.4163");
assert.strictEqual(engine.readManagedVersion(Buffer.from("92.0.8022-ferrite+42b549cb 2.0.8022-ferrite+42b549cb6971edcc Version=2.0.3818.0")), "2.0.8022-ferrite");
assert.strictEqual(engine.readManagedVersion(Buffer.from("3.0.117-DebugUnix+14d8867bf72eb6d5")), "3.0.117-DebugUnix");
const versionFs = {
	readFileSync(file) {
		if (file.endsWith("Oxide.Core.dll")) return Buffer.from("2.0.4163.0 Version=2.0.3809.0");
		if (file.endsWith("Oxide.Rust.dll")) return Buffer.from("2.0.8022-ferrite+42b549cb6971edcc");
		if (file.endsWith("Oxide.Ferrite.dll")) return Buffer.from("2.0.2.0");
		if (file.endsWith("Carbon.Ferrite.dll")) return Buffer.from("3.0.117-DebugUnix+14d8867bf72e");
		throw new Error("missing " + file);
	}
};
assert.strictEqual(
	engine.describeInstalledVersions(versionFs, "/home/container", ["Oxide Core", "Oxide Rust", "Oxide Ferrite"]),
	"Oxide Core 2.0.4163, Oxide Rust 2.0.8022-ferrite, Oxide Ferrite 2.0.2"
);
assert.strictEqual(engine.describeInstalledVersions(versionFs, "/home/container", ["Carbon"]), "Carbon 3.0.117-DebugUnix");
const carbonPlan = engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "ferrite", FRAMEWORK: "carbon" });
assert.strictEqual(carbonPlan.url, engine.CARBON_FERRITE.debug);
assert.strictEqual(carbonPlan.label, "Carbon");
const minimalPlan = engine.carbonUpdatePlan({ FRAMEWORK_UPDATE: "1", ENGINE: "Ferrite", FRAMEWORK: "carbon-minimal" });
assert.strictEqual(minimalPlan.url, engine.CARBON_FERRITE.minimal);
assert.strictEqual(minimalPlan.label, "Carbon Minimal");

assert.strictEqual(engine.ferriteExtensionPlan({ FRAMEWORK: "oxide", RUSTEDIT_EXT: "1" }), null);
const extPlan = engine.ferriteExtensionPlan({
	FRAMEWORK: "oxide-ferrite",
	RUSTEDIT_EXT: "1",
	DISCORD_EXT: "0",
	CHAOS_EXT: "1"
});
assert.strictEqual(extPlan.directory, "oxide/.oxide");
assert.deepStrictEqual(extPlan.files.map((item) => item.file), ["Oxide.Ext.RustEdit.dll", "Oxide.Ext.Chaos.dll"]);

const removedExtensions = [];
const removed = engine.removeDisabledExtensions({
	FRAMEWORK: "carbon",
	CHAOS_EXT: "0",
	RUSTEDIT_EXT: "1",
	DISCORD_EXT: "0"
}, {
	root: "/home/container",
	fs: {
		unlinkSync(file) {
			removedExtensions.push(file);
		}
	}
});
assert.strictEqual(removedExtensions.some((file) => file.endsWith("Oxide.Ext.RustEdit.dll")), false);
assert.deepStrictEqual(removed, [
	"/home/container/carbon/extensions/Oxide.Ext.Discord.dll",
	"/home/container/RustDedicated_Data/Managed/Oxide.Ext.Discord.dll",
	"/home/container/oxide/.oxide/Oxide.Ext.Discord.dll",
	"/home/container/carbon/extensions/Oxide.Ext.Chaos.dll",
	"/home/container/RustDedicated_Data/Managed/Oxide.Ext.Chaos.dll",
	"/home/container/oxide/.oxide/Oxide.Ext.Chaos.dll"
]);
assert.deepStrictEqual(removedExtensions, removed);
const kept = engine.removeDisabledExtensions({
	FRAMEWORK: "carbon",
	CHAOS_EXT: "false",
	RUSTEDIT_EXT: "true",
	DISCORD_EXT: "False"
}, {
	root: "/home/container",
	fs: { unlinkSync(file) { return file; } }
});
assert.strictEqual(kept.some((file) => file.endsWith("Oxide.Ext.RustEdit.dll")), false);
assert.strictEqual(kept.filter((file) => file.endsWith("Oxide.Ext.Chaos.dll")).length, 3);
assert.strictEqual(kept.filter((file) => file.endsWith("Oxide.Ext.Discord.dll")).length, 3);

const calls = [];
const fakeFs = {
	unlinkSync(file) { calls.push(["unlink", file]); }
};
await engine.installOxideZip("https://example.test/oxide.zip", {
	fetchToFile(url, file) { calls.push(["fetch", url, file]); },
	spawnStreaming(cmd, args) { calls.push(["spawn", cmd, args.join(" ")]); },
	fs: fakeFs,
	checkModdingRoot() { calls.push(["root"]); }
});
assert.deepStrictEqual(calls, [
	["fetch", "https://example.test/oxide.zip", "/home/container/umod.zip"],
	["spawn", "unzip", "-o -q umod.zip"],
	["unlink", "/home/container/umod.zip"],
	["root"]
]);

const carbonCalls = [];
await engine.installCarbonArchive("https://example.test/carbon.tar.gz", {
	fetchToFile(url, file) { carbonCalls.push(["fetch", url, file]); },
	spawnStreaming(cmd, args) { carbonCalls.push(["spawn", cmd, args.join(" ")]); },
	fs: { unlinkSync(file) { carbonCalls.push(["unlink", file]); } },
	checkModdingRoot() { carbonCalls.push(["root"]); }
});
assert.deepStrictEqual(carbonCalls, [
	["fetch", "https://example.test/carbon.tar.gz", "/home/container/carbon.tar.gz"],
	["spawn", "tar", "-xzf carbon.tar.gz"],
	["unlink", "/home/container/carbon.tar.gz"],
	["root"]
]);

function fakeUpstream() {
	return {
		normalizePlatform(value) {
			const name = String(value || "").trim().toLowerCase();
			if (name.startsWith("carbon")) return "carbon";
			if (name.startsWith("oxide")) return "oxide";
			if (name === "vanilla" || name === "") return "vanilla";
			return name;
		},
		getServerBranch() { return "public"; },
		applyFrameworkEnv() {
			const framework = String(process.env.FRAMEWORK || "").toLowerCase();
			const version = String(process.env.VERSION || "").toLowerCase();
			if (version) {
				if (framework.startsWith("oxide")) {
					process.env.FRAMEWORK = version === "staging" ? "oxide-staging" : "oxide";
				} else if (framework.startsWith("carbon")) {
					process.env.FRAMEWORK = version === "staging" ? "carbon-staging" : "carbon";
				}
				else process.env.FRAMEWORK = "vanilla";
			}
			process.env.RUST_BRANCH = "public";
		},
		validateFrameworkVersion() {
			return { ok: false, message: "upstream rejected" };
		}
	};
}

const saved = {
	ENGINE: process.env.ENGINE,
	FRAMEWORK: process.env.FRAMEWORK,
	VERSION: process.env.VERSION,
	RUST_BRANCH: process.env.RUST_BRANCH,
	MODDING_ROOT: process.env.MODDING_ROOT
};
function restoreEnv() {
	for (const key of Object.keys(saved)) {
		if (saved[key] === undefined) delete process.env[key];
		else process.env[key] = saved[key];
	}
}

const facade = engine.createFrameworkFacade(fakeUpstream());
process.env.ENGINE = "ferrite";
process.env.FRAMEWORK = "Oxide";
process.env.VERSION = "staging";
facade.applyFrameworkEnv();
assert.strictEqual(process.env.ENGINE, "ferrite");
assert.strictEqual(process.env.FRAMEWORK, "oxide-ferrite");
assert.strictEqual(process.env.MODDING_ROOT, "oxide");
assert.strictEqual(process.env.RUST_BRANCH, "new-engine");
assert.strictEqual(facade.getServerBranch(), "new-engine");
assert.strictEqual(facade.validateFrameworkVersion().ok, true);

process.env.FRAMEWORK = "Carbon-Minimal";
process.env.VERSION = "public";
facade.applyFrameworkEnv();
assert.strictEqual(process.env.FRAMEWORK, "carbon-minimal");
assert.strictEqual(process.env.MODDING_ROOT, "carbon");
assert.strictEqual(process.env.RUST_BRANCH, "new-engine");
assert.strictEqual(facade.validateFrameworkVersion().ok, true);

process.env.FRAMEWORK = "carbon";
process.env.VERSION = "staging";
facade.applyFrameworkEnv();
assert.strictEqual(process.env.FRAMEWORK, "carbon");
assert.strictEqual(process.env.RUST_BRANCH, "new-engine");
assert.strictEqual(facade.validateFrameworkVersion().ok, true);

process.env.ENGINE = "Unity";
process.env.FRAMEWORK = "OXIDE";
process.env.VERSION = "public";
facade.applyFrameworkEnv();
assert.strictEqual(process.env.ENGINE, "unity");
assert.strictEqual(process.env.FRAMEWORK, "oxide");
assert.strictEqual(process.env.MODDING_ROOT, "oxide");
assert.strictEqual(facade.getServerBranch(), "public");

process.env.FRAMEWORK = "Carbon-Minimal";
process.env.VERSION = "Staging";
facade.applyFrameworkEnv();
assert.strictEqual(process.env.FRAMEWORK, "carbon-staging-minimal");
assert.strictEqual(process.env.MODDING_ROOT, "carbon");
assert.deepStrictEqual(facade.validateFrameworkVersion(), { ok: false, message: "upstream rejected" });
restoreEnv();

function expandStartup(startup, env) {
	const result = bash('eval echo "$STARTUP" | sed -e \'s/{{/${/g\' -e \'s/}}/}/g\'', {
		...env,
		STARTUP: startup
	});
	assert.strictEqual(result.status, 0, result.stderr);
	return result.stdout.trim();
}

for (const eggName of eggs) {
	const egg = JSON.parse(fs.readFileSync(eggName, "utf8"));
	const script = egg.scripts.installation.script;
	const resolver = extractMarked(script, "resolve_server_branch");
	const guard = extractMarked(script, "reject_unsupported_engine");
	for (const [env, branch] of cases) {
		const result = bash(resolver + "\nprintf '%s' \"$(resolve_server_branch)\"", env);
		assert.strictEqual(result.status, 0, result.stderr);
		assert.strictEqual(result.stdout, branch, eggName + " " + JSON.stringify(env));
	}

	const carbon = bash(guard + "\nBRANCH=new-engine; FRAMEWORK=Carbon-Minimal; reject_unsupported_engine", {});
	assert.strictEqual(carbon.status, 0, carbon.stderr + carbon.stdout);
	const oxideOk = bash(guard + "\nBRANCH=new-engine; FRAMEWORK=oxide; reject_unsupported_engine", {});
	assert.strictEqual(oxideOk.status, 0, oxideOk.stderr);

	assert.match(script, /quiet_download/);
	assert.match(script, /2>&1 \| quiet_download/);
	assert.match(script, /\\033\[1A\\033\[2K/);
	const quietStart = script.indexOf("quiet_download()");
	const quietEnd = script.indexOf("/mnt/server/DepotDownloader/DepotDownloader");
	const quietRun = bash(script.slice(quietStart, quietEnd) + "\nprintf '%s' \"$SAMPLE\" | quiet_download\n", {
		SAMPLE: [
			"Got depot",
			"Validating /home/container/a.fblk",
			" 10.10% /home/container/a.fblk",
			" 10.90% /home/container/b.fblk",
			" 11.00% /home/container/c.fblk",
			"Total downloaded: 10 bytes",
			"ERROR: disk full"
		].join("\n") + "\n"
	});
	assert.strictEqual(quietRun.status, 0, quietRun.stderr);
	assert.deepStrictEqual(panelRows(quietRun.stdout), [
		"Got depot",
		"/ Download 11%",
		"Total downloaded: 10 bytes",
		"ERROR: disk full"
	]);
	assert.match(script, /BETA_FLAGS="-beta \$\{BRANCH\}"/);
	assert.match(script, /-branch "\$\{BRANCH\}"/);
	assert.match(script, /\$\{BETA_FLAGS\}/);

	const engineVar = egg.variables.find((variable) => variable.env_variable === "ENGINE");
	assert.ok(engineVar, eggName);
	assert.strictEqual(engineVar.default_value, "unity");
	assertChoiceRule(engineVar.rules, ["unity", "ferrite"]);
	assert.match(engineVar.description, /new-engine/);
	assert.match(engineVar.description, /Oxide/);
	const frameworkVar = egg.variables.find((variable) => variable.env_variable === "FRAMEWORK");
	assertChoiceRule(frameworkVar.rules, ["vanilla", "oxide", "carbon", "carbon-minimal"]);
	assert.ok(frameworkVar.rules.split("|").pop().split(",").includes(frameworkVar.default_value));
	assert.match(frameworkVar.description, /oxide folder/);
	assert.match(frameworkVar.description, /Ferrite Debug or Minimal/);
	assert.doesNotMatch(frameworkVar.description, /no Ferrite build/);
	assert.doesNotMatch(engineVar.description, /not available on Ferrite/);
	assert.match(script, /Carbon\.Linux\.Debug\.Ferrite\.tar\.gz/);
	assert.match(script, /Carbon\.Linux\.Minimal\.Ferrite\.tar\.gz/);
	assert.strictEqual(egg.variables.find((variable) => variable.env_variable === "MODDING_ROOT"), undefined);
	const version = egg.variables.find((variable) => variable.env_variable === "VERSION");
	assertChoiceRule(version.rules, ["public", "release", "staging", "aux01-staging", "aux02"]);
	assert.match(version.description, /Ignored when Game Engine is Ferrite/);

	const startup = egg.startup;
	assert.match(startup, /^\.\/RustDedicated /);
	assert.doesNotMatch(startup, /^\( chmod /);
	assert.doesNotMatch(startup, /MODDING_ROOT/);
	assert.match(startup, /tr '\[:upper:\]' '\[:lower:\]'/);
	const ferriteStartup = expandStartup(startup, { FRAMEWORK: "OXIDE" });
	assert.match(ferriteStartup, /\+oxide\.directory "oxide"/);
	assert.doesNotMatch(ferriteStartup, /-carbon\.rootdir/);
	const stagingStartup = expandStartup(startup, { FRAMEWORK: "oxide-staging" });
	assert.match(stagingStartup, /\+oxide\.directory "oxide"/);
	const vanillaStartup = expandStartup(startup, { FRAMEWORK: "Vanilla" });
	assert.doesNotMatch(vanillaStartup, /\+oxide\.directory| -carbon\.rootdir/);
	const carbonStartup = expandStartup(startup, { FRAMEWORK: "CARBON" });
	assert.match(carbonStartup, /-carbon\.rootdir "carbon"/);
	const minimalStartup = expandStartup(startup, { FRAMEWORK: "carbon-minimal" });
	assert.match(minimalStartup, /-carbon\.rootdir "carbon"/);
}

function panelRows(output) {
	const rows = [];
	let row = 0;
	function apply(data) {
		let index = 0;
		while (index < data.length) {
			if (data.startsWith(engine.DOWNLOAD_REDRAW.slice(0, 4), index)) {
				row = Math.max(0, row - 1);
				index += 4;
				continue;
			}
			if (data.startsWith(engine.DOWNLOAD_REDRAW.slice(4), index)) {
				while (rows.length <= row) rows.push("");
				rows[row] = "";
				index += 4;
				continue;
			}
			const next = data.indexOf("\u001b", index);
			const chunk = next === -1 ? data.slice(index) : data.slice(index, next);
			while (rows.length <= row) rows.push("");
			rows[row] += chunk;
			index += chunk.length;
		}
	}
	const lines = String(output).split("\n");
	if (lines[lines.length - 1] === "") lines.pop();
	for (const line of lines) {
		apply(line);
		row += 1;
	}
	return rows.slice(0, row);
}

const drawn = [];
const view = engine.createDownloadConsole((text) => drawn.push(text));
view.push("Validating /home/container/a.fblk");
view.push(" 4.10% /home/container/a.fblk");
view.push(" 4.80% /home/container/b.fblk");
view.tick();
view.push(" 5.20% /home/container/c.fblk");
view.push("Disconnected from Steam");
view.push(" 6.00% /home/container/d.fblk");
assert.deepStrictEqual(panelRows(drawn.join("\n") + "\n"), [
	"| Download 5%",
	"Disconnected from Steam",
	"/ Download 6%"
]);
const steam = [];
const steamView = engine.createDownloadConsole((text) => steam.push(text));
steamView.push("Update state (0x61) downloading, progress: 12.10 (1 / 2)");
steamView.push("Update state (0x61) downloading, progress: 12.80 (1 / 2)");
steamView.tick();
steamView.push("Update state (0x61) downloading, progress: 100.00 (2 / 2)");
steamView.push("ERROR: disk full");
assert.deepStrictEqual(panelRows(steam.join("\n") + "\n"), [
	"| Steam 100%",
	"ERROR: disk full"
]);
assert.strictEqual(engine.classifyDownloadLine("Total downloaded: 10 bytes").text, "Total downloaded: 10 bytes");
assert.strictEqual(engine.classifyDownloadLine("Validating /a"), null);

const dockerfile = fs.readFileSync("./Dockerfile", "utf8");
assert.match(dockerfile, /debian:trixie-slim/);
assert.match(dockerfile, /COPY --from=egg \/entrypoint\.js \/entrypoint\.js/);
assert.match(dockerfile, /COPY --from=egg \/js \/js/);
assert.match(dockerfile, /COPY engine\.js \/engine\.js/);
assert.match(dockerfile, /CMD \["node", "\/engine-preload\.js"\]/);
const preload = fs.readFileSync("./engine-preload.js", "utf8");
assert.match(preload, /require\("\/entrypoint\.js"\)/);
assert.match(preload, /frameworkPath/);
assert.match(preload, /oxidePath/);
assert.match(preload, /extensionPath/);
assert.match(preload, /removeDisabledExtensions/);
assert.match(preload, /procPath/);
assert.match(preload, /createDownloadConsole/);
assert.match(preload, /startupPath/);
assert.match(preload, /startupForExpansion/);
const guarded = "( chmod 755 RustDedicated bin/linux-x64/RustDedicated 2>/dev/null || true ); ./RustDedicated -batchmode";
assert.strictEqual(engine.startupForExpansion(guarded), "./RustDedicated -batchmode");
assert.match(expandStartup(engine.startupForExpansion(guarded), { FRAMEWORK: "oxide" }), /^\.\/RustDedicated /);
assert.match(preload, /downloadConsole\.tick/);
assert.match(preload, /isDownloadCommand/);
assert.match(preload, /restoreGameExecutables\(\)/);
assert.match(preload, /installOxideZip/);
assert.match(preload, /Downloading and overwriting the installed files/);
assert.match(preload, /Overwrote Ferrite Oxide/);
assert.match(preload, /describeInstalledVersions/);
assert.match(preload, /carbonPath/);
assert.match(preload, /installCarbonArchive/);
assert.doesNotMatch(preload, /libdoorstop/);
assert.match(preload, /splash_screen\.js/);
assert.match(preload, /end_screen\.js/);
assert.match(preload, /installCarriageReturnCommitter/);
assert.match(preload, /splash\(\) \{\}/);
const commitLines = engine.createCarriageReturnCommitter();
assert.strictEqual(
	commitLines("Manifest Metadata Loaded\r") + commitLines("App Public IP set to: 185.83.154.138\n"),
	"Manifest Metadata Loaded\r\nApp Public IP set to: 185.83.154.138\r\n"
);
const commitBreaks = engine.createCarriageReturnCommitter();
assert.strictEqual(commitBreaks("Setting APP_PUBLIC_IP to: 185.83.154.138\r\n"), "Setting APP_PUBLIC_IP to: 185.83.154.138\r\n");
assert.match(preload, /endScreen\(\) \{\}/);
assert.strictEqual(spawnSync(process.execPath, ["--check", "engine.js"]).status, 0);
assert.strictEqual(spawnSync(process.execPath, ["--check", "engine-preload.js"]).status, 0);
assert.strictEqual(spawnSync(process.execPath, ["--check", path.resolve("wrapper.js")]).status, 0);

console.log("engine tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
