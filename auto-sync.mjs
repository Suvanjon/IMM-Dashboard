import { execSync } from "child_process";

const DIR = "D:/IMM-Dashboard";
const INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes

function sync() {
  try {
    execSync("git add -A", { cwd: DIR, stdio: "ignore" });
    const status = execSync("git status --porcelain", { cwd: DIR }).toString().trim();
    if (status) {
      execSync(`git commit -m "Auto-save data ${new Date().toISOString()}"`, { cwd: DIR, stdio: "ignore" });
      execSync("git push", { cwd: DIR, stdio: "ignore" });
      console.log(`[auto-sync] committed + pushed at ${new Date().toLocaleString()}`);
    } else {
      console.log(`[auto-sync] no changes at ${new Date().toLocaleString()}`);
    }
  } catch (e) {
    console.error("[auto-sync] error:", e.message);
  }
}

console.log("[auto-sync] started — committing data every 5 minutes");
sync(); // initial run
setInterval(sync, INTERVAL_MS);
