"use strict";

const { StringDecoder } = require("string_decoder");

const DEFAULT_RCON_TTL_MS = 30000;
const DEFAULT_MAX_PENDING_COMMANDS = 256;
const MAX_RCON_IDENTIFIER = 0x7fffffff;
const DEFAULT_QUIT_TIMEOUT_MS = 120000;

// Splits a byte stream into lines; a carriage return also ends a line. A UTF-8
// character split across two chunks is held back by the decoder instead of
// turning into U+FFFD.
function createByteLineSplitter(onLine) {
	const decoder = new StringDecoder("utf8");
	let pending = "";

	function drain() {
		let newline = pending.indexOf("\n");
		while (newline !== -1) {
			const line = pending.slice(0, newline);
			pending = pending.slice(newline + 1);
			onLine(line);
			newline = pending.indexOf("\n");
		}
	}

	function append(text) {
		// A trailing \r may be the first half of \r\n; wait for the next chunk.
		pending += text;
		const holdCr = pending.endsWith("\r");
		let body = holdCr ? pending.slice(0, -1) : pending;
		body = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
		pending = holdCr ? body + "\r" : body;
		drain();
	}

	return {
		push(data) {
			append(Buffer.isBuffer(data) ? decoder.write(data) : String(data));
		},
		// Emits a final line that has no trailing newline.
		flush() {
			append(decoder.end());
			if (pending.endsWith("\r")) pending = pending.slice(0, -1) + "\n";
			drain();
			if (pending) {
				const line = pending;
				pending = "";
				onLine(line);
			}
		}
	};
}

function createGameOutputHandler(write, filterLine, getLogStream) {
	const splitter = createByteLineSplitter((line) => {
		const filtered = filterLine(line);
		if (filtered != null) write(filtered);
	});

	function onGameOutput(data) {
		const logStream = getLogStream && getLogStream();
		if (logStream) logStream.write(data);
		splitter.push(data);
	}
	onGameOutput.flush = splitter.flush;
	return onGameOutput;
}

// Unity prints "(Filename: ./Runtime/... Line: 39)" after every Debug.Log call.
const UNITY_FILENAME_TRAILER = /^\(Filename: .*Line: -?\d+\)$/;

function isUnityFilenameTrailer(line) {
	return UNITY_FILENAME_TRAILER.test(String(line == null ? "" : line).trim());
}

