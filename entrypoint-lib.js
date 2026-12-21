"use strict";

// Pure helpers for entrypoint.js: no file system, network or process access.
// Engine facts (Ferrite branch, Oxide and Carbon downloads) live in engine.js.

const engine = require("./engine");

const RUST_APP_ID = "258550";

const CARBON_RELEASES = "https://github.com/CarbonCommunity/Carbon/releases/download";
const CARBON_UNITY_TAGS = {
	public: "production_build",
	staging: "rustbeta_staging_build"
};

const DEPOTDOWNLOADER = {
	url: "https://github.com/SteamRE/DepotDownloader/releases/download/DepotDownloader_3.4.0/DepotDownloader-linux-x64.zip",
	sha256: "a999dec66b4850fc961bd50366696d23c2d0fad7b18790e6a5647b2f19097a53"
};

const STEAMCMD_URL = "https://steamcdn-a.akamaihd.net/client/installer/steamcmd_linux.tar.gz";

function lc(value) {
	return String(value == null ? "" : value).trim().toLowerCase();
}

function isOn(value) {
	return ["1", "true", "yes", "on"].includes(lc(value));
}

function resolvePlatform(framework) {
	const f = lc(framework);
	if (f.startsWith("oxide") || f.startsWith("umod")) return "oxide";
	if (f.startsWith("carbon")) return "carbon";
	return "vanilla";
}

// VERSION picks the branch for either engine (see engine.resolveServerBranch),
// with a legacy combined FRAMEWORK such as "carbon-staging" as fallback.
function resolveSelection(env) {
	const engineName = engine.normalizeEngine(env.ENGINE);
	const platform = resolvePlatform(env.FRAMEWORK);
	const branch = engine.resolveServerBranch({ ...env, ENGINE: engineName });
	const minimal = platform === "carbon" && /minimal/.test(lc(env.FRAMEWORK));
	return {
		engine: engineName,
		ferrite: engineName === "ferrite",
		platform,
		branch,
		version: lc(env.VERSION),
		minimal,
		// Oxide always uses the oxide folder, Carbon the carbon folder.
		moddingRoot: engine.moddingRootFor(platform)
	};
}

function validateSelection(sel) {
	const errors = [];
	const warnings = [];
	const ferriteStaging = sel.ferrite && sel.branch === engine.FERRITE_BRANCHES.staging;
	if (/aux/.test(sel.version || "")) {
		warnings.push(`Steam no longer has the ${sel.version} branch; using ${sel.branch}. Pick Public, Release or Staging in Version.`);
	}
	if (sel.platform !== "vanilla" && !frameworkPackage(sel)) {
		warnings.push(`There is no ${sel.platform === "oxide" ? "Oxide" : "Carbon"} build for the ${sel.branch} branch; starting with the installed framework files.`);
	}
	if (sel.platform === "carbon" && sel.ferrite && sel.minimal) {
		warnings.push("Carbon has no Minimal build for Ferrite; installing the Debug build.");
	}
	if (sel.platform === "carbon" && ferriteStaging) {
		warnings.push(`Carbon's Ferrite build is made for ${engine.FERRITE_BRANCHES.release}; on ${sel.branch} some hooks may not install.`);
	}
	return { errors, warnings };
}

// The FRAMEWORK value the egg's startup line and the wrapper see.
function normalizedFramework(sel) {
	if (sel.platform === "carbon") return sel.minimal ? "carbon-minimal" : "carbon";
	if (sel.platform === "oxide") return sel.ferrite ? engine.FERRITE_FRAMEWORK : "oxide";
	return "vanilla";
}

function frameworkPackage(sel) {
	if (sel.platform === "oxide") {
		let url = "";
		if (sel.ferrite) url = sel.branch === engine.FERRITE_BRANCHES.staging ? engine.OXIDE_LINUX.ferriteStaging : engine.OXIDE_LINUX.ferrite;
		else if (sel.branch === "staging") url = engine.OXIDE_LINUX.staging;
		else if (sel.branch === "public") url = engine.OXIDE_LINUX.unity;
		if (!url) return null;
		return { label: sel.ferrite ? "Oxide (Ferrite)" : `Oxide (${sel.branch})`, url, file: "umod.zip", kind: "zip" };
	}
	if (sel.platform === "carbon") {
		const name = sel.minimal ? "Carbon Minimal" : "Carbon";
		if (sel.ferrite) {
			return { label: "Carbon (Ferrite)", url: engine.CARBON_FERRITE.url, file: "carbon.tar.gz", kind: "tar.gz" };
		}
		const tag = CARBON_UNITY_TAGS[sel.branch];
		if (!tag) return null;
		let file;
		if (sel.minimal) file = "Carbon.Linux.Minimal.tar.gz";
		else if (sel.branch === "public") file = "Carbon.Linux.Release.tar.gz";
		else file = "Carbon.Linux.Debug.tar.gz";
		return { label: `${name} (${sel.branch})`, url: `${CARBON_RELEASES}/${tag}/${file}`, file: "carbon.tar.gz", kind: "tar.gz" };
	}
	return null;
}

// Where enabled Oxide.Ext.*.dll files go for this selection.
function extensionDirectory(sel) {
	if (sel.platform === "carbon") return "carbon/extensions";
	if (sel.platform === "oxide") return sel.ferrite ? engine.FERRITE_OXIDE_DIR : "RustDedicated_Data/Managed";
	return "";
}

// Carbon on Unity loads through Doorstop. On Ferrite it has its own launcher
// instead, so there is no preload.
function needsDoorstop(sel) {
	return sel.platform === "carbon" && !sel.ferrite;
}

