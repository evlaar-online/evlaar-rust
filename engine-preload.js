#!/usr/bin/env node
"use strict";

// The base image owns startup. This preload keeps that code and only redirects
// the branch, Oxide download, and Carbon download when Game Engine is Ferrite.
const Module = require("module");
const fs = require("fs");
const path = require("path");
const engine = require("/engine.js");
engine.installCarriageReturnCommitter(process.stdout);
engine.installCarriageReturnCommitter(process.stderr);

const frameworkPath = "/js/helpers/framework.js";
const oxidePath = "/js/sections/update_oxide.js";
const carbonPath = "/js/sections/update_carbon.js";
const extensionPath = "/js/sections/extension_download.js";
const procPath = "/js/utils/proc.js";
const startupPath = "/js/sections/replace_startup_variables.js";
const splashPath = "/js/screens/splash_screen.js";
const endScreenPath = "/js/screens/end_screen.js";
const { spawn } = require("child_process");

const originalRequire = Module.prototype.require;
const upstreamFramework = originalRequire.call(module, frameworkPath);
const upstreamOxide = originalRequire.call(module, oxidePath);
const upstreamCarbon = originalRequire.call(module, carbonPath);
const upstreamExtensions = originalRequire.call(module, extensionPath);
const frameworkFacade = engine.createFrameworkFacade(upstreamFramework);
const upstreamStartup = originalRequire.call(module, startupPath);
const startupFacade = {
	replaceStartupVariables() {
		const previous = process.env.STARTUP;
		process.env.STARTUP = engine.startupForExpansion(previous);
		try {
			return upstreamStartup.replaceStartupVariables();
		} finally {
			if (previous === undefined) delete process.env.STARTUP;
			else process.env.STARTUP = previous;
		}
	}
};

const oxideFacade = {
	async updateOxide() {
		const plan = engine.oxideUpdatePlan(process.env);
		if (plan.action !== "download") {
			if (plan.skipped) {
				const { Info } = originalRequire.call(module, "/js/helpers/messages");
				Info(plan.skipped);
			}
			return upstreamOxide.updateOxide();
		}

		const { Info } = originalRequire.call(module, "/js/helpers/messages");
		const { Check_Modding_Root_Folder } = originalRequire.call(module, "/js/helpers/modding_root_update");
		const { fetchToFile } = originalRequire.call(module, "/js/utils/http");
		const { spawnStreaming } = originalRequire.call(module, "/js/utils/proc");
		Info("Updating Oxide for Ferrite (new-engine). Downloading and overwriting the installed files...");
		await engine.installOxideZip(plan.url, {
			fetchToFile,
			spawnStreaming,
			fs,
			checkModdingRoot: Check_Modding_Root_Folder
		});
		const versions = engine.describeInstalledVersions(fs, "/home/container", ["Oxide Core", "Oxide Rust", "Oxide Ferrite"]);
		Info("Overwrote Ferrite Oxide." + (versions ? " " + versions + "." : " Assemblies load from oxide/.oxide."));
	}
};

const carbonFacade = {
	async updateCarbon(modifiedStartup) {
		const plan = engine.carbonUpdatePlan(process.env);
		if (plan.action !== "download") {
			if (plan.skipped) {
				const { Info } = originalRequire.call(module, "/js/helpers/messages");
				Info(plan.skipped);
			}
			return upstreamCarbon.updateCarbon(modifiedStartup);
		}

		const { Info } = originalRequire.call(module, "/js/helpers/messages");
		const { Check_Modding_Root_Folder } = originalRequire.call(module, "/js/helpers/modding_root_update");
		const { fetchToFile } = originalRequire.call(module, "/js/utils/http");
		const { spawnStreaming } = originalRequire.call(module, "/js/utils/proc");
		Info("Updating " + plan.label + " for Ferrite (new-engine). Downloading and overwriting the installed files...");
		await engine.installCarbonArchive(plan.url, {
			fetchToFile,
			spawnStreaming,
			fs,
			checkModdingRoot: Check_Modding_Root_Folder
		});
		const versions = engine.describeInstalledVersions(fs, "/home/container", ["Carbon"]);
		Info("Overwrote " + plan.label + " for Ferrite." + (versions ? " " + versions + "." : " HarmonyMods/Carbon.Ferrite.dll loads the carbon folder."));
		return modifiedStartup;
	}
};

