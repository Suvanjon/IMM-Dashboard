// watchdog.mjs — keeps server.mjs alive. If the server crashes or exits, it restarts it automatically.
// Usage: node watchdog.mjs  (run it in the background, e.g. via Start-Process)

import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESTART_DELAY_MS = 3000;
const MAX_RESTARTS_PER_MIN = 10; // avoid a tight crash loop

let restarts = [];
function log(msg) {
  console.log(`[watchdog ${new Date().toISOString()}] ${msg}`);
}

function canRestart() {
  const now = Date.now();
  restarts = restarts.filter((t) => now - t < 60000);
  if (restarts.length >= MAX_RESTARTS_PER_MIN) {
    // Too many crashes — back off to once per 60s to avoid a hot loop.
    if (now - restarts[restarts.length - 1] < 60000) {
      return false;
    }
  }
  restarts.push(now);
  return true;
}

function start() {
  log(`starting server.mjs (pid parent ${process.pid})`);
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: __dirname,
    stdio: "inherit",
    windowsHide: true,
  });

  child.on("exit", (code, signal) => {
    log(`server.mjs exited (code=${code}, signal=${signal ?? "none"})`);
    if (canRestart()) {
      log(`restarting in ${RESTART_DELAY_MS / 1000}s...`);
      setTimeout(start, RESTART_DELAY_MS);
    } else {
      log("too many restarts in the last minute — waiting 60s before retrying");
      setTimeout(start, 60000);
    }
  });

  child.on("error", (err) => {
    log(`failed to launch server.mjs: ${err.message}`);
    setTimeout(start, RESTART_DELAY_MS);
  });
}

log("watchdog started");
start();