// The panel console is a terminal, so a cursor move or screen clear in game
// output makes later lines (and the daemon's own messages) overwrite older
// ones. Colours (SGR, ESC[...m) are kept; every other escape sequence and
// control character except tab is dropped.
// One pass: SGR colour | other CSI | OSC | DCS/PM/APC/SOS | other ESC | control char.
const TERMINAL_CONTROL = /(\u001b\[[0-?]*[ -\/]*m)|\u001b\[[0-?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[PX^_][^\u001b]*(?:\u001b\\)?|\u001b[ -\/]*[0-~]?|[\u0000-\u0008\u000b-\u001f\u007f\u009b]/g;
function stripTerminalControls(text) {
	return String(text == null ? "" : text).replace(TERMINAL_CONTROL, (match, colour) => colour || "");
}

// Turns a container stop signal into a saved shutdown. The first signal sends
// "quit" over RCON so Rust saves; without RCON, or if Rust has not exited by
// the timeout, the game gets SIGTERM. A second signal escalates to SIGKILL.
function createStopController(options) {
	const sendQuit = options.sendQuit;
	const kill = options.kill;
	const write = typeof options.write === "function" ? options.write : () => {};
	const isExited = typeof options.isExited === "function" ? options.isExited : () => false;
	const setTimer = options.setTimer || setTimeout;
	const clearTimer = options.clearTimer || clearTimeout;
	const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
		? options.timeoutMs
		: DEFAULT_QUIT_TIMEOUT_MS;

	let stage = 0;
	let timer = null;

	function cancel() {
		if (timer) {
			clearTimer(timer);
			timer = null;
		}
	}

	function request(reason) {
		if (isExited()) return;
		stage++;
		if (stage === 1) {
			let sent = false;
			try { sent = Boolean(sendQuit()); } catch (e) { sent = false; }
			if (sent) {
				write(`Received ${reason}; saving and stopping Rust...`);
				timer = setTimer(() => {
					timer = null;
					if (isExited()) return;
					write("Rust did not stop after quit; sending SIGTERM.");
					kill("SIGTERM");
				}, timeoutMs);
				if (timer && timer.unref) timer.unref();
			} else {
				write(`Received ${reason}; RCON is not connected, sending SIGTERM to Rust.`);
				kill("SIGTERM");
			}
			return;
		}
		cancel();
		write(`Received ${reason} again; killing Rust.`);
		kill("SIGKILL");
	}

	return { request, cancel, isStopping: () => stage > 0 };
}

function createRconCommandTracker(options = {}) {
	const ttlMs = typeof options.ttlMs === "number" && options.ttlMs > 0
		? options.ttlMs
		: DEFAULT_RCON_TTL_MS;
	const maxPending = typeof options.maxPending === "number" && options.maxPending > 0
		? Math.floor(options.maxPending)
		: DEFAULT_MAX_PENDING_COMMANDS;
	const maxIdentifier = typeof options.maxIdentifier === "number" && options.maxIdentifier >= 1
		? Math.floor(options.maxIdentifier)
		: MAX_RCON_IDENTIFIER;
	const now = typeof options.now === "function" ? options.now : Date.now;

	let nextIdentifier = 1;
	const pending = new Map();

	function prune(timestamp) {
		for (const [id, expiresAt] of pending) {
			if (expiresAt <= timestamp) {
				pending.delete(id);
			}
		}
	}

	function allocate() {
		const timestamp = now();
		prune(timestamp);

		while (pending.size >= maxPending) {
			const oldestId = pending.keys().next().value;
			if (oldestId === undefined) break;
			pending.delete(oldestId);
		}

		let id = nextIdentifier;
		let attempts = 0;
		while (pending.has(id) && attempts < maxPending) {
			id = id >= maxIdentifier ? 1 : id + 1;
			attempts++;
		}

		nextIdentifier = id >= maxIdentifier ? 1 : id + 1;
		pending.set(id, timestamp + ttlMs);
		return id;
	}

	function has(rawId) {
		if (typeof rawId !== "number" && (typeof rawId !== "string" || rawId.trim() === "")) {
			return false;
		}
		const id = Number(rawId);
		if (!Number.isInteger(id) || id <= 0) return false;
		prune(now());
		return pending.has(id);
	}

	function remove(id) {
		return pending.delete(id);
	}

	function size() {
		prune(now());
		return pending.size;
	}

	return {
		allocate,
		has,
		remove,
		size
	};
}

function isUnsolicitedRconBroadcast(rawId) {
	if (typeof rawId !== "number" && (typeof rawId !== "string" || rawId.trim() === "")) {
		return true;
	}
	const id = Number(rawId);
	return !Number.isInteger(id) || id <= 0;
}

function createRconMessageHandler(parseFrame, options = {}) {
	const tracker = options.tracker || null;
	const write = typeof options.write === "function" ? options.write : () => {};
	const markReady = typeof options.markReady === "function" ? options.markReady : null;
	let readyMarked = false;

	return function onRconMessage(data) {
		const payloads = parseFrame(data);
		if (!Array.isArray(payloads)) return [];

		for (let i = 0; i < payloads.length; i++) {
			const json = payloads[i];
			if (!json || typeof json !== "object") continue;

			if (markReady && !readyMarked) {
				readyMarked = true;
				markReady();
			}

			// Server console broadcasts use Identifier <= 0 and are already on stdout.
			if (isUnsolicitedRconBroadcast(json.Identifier)) continue;
			if (!tracker || !tracker.has(json.Identifier)) continue;

			if (typeof json.Message === "string" && json.Message.length > 0) {
				const message = json.Message.replace(/\r/g, "");
				if (message.length > 0) write(message);
			}
			if (typeof json.Stacktrace === "string" && json.Stacktrace.trim().length > 0) {
				write(json.Stacktrace.replace(/\r/g, ""));
			}
		}

		return payloads;
	};
}

function createConsoleInputHandler(options) {
	const getSocket = options.getSocket;
	const isSocketOpen = typeof options.isSocketOpen === "function"
		? options.isSocketOpen
		: (ws) => Boolean(ws && ws.readyState === (ws.OPEN || 1));
	const tracker = options.tracker;
	const write = typeof options.write === "function" ? options.write : () => {};
	const echoCommand = options.echoCommand !== undefined ? Boolean(options.echoCommand) : true;
	const onQuit = typeof options.onQuit === "function" ? options.onQuit : null;

	return function onConsoleLine(rawLine) {
		const line = String(rawLine == null ? "" : rawLine).trim();
		if (!line) return false;

		if (echoCommand) {
			write(`> ${line}`);
		}

		const ws = getSocket ? getSocket() : null;
		if (isSocketOpen(ws)) {
			const id = tracker.allocate();
			const packet = JSON.stringify({
				Identifier: id,
				Message: line,
				Name: "WebRcon"
			});
			try {
				ws.send(packet);
				return true;
			} catch (err) {
				tracker.remove(id);
				write("Failed to send RCON command: " + (err && err.message ? err.message : err));
				return false;
			}
		}

		if (line === "quit" && onQuit) {
			onQuit();
			return false;
		}

		write("RCON not connected; command not sent.");
		return false;
	};
}

function formatPosixDate(format, date) {
	const pad = (n) => String(n).padStart(2, "0");
	const tokens = {
		"%": "%",
		Y: String(date.getFullYear()),
		y: String(date.getFullYear()).slice(-2),
		m: pad(date.getMonth() + 1),
		d: pad(date.getDate()),
		H: pad(date.getHours()),
		M: pad(date.getMinutes()),
		S: pad(date.getSeconds()),
		s: String(Math.floor(date.getTime() / 1000))
	};
	return String(format).replace(/%(.)/g, (all, code) => (Object.prototype.hasOwnProperty.call(tokens, code) ? tokens[code] : all));
}

function formatLogTimestamp(date) {
	return formatPosixDate("%d-%m-%Y %H:%M:%S", date);
}

// Current d-m-Y stamps, plus the previous Y-m-d stamps so a followed log is not stamped twice.
const LOG_TIMESTAMP_PREFIX = /^(?:(\d{2}-\d{2}-\d{4})|(\d{4}-\d{2}-\d{2})) \d{2}:\d{2}:\d{2} /;

function hasLogTimestamp(line) {
	return LOG_TIMESTAMP_PREFIX.test(String(line));
}

function unstampedLogLine(line) {
	return String(line).replace(LOG_TIMESTAMP_PREFIX, "");
}

function stampLogLines(text, date) {
	const stamp = formatLogTimestamp(date);
	const parts = String(text == null ? "" : text).replace(/\r/g, "").split("\n");
	const lines = [];
	for (let i = 0; i < parts.length; i++) {
		if (!parts[i]) continue;
		lines.push(hasLogTimestamp(parts[i]) ? parts[i] : stamp + " " + parts[i]);
	}
	return lines;
}

function readShellArg(text, start) {
	const quote = text[start];
	if (quote === "\"" || quote === "'") {
		let end = start + 1;
		while (end < text.length && text[end] !== quote) end++;
		return { value: text.slice(start + 1, end), end: Math.min(end + 1, text.length) };
	}
	let end = start;
	while (end < text.length) {
		if (text[end] === "$" && text[end + 1] === "(") {
			end += 2;
			let depth = 1;
			while (end < text.length && depth > 0) {
				if (text[end] === "(") depth++;
				else if (text[end] === ")") depth--;
				end++;
			}
			continue;
		}
		if (/\s/.test(text[end])) break;
		end++;
	}
	return { value: text.slice(start, end), end };
}

// Unity -logfile <file> keeps the player log off stdout. Point that argument at
// stdout and remember the file so it can be followed if Unity still writes it.
function retargetUnityLogfile(startup) {
	const source = String(startup);
	const marker = /(^|\s)-logfile(?:\s+|=)/g;
	let unityLogPath = "";
	let out = "";
	let last = 0;
	let match;
	while ((match = marker.exec(source)) !== null) {
		const lead = match[1];
		const argPos = marker.lastIndex;
		const arg = readShellArg(source, argPos);
		if (arg.end <= argPos) {
			marker.lastIndex = match.index + match[0].length;
			out += source.slice(last, marker.lastIndex);
			last = marker.lastIndex;
			continue;
		}
		out += source.slice(last, match.index) + lead;
		if (!arg.value || arg.value === "-") {
			out += source.slice(match.index + lead.length, arg.end);
		} else {
			unityLogPath = arg.value;
			out += "-logfile -";
		}
		last = arg.end;
		marker.lastIndex = arg.end;
	}
	out += source.slice(last);
	return { startup: out, unityLogPath };
}

// One player-log occurrence may arrive on stdout, stderr, the Unity log file,
// and again inside a tracked RCON command reply. The first source is kept.
// A later source of that same occurrence is dropped. A repeated line on the
// same source is a new occurrence and is kept.
function createLogLineDeduper(limit) {
	const max = typeof limit === "number" && limit > 0 ? Math.floor(limit) : 500;
	const slots = [];

	return function accept(source, rawLine) {
		const key = unstampedLogLine(rawLine);
		if (!key) return false;
		const existing = slots.find((slot) => slot.key === key && !slot.seen[source]);
		if (existing) {
			existing.seen[source] = true;
			return false;
		}
		slots.push({ key, seen: { [source]: true } });
		if (slots.length > max) slots.shift();
		return true;
	};
}

// Expands the egg's $(date +FORMAT) path token once. Other text is kept as a literal path.
function expandLogFilePath(raw, formatDate) {
	const value = String(raw == null ? "" : raw).trim();
	if (!value) return "";
	return value.replace(/\$\(date \+([^)\r\n]+)\)/g, (_, format) => formatDate(format));
}

// Prefixes each log line once with DD-MM-YYYY HH:MM:SS. Lines that already carry a stamp are unchanged.
function createTimestampedLogWriter(options) {
	const now = typeof options.now === "function" ? options.now : () => new Date();
	const writeLine = options.writeLine;

	return function writeTimestamped(text) {
		const lines = stampLogLines(text, now());
		if (lines.length) writeLine(lines.join("\n") + "\n");
	};
}

const DEDICATED_EXECUTABLES = [
	"RustDedicated",
	"RustCarbonDedicated",
	"runds.sh",
	"bin/linux-x64/RustDedicated",
	"bin/linux-x64/ferrite-mapgen",
	"bin/linux-x64/ferrite-cli"
];

// Steam updates, especially DepotDownloader, save these without the execute bit.
// RustDedicated then exits 126. Ferrite exits when it cannot start ferrite-mapgen.
// Call this after the Steam download returns, and again immediately before launch.
function ensureDedicatedExecutables(fsImpl, names) {
	const files = names || DEDICATED_EXECUTABLES;
	const changed = [];
	for (let i = 0; i < files.length; i++) {
		const file = files[i];
		try {
			fsImpl.accessSync(file);
		} catch (e) {
			continue;
		}
		try {
			fsImpl.chmodSync(file, 0o755);
			changed.push(file);
		} catch (e) {}
	}
	return changed;
}

const CARBON_RESTART_MARK = "Quitting so the server starts again with Carbon";

// Ferrite Carbon writes patched assemblies, then exits so the next process
// loads them. A clean exit after that line is the restart it asked for.
function carbonRestartRequested(line) {
	return String(line == null ? "" : line).includes(CARBON_RESTART_MARK);
}

function carbonRelaunchDecision(state) {
	const source = state || {};
	if (source.signal) return false;
	if (source.code !== 0) return false;
	if (!source.requested) return false;
	return (source.relaunches || 0) < 1;
}

const BOOT_HOST_HEADERS = { System: 1, CPU: 1, GPU: 1, Process: 1, Mono: 1 };

function shortenHostOs(os) {
	const debian = String(os).match(/Debian GNU\/Linux \d+/);
	if (debian) return debian[0];
	return String(os).replace(/\s+/g, " ").trim();
}

function hostSummary(hw) {
	const parts = [];
	if (hw.cpu && hw.cores) {
		parts.push(hw.cpu + ", " + hw.cores + (hw.cores === "1" ? " core" : " cores"));
	} else if (hw.cpu) {
		parts.push(hw.cpu);
	} else if (hw.cores) {
		parts.push(hw.cores + (hw.cores === "1" ? " core" : " cores"));
	}
	if (hw.ram) parts.push(hw.ram);
	if (hw.os) parts.push(shortenHostOs(hw.os));
	if (hw.gpu) parts.push("GPU " + hw.gpu);
	return parts.length ? "Host: " + parts.join(", ") : "";
}

// Ferrite prints the same machine details twice: a long session record that
// wraps in the panel, then System/CPU/GPU/Mono on their own lines. Keep one
// host line and one manifest line.
function createBootLineCondenser() {
	let mode = "";
	let header = "";
	let buffered = [];
	const hw = { cpu: "", cores: "", ram: "", os: "", gpu: "" };
	let manifest = [];
	let manifestBuffered = [];
	let manifestOpen = false;

	function clearHost() {
		mode = "";
		header = "";
		buffered = [];
		hw.cpu = "";
		hw.cores = "";
		hw.ram = "";
		hw.os = "";
		hw.gpu = "";
	}

	function clearManifest() {
		manifest = [];
		manifestBuffered = [];
		manifestOpen = false;
	}

	return function condenseBootLines(line) {
		const raw = String(line == null ? "" : line).replace(/\r/g, "");
		const body = unstampedLogLine(raw).trim();
		const out = [];

		function finishHost() {
			if (mode !== "hw") return;
			const summary = hostSummary(hw);
			if (summary) out.push(summary);
			else {
				for (let i = 0; i < buffered.length; i++) out.push(buffered[i]);
			}
			clearHost();
		}

		function finishManifest() {
			if (!manifestOpen) return;
			if (manifest.length) out.push("Manifest: " + manifest.join(", "));
			else {
				for (let i = 0; i < manifestBuffered.length; i++) out.push(manifestBuffered[i]);
			}
			clearManifest();
		}

		if (!body) return out;
		if (body.indexOf("[CrashSessionMarker]") !== -1) return out;

		if (BOOT_HOST_HEADERS[body]) {
			finishManifest();
			if (mode === "hw") buffered.push(raw);
			else {
				mode = "hw";
				header = body;
				buffered = [raw];
			}
			header = body;
			return out;
		}

		const field = body.match(/^(Name|OS|Model|Cores|Memory|API|SM|Collects):\s*(.*)$/);
		if (mode === "hw" && field) {
			buffered.push(raw);
			const value = field[2].replace(/\s+/g, " ").trim();
			if (header === "System" && field[1] === "OS") hw.os = value;
			if (header === "CPU" && field[1] === "Model") hw.cpu = value;
			if (header === "CPU" && field[1] === "Cores") hw.cores = value;
			if (header === "CPU" && field[1] === "Memory") hw.ram = value;
			if (header === "GPU" && field[1] === "Model") hw.gpu = value;
			return out;
		}

		if (mode === "hw") finishHost();

		if (body === "[Bootstrap] Loading Game Manifest" || body === "Manifest Metadata Loaded") {
			manifestOpen = true;
			manifestBuffered.push(raw);
			return out;
		}

		const count = body.match(/^(\d+)\s+(pooled strings|prefab properties|effect categories|entity names)$/);
		if (manifestOpen && count) {
			manifest.push(count[1] + " " + count[2]);
			manifestBuffered.push(raw);
			return out;
		}

		const done = body.match(/^\[Bootstrap\] Loading Game Manifest done in (.+)$/);
		if (done) {
			const counts = manifest.join(", ");
			clearManifest();
			out.push("Manifest: " + (counts ? counts + " in " : "") + done[1]);
			return out;
		}

		if (manifestOpen) finishManifest();
		out.push(raw);
		return out;
	};
}

// terminate() on a socket that is still connecting emits "error". With no
// listener, Node treats that as an unhandled error and exits 1.
function closeSocketQuietly(socket) {
	if (!socket) return;
	if (typeof socket.on === "function") socket.on("error", function () {});
	try {
		if (typeof socket.terminate === "function") socket.terminate();
		else if (typeof socket.close === "function") socket.close();
	} catch (e) {}
}

module.exports = {
	DEDICATED_EXECUTABLES,
	ensureDedicatedExecutables,
	carbonRestartRequested,
	carbonRelaunchDecision,
	closeSocketQuietly,
	createBootLineCondenser,
	createByteLineSplitter,
	createGameOutputHandler,
	createStopController,
	isUnityFilenameTrailer,
	stripTerminalControls,
	createRconCommandTracker,
	isUnsolicitedRconBroadcast,
	createRconMessageHandler,
	createConsoleInputHandler,
	formatPosixDate,
	formatLogTimestamp,
	hasLogTimestamp,
	unstampedLogLine,
	stampLogLines,
	expandLogFilePath,
	retargetUnityLogfile,
	createLogLineDeduper,
	createTimestampedLogWriter
};
