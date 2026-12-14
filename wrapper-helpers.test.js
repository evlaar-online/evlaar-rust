"use strict";

const assert = require("assert");
const fs = require("fs");
const {
	createGameOutputHandler,
	createRconCommandTracker,
	isUnsolicitedRconBroadcast,
	createRconMessageHandler,
	createConsoleInputHandler,
	createTimestampedLogWriter,
	createLogLineDeduper,
	expandLogFilePath,
	formatLogTimestamp,
	formatPosixDate,
	hasLogTimestamp,
	retargetUnityLogfile,
	stampLogLines,
	ensureDedicatedExecutables,
	carbonRestartRequested,
	carbonRelaunchDecision,
	closeSocketQuietly,
	createBootLineCondenser,
	createStopController,
	isUnityFilenameTrailer,
	stripTerminalControls,
	DEDICATED_EXECUTABLES
} = require("./wrapper-helpers");

const output = [];
const childOutput = createGameOutputHandler(
	(text) => output.push(text),
	(line) => line.replace(/\r/g, ""),
	() => null
);

// Child output is printed once and genuine repeated lines remain repeated.
childOutput(Buffer.from("Spawning World\n"));
assert.deepStrictEqual(output, ["Spawning World"]);
childOutput(Buffer.from("Processing World\nProcessing World\n"));
assert.deepStrictEqual(output, [
	"Spawning World",
	"Processing World",
	"Processing World"
]);

// Split child chunks still produce one panel line.
childOutput(Buffer.from("Finalizing "));
childOutput(Buffer.from("World\n"));
assert.strictEqual(output.at(-1), "Finalizing World");

childOutput(Buffer.from("App Public IP set to: 185.83.154.138\rLoaded\n"));
assert.deepStrictEqual(output.slice(-2), [
	"App Public IP set to: 185.83.154.138",
	"Loaded"
]);

// Broadcast RCON frames (-1, 0, non-numeric) are parsed but emit zero lines.
let nowMs = 1000;
const tracker = createRconCommandTracker({
	ttlMs: 30000,
	maxPending: 256,
	now: () => nowMs
});
let readyCount = 0;
let parsedRcon;
const rconMessage = createRconMessageHandler(
	(data) => {
		parsedRcon = JSON.parse(String(data));
		return [parsedRcon];
	},
	{
		tracker,
		write: (text) => output.push(text),
		markReady: () => {
			readyCount++;
		}
	}
);

const beforeBroadcasts = output.length;
rconMessage(Buffer.from('{"Message":"Spawning World","Identifier":-1}'));
rconMessage(Buffer.from('{"Message":"[Server] Saved","Identifier":0}'));
rconMessage(Buffer.from('{"Message":"String zero","Identifier":"0"}'));
rconMessage(Buffer.from('{"Message":"String minus one","Identifier":"-1"}'));
rconMessage(Buffer.from('{"Message":"Boolean one","Identifier":true}'));
rconMessage(Buffer.from('{"Message":"No identifier"}'));
assert.strictEqual(parsedRcon.Message, "No identifier");
assert.strictEqual(readyCount, 1);
assert.strictEqual(output.length, beforeBroadcasts);

// Sending commands echoes "> cmd", assigns positive Identifiers, and displays matching replies.
const sentPackets = [];
let currentSocket = {
	readyState: 1,
	OPEN: 1,
	send(payload) {
		sentPackets.push(JSON.parse(payload));
	}
};
let quitCalled = 0;
const consoleInput = createConsoleInputHandler({
	getSocket: () => currentSocket,
	tracker,
	write: (text) => output.push(text),
	echoCommand: true,
	onQuit: () => {
		quitCalled++;
	}
});

// Empty/whitespace lines are ignored without echoing or sending.
assert.strictEqual(consoleInput("   \r\n  "), false);
assert.strictEqual(sentPackets.length, 0);
assert.strictEqual(output.length, beforeBroadcasts);

