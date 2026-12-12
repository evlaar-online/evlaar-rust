"use strict";

// Pure helpers for entrypoint.js: no file system, network or process access.
// Engine facts (Ferrite branch, Oxide and Carbon downloads) live in engine.js.

const engine = require("./engine");

const RUST_APP_ID = "258550";

const CARBON_RELEASES = "https://github.com/CarbonCommunity/Carbon/releases/download";
const CARBON_UNITY_TAGS = {
	public: "production_build",
	staging: "rustbeta_staging_build",
	"aux01-staging": "rustbeta_aux01_build",
	aux02: "rustbeta_aux02_build",
	aux03: "rustbeta_aux03_build"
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

// ENGINE=ferrite forces Steam branch new-engine. Otherwise VERSION picks the
// branch, with a legacy combined FRAMEWORK such as "carbon-staging" as fallback.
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
		minimal,
		// Oxide always uses the oxide folder, Carbon the carbon folder.
		moddingRoot: engine.moddingRootFor(platform)
	};
}

function validateSelection(sel) {
	const errors = [];
	if (sel.platform === "oxide" && !sel.ferrite && !["public", "staging"].includes(sel.branch)) {
		errors.push(`Oxide has no build for the ${sel.branch} branch. Use public or staging, or the Ferrite engine.`);
	}
	return { errors, warnings: [] };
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
		if (sel.ferrite) url = engine.OXIDE_LINUX.ferrite;
		else if (sel.branch === "staging") url = engine.OXIDE_LINUX.staging;
		else if (sel.branch === "public") url = engine.OXIDE_LINUX.unity;
		if (!url) return null;
		return { label: sel.ferrite ? "Oxide (Ferrite)" : `Oxide (${sel.branch})`, url, file: "umod.zip", kind: "zip" };
	}
	if (sel.platform === "carbon") {
		const name = sel.minimal ? "Carbon Minimal" : "Carbon";
		if (sel.ferrite) {
			const url = sel.minimal ? engine.CARBON_FERRITE.minimal : engine.CARBON_FERRITE.debug;
			return { label: `${name} (Ferrite)`, url, file: "carbon.tar.gz", kind: "tar.gz" };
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

// Carbon on Unity loads through Doorstop. On Ferrite it loads itself from
// HarmonyMods/Carbon.Ferrite.dll, so there is no preload.
function needsDoorstop(sel) {
	return sel.platform === "carbon" && !sel.ferrite;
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

module.exports = {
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
	normalizedFramework,
	resolvePlatform,
	resolveSelection,
	steamCmdArgs,
	validateSelection
};
