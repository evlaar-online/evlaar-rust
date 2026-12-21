"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const rollback = require("./rollback");

const sha1 = (text) => crypto.createHash("sha1").update(text).digest("hex");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "egg-rollback-"));
function write(root, rel, text, mode) {
	const file = path.join(root, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
	if (mode) fs.chmodSync(file, mode);
}
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8");
const has = (root, rel) => fs.existsSync(path.join(root, rel));

// DepotDownloader -manifest-only output.
{
	const text = [
		"Content Manifest for Depot 258552 ",
		"",
		"Manifest ID / date     : 5601034464190016313 / 12/18/2026 11:12:41 ",
		"Total number of files  : 3 ",
		"",
		"          Size Chunks File SHA                                 Flags Name",
		"             0      0 0000000000000000000000000000000000000000    40 bin",
		`      12215296     12 ${sha1("a")}     0 bin/Assembly-CSharp.dll`,
		`          1307      1 ${sha1("b")}    20 RustDedicated`,
		`            10      1 ${sha1("c")}     0 bin/name with spaces.txt`
	].join("\r\n");
	const parsed = rollback.parseManifest(text);
	assert.strictEqual(parsed.id, "5601034464190016313");
	assert.strictEqual(parsed.date, "12/18/2026 11:12:41");
	assert.deepStrictEqual(parsed.files.map((f) => f.name), ["bin/Assembly-CSharp.dll", "RustDedicated", "bin/name with spaces.txt"]);
	assert.strictEqual(parsed.files[0].size, 12215296);
	assert.strictEqual(parsed.files[1].sha, sha1("b"));
}

// Paths never leave the server folder.
assert.strictEqual(rollback.safeRelative("bin/a.dll"), "bin/a.dll");
assert.strictEqual(rollback.safeRelative("./bin\\a.dll"), "bin/a.dll");
for (const bad of ["../x", "/etc/passwd", "bin/../../x", "", "."]) assert.strictEqual(rollback.safeRelative(bad), "", bad);
assert.strictEqual(rollback.buildIds({ 258554: "2", 258552: "1" }), "1,2");

// A game update: changed, added and removed files are found; unchanged ones are not.
{
	const home = tmp();
	write(home, "bin/same.dll", "same");
	write(home, "bin/patched.dll", "oxide patched");
	write(home, "bin/size.dll", "old");
	write(home, "bin/gone.dll", "removed by the update");
	const files = [
		{ name: "bin/same.dll", size: 4, sha: sha1("same") },
		{ name: "bin/patched.dll", size: 13, sha: sha1("steam version") },
		{ name: "bin/size.dll", size: 99, sha: sha1("x") },
		{ name: "bin/new.dll", size: 3, sha: sha1("new") },
		{ name: "../escape", size: 1, sha: sha1("e") }
	];
	const cache = rollback.createHashCache(home);
	const changes = rollback.gameChanges(home, files, ["bin/same.dll", "bin/gone.dll"], cache);
	assert.deepStrictEqual(changes, { changed: ["bin/patched.dll", "bin/size.dll"], added: ["bin/new.dll"], removed: ["bin/gone.dll"] });
	cache.save();
	assert.ok(JSON.parse(read(home, ".egg-hashes.json"))["bin/same.dll"].sha === sha1("same"));
}

// Keep, commit, update, restore: the server ends up exactly as before the update.
{
	const home = tmp();
	write(home, "RustDedicated", "old launcher", 0o755);
	write(home, "bin/Assembly-CSharp.dll", "old game");
	write(home, "oxide/.oxide/Oxide.Rust.dll", "old oxide");
	write(home, ".DepotDownloader/depot.config", "old manifest ids");
	write(home, "oxide/plugins/Mine.cs", "player plugin");
	fs.symlinkSync("Assembly-CSharp.dll", path.join(home, "bin/link.dll"));
	rollback.writeRecord(home, { game: { ids: "1,2", date: "old" } });

	const snap = rollback.beginSnapshot(home);
	snap.keepAll(["RustDedicated", "bin/Assembly-CSharp.dll", "oxide/.oxide/Oxide.Rust.dll", "bin/link.dll", "bin/Assembly-CSharp.dll"]);
	snap.markAdded(["bin/added.dll", "bin/Assembly-CSharp.dll"]);
	snap.keep("bin/also-new.dll");
	snap.keepSteamRecords();
	assert.strictEqual(snap.fileCount, 5);
	assert.strictEqual(snap.addedCount, 2);
	// A hard link to the live file must not change the kept copy when the update replaces it.
	fs.linkSync(path.join(home, "bin/Assembly-CSharp.dll"), path.join(home, "hardlink.dll"));

	// The update.
	write(home, "bin/Assembly-CSharp.dll", "new game");
	write(home, "RustDedicated", "new launcher", 0o644);
	write(home, "oxide/.oxide/Oxide.Rust.dll", "new oxide");
	write(home, "bin/added.dll", "added");
	write(home, "bin/also-new.dll", "added too");
	write(home, ".DepotDownloader/depot.config", "new manifest ids");
	snap.commit({ created: "2026-12-21T10:00:00Z", state: { gameBranch: "new-engine" }, record: rollback.readRecord(home), versions: "Oxide Rust 2.0.1" });
	rollback.writeRecord(home, { game: { ids: "3,4", date: "new" } });
	assert.ok(!has(home, rollback.PENDING_DIR));
	assert.strictEqual(rollback.savedMeta(home).created, "2026-12-21T10:00:00Z");

	const meta = rollback.restore(home);
	assert.strictEqual(meta.restoredFiles, 5);
	assert.strictEqual(meta.removedFiles, 2);
	assert.strictEqual(read(home, "bin/Assembly-CSharp.dll"), "old game");
	assert.strictEqual(read(home, "RustDedicated"), "old launcher");
	assert.strictEqual(fs.statSync(path.join(home, "RustDedicated")).mode & 0o777, 0o755);
	assert.strictEqual(read(home, "oxide/.oxide/Oxide.Rust.dll"), "old oxide");
	assert.strictEqual(read(home, ".DepotDownloader/depot.config"), "old manifest ids");
	assert.strictEqual(fs.readlinkSync(path.join(home, "bin/link.dll")), "Assembly-CSharp.dll");
	assert.ok(!has(home, "bin/added.dll") && !has(home, "bin/also-new.dll"));
	assert.strictEqual(read(home, "oxide/plugins/Mine.cs"), "player plugin");
	assert.deepStrictEqual(rollback.readRecord(home), { game: { ids: "1,2", date: "old" } });
	assert.strictEqual(rollback.describeBuild(meta), "Rust build of old; Oxide Rust 2.0.1");
	// One version only: after a restore there is nothing left to restore.
	assert.ok(!has(home, rollback.SAVED_DIR));
	assert.strictEqual(rollback.restore(home), null);
}

// A newer commit replaces the saved build; a discard leaves it alone.
{
	const home = tmp();
	write(home, "a.dll", "v1");
	let snap = rollback.beginSnapshot(home);
	snap.keep("a.dll");
	snap.commit({ created: "first" });
	write(home, "a.dll", "v2");
	snap = rollback.beginSnapshot(home);
	snap.keep("a.dll");
	snap.discard();
	assert.strictEqual(rollback.savedMeta(home).created, "first");
	snap = rollback.beginSnapshot(home);
	snap.keep("a.dll");
	snap.commit({ created: "second" });
	write(home, "a.dll", "v3");
	assert.strictEqual(rollback.restore(home).created, "second");
	assert.strictEqual(read(home, "a.dll"), "v2");
}

// A framework archive: only files that differ or are new are reported.
{
	const home = tmp();
	const stage = tmp();
	write(home, "oxide/.oxide/Same.dll", "same");
	write(home, "oxide/.oxide/Oxide.Rust.dll", "old");
	write(stage, "oxide/.oxide/Same.dll", "same");
	write(stage, "oxide/.oxide/Oxide.Rust.dll", "new");
	write(stage, "bin/Oxide.Rust.Bootstrap.dll", "new file");
	assert.deepStrictEqual(rollback.frameworkChanges(home, stage), { changed: ["oxide/.oxide/Oxide.Rust.dll"], added: ["bin/Oxide.Rust.Bootstrap.dll"] });
}

// Rust updates but the framework lags, so the server never starts; the framework
// catches up a start later. The saved copy must keep the old Rust with the old
// framework, not get replaced by a copy holding new Rust with old framework.
{
	const home = tmp();
	write(home, "bin/Assembly-CSharp.dll", "rust 1 + oxide 1");
	write(home, "bin/Rust.Data.dll", "rust 1");
	write(home, "oxide/.oxide/Oxide.Rust.dll", "oxide 1");
	// Start 1: Rust 2 arrives; Oxide is unchanged.
	let snap = rollback.beginSnapshot(home);
	snap.keepAll(["bin/Assembly-CSharp.dll", "bin/Rust.Data.dll"]);
	snap.markAdded(["bin/NewInRust2.dll"]);
	snap.commit({ created: "start 1", record: { unproven: false } });
	write(home, "bin/Assembly-CSharp.dll", "rust 2 + oxide 1");
	write(home, "bin/Rust.Data.dll", "rust 2");
	write(home, "bin/NewInRust2.dll", "rust 2");
	rollback.writeRecord(home, { unproven: true });
	rollback.clearStarted(home);
	assert.strictEqual(rollback.hasStarted(home, rollback.readRecord(home)), false);
	// Start 2: Oxide 2 arrives before the server ever started.
	snap = rollback.beginSnapshot(home, { extend: true });
	assert.ok(snap.extending);
	assert.strictEqual(snap.savedCreated, "start 1");
	snap.keepAll(["bin/Assembly-CSharp.dll", "oxide/.oxide/Oxide.Rust.dll", "bin/NewInRust2.dll"]);
	snap.markAdded(["oxide/.oxide/NewInOxide2.dll", "bin/NewInRust2.dll"]);
	assert.strictEqual(snap.fileCount, 1);
	snap.commit({ created: "start 2" });
	write(home, "bin/Assembly-CSharp.dll", "rust 2 + oxide 2");
	write(home, "oxide/.oxide/Oxide.Rust.dll", "oxide 2");
	write(home, "oxide/.oxide/NewInOxide2.dll", "oxide 2");
	const meta = rollback.restore(home);
	assert.strictEqual(meta.created, "start 1");
	assert.deepStrictEqual(meta.extended, ["start 2"]);
	assert.strictEqual(read(home, "bin/Assembly-CSharp.dll"), "rust 1 + oxide 1");
	assert.strictEqual(read(home, "bin/Rust.Data.dll"), "rust 1");
	assert.strictEqual(read(home, "oxide/.oxide/Oxide.Rust.dll"), "oxide 1");
	assert.ok(!has(home, "bin/NewInRust2.dll") && !has(home, "oxide/.oxide/NewInOxide2.dll"));
	assert.ok(has(home, "oxide/.oxide") && has(home, "bin"), "folders that still hold files stay");
	assert.deepStrictEqual(rollback.readRecord(home), { unproven: false });
}

// Folders that only the update created are removed with its files.
{
	const home = tmp();
	write(home, "bin/a.dll", "v1");
	const snap = rollback.beginSnapshot(home);
	snap.keep("bin/a.dll");
	snap.markAdded(["carbon/managed/Carbon.dll", "carbon/native/x.so", "bin/new.dll"]);
	snap.commit({ created: "c" });
	write(home, "bin/a.dll", "v2");
	write(home, "carbon/managed/Carbon.dll", "c");
	write(home, "carbon/native/x.so", "c");
	write(home, "bin/new.dll", "n");
	rollback.restore(home);
	assert.ok(!has(home, "carbon"), "carbon/ held only added files");
	assert.strictEqual(read(home, "bin/a.dll"), "v1");
	assert.ok(fs.existsSync(home), "the server folder itself stays");
}

// dropSaved removes the saved copy and any half-made one without restoring.
{
	const home = tmp();
	write(home, "bin/a.dll", "v1");
	const snap = rollback.beginSnapshot(home);
	snap.keep("bin/a.dll");
	snap.commit({ created: "c" });
	write(home, "bin/a.dll", "v2");
	assert.strictEqual(rollback.dropSaved(home), true);
	assert.strictEqual(rollback.savedMeta(home), null);
	assert.strictEqual(read(home, "bin/a.dll"), "v2");
	assert.strictEqual(rollback.dropSaved(home), false);
}

// Started: the wrapper's marker, from "Server startup complete" on either engine.
{
	const home = tmp();
	assert.strictEqual(rollback.hasStarted(home, {}), true, "a build from before this record counts as started");
	assert.strictEqual(rollback.hasStarted(home, { unproven: true }), false);
	rollback.markStarted(home);
	assert.strictEqual(rollback.hasStarted(home, { unproven: true }), true);
	rollback.clearStarted(home);
	assert.strictEqual(rollback.hasStarted(home, { unproven: true }), false);
	assert.ok(rollback.isStartupCompleteLine("Server startup complete"));
	assert.ok(rollback.isStartupCompleteLine("21-12-2026 09:46:22 Server startup complete"));
	assert.ok(!rollback.isStartupCompleteLine("Server startup completed"));
	assert.ok(!rollback.isStartupCompleteLine("Server startup"));
	// With extend but nothing saved, a snapshot behaves as a normal one.
	assert.strictEqual(rollback.beginSnapshot(home, { extend: true }).extending, false);
}

console.log("rollback tests passed");