assert.strictEqual(consoleInput("  status  "), true);
assert.strictEqual(consoleInput("oxide.plugins"), true);
assert.deepStrictEqual(sentPackets, [
	{ Identifier: 1, Message: "status", Name: "WebRcon" },
	{ Identifier: 2, Message: "oxide.plugins", Name: "WebRcon" }
]);
assert.deepStrictEqual(output.slice(beforeBroadcasts), [
	"> status",
	"> oxide.plugins"
]);

// Multi-line and multi-frame replies matching sent command Identifiers are printed once.
const statusReply = "hostname: My Rust Server\r\nplayers : 12 (1 queued) (100 max)";
rconMessage(Buffer.from(JSON.stringify({ Identifier: 1, Message: statusReply })));
rconMessage(Buffer.from(JSON.stringify({ Identifier: 1, Message: "frame 2 for status" })));
rconMessage(Buffer.from(JSON.stringify({
	Identifier: 2,
	Message: "Listing 2 plugins:\n  01 \"AdminRadar\"\n  02 \"Vanish\""
})));
// Broadcast interleaved between command replies is still suppressed.
rconMessage(Buffer.from(JSON.stringify({ Identifier: -1, Message: "Broadcast duplicate" })));
// Error reply with Stacktrace prints both Message and Stacktrace.
rconMessage(Buffer.from(JSON.stringify({
	Identifier: 2,
	Message: "Command error",
	Stacktrace: "at Oxide.Plugins.Test.Cmd () [0x00000]"
})));

assert.deepStrictEqual(output.slice(beforeBroadcasts), [
	"> status",
	"> oxide.plugins",
	"hostname: My Rust Server\nplayers : 12 (1 queued) (100 max)",
	"frame 2 for status",
	"Listing 2 plugins:\n  01 \"AdminRadar\"\n  02 \"Vanish\"",
	"Command error",
	"at Oxide.Plugins.Test.Cmd () [0x00000]"
]);

// Unknown positive Identifiers are ignored.
const beforeUnknown = output.length;
rconMessage(Buffer.from(JSON.stringify({ Identifier: 999, Message: "Unsolicited id 999" })));
assert.strictEqual(output.length, beforeUnknown);

// Expired positive Identifiers are ignored after TTL elapses.
nowMs += 30000;
rconMessage(Buffer.from(JSON.stringify({ Identifier: 1, Message: "Late status reply" })));
assert.strictEqual(output.length, beforeUnknown);
assert.strictEqual(tracker.size(), 0);

// Bounded tracker evicts oldest entries and wraps safely around maxIdentifier.
let boundedNow = 0;
const boundedTracker = createRconCommandTracker({
	ttlMs: 30000,
	maxPending: 3,
	maxIdentifier: 4,
	now: () => boundedNow
});
assert.strictEqual(boundedTracker.allocate(), 1);
assert.strictEqual(boundedTracker.allocate(), 2);
assert.strictEqual(boundedTracker.allocate(), 3);
assert.strictEqual(boundedTracker.allocate(), 4);
assert.strictEqual(boundedTracker.has(1), false);
assert.strictEqual(boundedTracker.has(2), true);
assert.strictEqual(boundedTracker.has(3), true);
assert.strictEqual(boundedTracker.has(4), true);
// Wraps back to 1 (2, 3, 4 are still active; 2 gets evicted, 1 is allocated).
assert.strictEqual(boundedTracker.allocate(), 1);
assert.strictEqual(boundedTracker.has(2), false);
assert.strictEqual(boundedTracker.has(1), true);
assert.strictEqual(boundedTracker.size(), 3);

// Disconnected RCON warns instead of silently swallowing commands, while quit still works.
const beforeDisconnected = output.length;
currentSocket = { readyState: 3, OPEN: 1, send() { throw new Error("not open"); } };
assert.strictEqual(consoleInput("env.time"), false);
currentSocket = null;
assert.strictEqual(consoleInput("save"), false);
assert.deepStrictEqual(output.slice(beforeDisconnected), [
	"> env.time",
	"RCON not connected; command not sent.",
	"> save",
	"RCON not connected; command not sent."
]);

assert.strictEqual(consoleInput("quit"), false);
assert.strictEqual(quitCalled, 1);

