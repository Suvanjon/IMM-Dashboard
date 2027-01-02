// watchdog.mjs — keeps the whole dashboard stack alive.
// Supervises server.mjs (dashboard + OPC UA), auto-sync.mjs (GitHub push), sheet-sync.mjs (Google Sheets).
// If any process crashes or exits, it restarts it automatically.
// Usage: node watchdog.mjs  (run in the background, e.g. via Start-Process)

import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESTART_DELAY_MS = 3000;

const PROCESSES = [
  { name: "server", file: "server.mjs" },
  { name: "auto-sync", file: "auto-sync.mjs" },
  { name: "sheet-sync", file: "sheet-sync.mjs" },
];

function log(msg) {
  console.log(`[watchdog ${new Date().toISOString()}] ${msg}`);
}

const state = new Map(); // name -> { child, restarts: [timestamps] }

function canRestart(name) {
  const s = state.get(name);
  const now = Date.now();
  s.restarts = s.restarts.filter((t) => now - t < 60000);
  // If it crashed more than 10 times in the last minute, back off to once per 60s.
  if (s.restarts.length >= 10 && now - s.restarts[s.restarts.length - 1] < 60000) {
    return false;
  }
  s.restarts.push(now);
  return true;
}

function start(name, file) {
  log(`starting ${name} (${file})`);
  const child = spawn(process.execPath, [file], {
    cwd: __dirname,
    stdio: "inherit",
    windowsHide: true,
  });

  const s = state.get(name);
  s.child = child;

  child.on("exit", (code, signal) => {
    log(`${name} (${file}) exited (code=${code}, signal=${signal ?? "none"})`);
    if (canRestart(name)) {
      log(`restarting ${name} in ${RESTART_DELAY_MS / 1000}s...`);
      setTimeout(() => start(name, file), RESTART_DELAY_MS);
    } else {
      log(`${name} crashed too often — waiting 60s before retrying`);
      setTimeout(() => start(name, file), 60000);
    }
  });

  child.on("error", (err) => {
    log(`failed to launch ${name} (${file}): ${err.message}`);
    setTimeout(() => start(name, file), RESTART_DELAY_MS);
  });
}

log("watchdog started");
for (const p of PROCESSES) {
  state.set(p.name, { child: null, restarts: [] });
  start(p.name, p.file);
}
