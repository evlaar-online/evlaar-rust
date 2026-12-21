"use strict";

// One-version rollback for the game and framework files.
//
// Before an update that brings a new game build or framework download, the files
// it will replace are copied to .egg-rollback-pending, and the files it will add
// are listed. Once the update has run, that copy becomes .egg-rollback, replacing
// the previous one. Roll Back puts those files back and deletes the added ones.
//
// Steam will not serve an older build anonymously, and Oxide's Ferrite downloads
// only point at the latest build, so this local copy is the only way back.
//
// The copy is meant to hold a Rust and framework pair that worked together. The
// wrapper marks the installed build as started when the game prints "Server
// startup complete". An update that arrives while the installed build has never
// started adds to the saved copy instead of replacing it: Rust updated and the
// framework caught up a start later, and Roll Back must go back past both.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const SAVED_DIR = ".egg-rollback";
const PENDING_DIR = ".egg-rollback-pending";
const RECORD_FILE = ".egg-installed.json";
const HASH_CACHE_FILE = ".egg-hashes.json";
const STARTED_FILE = ".egg-started.json";
// The downloaders' own record of the installed build. Restored with the files so
// the next update knows the older build is what is installed.
const STEAM_RECORDS = [".DepotDownloader", "steamapps/appmanifest_258550.acf"];

// DepotDownloader -manifest-only lists every file as:
//   Size Chunks File-SHA1 Flags Name
// Flag 0x40 marks a directory.
function parseManifest(text) {
	const result = { id: "", date: "", files: [] };
	for (const line of String(text || "").split(/\r?\n/)) {
		const head = /^Manifest ID \/ date\s*:\s*(\d+)\s*\/\s*(.+?)\s*$/.exec(line);
		if (head) {
			result.id = head[1];
			result.date = head[2];
			continue;
		}
		const row = /^\s*(\d+)\s+\d+\s+([0-9a-f]{40})\s+([0-9a-f]+)\s+(.+?)\s*$/i.exec(line);
		if (!row) continue;
		if (parseInt(row[3], 16) & 0x40) continue;
		result.files.push({ name: row[4], size: Number(row[1]), sha: row[2].toLowerCase() });
	}
	return result;
}

// A path from a manifest or archive, made relative to the server folder.
// Anything that would leave the folder is refused.
function safeRelative(rel) {
	const clean = path.posix.normalize(String(rel || "").replace(/\\/g, "/")).replace(/^(\.\/)+/, "");
	if (!clean || clean === "." || clean.startsWith("../") || clean === ".." || path.posix.isAbsolute(clean)) return "";
	return clean;
}

function sha1File(file) {
	const hash = crypto.createHash("sha1");
	const fd = fs.openSync(file, "r");
	const buf = Buffer.allocUnsafe(1 << 20);
	try {
		let n;
		while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest("hex");
}

function readJson(file) {
	try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return null; }
}

function writeJson(file, value) {
	fs.writeFileSync(file, JSON.stringify(value, null, "\t") + "\n");
}

// SHA-1 of installed files, reused while a file's size and time are unchanged,
// so only files that changed are read again.
function createHashCache(home) {
	const file = path.join(home, HASH_CACHE_FILE);
	const entries = readJson(file) || {};
	return {
		sha1(rel, stat) {
			const hit = entries[rel];
			if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.sha;
			const sha = sha1File(path.join(home, rel));
			entries[rel] = { size: stat.size, mtimeMs: stat.mtimeMs, sha };
			return sha;
		},
		save() {
			try { writeJson(file, entries); } catch (e) {}
		}
	};
}

function lstat(file) {
	try { return fs.lstatSync(file); } catch (e) { return null; }
}

// Which installed files a game update to `files` changes, adds or removes.
// `previousNames` is the file list of the installed build, when known.
function gameChanges(home, files, previousNames, cache) {
	const changed = [];
	const added = [];
	const listed = new Set();
	for (const file of files) {
		const rel = safeRelative(file.name);
		if (!rel) continue;
		listed.add(rel);
		const stat = lstat(path.join(home, rel));
		if (!stat || !stat.isFile()) {
			if (!stat) added.push(rel);
			continue;
		}
		if (stat.size !== file.size || cache.sha1(rel, stat) !== file.sha) changed.push(rel);
	}
	const removed = [];
	for (const name of previousNames || []) {
		const rel = safeRelative(name);
		if (!rel || listed.has(rel)) continue;
		const stat = lstat(path.join(home, rel));
		if (stat && stat.isFile()) removed.push(rel);
	}
	return { changed, added, removed };
}