// Send failure removes allocated tracker ID and prints an error instead of crashing.
const beforeSendErr = output.length;
const trackerSizeBeforeErr = tracker.size();
currentSocket = {
	readyState: 1,
	OPEN: 1,
	send() {
		throw new Error("socket write failed");
	}
};
assert.strictEqual(consoleInput("say hello"), false);
assert.strictEqual(tracker.size(), trackerSizeBeforeErr);
assert.deepStrictEqual(output.slice(beforeSendErr), [
	"> say hello",
	"Failed to send RCON command: socket write failed"
]);

// echoCommand: false suppresses the "> cmd" echo when PTY echo is already on.
const noEchoOut = [];
const noEchoInput = createConsoleInputHandler({
	getSocket: () => ({ readyState: 1, OPEN: 1, send() {} }),
	tracker,
	write: (text) => noEchoOut.push(text),
	echoCommand: false
});
assert.strictEqual(noEchoInput("time"), true);
assert.deepStrictEqual(noEchoOut, []);

// Every delivered line gets one timestamp, including text that is shown on the console.
const fixedNow = new Date(2026, 10, 15, 21, 4, 5);
assert.strictEqual(formatLogTimestamp(fixedNow), "15-11-2026 21:04:05");
assert.strictEqual(
	expandLogFilePath("logs/$(date +%Y-%m-%d-%H%M).log", (format) => formatPosixDate(format, fixedNow)),
	"logs/2026-11-15-2104.log"
);
assert.strictEqual(expandLogFilePath("   ", () => "unused"), "");
assert.strictEqual(expandLogFilePath("logs/console.log", () => {
	throw new Error("date should not run");
}), "logs/console.log");

const stamped = [];
const writeStamped = createTimestampedLogWriter({
	now: () => fixedNow,
	writeLine: (line) => stamped.push(line)
});
writeStamped("Server startup complete");
writeStamped("hostname: My Rust Server\nplayers : 12");
writeStamped("");
assert.deepStrictEqual(stamped, [
	"15-11-2026 21:04:05 Server startup complete\n",
	"15-11-2026 21:04:05 hostname: My Rust Server\n15-11-2026 21:04:05 players : 12\n"
]);
writeStamped("15-11-2026 21:04:05 Server startup complete");
writeStamped("2026-11-15 21:04:05 Server startup complete");
assert.strictEqual(stamped.at(-2), "15-11-2026 21:04:05 Server startup complete\n");
assert.strictEqual(stamped.at(-1), "2026-11-15 21:04:05 Server startup complete\n");
assert.ok(stampLogLines("Server startup complete", fixedNow)[0].includes("Server startup complete"));
assert.strictEqual(hasLogTimestamp("15-11-2026 21:04:05 Server startup complete"), true);
assert.strictEqual(hasLogTimestamp("2026-11-15 21:04:05 Server startup complete"), true);
assert.strictEqual(hasLogTimestamp("Server startup complete"), false);

