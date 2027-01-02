// sheet-sync.mjs — pushes live machine data + config to Google Sheets automatically.
// Uses an OAuth refresh token (google-token.json) created by oauth-auth.mjs.
// Only appends "Live Log" rows while the machine is LIVE (ok === true).

import fs from "fs";
import path from "path";

const DIR = import.meta.dirname || process.cwd();
const SHEET_ID = "1dKiGDeXHWayealgvjLAY9alvsD7LPDX3CYltx7WiIzA";
const TOKEN_FILE = path.join(DIR, "google-token.json");
const API = "http://127.0.0.1:8788/api/data";
const INTERVAL_MS = Number(process.env.SHEET_SYNC_INTERVAL_MS || 30000); // 30s

const MACHINES = [
  "IMM-358T-PC-A1","IMM-358T-PC-A2","IMM-360T-PP-A3","IMM-300T-PP-A4","IMM-258T-PP-A5",
  "IMM-128T-PC-B1","IMM-120T-PP-B2","IMM-208T-PP-B3","IMM-200T-PP-B4","IMM-168T-PP-B5",
  "IMM-128T-PP-B6","IMM-160T-PP-B7","IMM-160T-PP-B8",
  "IMM-208T-PC-C1","IMM-208T-PC-C2","IMM-208T-PC-C3","IMM-208T-PC-C4","IMM-208T-PC-C5",
  "IMM-258T-PC-C6","IMM-258T-PC-C7","IMM-258T-PC-C8","IMM-258T-PC-C9","IMM-250T-PP-C10","IMM-250T-PP-C11",
];

const LOG_HEADER = [
  "Machine","Timestamp","Cycle Time (s)","Total Shot","Total Pieces","Cavity","Running",
  "Run Time (s)","Stop Time (s)","Rejection","OEE (%)","Availability (%)",
  "Performance (%)","Quality (%)","T1","T2","T3","T4","T5","T6","T7","Mold State",
];

// Row in each machine's tab where the live-log header + rows live (below the snapshot).
const LOG_HEADER_ROW = 26;
const LOG_HEADER_RANGE = `A${LOG_HEADER_ROW}:V${LOG_HEADER_ROW}`;

let accessToken = null;
let accessExpiry = 0;

function log(msg) {
  console.log(`[sheet-sync ${new Date().toLocaleTimeString()}] ${msg}`);
}

async function getAccessToken() {
  if (accessToken && Date.now() < accessExpiry - 60000) return accessToken;
  if (!fs.existsSync(TOKEN_FILE)) throw new Error("google-token.json not found — run oauth-auth.mjs and authorize first.");
  const t = JSON.parse(fs.readFileSync(TOKEN_FILE, "utf8"));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: t.client_id,
      client_secret: t.client_secret,
      refresh_token: t.refresh_token,
      grant_type: "refresh_token",
    }),
  });
  const j = await res.json();
  if (!j.access_token) throw new Error("Token refresh failed: " + JSON.stringify(j));
  accessToken = j.access_token;
  accessExpiry = Date.now() + (j.expires_in || 3600) * 1000;
  return accessToken;
}