const extensionFacade = {
	async extensionDownload() {
		const { Info, Debug, Success } = originalRequire.call(module, "/js/helpers/messages");
		const removed = engine.removeDisabledExtensions(process.env, { fs });
		for (let i = 0; i < removed.length; i++) {
			Info("Removed disabled extension " + removed[i]);
		}
		const plan = engine.ferriteExtensionPlan(process.env);
		if (!plan || plan.files.length === 0) return upstreamExtensions.extensionDownload();

		const { fetchToFile } = originalRequire.call(module, "/js/utils/http");
		const destination = path.join("/home/container", plan.directory);
		Info("Downloading Oxide extensions for Ferrite into " + plan.directory + "...");
		fs.mkdirSync(destination, { recursive: true });
		for (let i = 0; i < plan.files.length; i++) {
			const item = plan.files[i];
			Debug("Downloading " + item.file);
			await fetchToFile(item.url, path.join(destination, item.file));
		}
		Success("Ferrite Oxide extensions installed.");
	}
};

function isDownloadCommand(cmd) {
	return /(?:^|\/)(?:DepotDownloader|steamcmd(?:\.sh)?)$/i.test(String(cmd || ""));
}

// Steam replaces these files without the execute bit. Restore it as soon as
// that download exits, before Oxide or Carbon extract anything over them.
function restoreGameExecutables() {
	const { ensureDedicatedExecutables } = require("/wrapper-helpers.js");
	const changed = ensureDedicatedExecutables(fs);
	const ferrite = changed.filter((file) => /ferrite-(?:mapgen|cli)$/.test(file));
	if (ferrite.length) {
		console.log("Restored execute permission after the Steam download: " + ferrite.join(", "));
	}
}

function spawnStreaming(cmd, args, opts) {
	args = args || [];
	opts = opts || {};
	if (!isDownloadCommand(cmd)) {
		return originalRequire.call(module, procPath).spawnStreaming(cmd, args, opts);
	}
	return new Promise((resolve, reject) => {
		let child;
		try {
			child = spawn(cmd, args, {
				stdio: ["ignore", "pipe", "pipe"],
				shell: false,
				cwd: opts.cwd,
				env: opts.env
			});
		} catch (err) {
			reject(err);
			return;
		}
		const downloadConsole = engine.createDownloadConsole((text) => console.log(text));
		const spin = setInterval(() => downloadConsole.tick(), 200);
		if (typeof spin.unref === "function") spin.unref();
		const stdout = engine.createLineSplitter((line) => downloadConsole.push(line));
		const stderr = engine.createLineSplitter((line) => downloadConsole.push(line));
		let settled = false;
		const finish = (err, code, signal) => {
			if (settled) return;
			settled = true;
			clearInterval(spin);
			stdout.end();
			stderr.end();
			downloadConsole.end();
			if (err) reject(err);
			else if (code === 0) {
				restoreGameExecutables();
				resolve({ code });
			}
			else reject(new Error(cmd + " exited with code " + code + (signal ? " (signal " + signal + ")" : "")));
		};
		child.stdout.on("data", (buf) => stdout.push(buf.toString("utf8")));
		child.stderr.on("data", (buf) => stderr.push(buf.toString("utf8")));
		child.on("error", (err) => finish(err));
		child.on("exit", (code, signal) => finish(null, code, signal));
	});
}

Module.prototype.require = function(id) {
	if (typeof id === "string") {
		try {
			const resolved = Module._resolveFilename(id, this, false);
			if (resolved === frameworkPath) return frameworkFacade;
			if (resolved === oxidePath) return oxideFacade;
			if (resolved === carbonPath) return carbonFacade;
			if (resolved === extensionPath) return extensionFacade;
			if (resolved === procPath) return { spawnStreaming };
			if (resolved === startupPath) return startupFacade;
			if (resolved === splashPath) return { splash() {} };
			if (resolved === endScreenPath) return { endScreen() {} };
		} catch (err) {}
	}
	return originalRequire.apply(this, arguments);
};

require("/entrypoint.js");