const condenseBoot = createBootLineCondenser();
const bootLines = [
	"06-12-2026 22:40:47 [CrashSessionMarker]{\"processorType\":\"AMD Ryzen 9 9950X 16-Core Processor\",\"graphicsDeviceName\":\"Null Device\"}",
	"06-12-2026 22:40:47 System",
	"06-12-2026 22:40:47 Name: 994e8ecb-7613-4f34-945b-d8adc7f498ed",
	"06-12-2026 22:40:47 OS: Linux 6.8.0-151-generic Debian GNU/Linux 13 (trixie) 64bit",
	"06-12-2026 22:40:47 CPU",
	"06-12-2026 22:40:47 Model: AMD Ryzen 9 9950X 16-Core Processor",
	"06-12-2026 22:40:47 Cores: 1",
	"06-12-2026 22:40:47 Memory: 126397 MB",
	"06-12-2026 22:40:47 GPU",
	"06-12-2026 22:40:47 Model: Null Device",
	"06-12-2026 22:40:47 API: NULL 1.0 [1.0]",
	"06-12-2026 22:40:47 Memory: 128 MB",
	"06-12-2026 22:40:47 SM: 30",
	"06-12-2026 22:40:47 Process",
	"06-12-2026 22:40:47 Memory: 219 MB",
	"06-12-2026 22:40:47 Mono",
	"06-12-2026 22:40:47 Collects: 5",
	"06-12-2026 22:40:47 Memory: 20 MB",
	"06-12-2026 22:40:47 [Bootstrap] Loading Game Manifest",
	"06-12-2026 22:40:47 Manifest Metadata Loaded",
	"06-12-2026 22:40:47 42727 pooled strings",
	"06-12-2026 22:40:47 17550 prefab properties",
	"06-12-2026 22:40:47 430 effect categories",
	"06-12-2026 22:40:47 2432 entity names",
	"06-12-2026 22:40:47 [Bootstrap] Loading Game Manifest done in 0.12s",
	"06-12-2026 22:40:47 Server startup complete"
];
const condensed = [];
for (let i = 0; i < bootLines.length; i++) condensed.push.apply(condensed, condenseBoot(bootLines[i]));
assert.deepStrictEqual(condensed, [
	"Host: AMD Ryzen 9 9950X 16-Core Processor, 1 core, 126397 MB, Debian GNU/Linux 13, GPU Null Device",
	"Manifest: 42727 pooled strings, 17550 prefab properties, 430 effect categories, 2432 entity names in 0.12s",
	"06-12-2026 22:40:47 Server startup complete"
]);
const stray = createBootLineCondenser();
assert.deepStrictEqual(stray("System").concat(stray("hostname: My Rust Server")), [
	"System",
	"hostname: My Rust Server"
]);
assert.strictEqual(isUnsolicitedRconBroadcast(0), true);
assert.strictEqual(isUnsolicitedRconBroadcast(-1), true);
assert.strictEqual(isUnsolicitedRconBroadcast("0"), true);
assert.strictEqual(isUnsolicitedRconBroadcast(undefined), true);
assert.strictEqual(isUnsolicitedRconBroadcast(1), false);

