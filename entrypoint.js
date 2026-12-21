#!/usr/bin/env node
"use strict";

// Container entrypoint: prepares the server, then runs /wrapper.js with the
// expanded startup line. It stays the wrapper's parent and passes stop signals on.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const engine = require("./engine");
const lib = require("./entrypoint-lib");
const rollback = require("./rollback");
const { ensureDedicatedExecutables } = require("./wrapper-helpers");

const HOME = "/home/container";
const DOWNLOADS = path.join(HOME, ".egg-downloads");
// Which branch the installed game and framework files are for (see lib.branchUpdatePlan).
const STATE_FILE = path.join(HOME, ".egg-state.json");
const MANAGED = path.join(HOME, "RustDedicated_Data", "Managed");
const debug = lib.isOn(process.env.EGG_DEBUG);

engine.installCarriageReturnCommitter(process.stdout);
engine.installCarriageReturnCommitter(process.stderr);

function info(msg) { console.log(`[egg] ${msg}`); }
function warn(msg) { console.log(`[egg] WARNING: ${msg}`); }
function debugLog(msg) { if (debug) console.log(`[egg:debug] ${msg}`); }
function fail(msg) {
	console.log(`[egg] ERROR: ${msg}`);
	process.exit(1);
}

function exists(p) {
	try { fs.accessSync(p); return true; } catch (e) { return false; }
}

// Runs a command with its output on the console. Resolves to the exit code.
// SteamCMD and DepotDownloader progress is folded into one redrawn line.
function run(cmd, args, options = {}) {
	debugLog(`run: ${cmd} ${args.join(" ")}`);
	const steam = lib.isSteamDownloadCommand(cmd);
	return new Promise((resolve) => {
		const child = spawn(cmd, args, {
			cwd: HOME,
			stdio: ["ignore", steam ? "pipe" : "inherit", steam ? "pipe" : "inherit"],
			env: process.env,
			...options
		});
		let spin = null;
		let view = null;
		const splitters = [];
		if (steam) {
			view = engine.createDownloadConsole((text) => console.log(text));
			spin = setInterval(() => view.tick(), 200);
			for (const stream of [child.stdout, child.stderr]) {
				const splitter = engine.createLineSplitter((line) => view.push(line));
				splitters.push(splitter);
				stream.on("data", (buf) => splitter.push(buf.toString("utf8")));
			}
		}
		let settled = false;
		const finish = (code) => {
			if (settled) return;
			settled = true;
			if (spin) clearInterval(spin);
			for (const splitter of splitters) splitter.end();
			if (view) view.end();
			resolve(code);
		};
		child.on("error", (err) => {
			warn(`${cmd} could not start: ${err.message}`);
			finish(127);
		});
		child.on("close", (code) => finish(typeof code === "number" ? code : 1));
	});
}

async function download(url, dest) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const code = await run("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", dest, url]);
	if (code !== 0) throw new Error(`download failed (${code}): ${url}`);
}