// Every file under dir, as paths relative to dir.
function listFiles(dir, prefix = "") {
	const out = [];
	let entries = [];
	try { entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true }); } catch (e) { return out; }
	for (const entry of entries) {
		const rel = prefix ? prefix + "/" + entry.name : entry.name;
		if (entry.isDirectory()) out.push(...listFiles(dir, rel));
		else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel);
	}
	return out;
}

function sameFile(a, b) {
	const sa = lstat(a);
	const sb = lstat(b);
	if (!sa || !sb || !sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
	return sha1File(a) === sha1File(b);
}

// Files an extracted framework archive in stageDir would replace in home, and the
// ones it would add.
function frameworkChanges(home, stageDir) {
	const changed = [];
	const added = [];
	for (const rel of listFiles(stageDir)) {
		const target = path.join(home, rel);
		const stat = lstat(target);
		if (!stat) added.push(rel);
		else if (!sameFile(path.join(stageDir, rel), target)) changed.push(rel);
	}
	return { changed, added };
}

// Copies one file or link, replacing (not overwriting) the target, so a hard
// link to the old file elsewhere keeps the old contents.
function copyEntry(src, dst) {
	const stat = fs.lstatSync(src);
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.rmSync(dst, { force: true });
	if (stat.isSymbolicLink()) {
		fs.symlinkSync(fs.readlinkSync(src), dst);
		return;
	}
	fs.copyFileSync(src, dst);
	fs.chmodSync(dst, stat.mode & 0o7777);
}

// Collects the current copies of files an update is about to change. With
// extend, the saved copy stays: files it already holds keep their older copy,
// and only files it has no copy of are added to it.
function beginSnapshot(home, options = {}) {
	const root = path.join(home, PENDING_DIR);
	const filesDir = path.join(root, "files");
	fs.rmSync(root, { recursive: true, force: true });
	fs.mkdirSync(filesDir, { recursive: true });
	const kept = new Set();
	const added = new Set();
	let bytes = 0;
	const base = options.extend ? savedMeta(home) : null;
	const baseFiles = new Set(base ? listFiles(path.join(home, SAVED_DIR, "files")) : []);
	const baseAdded = new Set(base ? base.added || [] : []);

	function keep(relPath) {
		const rel = safeRelative(relPath);
		if (!rel || kept.has(rel) || added.has(rel) || baseFiles.has(rel) || baseAdded.has(rel)) return;
		const src = path.join(home, rel);
		const stat = lstat(src);
		if (!stat) {
			added.add(rel);
			return;
		}
		if (stat.isDirectory()) {
			for (const child of listFiles(src)) keep(rel + "/" + child);
			return;
		}
		copyEntry(src, path.join(filesDir, rel));
		kept.add(rel);
		bytes += stat.size;
	}

	return {
		keep,
		keepAll(list) { for (const rel of list || []) keep(rel); },
		markAdded(list) {
			for (const relPath of list || []) {
				const rel = safeRelative(relPath);
				if (rel && !kept.has(rel) && !baseFiles.has(rel) && !baseAdded.has(rel)) added.add(rel);
			}
		},
		keepSteamRecords() { for (const rel of STEAM_RECORDS) if (lstat(path.join(home, rel))) keep(rel); },
		get fileCount() { return kept.size; },
		get addedCount() { return added.size; },
		get bytes() { return bytes; },
		get extending() { return Boolean(base); },
		get savedCreated() { return base ? base.created : ""; },
		// Replaces the saved build with this one, or with extend adds to it.
		commit(meta) {
			const saved = path.join(home, SAVED_DIR);
			if (base) {
				for (const rel of kept) {
					const dst = path.join(saved, "files", rel);
					fs.mkdirSync(path.dirname(dst), { recursive: true });
					fs.renameSync(path.join(filesDir, rel), dst);
				}
				const extended = [...(base.extended || []), meta.created].filter(Boolean);
				writeJson(path.join(saved, "meta.json"), { ...base, extended, added: [...new Set([...baseAdded, ...added])].sort() });
				fs.rmSync(root, { recursive: true, force: true });
				return;
			}
			writeJson(path.join(root, "meta.json"), { ...meta, added: [...added].sort() });
			fs.rmSync(saved, { recursive: true, force: true });
			fs.renameSync(root, saved);
		},
		discard() { fs.rmSync(root, { recursive: true, force: true }); }
	};
}

function savedMeta(home) {
	return readJson(path.join(home, SAVED_DIR, "meta.json"));
}

// Removes the saved build without restoring it. Returns whether there was one.
function dropSaved(home) {
	const had = Boolean(savedMeta(home));
	fs.rmSync(path.join(home, SAVED_DIR), { recursive: true, force: true });
	fs.rmSync(path.join(home, PENDING_DIR), { recursive: true, force: true });
	return had;
}

// Puts the saved build back and removes it. Returns its meta, or null when there
// is nothing saved.
function restore(home) {
	const saved = path.join(home, SAVED_DIR);
	const meta = savedMeta(home);
	if (!meta) return null;
	const filesDir = path.join(saved, "files");
	const restored = listFiles(filesDir);
	for (const rel of restored) copyEntry(path.join(filesDir, rel), path.join(home, rel));
	let removed = 0;
	for (const relPath of meta.added || []) {
		const rel = safeRelative(relPath);
		if (!rel) continue;
		const target = path.join(home, rel);
		const stat = lstat(target);
		if (stat && !stat.isDirectory()) {
			fs.rmSync(target, { force: true });
			removed++;
		}
		// Folders the update created and that are now empty go too.
		for (let dir = path.dirname(target); dir.startsWith(home + path.sep); dir = path.dirname(dir)) {
			try { fs.rmdirSync(dir); } catch (e) { break; }
		}
	}
	if (meta.record) writeJson(path.join(home, RECORD_FILE), meta.record);
	else fs.rmSync(path.join(home, RECORD_FILE), { force: true });
	clearStarted(home);
	fs.rmSync(path.join(home, HASH_CACHE_FILE), { force: true });
	fs.rmSync(saved, { recursive: true, force: true });
	return { ...meta, restoredFiles: restored.length, removedFiles: removed };
}

// The game printed this once the server is up. Unity and Ferrite both print it.
function isStartupCompleteLine(line) {
	return /\bServer startup complete\b/.test(String(line || ""));
}

// Written by the wrapper: the installed build reached "Server startup complete".
function markStarted(home) {
	try { writeJson(path.join(home, STARTED_FILE), { at: new Date().toISOString() }); } catch (e) {}
}

function clearStarted(home) {
	fs.rmSync(path.join(home, STARTED_FILE), { force: true });
}

// Whether the installed build has started since it was installed. A build from
// before the egg kept this record counts as started.
function hasStarted(home, record) {
	return !(record && record.unproven) || Boolean(lstat(path.join(home, STARTED_FILE)));
}

function readRecord(home) {
	return readJson(path.join(home, RECORD_FILE)) || {};
}

function writeRecord(home, record) {
	try { writeJson(path.join(home, RECORD_FILE), record); } catch (e) {}
}

// "258552 5601034464190016313, 258554 5474684873142030701" from {depot: id}.
function buildIds(manifests) {
	return Object.keys(manifests || {}).sort().map((depot) => manifests[depot]).join(",");
}

// A short label for a saved build, for the console.
function describeBuild(meta) {
	if (!meta) return "";
	const parts = [];
	const game = meta.record && meta.record.game;
	if (game && game.date) parts.push(`Rust ${game.branch || ""} build of ${game.date}`.replace("  ", " "));
	if (meta.versions) parts.push(meta.versions);
	return parts.join("; ");
}

module.exports = {
	SAVED_DIR,
	PENDING_DIR,
	RECORD_FILE,
	STARTED_FILE,
	clearStarted,
	hasStarted,
	isStartupCompleteLine,
	markStarted,
	beginSnapshot,
	buildIds,
	describeBuild,
	dropSaved,
	frameworkChanges,
	gameChanges,
	createHashCache,
	listFiles,
	parseManifest,
	readRecord,
	restore,
	safeRelative,
	savedMeta,
	writeRecord
};