const retargeted = retargetUnityLogfile(
	'./RustDedicated -batchmode -logfile logs/$(date +%Y-%m-%d-%H%M).log ${ADDITIONAL_ARGS}'
);
assert.strictEqual(retargeted.unityLogPath, "logs/$(date +%Y-%m-%d-%H%M).log");
assert.match(retargeted.startup, /-logfile - \$\{ADDITIONAL_ARGS\}$/);
assert.doesNotMatch(retargeted.startup, /-logfile logs\//);
const alreadyStdout = retargetUnityLogfile("./RustDedicated -logfile -");
assert.strictEqual(alreadyStdout.unityLogPath, "");
assert.strictEqual(alreadyStdout.startup, "./RustDedicated -logfile -");

const chmodCalls = [];
assert.deepStrictEqual(ensureDedicatedExecutables({
	accessSync(file) { if (file === "missing") { const error = new Error("missing"); error.code = "ENOENT"; throw error; } },
	chmodSync(file, mode) { chmodCalls.push([file, mode]); }
}, ["RustDedicated", "missing", "bin/linux-x64/RustDedicated"]), ["RustDedicated", "bin/linux-x64/RustDedicated"]);
assert.deepStrictEqual(chmodCalls, [
	["RustDedicated", 0o755],
	["bin/linux-x64/RustDedicated", 0o755]
]);
assert.deepStrictEqual(ensureDedicatedExecutables({
	accessSync() {},
	chmodSync(file) { if (file === "RustDedicated") throw new Error("eperm"); }
}, ["RustDedicated", "runds.sh"]), ["runds.sh"]);
assert.deepStrictEqual(DEDICATED_EXECUTABLES, [
	"RustDedicated",
	"RustCarbonDedicated",
	"runds.sh",
	"bin/linux-x64/RustDedicated",
	"bin/linux-x64/ferrite-mapgen",
	"bin/linux-x64/ferrite-cli"
]);

const carbonQuit = "[e] Quitting so the server starts again with Carbon (-carbon.noquit to carry on without it).";
assert.strictEqual(carbonRestartRequested(carbonQuit), true);
assert.strictEqual(carbonRestartRequested("Server startup complete"), false);
assert.strictEqual(carbonRelaunchDecision({ requested: true, relaunches: 0, code: 0, signal: null }), true);
assert.strictEqual(carbonRelaunchDecision({ requested: true, relaunches: 1, code: 0, signal: null }), false);
assert.strictEqual(carbonRelaunchDecision({ requested: true, relaunches: 0, code: 1, signal: null }), false);
assert.strictEqual(carbonRelaunchDecision({ requested: true, relaunches: 0, code: 0, signal: "SIGTERM" }), false);
assert.strictEqual(carbonRelaunchDecision({ requested: false, relaunches: 0, code: 0, signal: null }), false);

const socket = {
	on(name, fn) {
		this.listeners = this.listeners || {};
		(this.listeners[name] = this.listeners[name] || []).push(fn);
	},
	terminate() {
		const error = new Error("closed early");
		const listeners = (this.listeners && this.listeners.error) || [];
		if (!listeners.length) throw error;
		listeners.forEach((fn) => fn(error));
	}
};
closeSocketQuietly(socket);
closeSocketQuietly(null);

const acceptLogLine = createLogLineDeduper();
const delivered = [];
function deliver(source, line) {
	if (!acceptLogLine(source, line)) return;
	delivered.push(source + ":" + line);
}
deliver("stdout", "Loaded plugin NTeleportation v1.5.6 by GA [513ms]");
deliver("stderr", "Loaded plugin NTeleportation v1.5.6 by GA [513ms]");
deliver("file", "Loaded plugin NTeleportation v1.5.6 by GA [513ms]");
deliver("stdout", "Server startup complete");
deliver("file", "Server startup complete");
deliver("stdout", "Processing World");
deliver("stdout", "Processing World");
deliver("stderr", "Processing World");
deliver("stderr", "Processing World");
deliver("stderr", "gpath.c:115: assertion 'filename != NULL' failed");
deliver("file", "only in the unity log");
deliver("rcon", "hostname: My Rust Server");
deliver("stdout", "Loaded plugin NTeleportation v1.5.6 by GA [513ms]");
deliver("rcon", "Loaded plugin NTeleportation v1.5.6 by GA [513ms]");
assert.deepStrictEqual(delivered, [
	"stdout:Loaded plugin NTeleportation v1.5.6 by GA [513ms]",
	"stdout:Server startup complete",
	"stdout:Processing World",
	"stdout:Processing World",
	"stderr:gpath.c:115: assertion 'filename != NULL' failed",
	"file:only in the unity log",
	"rcon:hostname: My Rust Server",
	"stdout:Loaded plugin NTeleportation v1.5.6 by GA [513ms]"
]);

// o.reload prints plugin lines on stdout, then the tracked RCON reply repeats them.
// The reply is skipped. A status reply that never appeared on stdout is kept.
// Two identical child-output lines are both kept.
const reloadLines = [];
const reloadDedupe = createLogLineDeduper();
function emitReload(source, text) {
	const parts = String(text).replace(/\r/g, "").split("\n");
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) continue;
		if (!reloadDedupe(source, parts[i])) continue;
		reloadLines.push(source + ":" + parts[i]);
	}
}
emitReload("stdout", "> o.reload Toasty");
emitReload("stdout", "Unloaded plugin Toasty v1.2.7 by Werewolf");
emitReload("stdout", "Loaded plugin Toasty v1.2.7 by Werewolf");
emitReload("stdout", "Loaded plugin Toasty v1.2.7 by Werewolf");
const reloadTracker = createRconCommandTracker();
const reloadId = reloadTracker.allocate();
const reloadRcon = createRconMessageHandler(
	(data) => [JSON.parse(String(data))],
	{
		tracker: reloadTracker,
		write: (text) => emitReload("rcon", text)
	}
);
reloadRcon(Buffer.from(JSON.stringify({
	Identifier: reloadId,
	Message: "Unloaded plugin Toasty v1.2.7 by Werewolf\nLoaded plugin Toasty v1.2.7 by Werewolf"
})));
reloadRcon(Buffer.from(JSON.stringify({
	Identifier: reloadId,
	Message: "hostname: GRUB.ARMY\nplayers : 0 (200 max)"
})));
assert.deepStrictEqual(reloadLines, [
	"stdout:> o.reload Toasty",
	"stdout:Unloaded plugin Toasty v1.2.7 by Werewolf",
	"stdout:Loaded plugin Toasty v1.2.7 by Werewolf",
	"stdout:Loaded plugin Toasty v1.2.7 by Werewolf",
	"rcon:hostname: GRUB.ARMY",
	"rcon:players : 0 (200 max)"
]);