async function sheetsReq(method, urlPath, body) {
  const token = await getAccessToken();
  const res = await fetch(`https://sheets.googleapis.com/v4/${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Sheets API ${method} ${urlPath} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

function updateValues(range, values) {
  return sheetsReq("PUT", `spreadsheets/${SHEET_ID}/values/${encRange(range)}?valueInputOption=USER_ENTERED`, { values });
}

function appendValues(range, values) {
  return sheetsReq("POST", `spreadsheets/${SHEET_ID}/values/${encRange(range)}:append?valueInputOption=USER_ENTERED&insertDataOption=OVERWRITE`, { values });
}

// Encode a range for the URL path but keep '!' (sheet separator) and ':' (range separator) literal.
function encRange(r) {
  return encodeURIComponent(r).replace(/%3A/g, ":");
}

async function ensureLiveLogSheet() {
  const data = await sheetsReq("GET", `spreadsheets/${SHEET_ID}`);
  const sheets = data.sheets || [];
  const hasLog = sheets.some((s) => s.properties && s.properties.title === "Live Log");
  if (!hasLog) {
    await sheetsReq("POST", `spreadsheets/${SHEET_ID}:batchUpdate`, {
      requests: [{ addSheet: { properties: { title: "Live Log" } } }],
    });
  }
  // Write header if A1 is empty
  try {
    const r = await sheetsReq("GET", `spreadsheets/${SHEET_ID}/values/${encRange("Live Log!A1:A1")}`);
    const rows = r.values || [];
    if (rows.length === 0) {
      await updateValues("Live Log!A1", [LOG_HEADER]);
    }
  } catch {
    await updateValues("Live Log!A1", [LOG_HEADER]);
  }
}

let knownSheets = null;   // cached set of sheet titles (avoid re-GET every call)
const headerWritten = new Set();

async function getSheetTitles() {
  const data = await sheetsReq("GET", `spreadsheets/${SHEET_ID}`);
  return new Set((data.sheets || []).map(s => s.properties.title));
}

async function ensureMachineSheet(name) {
  if (!knownSheets) knownSheets = await getSheetTitles();
  if (!knownSheets.has(name)) {
    await sheetsReq("POST", `spreadsheets/${SHEET_ID}:batchUpdate`, {
      requests: [{ addSheet: { properties: { title: name } } }],
    });
    knownSheets.add(name);
  }
}

async function ensureLogHeader(name) {
  if (headerWritten.has(name)) return;
  await updateValues(`${name}!${LOG_HEADER_RANGE}`, [LOG_HEADER]);
  headerWritten.add(name);
}

async function ensureStateSheet() {
  if (!knownSheets) knownSheets = await getSheetTitles();
  if (!knownSheets.has("State")) {
    await sheetsReq("POST", `spreadsheets/${SHEET_ID}:batchUpdate`, {
      requests: [{ addSheet: { properties: { title: "State" } } }],
    });
    knownSheets.add("State");
  }
}

function buildSnapshot(d) {
  const c = d.computed || {};
  const pct = (x) => (x == null ? "" : (x * 100).toFixed(2));
  const temps = c.temps || [];
  return [
    ["IMM DASHBOARD — " + (d.id || "MACHINE"), ""],
    ["Last Updated", new Date().toISOString()],
    ["Connection", d.ok ? "LIVE" : "OFFLINE (showing last-known)"],
    ["", ""],
    ["MACHINE STATUS", ""],
    ["Cycle Time (s)", c.ctSec ?? ""],
    ["Total Shot", c.shots ?? ""],
    ["Total Pieces", c.pieces ?? ""],
    ["Mold Cavity", c.cavity ?? ""],
    ["Running", c.running ? "YES" : "NO"],
    ["", ""],
    ["PRODUCTION / OEE", ""],
    ["Rejection Qty", c.rejectionQty ?? ""],
    ["OEE (%)", pct(c.oee)],
    ["Availability (%)", pct(c.availability)],
    ["Performance (%)", pct(c.performance)],
    ["Quality (%)", pct(c.quality)],
    ["", ""],
    ["TIME", ""],
    ["Run Time (s)", c.runMs != null ? (c.runMs / 1000).toFixed(1) : ""],
    ["Stop Time (s)", c.stopMs != null ? (c.stopMs / 1000).toFixed(1) : ""],
    ["Mold State", c.moldState ?? ""],
    ["", ""],
    ["TEMPERATURES (°C)", temps.join(", ")],
  ];
}

function buildMachines(d) {
  const bd = d.breakdownRecords || {};
  const mold = d.moldNames || {};
  const actC = d.actualCt || {};
  const runC = d.runningCt || {};
  const rej = d.rejectionByMachine || {};
  return [
    ["MACHINE NAME", "MOLD NAME", "ACTUAL CAVITY", "RUNNING CAVITY", "REJECTION", "LOAD/UNLOAD (MIN)", "MAINTENANCE (MIN)", "TOTAL BREAKDOWN (MIN)"],
    ...MACHINES.map((m) => {
      const rec = bd[m] || {};
      const lu = rec["Load/Unload"] || 0;
      const mt = rec["Maintenance"] || 0;
      return [m, mold[m] || "", actC[m] != null ? actC[m] : "", runC[m] != null ? runC[m] : "", rej[m] != null ? rej[m] : "", lu, mt, lu + mt];
    }),
  ];
}

function buildLogRow(d) {
  const c = d.computed || {};
  const pct = (x) => (x == null ? "" : (x * 100).toFixed(2));
  const temps = c.temps || [];
  return [
    d.id ?? "",
    new Date().toISOString(),
    c.ctSec ?? "",
    c.shots ?? "",
    c.pieces ?? "",
    c.cavity ?? "",
    c.running ? 1 : 0,
    c.runMs != null ? (c.runMs / 1000).toFixed(1) : "",
    c.stopMs != null ? (c.stopMs / 1000).toFixed(1) : "",
    c.rejectionQty ?? "",
    pct(c.oee),
    pct(c.availability),
    pct(c.performance),
    pct(c.quality),
    temps[0] ?? "", temps[1] ?? "", temps[2] ?? "", temps[3] ?? "",
    temps[4] ?? "", temps[5] ?? "", temps[6] ?? "",
    c.moldState ?? "",
  ];
}

let lastShots = {};

async function sync() {
  try {
    const d = await (await fetch(API)).json();
    const list = d.machines || [];

    // 1) Write each CONNECTED machine's snapshot to its own tab.
    for (const m of list) {
      if (!m.ok) continue;
      await ensureMachineSheet(m.id);
      await ensureLogHeader(m.id);
      await updateValues(`${m.id}!A1`, buildSnapshot(m));
    }

    // 2) Update the machines overview table (mold names + breakdown).
    await updateValues("Machines!A1", buildMachines(d));

    // 3) Write a compact live-state snapshot for the public link (near-instant).
    await ensureStateSheet();
    await updateValues("State!A1", [[JSON.stringify(d)]]);

    // 4) Append each live machine's log row to its OWN tab (below the snapshot).
    for (const m of list) {
      if (m.ok && m.computed && m.computed.shots != null) {
        if (lastShots[m.id] !== m.computed.shots) {
          lastShots[m.id] = m.computed.shots;
          await appendValues(`${m.id}!${LOG_HEADER_RANGE}`, [buildLogRow(m)]);
          log(`LIVE ${m.id} — appended log row (shots=${m.computed.shots})`);
        }
      }
    }
  } catch (e) {
    log("ERROR: " + (e.message || String(e)));
  }
}

async function main() {
  if (!fs.existsSync(TOKEN_FILE)) {
    log("google-token.json not found. Waiting for authorization…");
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (fs.existsSync(TOKEN_FILE)) break;
    }
    if (!fs.existsSync(TOKEN_FILE)) {
      log("Still no token after 2 min — exiting. Run oauth-auth.mjs, authorize, then restart sheet-sync.");
      process.exit(1);
    }
  }
  log("started. Syncing every " + INTERVAL_MS / 1000 + "s");
  await sync();
  setInterval(sync, INTERVAL_MS);
}

main();