function sha256(file) {
	return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

async function extract(archive, kind, destDir) {
	const code = kind === "zip"
		? await run("unzip", ["-o", "-q", archive, "-d", destDir])
		: await run("tar", ["-xzf", archive, "-C", destDir]);
	if (code !== 0) throw new Error(`could not extract ${path.basename(archive)} (${code})`);
}

// ---------------------------------------------------------------- public IP

async function resolveAppPublicIp() {
	if (String(process.env.APP_PUBLIC_IP || "").trim()) {
		info(`App public IP set to ${process.env.APP_PUBLIC_IP}.`);
		return;
	}
	for (const url of ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"]) {
		const res = spawnSync("curl", ["-fsS", "--max-time", "5", url], { encoding: "utf8" });
		const ip = (res.stdout || "").trim();
		if (res.status === 0 && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
			process.env.APP_PUBLIC_IP = ip;
			info(`App public IP detected: ${ip}.`);
			return;
		}
	}
	warn("Could not detect the public IP; Rust+ may not pair. Set App Public IP if this persists.");
}

// ---------------------------------------------------------------- custom map

// Rust stops during boot when it cannot download the custom map. Check the URL
// first and fall back to a generated map, so the server still comes up.
function checkMapUrl() {
	const url = String(process.env.MAP_URL || "").trim();
	if (!url) return;
	const res = spawnSync("curl", lib.mapUrlCheckArgs(url), { encoding: "utf8" });
	const code = (res.stdout || "").trim();
	if (lib.mapUrlWorks(code)) {
		info(`Custom map URL answered ${code}; using the custom map.`);
		return;
	}
	const reason = code && code !== "000" ? `HTTP ${code}` : ((res.stderr || "").trim() || "no answer");
	warn(`The custom map URL does not work (${reason}): ${url}`);
	warn(`Generating a map instead: ${process.env.LEVEL || "Procedural Map"}, size ${process.env.WORLD_SIZE || "?"}, seed ${process.env.WORLD_SEED || "?"}. Fix or clear Custom Map URL to stop this warning.`);
	process.env.MAP_URL = "";
}

// ---------------------------------------------------------------- game files

async function ensureSteamCmd() {
	const script = path.join(HOME, "steamcmd", "steamcmd.sh");
	if (exists(script)) return script;
	info("SteamCMD missing; installing it...");
	const archive = path.join(DOWNLOADS, "steamcmd_linux.tar.gz");
	await download(lib.STEAMCMD_URL, archive);
	fs.mkdirSync(path.dirname(script), { recursive: true });
	await extract(archive, "tar.gz", path.dirname(script));
	fs.rmSync(archive, { force: true });
	return script;
}

async function ensureDepotDownloader() {
	const bin = path.join(HOME, "DepotDownloader", "DepotDownloader");
	if (exists(bin)) return bin;
	info("DepotDownloader missing; installing it...");
	const archive = path.join(DOWNLOADS, "DepotDownloader.zip");
	await download(lib.DEPOTDOWNLOADER.url, archive);
	const digest = sha256(archive);
	if (digest !== lib.DEPOTDOWNLOADER.sha256) {
		fs.rmSync(archive, { force: true });
		throw new Error(`DepotDownloader checksum mismatch (${digest})`);
	}
	fs.mkdirSync(path.dirname(bin), { recursive: true });
	await extract(archive, "zip", path.dirname(bin));
	fs.chmodSync(bin, 0o755);
	fs.rmSync(archive, { force: true });
	return bin;
}

// Steam saves RustDedicated and Ferrite's helpers without the execute bit.
function restoreGameExecutables() {
	const changed = ensureDedicatedExecutables(fs);
	const ferrite = changed.filter((file) => /ferrite-(?:mapgen|cli)$/.test(file));
	if (ferrite.length) info("Restored execute permission after the Steam download: " + ferrite.join(", "));
}

// Lists the files of the branch's current build without downloading them. Null
// when Steam can't be asked, so the update goes ahead without a Roll Back copy.
async function listGameBuild(branch) {
	const dir = path.join(DOWNLOADS, "manifest");
	try {
		const bin = await ensureDepotDownloader();
		fs.rmSync(dir, { recursive: true, force: true });
		const code = await run(bin, [...lib.depotDownloaderArgs(dir, branch, false), "-manifest-only"]);
		if (code !== 0) return null;
		const build = { manifests: {}, date: "", files: [] };
		for (const name of fs.readdirSync(dir)) {
			const match = /^manifest_(\d+)_(\d+)\.txt$/.exec(name);
			if (!match) continue;
			const parsed = rollback.parseManifest(fs.readFileSync(path.join(dir, name), "utf8"));
			build.manifests[match[1]] = match[2];
			if (parsed.date > build.date) build.date = parsed.date;
			build.files.push(...parsed.files);
		}
		return Object.keys(build.manifests).length && build.files.length ? build : null;
	} catch (err) {
		debugLog(`listGameBuild: ${err && err.message ? err.message : err}`);
		return null;
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// Before a game update: when Steam's build differs from the installed one, keep
// the files it will change or delete for Roll Back. Also lists the build, so the
// next update knows which files are the game's.
async function protectGameFiles(sel, rb) {
	if (!rb) return;
	const build = await listGameBuild(sel.branch);
	if (!build) {
		warn("Could not list the update's files, so this update keeps no copy of the game files for Roll Back.");
		return;
	}
	const ids = rollback.buildIds(build.manifests);
	rb.game = { branch: sel.branch, ids, manifests: build.manifests, date: build.date, names: build.files.map((f) => f.name) };
	if (!rb.snap) return;
	const installed = rb.before.game;
	if (installed && installed.branch === sel.branch && installed.ids === ids) return;
	if (!installed) info("No record of the installed build yet; keeping a copy of the files this update replaces, for Roll Back...");
	else if (installed.branch !== sel.branch) info(`Version changed from ${installed.branch} to ${sel.branch}; keeping a copy of the files the switch replaces, for Roll Back...`);
	else info(`Steam has a different build (${build.date}) from the installed one (${installed.date || "unknown date"}); keeping a copy of the files it replaces, for Roll Back...`);
	// The update deletes files the installed build has and the new one doesn't. With
	// no list from an earlier update, the installed branch's current list stands in.
	// It only decides what is copied, never what is deleted.
	let installedNames = installed && installed.names;
	const installedBranch = rb.state && rb.state.gameBranch;
	if (!installedNames && installedBranch) {
		const current = installedBranch === sel.branch ? build : await listGameBuild(installedBranch);
		if (current) installedNames = current.files.map((f) => f.name);
	}
	const cache = rollback.createHashCache(HOME);
	const changes = rollback.gameChanges(HOME, build.files, installedNames, cache);
	cache.save();
	rb.snap.keepAll(changes.changed);
	rb.snap.keepAll(changes.removed);
	rb.snap.markAdded(changes.added);
	rb.snap.keepSteamRecords();
	rb.changed = true;
}

async function updateGame(sel, validate, rb) {
	const method = String(process.env.DOWNLOAD_METHOD || "SteamCMD").trim().toLowerCase();
	const useDepot = method === "depotdownloader" || method === "dd";
	info(`Updating Rust (${sel.branch} branch) with ${useDepot ? "DepotDownloader" : "SteamCMD"}${validate ? ", validating files" : ""}...`);

	let code;
	let reason = "";
	try {
		if (useDepot) {
			const bin = await ensureDepotDownloader();
			code = await run(bin, lib.depotDownloaderArgs(HOME, sel.branch, validate));
		} else {
			const script = await ensureSteamCmd();
			const args = lib.steamCmdArgs(HOME, sel.branch, validate);
			code = await run(script, args);
			// SteamCMD regularly fails its first run after updating itself.
			if (code !== 0) {
				warn(`SteamCMD exited with ${code}; retrying once...`);
				code = await run(script, args);
			}
		}
	} catch (err) {
		// The downloader itself could not be installed; treat it as a failed update.
		code = 1;
		reason = err && err.message ? err.message : String(err);
	}
	restoreGameExecutables();
	if (code === 0 && rb && rb.game) rb.record.game = rb.game;

	if (code !== 0) {
		if (exists(path.join(HOME, "RustDedicated"))) {
			warn(`Game update failed (${reason || code}); starting the installed files.`);
			return false;
		}
		throw new Error(`game download failed (${code}) and no RustDedicated is installed`);
	}
	return true;
}

// ---------------------------------------------------------------- frameworks

function oxideFilesInManaged() {
	try { return fs.readdirSync(MANAGED).filter((n) => /^Oxide\..+\.dll$/i.test(n)); } catch (e) { return []; }
}

// Oxide patches Unity's managed assemblies. Leaving Oxide needs a validate to
// restore them, then its leftovers are moved or removed.
function cleanUpOxide(sel) {
	const files = oxideFilesInManaged();
	if (sel.platform === "carbon") {
		const dest = path.join(HOME, "carbon", "extensions");
		for (const name of files.filter((n) => /^Oxide\.Ext\./i.test(n))) {
			fs.mkdirSync(dest, { recursive: true });
			fs.renameSync(path.join(MANAGED, name), path.join(dest, name));
			info(`Moved ${name} to carbon/extensions.`);
		}
	} else if (sel.platform === "vanilla") {
		for (const name of files) fs.rmSync(path.join(MANAGED, name), { force: true });
		if (files.length) info(`Removed ${files.length} Oxide files from RustDedicated_Data/Managed.`);
	}
	fs.rmSync(path.join(MANAGED, "Oxide.References.dll.config"), { force: true });
}

// A missing build or a failed download never stops the server: it warns and
// starts with whatever framework files are installed.
// A new framework download is unpacked to a staging folder first, so the files it
// replaces can be kept for Roll Back before they are overwritten.
async function installFramework(pkg, archive, rb) {
	const digest = sha256(archive);
	const installed = rb && rb.before.framework;
	const same = installed && installed.url === pkg.url && installed.sha256 === digest;
	if (!rb || !rb.snap || same) {
		await extract(archive, pkg.kind, HOME);
	} else {
		const stage = path.join(DOWNLOADS, "framework");
		fs.rmSync(stage, { recursive: true, force: true });
		fs.mkdirSync(stage, { recursive: true });
		await extract(archive, pkg.kind, stage);
		const changes = rollback.frameworkChanges(HOME, stage);
		rb.snap.keepAll(changes.changed);
		rb.snap.markAdded(changes.added);
		if (changes.changed.length || changes.added.length) rb.changed = true;
		fs.cpSync(stage, HOME, { recursive: true, force: true, verbatimSymlinks: true });
		fs.rmSync(stage, { recursive: true, force: true });
	}
	if (rb) rb.record.framework = { url: pkg.url, sha256: digest };
}

async function updateFramework(sel, rb) {
	const pkg = lib.frameworkPackage(sel);
	if (!pkg) return false;
	info(`Updating ${pkg.label}. Downloading and overwriting the installed files...`);
	const archive = path.join(DOWNLOADS, pkg.file);
	try {
		await download(pkg.url, archive);
		await installFramework(pkg, archive, rb);
	} catch (err) {
		fs.rmSync(archive, { force: true });
		warn(`Could not update ${pkg.label} (${err && err.message ? err.message : err}). Starting with the installed framework files.`);
		return false;
	}
	fs.rmSync(archive, { force: true });
	if (sel.platform === "carbon" && sel.ferrite) {
		// The earlier Ferrite Carbon loaded itself from HarmonyMods; the current
		// one starts through its launcher, so the old loader must not load too.
		const oldLoader = path.join(HOME, "HarmonyMods", "Carbon.Ferrite.dll");
		if (exists(oldLoader)) {
			fs.rmSync(oldLoader, { force: true });
			info("Removed the old Ferrite Carbon loader HarmonyMods/Carbon.Ferrite.dll.");
		}
	}
	const versions = installedFrameworkVersions(sel);
	info(`${pkg.label} is up to date.${versions && sel.ferrite ? " " + versions + "." : ""}`);
	return true;
}

function installedFrameworkVersions(sel) {
	if (sel.platform === "vanilla") return "";
	if (sel.ferrite) {
		const names = sel.platform === "oxide" ? ["Oxide Core", "Oxide Rust", "Oxide Ferrite"] : ["Carbon"];
		return engine.describeInstalledVersions(fs, HOME, names);
	}
	const file = sel.platform === "oxide" ? path.join(MANAGED, "Oxide.Rust.dll") : path.join(HOME, "carbon", "managed", "Carbon.dll");
	try {
		const version = engine.readManagedVersion(fs.readFileSync(file));
		return version ? `${sel.platform === "oxide" ? "Oxide Rust" : "Carbon"} ${version}` : "";
	} catch (e) {
		return "";
	}
}

// Roll Back is on: put the saved build back once, then hold updates while it stays on.
function rollBack() {
	let meta = null;
	try {
		meta = rollback.restore(HOME);
	} catch (err) {
		warn(`Roll Back could not restore the saved build (${err && err.message ? err.message : err}). Starting with the installed files.`);
	}
	if (meta) {
		const what = rollback.describeBuild(meta);
		info(`Roll Back: restored ${meta.restoredFiles} files and removed ${meta.removedFiles} that the update added. Back on the build from before ${meta.created}${what ? " (" + what + ")" : ""}.`);
		if (meta.state) writeEggState(meta.state);
		else fs.rmSync(STATE_FILE, { force: true });
	} else {
		info("Roll Back is on. There is no saved build to restore: it was already restored, or no update has replaced files yet.");
	}
	info("Roll Back is on, so the game and framework are not updated. Turn it off to update again.");
	return meta;
}

// Collects what this start's updates replace. A server with no game installed yet
// has nothing to roll back to, so it only records what gets installed.
function startRollbackCopy(sel) {
	const installed = exists(path.join(HOME, "RustDedicated"));
	try {
		const before = rollback.readRecord(HOME);
		const state = readEggState();
		// Switching between Unity and Ferrite replaces nearly the whole install, and
		// the way back is to switch Engine back, so it keeps no copy. A copy of the
		// other engine's files is dropped: restoring it would not match Engine.
		const engineSwitch = installed && lib.engineSwitched(state && state.gameBranch || (before.game && before.game.branch), sel.branch);
		if (engineSwitch) {
			const dropped = rollback.dropSaved(HOME);
			info(`Engine changed, so Roll Back keeps no copy of this switch${dropped ? " and the copy it kept from the other engine is removed" : ""}. To go back, change Engine back.`);
		}
		// The installed build never started: keep the saved pair and add to it.
		const extend = installed && !engineSwitch && !rollback.hasStarted(HOME, before) && Boolean(rollback.savedMeta(HOME));
		return {
			snap: installed && !engineSwitch ? rollback.beginSnapshot(HOME, { extend }) : null,
			before,
			record: { ...before },
			state,
			versions: installedFrameworkVersions(sel),
			changed: false
		};
	} catch (err) {
		warn(`Roll Back can't keep a copy this start (${err && err.message ? err.message : err}).`);
		return null;
	}
}

function finishRollbackCopy(rb) {
	if (!rb) return;
	try {
		const record = { ...rb.record };
		if (!rb.snap) {
			// First install: nothing to keep.
		} else if (rb.changed && rb.snap.extending) {
			rb.snap.commit({ created: new Date().toISOString() });
			info(`The installed build never finished starting, so Roll Back keeps the build from before ${rb.snap.savedCreated} and adds this update's ${rb.snap.fileCount} replaced and ${rb.snap.addedCount} new files to it.`);
		} else if (rb.changed && rb.snap.fileCount + rb.snap.addedCount > 0) {
			rb.snap.commit({ created: new Date().toISOString(), state: rb.state, record: { ...rb.before, unproven: false }, versions: rb.versions });
			const mb = Math.max(1, Math.round(rb.snap.bytes / 1048576));
			info(`Kept the previous build for Roll Back: ${rb.snap.fileCount} files (${mb} MB), and ${rb.snap.addedCount} new files to remove.`);
		} else {
			rb.snap.discard();
		}
		if (rb.changed) {
			// The new build counts as working once the game says it started.
			record.unproven = true;
			rollback.clearStarted(HOME);
		} else if (record.unproven && rollback.hasStarted(HOME, record)) {
			record.unproven = false;
		}
		rollback.writeRecord(HOME, record);
	} catch (err) {
		warn(`Could not save the Roll Back copy (${err && err.message ? err.message : err}).`);
	}
}

function readEggState() {
	try {
		return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
	} catch {
		return null;
	}
}

function writeEggState(state) {
	try {
		fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, "\t") + "\n");
	} catch (err) {
		warn(`Could not record the installed branch (${err && err.message ? err.message : err}).`);
	}
}

async function syncExtensions(sel) {
	// A switched-off extension left from an earlier start would still load.
	for (const file of engine.removeDisabledExtensions(process.env, { fs, root: HOME })) {
		info(`Removed disabled extension ${path.relative(HOME, file)}.`);
	}
	const wanted = lib.enabledExtensions(process.env);
	if (!wanted.length) return;
	if (sel.platform === "vanilla") {
		warn("Extensions are enabled but the framework is Vanilla; skipping them.");
		return;
	}
	const dir = lib.extensionDirectory(sel);
	const dest = path.join(HOME, dir);
	fs.mkdirSync(dest, { recursive: true });
	for (const ext of wanted) {
		const tmp = path.join(DOWNLOADS, ext.file);
		try {
			await download(ext.url, tmp);
			fs.renameSync(tmp, path.join(dest, ext.file));
			info(`Installed ${ext.file} into ${dir}.`);
		} catch (e) {
			warn(`Could not download ${ext.file}: ${e.message}`);
		}
	}
}

// ---------------------------------------------------------------- startup

function expandStartup() {
	const startup = engine.startupForExpansion(process.env.STARTUP);
	if (!startup) fail("STARTUP is empty; the panel did not pass a startup command.");
	const env = { ...process.env, STARTUP: startup };
	const res = spawnSync("bash", ["-c", lib.STARTUP_EXPAND_SCRIPT], { encoding: "utf8", env, cwd: HOME });
	if (res.status !== 0) fail(`Could not expand the startup command: ${(res.stderr || "").trim()}`);
	const expanded = (res.stdout || "").trim();
	if (!expanded) fail("The startup command expanded to nothing.");
	return expanded;
}

function carbonLoaderPrefix(sel) {
	if (!lib.needsDoorstop(sel)) return "";
	if (exists(path.join(HOME, "libdoorstop.so"))) {
		process.env.DOORSTOP_ENABLED = "1";
		process.env.DOORSTOP_TARGET_ASSEMBLY = path.join(HOME, "carbon", "managed", "Carbon.Preloader.dll");
		return lib.carbonDoorstopPrefix(HOME);
	}
	warn("libdoorstop.so is missing, so Carbon will not load. Turn Framework Update on, or check the Carbon download warning above.");
	return "";
}

// Carbon on Ferrite starts through its own launcher. Without it the server
// would start vanilla, so say so rather than fail.
function serverLauncher(sel) {
	const launcher = lib.serverLauncher(sel);
	if (launcher === "RustDedicated") return launcher;
	ensureDedicatedExecutables(fs, [launcher]);
	if (exists(path.join(HOME, launcher))) {
		info(`Starting the server through ${launcher}.`);
		return launcher;
	}
	warn(`${launcher} is missing, so Carbon will not load and the server starts vanilla. Turn Framework Update on, or check the Carbon download warning above.`);
	return "RustDedicated";
}

function runWrapper(startup) {
	const child = spawn("node", ["/wrapper.js", startup], { stdio: "inherit", env: process.env, cwd: HOME });
	// The wrapper turns SIGTERM into an RCON "quit" so Rust saves before exiting.
	for (const sig of ["SIGTERM", "SIGINT"]) {
		process.on(sig, () => { try { child.kill(sig); } catch (e) {} });
	}
	child.on("error", (err) => fail(`Could not start the wrapper: ${err.message}`));
	child.on("exit", (code, signal) => process.exit(typeof code === "number" ? code : (signal ? 1 : 0)));
}

// ---------------------------------------------------------------- main

const BANNER = String.raw`
@@@  @@@  @@@  @@@   @@@@@@@@   @@@@@@
@@@  @@@  @@@  @@@  @@@@@@@@@  @@@@@@@@
@@!  @@@  @@!  @@@  !@@        @@!  @@@
!@!  @!@  !@!  @!@  !@!        !@!  @!@
@!@!@!@!  @!@  !@!  !@! @!@!@  @!@  !@!
!!!@!!!!  !@!  !!!  !!! !!@!!  !@!  !!!
!!:  !!!  !!:  !!!  :!!   !!:  !!:  !!!
:!:  !:!  :!:  !:!  :!:   !::  :!:  !:!
::   :::  ::::: ::   ::: ::::  ::::: ::
 :   : :   : :  :    :: :: :    : :  :
`;
const BANNER_PAUSE_MS = 2000;

async function main() {
	console.log(BANNER);
	await new Promise((resolve) => setTimeout(resolve, BANNER_PAUSE_MS));
	process.chdir(HOME);

	const sel = lib.resolveSelection(process.env);
	const check = lib.validateSelection(sel);
	check.warnings.forEach(warn);
	if (check.errors.length) fail(check.errors.join(" "));

	// The egg's startup line and the wrapper key off these normalized values.
	process.env.ENGINE = sel.engine;
	process.env.FRAMEWORK = lib.normalizedFramework(sel);
	process.env.MODDING_ROOT = sel.moddingRoot;
	process.env.RUST_BRANCH = sel.branch;
	info(`Engine: ${sel.engine} | framework: ${process.env.FRAMEWORK} | branch: ${sel.branch}`);

	await resolveAppPublicIp();
	checkMapUrl();

	if (sel.moddingRoot) fs.mkdirSync(path.join(HOME, sel.moddingRoot), { recursive: true });

	const holding = lib.isOn(process.env.ROLLBACK);
	if (holding) rollBack();

	const leavingOxide = !holding && sel.platform !== "oxide" && !sel.ferrite && oxideFilesInManaged().length > 0;
	if (leavingOxide) info("Oxide files found while the framework is not Oxide; validating the game to restore its files.");

	const state = readEggState();
	const plan = holding ? { game: false, framework: false } : lib.branchUpdatePlan(state, sel, process.env);
	const installedFramework = lib.normalizedFramework(sel);
	const installed = holding && state ? { ...state } : lib.startingState(state, sel);
	if (!state) info(`No record of the installed branch yet; treating the installed files as ${sel.branch}.`);
	const rb = plan.game || plan.framework || leavingOxide ? startRollbackCopy(sel) : null;

	if (holding) {
		// rollBack() said why nothing updates.
	} else if (plan.game || leavingOxide) {
		if (plan.gameSwitched && !lib.isOn(process.env.AUTO_UPDATE)) {
			info(`Version changed from ${state.gameBranch} to ${sel.branch}; updating the game even though Auto Update is off.`);
		}
		if (rb) await protectGameFiles(sel, rb);
		if (await updateGame(sel, lib.isOn(process.env.VALIDATE) || leavingOxide, rb)) installed.gameBranch = sel.branch;
	} else {
		info("Auto Update is off; starting the installed game files.");
	}
	if (leavingOxide) cleanUpOxide(sel);

	if (sel.platform !== "vanilla" && !holding) {
		if (plan.framework) {
			if (plan.frameworkChanged && !lib.isOn(process.env.FRAMEWORK_UPDATE)) {
				info(`Framework changed from ${state.framework} to ${installedFramework}; installing it even though Framework Update is off.`);
			} else if (plan.frameworkSwitched && !lib.isOn(process.env.FRAMEWORK_UPDATE)) {
				info(`Version changed from ${state.frameworkBranch} to ${sel.branch}; updating the framework even though Framework Update is off.`);
			}
			if (await updateFramework(sel, rb)) {
				installed.frameworkBranch = sel.branch;
				installed.framework = installedFramework;
			}
		} else {
			warn("Framework Update is off; using the installed framework files.");
		}
	}
	finishRollbackCopy(rb);
	writeEggState(installed);
	await syncExtensions(sel);
	fs.rmSync(DOWNLOADS, { recursive: true, force: true });

	const libPaths = [path.join(HOME, "RustDedicated_Data", "Plugins", "x86_64"), HOME];
	if (process.env.LD_LIBRARY_PATH) libPaths.push(process.env.LD_LIBRARY_PATH);
	process.env.LD_LIBRARY_PATH = libPaths.join(":");

	const startup = carbonLoaderPrefix(sel) + lib.withLauncher(expandStartup(), serverLauncher(sel));
	info(`Startup: ${lib.maskSecrets(startup, [process.env.RCON_PASS])}`);
	runWrapper(startup);
}

main().catch((err) => fail(err && err.message ? err.message : String(err)));