// A UTF-8 character split across chunks is decoded whole, \r\n split across
// chunks is one break, and a final unterminated line is emitted on flush.
{
	const lines = [];
	const handler = createGameOutputHandler((text) => lines.push(text), (line) => line, () => null);
	const bytes = Buffer.from("Player Zoë 🐺 joined\r\nlast line", "utf8");
	const cut = bytes.indexOf(Buffer.from("🐺", "utf8")) + 2;
	handler(bytes.subarray(0, cut));
	handler(bytes.subarray(cut, bytes.indexOf(0x0a)));
	handler(bytes.subarray(bytes.indexOf(0x0a)));
	assert.deepStrictEqual(lines, ["Player Zoë 🐺 joined"]);
	handler.flush();
	assert.deepStrictEqual(lines, ["Player Zoë 🐺 joined", "last line"]);
}
assert.strictEqual(isUnityFilenameTrailer("(Filename: ./Runtime/Export/Debug/Debug.bindings.h Line: 35)"), true);
assert.strictEqual(isUnityFilenameTrailer(" (Filename:  Line: 0)"), true);
assert.strictEqual(isUnityFilenameTrailer("[Chat] Bob: what Filename: is it?"), false);

// Stop signals: quit over RCON first, SIGTERM on timeout or without RCON, SIGKILL on a second signal.
{
	const events = [];
	const timers = [];
	let gameExited = false;
	const stop = createStopController({
		sendQuit: () => { events.push("quit"); return true; },
		kill: (sig) => events.push(sig),
		isExited: () => gameExited,
		timeoutMs: 1000,
		setTimer: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
		clearTimer: () => {}
	});
	assert.strictEqual(stop.isStopping(), false);
	stop.request("SIGTERM");
	assert.strictEqual(stop.isStopping(), true);
	assert.deepStrictEqual(events, ["quit"]);
	assert.strictEqual(timers[0].ms, 1000);
	timers[0].fn();
	assert.deepStrictEqual(events, ["quit", "SIGTERM"]);
	stop.request("SIGTERM");
	assert.deepStrictEqual(events, ["quit", "SIGTERM", "SIGKILL"]);
	gameExited = true;
	stop.request("SIGTERM");
	assert.strictEqual(events.length, 3);
}
{
	const events = [];
	const stop = createStopController({
		sendQuit: () => false,
		kill: (sig) => events.push(sig),
		setTimer: () => assert.fail("no timer without RCON")
	});
	stop.request("SIGINT");
	assert.deepStrictEqual(events, ["SIGTERM"]);
}

// Cursor moves, screen clears and other control codes never reach the panel
// terminal, where they make later lines overwrite older ones. Colours stay.
assert.strictEqual(stripTerminalControls("plain\tline"), "plain\tline");
assert.strictEqual(stripTerminalControls("\u001b[32mgreen\u001b[0m"), "\u001b[32mgreen\u001b[0m");
assert.strictEqual(stripTerminalControls("\u001b[10A\u001b[2KHost stopped"), "Host stopped");
assert.strictEqual(stripTerminalControls("\u001b[H\u001b[2J\u001b[?1049lcleared"), "cleared");
assert.strictEqual(stripTerminalControls("\u001b7saved\u001b8"), "saved");
assert.strictEqual(stripTerminalControls("\u001b]0;title\u0007after"), "after");
assert.strictEqual(stripTerminalControls("bell\u0007 nul\u0000 end\u001b"), "bell nul end");
assert.strictEqual(stripTerminalControls("Zoë 🐺 \u001b[1;31mred\u001b[m"), "Zoë 🐺 \u001b[1;31mred\u001b[m");