// The program the startup line runs: Carbon on Ferrite starts through
// RustCarbonDedicated with the same arguments; everything else is RustDedicated.
function serverLauncher(sel) {
	return sel.platform === "carbon" && sel.ferrite ? engine.CARBON_FERRITE.launcher : "RustDedicated";
}

// Swaps the egg's leading ./RustDedicated for the chosen launcher.
function withLauncher(startup, launcher) {
	const text = String(startup == null ? "" : startup);
	if (!launcher || launcher === "RustDedicated") return text;
	return text.replace(/^(\s*)\.\/RustDedicated(?=\s|$)/, "$1./" + launcher);
}

function steamCmdArgs(installDir, branch, validate) {
	const args = ["+force_install_dir", installDir, "+login", "anonymous", "+app_update", RUST_APP_ID];
	if (branch !== "public") args.push("-beta", branch);
	if (validate) args.push("validate");
	args.push("+quit");
	return args;
}

function depotDownloaderArgs(installDir, branch, validate) {
	const args = ["-app", RUST_APP_ID, "-dir", installDir, "-branch", branch];
	if (validate) args.push("-validate");
	return args;
}

// The egg's startup line is evaluated first, so its $(...) conditions see the
// real environment, and only then are {{VAR}} placeholders turned into ${VAR}.
// The wrapper's shell expands those once more, inside the quotes the egg puts
// around them, so a value is never parsed as shell code.
const STARTUP_EXPAND_SCRIPT = "eval echo \"$STARTUP\" | sed -e 's/{{\\([A-Za-z_][A-Za-z0-9_]*\\)}}/${\\1}/g'";

// Expanded by the wrapper's shell, so it keeps any LD_PRELOAD the wrapper set (keepstdio).
function carbonDoorstopPrefix(homeDir) {
	return `LD_PRELOAD="${homeDir}/libdoorstop.so\${LD_PRELOAD:+:\$LD_PRELOAD}" `;
}

// Asks for the first byte only and stops after MAP_URL_TIMEOUT_S. The HTTP code
// is printed even when curl gives up, so a host that ignores the range and
// starts sending the whole map still counts as working.
const MAP_URL_TIMEOUT_S = 20;
function mapUrlCheckArgs(url) {
	return ["-sS", "-L", "-r", "0-0", "-o", "/dev/null", "--max-time", String(MAP_URL_TIMEOUT_S), "-w", "%{http_code}", url];
}

function mapUrlWorks(httpCode) {
	const code = Number(String(httpCode == null ? "" : httpCode).trim());
	return code >= 200 && code < 300;
}

function maskSecrets(text, secrets) {
	let out = String(text);
	for (const secret of secrets) {
		if (secret && secret.length >= 3) out = out.split(secret).join("********");
	}
	return out;
}

function enabledExtensions(env) {
	return engine.OXIDE_EXTENSIONS.filter((ext) => isOn(env[ext.env]));
}

function isSteamDownloadCommand(cmd) {
	return /(?:^|\/)(?:DepotDownloader|steamcmd(?:\.sh)?)$/i.test(String(cmd || ""));
}

// A Version (branch) or Framework switch must not depend on the update toggles: the
// installed files still belong to the old choice. The egg records the branch each was last
// installed for, and which framework it was. A server with no record yet adopts its current selection without updating,
// so the first boot on a new egg can't become an unplanned update on a scheduled wipe.
function branchUpdatePlan(state, sel, env) {
	const known = Boolean(state) && typeof state === "object";
	const hasFramework = sel.platform !== "vanilla";
	const gameSwitched = known && typeof state.gameBranch === "string" && state.gameBranch !== sel.branch;
	const frameworkSwitched = known && hasFramework && typeof state.frameworkBranch === "string" && state.frameworkBranch !== sel.branch;
	const frameworkChanged = known && hasFramework && typeof state.framework === "string" && state.framework !== normalizedFramework(sel);
	return {
		game: isOn(env.AUTO_UPDATE) || gameSwitched,
		framework: hasFramework && (isOn(env.FRAMEWORK_UPDATE) || frameworkSwitched || frameworkChanged),
		gameSwitched,
		frameworkSwitched,
		frameworkChanged
	};
}

// The record to carry into this start, before any update succeeds. Anything not recorded
// yet is taken to match the current selection; a known older value stays until its update
// works, so a failed download is retried on the next start.
function startingState(state, sel) {
	const hasFramework = sel.platform !== "vanilla";
	const installed = state && typeof state === "object"
		? { ...state }
		: { gameBranch: sel.branch, frameworkBranch: hasFramework ? sel.branch : undefined };
	// Vanilla installs nothing, so record it now; going back to a framework then installs it.
	if (!hasFramework || typeof installed.framework !== "string") installed.framework = normalizedFramework(sel);
	return installed;
}

// Whether going from the installed Steam branch to the selected one moves between
// Unity and Ferrite. Unknown when nothing is recorded as installed.
function engineSwitched(installedBranch, branch) {
	if (!installedBranch || !branch) return false;
	return engine.isFerriteBranch(installedBranch) !== engine.isFerriteBranch(branch);
}

module.exports = {
	branchUpdatePlan,
	engineSwitched,
	startingState,
	DEPOTDOWNLOADER,
	RUST_APP_ID,
	STARTUP_EXPAND_SCRIPT,
	STEAMCMD_URL,
	carbonDoorstopPrefix,
	depotDownloaderArgs,
	enabledExtensions,
	extensionDirectory,
	frameworkPackage,
	isOn,
	isSteamDownloadCommand,
	mapUrlCheckArgs,
	mapUrlWorks,
	maskSecrets,
	needsDoorstop,
	serverLauncher,
	withLauncher,
	normalizedFramework,
	resolvePlatform,
	resolveSelection,
	steamCmdArgs,
	validateSelection
};