// Static integration guardrails for the wrapper's actual child, stdin, and RCON paths.
const wrapper = fs.readFileSync(require.resolve("./wrapper"), "utf8").replace(/\r\n/g, "\n");
assert.match(wrapper, /stdio:\s*\[['"]ignore['"],\s*['"]pipe['"],\s*['"]pipe['"]\]/);
assert.strictEqual((wrapper.match(/= createGameOutputHandler\(\(line\) => \{/g) || []).length, 2);
assert.match(wrapper, /child\.stdout\.on\("data", onGameStdout\)/);
assert.match(wrapper, /child\.stderr\.on\("data", onGameStderr\)/);
assert.match(wrapper, /child\.stdout\.on\("end", onGameStdout\.flush\)/);
assert.match(wrapper, /child\.stderr\.on\("end", onGameStderr\.flush\)/);
assert.match(wrapper, /child\.on\("close", end\)/);
assert.match(wrapper, /child\.on\("error",/);
assert.match(wrapper, /process\.on\("SIGTERM", \(\) => stopController\.request\("SIGTERM"\)\)/);
assert.match(wrapper, /!stopController\.isStopping\(\) && carbonRelaunchDecision\(/);
assert.match(wrapper, /: "127\.0\.0\.1"/);
assert.match(wrapper, /const str = stripTerminalControls\(String\(line\)\.replace\(\/\\r\/g, ""\)\);/);
assert.doesNotMatch(wrapper, /stdio:\s*["']inherit["']|\.pipe\(process\.(?:stdout|stderr)\)/);
assert.doesNotMatch(wrapper, /json\.Message|panel\.rcon|appendFile\(["']latest\.log|writeFile\(["']latest\.log/);
assert.match(wrapper, /createRconCommandTracker\(/);
assert.match(wrapper, /createConsoleInputHandler\(/);
assert.match(wrapper, /rl\.on\("line",\s*handleConsoleLine\)/);
assert.match(wrapper, /const writePanel = \(text\) => emitShared\("stdout", text\);/);
assert.match(wrapper, /const writeStderr = \(text\) => emitShared\("stderr", text\);/);
assert.match(wrapper, /const writeRcon = \(text\) => emitShared\("rcon", text\);/);
assert.match(wrapper, /write: writeRcon/);
assert.match(wrapper, /createGameOutputHandler\(\(line\) => \{\n\t\tobserveGameLine\(line\);\n\t\twriteStderr\(line\);/);
assert.match(wrapper, /console\.log\(block\);/);
assert.match(wrapper, /retargetUnityLogfile\(startupCmd\)/);
assert.match(wrapper, /followUnityLog\(unityLogPath\)/);
assert.match(wrapper, /function startGame\(\) \{\n\tensureDedicatedExecutables\(fs\);/);
assert.match(wrapper, /closeSocketQuietly\(socket\)/);
assert.match(wrapper, /createBootLineCondenser\(/);
assert.match(wrapper, /if \(!line \|\| hasLogTimestamp\(line\)\) return;/);

// Eggs: one per image, identical apart from name, image and update URL.
const eggFile = (name) => JSON.parse(fs.readFileSync("./eggs/" + name, "utf8"));
const egg = eggFile("evlaar-rust-2.5.json");
const stagingEgg = eggFile("evlaar-rust-2.5-staging.json");
assert.strictEqual(egg.name, "Evlaar Rust 2.5");
assert.strictEqual(stagingEgg.name, "Evlaar Rust 2.5 (Staging)");
assert.strictEqual(
	egg.meta.update_url,
	"https://raw.githubusercontent.com/evlaar-online/evlaar-rust/master/eggs/evlaar-rust-2.5.json"
);
assert.strictEqual(
	stagingEgg.meta.update_url,
	"https://raw.githubusercontent.com/evlaar-online/evlaar-rust-staging/main/eggs/evlaar-rust-2.5-staging.json"
);
assert.deepStrictEqual(Object.keys(egg.docker_images), ["ghcr.io/evlaar-online/evlaar-rust:production"]);
assert.deepStrictEqual(Object.keys(stagingEgg.docker_images), ["ghcr.io/evlaar-online/evlaar-rust-staging:staging"]);
{
	const strip = (e) => ({ ...e, name: "", meta: { ...e.meta, update_url: "" }, docker_images: {} });
	assert.deepStrictEqual(strip(stagingEgg), strip(egg));
}
assert.doesNotMatch(JSON.stringify(egg), /\bga\b/i);
assert.match(egg.startup, /tr '\[:upper:\]' '\[:lower:\]'/);
assert.match(egg.startup, /^\.\/RustDedicated /);
assert.doesNotMatch(egg.startup, /^\( chmod /);
assert.doesNotMatch(egg.startup, /MODDING_ROOT/);
assert.strictEqual(egg.variables.find((variable) => variable.env_variable === "MODDING_ROOT"), undefined);
assert.match(egg.startup, /-logfile - /);
// Startup conditions run before {{VAR}} is substituted, so they must test ${VAR}.
assert.doesNotMatch(egg.startup, /\[ -[nz] "\{\{/);
assert.match(egg.startup, /\+server\.level \\"\{\{LEVEL\}\}\\"/);
assert.match(egg.startup, /\+server\.levelurl \\"\{\{MAP_URL\}\}\\"/);
const hostname = egg.variables.find((variable) => variable.env_variable === "HOSTNAME");
assert.strictEqual(hostname.rules, "required|string|max:100");
const gameEngine = egg.variables.find((variable) => variable.env_variable === "ENGINE");
assert.strictEqual(gameEngine.default_value, "unity");
assert.match(gameEngine.rules, /^required\|in:unity,ferrite$/);
assert.doesNotMatch(gameEngine.rules, /regex:/);
assert.match(egg.scripts.installation.script, /new-engine/);
assert.match(egg.scripts.installation.script, /chmod 755 \/mnt\/server\/bin\/linux-x64\/ferrite-mapgen/);
assert.match(egg.scripts.installation.script, /chmod 755 \/mnt\/server\/bin\/linux-x64\/ferrite-cli/);
assert.doesNotMatch(egg.scripts.installation.script, /curl -sSL/);
assert.doesNotMatch(egg.startup, /LOG_FILE/);
assert.doesNotMatch(egg.startup, /-logfile \/dev\/null/);
const portDefault = (name) => egg.variables.find((variable) => variable.env_variable === name).default_value;
assert.strictEqual(portDefault("RCON_PORT"), "28016");
assert.strictEqual(portDefault("QUERY_PORT"), "28017");
assert.strictEqual(portDefault("APP_PORT"), "28082");
assert.strictEqual(portDefault("SERVER_URL"), "");
assert.doesNotMatch(JSON.stringify(egg), /"27017"/);
const logFile = egg.variables.find((variable) => variable.env_variable === "LOG_FILE");
assert.match(logFile.description, /panel console/);
assert.match(logFile.description, /log file/);

const workflow = fs.readFileSync("./.github/workflows/publish.yml", "utf8");
assert.match(workflow, /\/evlaar-rust"; channel="production"/);
assert.match(workflow, /\/evlaar-rust-staging"; channel="staging"/);
assert.match(workflow, /node wrapper-helpers\.test\.js/);
assert.match(workflow, /node entrypoint-lib\.test\.js/);
assert.match(workflow, /node engine\.test\.js/);

// RCON close/error only schedule reconnects; they never terminate the wrapper.
const rconLifecycle = wrapper.slice(
	wrapper.indexOf("function finish(wasConnected)"),
	wrapper.lastIndexOf("\npoll();")
);
assert.doesNotMatch(rconLifecycle, /process\.exit(?:Code)?\s*=|process\.exit\(/);
assert.match(rconLifecycle, /setTimeout\(function \(\) \{[\s\S]*poll\(\)/);

// Only the Rust child exit determines the wrapper's resulting exit code.
const childExit = wrapper.slice(
	wrapper.indexOf("function handleGameEnd("),
	wrapper.indexOf("\nstartGame();")
);
assert.ok(childExit.length > 0);
assert.match(childExit, /process\.exitCode = typeof code === "number" \? code : 1/);
assert.strictEqual((wrapper.match(/process\.exitCode\s*=/g) || []).length, 1);

console.log("wrapper helper tests passed");
