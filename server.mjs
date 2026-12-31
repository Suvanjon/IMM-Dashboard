import http from "http";
import fs from "fs";
import path from "path";
import net from "net";
import os from "os";
import { fileURLToPath } from "url";
import { OPCUAClient, AttributeIds } from "node-opcua";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- Config (per-machine data + global settings) ---
let cavitySetting = Number(process.env.CAVITY || 2);
let rejectionQty = Number(process.env.REJECTION_QTY || 0);
let idealCycleSec = Number(process.env.IDEAL_CYCLE_SEC || 25);
let breakdownTime = Number(process.env.BREAKDOWN_TIME || 0);
let moldState = process.env.MOLD_STATE || "LOADED";
let moldNames = {};           // machineId -> mold name
let breakdownRecords = {};    // machineId -> { "Load/Unload": minutes, "Maintenance": minutes }
let actualCt = {};            // machineId -> actual cavity
let runningCt = {};           // machineId -> running cavity
let rejectionByMachine = {};  // machineId -> rejection qty
let machineList = [];         // [{ id, ip }]

const DEFAULT_MACHINES = [
  { id: "IMM-208T-PC-C2", ip: "192.168.0.152" },
  { id: "IMM-208T-PC-C3", ip: "192.168.0.153" },
];

try {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "cfg.json"), "utf8"));
  if (Number.isFinite(Number(cfg.cavity)) && Number(cfg.cavity) > 0) cavitySetting = Math.round(Number(cfg.cavity));
  if (Number.isFinite(Number(cfg.rejectionQty)) && Number(cfg.rejectionQty) >= 0) rejectionQty = Number(cfg.rejectionQty);
  if (Number.isFinite(Number(cfg.idealCycleSec)) && Number(cfg.idealCycleSec) > 0) idealCycleSec = Number(cfg.idealCycleSec);
  if (Number.isFinite(Number(cfg.breakdownTime)) && Number(cfg.breakdownTime) >= 0) breakdownTime = Number(cfg.breakdownTime);
  if (cfg.moldState === "LOADED" || cfg.moldState === "UNLOADED") moldState = cfg.moldState;
  if (cfg.moldNames && typeof cfg.moldNames === "object") moldNames = cfg.moldNames;
  if (cfg.breakdownRecords && typeof cfg.breakdownRecords === "object") breakdownRecords = cfg.breakdownRecords;
  if (cfg.actualCt && typeof cfg.actualCt === "object") actualCt = cfg.actualCt;
  if (cfg.runningCt && typeof cfg.runningCt === "object") runningCt = cfg.runningCt;
  if (cfg.rejectionByMachine && typeof cfg.rejectionByMachine === "object") rejectionByMachine = cfg.rejectionByMachine;
  if (Array.isArray(cfg.machines) && cfg.machines.length) machineList = cfg.machines;
} catch {}

if (!machineList.length) machineList = DEFAULT_MACHINES;

// --- Settings ---
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 100);
const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS || 30000);
const OFFLINE_AFTER_MS = Number(process.env.OFFLINE_AFTER_MS || 180000);
const READ_INTERVAL_MS = Number(process.env.READ_INTERVAL_MS || 100);
const RECONNECT_INTERVAL_MS = Number(process.env.RECONNECT_INTERVAL_MS || 3000);
const MON_CONNECT_TIMEOUT_MS = Number(process.env.MON_CONNECT_TIMEOUT_MS || 15000);
const CREATE_SESSION_TIMEOUT_MS = Number(process.env.CREATE_SESSION_TIMEOUT_MS || 20000);
const STATE_FILE = path.join(__dirname, "state.json");
const LIVE_DATA_LOG = path.join(__dirname, "live-data.csv");
const RUNTIME_FILE = path.join(__dirname, "runtime.json");

// --- OPC UA node map (both machine types) ---
const nodes = [
  ["CycTime_Low", "ns=1;i=1441823"],
  ["CycTime_Hi", "ns=1;i=1441838"],
  ["OpenCnt_Low", "ns=1;i=538312707"],
  ["OpenCnt_Hi", "ns=1;i=538312706"],
  ["MoldCavityNum", "ns=1;i=4244635818"],
  ["Temp1Real", "ns=1;i=236322819"],
  ["Temp2Real", "ns=1;i=236322820"],
  ["Temp3Real", "ns=1;i=236322821"],
  ["Temp4Real", "ns=1;i=236322822"],
  ["Temp5Real", "ns=1;i=236322823"],
  ["Temp6Real", "ns=1;i=236322824"],
  ["Temp7Real", "ns=1;i=236322825"],
  ["ProdCycle", "ns=1;s=ProductionCycle"],
  ["ProdCount", "ns=1;s=ProductionCount"],
  ["GoodCnt", "ns=1;s=ProductionGoodCount"],
  ["MoldCavityStr", "ns=1;s=MoldCavity"],
  ["TempZ1Now", "ns=1;s=TempZ1Now"],
  ["TempZ2Now", "ns=1;s=TempZ2Now"],
  ["TempZ3Now", "ns=1;s=TempZ3Now"],
  ["TempZ4Now", "ns=1;s=TempZ4Now"],
  ["TempZ5Now", "ns=1;s=TempZ5Now"],
  ["TempZ6Now", "ns=1;s=TempZ6Now"],
  ["TempZ7Now", "ns=1;s=TempZ7Now"],
];

function n(v) { return (v === null || v === undefined) ? null : Number(v); }
function pairVal(low, hi) {
  const l = n(low), h = n(hi);
  if (l === null && h === null) return null;
  return (l ?? 0) + (h ?? 0) * 65536;
}

function computeOee(runMs, stopMs, ctSec, pieces, rejection, idealCycle) {
  const total = (runMs || 0) + (stopMs || 0);
  const availability = total > 0 ? (runMs || 0) / total : 0;
  const performance = (ctSec != null && ctSec > 0) ? Math.min((idealCycle || 0) / ctSec, 1) : 0;
  const quality = (pieces != null && pieces > 0) ? Math.max(0, 1 - (rejection || 0) / pieces) : 0;
  const oee = availability * performance * quality;
  return { availability, performance, quality, oee };
}

// --- Per-machine state ---
function makeMachineState() {
  return {
    last: null,
    lastSuccessAt: null,
    lastError: null,
    runMs: 0,
    stopMs: 0,
    shiftStartTs: null,
    lastSampleTs: null,
    lastShots: null,
    lastShotsChangeTs: null,
    running: false,
    lastLogTs: 0,
  };
}
const machineStates = {};
for (const m of machineList) machineStates[m.id] = makeMachineState();

function withTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg || `timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function hourKey(date) {
  const d = new Date(date);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
}

const SHIFT_HOUR = Number(process.env.SHIFT_HOUR || 8);
const SHIFT_TZ_OFFSET_MIN = Number(process.env.SHIFT_TZ_OFFSET || 360);

function getShiftStart(date) {
  const offMs = SHIFT_TZ_OFFSET_MIN * 60000;
  const shifted = date + offMs;
  const d = new Date(shifted);
  const startShifted = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SHIFT_HOUR, 0, 0, 0);
  let start = startShifted - offMs;
  if (date < start) start -= 24 * 3600 * 1000;
  return start;
}

// "Day" label in production terms: the shift day (8 AM → next day 8 AM).
// Returns the Bangladesh date string of the shift that `date` belongs to.
function shiftDateKey(date) {
  const offMs = SHIFT_TZ_OFFSET_MIN * 60000;
  const shifted = new Date(date + offMs);
  let day = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  if (shifted.getUTCHours() < SHIFT_HOUR) day -= 24 * 3600 * 1000;
  return new Date(day).toISOString().slice(0, 10);
}

// --- Persist running time per machine per shift, so run/stop/OEE survive reconnects & restarts ---
let runtimeState = {};
try { runtimeState = JSON.parse(fs.readFileSync(RUNTIME_FILE, "utf8")) || {}; } catch {}

function restoreRuntime() {
  const now = Date.now();
  const shiftStart = getShiftStart(now);
  for (const m of machineList) {
    const ms = machineStates[m.id];
    const saved = runtimeState[m.id];
    if (saved && Number.isFinite(Number(saved.runMs)) && Number(saved.shiftStartTs) >= shiftStart) {
      ms.shiftStartTs = Number(saved.shiftStartTs);
      ms.runMs = Number(saved.runMs);
      ms.stopMs = Math.max(0, now - ms.shiftStartTs - ms.runMs);
    } else {
      // Fresh start (no persisted history) — begin accumulating from now.
      ms.shiftStartTs = now;
      ms.runMs = 0;
      ms.stopMs = 0;
    }
  }
}

function persistRuntime() {
  try {
    const out = {};
    for (const m of machineList) {
      const ms = machineStates[m.id];
      if (ms && ms.shiftStartTs != null) out[m.id] = { shiftStartTs: ms.shiftStartTs, runMs: ms.runMs };
    }
    fs.writeFileSync(RUNTIME_FILE, JSON.stringify(out));
  } catch {}
}

async function readData(ip) {
  const ep = `opc.tcp://${ip}:4840`;
  const client = OPCUAClient.create({
    endpointMustExist: false,
    connectionStrategy: { maxRetry: 1, initialDelay: 200, maxDelay: 500 },
    requestedSessionTimeout: 10000,
  });
  let session = null;
  try {
    await withTimeout(client.connect(ep), CONNECT_TIMEOUT_MS, "connect timeout");
    session = await client.createSession();
    const toRead = nodes.map(([, nodeId]) => ({ nodeId, attributeId: AttributeIds.Value }));
    const results = await withTimeout(session.read(toRead), CONNECT_TIMEOUT_MS, "read timeout");
    const out = {};
    results.forEach((r, i) => { out[nodes[i][0]] = r.value?.value ?? null; });
    await session.close();
    await client.disconnect();
    return { ok: true, ts: new Date().toISOString(), endpoint: ep, data: out };
  } catch (e) {
    try { if (session) await session.close(); } catch {}
    try { await client.disconnect(); } catch {}
    return { ok: false, ts: new Date().toISOString(), endpoint: ep, error: e.message };
  }
}

// Per-machine monitor: hold ONE persistent session open (connect once, read repeatedly).
// Persistent sessions avoid connect/disconnect churn that these OPC UA servers handle poorly.
const monitoredIds = new Set();

// Never allow a rejection from a timed-out / abandoned OPC UA call to crash the server.
process.on("unhandledRejection", (err) => {
  console.error("unhandledRejection (ignored):", err && err.message ? err.message : err);
});

// Best-effort forced close of all underlying TCP sockets of an OPC UA client.
// Guarantees blocked connect/read/session-close calls fail immediately instead of hanging.
function forceDestroySockets(root) {
  if (!root) return;
  const seen = new Set();
  const queue = [{ o: root, d: 0 }];
  let count = 0;
  while (queue.length && count < 400) {
    const { o, d } = queue.shift();
    if (!o || typeof o !== "object" || seen.has(o)) continue;
    seen.add(o);
    count++;
    try {
      if (typeof o.destroy === "function" && typeof o.write === "function" && ("remotePort" in o || "localPort" in o || "connecting" in o)) {
        try { o.destroy(); } catch {}
        continue;
      }
      if (d >= 4) continue;
      for (const k of Object.keys(o)) {
        if (k === "_events" || k === "_eventsCount" || k === "socket") {
          const v = o[k];
          if (v && typeof v === "object") queue.push({ o: v, d: d + 1 });
          continue;
        }
        const v = o[k];
        if (v && typeof v === "object" && typeof v !== "function") queue.push({ o: v, d: d + 1 });
      }
    } catch {}
  }
}

async function runMachineMonitor(m) {
  const ms = machineStates[m.id];
  const ep = `opc.tcp://${m.ip}:4840`;
  let client = null;
  let session = null;

  // Non-blocking teardown: NEVER await session.close() (it hangs for the session timeout
  // on dead connections, which previously kept machines stuck OFFLINE for minutes).
  const teardown = () => {
    const oldSession = session;
    const oldClient = client;
    session = null;
    client = null;
    if (oldClient) {
      try { oldClient.disconnect().catch(() => {}); } catch {}
      setTimeout(() => { try { forceDestroySockets(oldClient); } catch {} }, 300).unref();
      setTimeout(() => { try { forceDestroySockets(oldClient); } catch {} }, 2000).unref();
    } else if (oldSession) {
      try { oldSession.close().catch(() => {}); } catch {}
    }
  };

  while (true) {
    if (!session) {
      // Fresh client per connection attempt so no state leaks from a dead connection.
      const c = OPCUAClient.create({
        endpointMustExist: false,
        connectionStrategy: { maxRetry: 0 },
        requestedSessionTimeout: 120000,
        defaultTransactionTimeout: 30000,
        keepAliveInterval: 10000,
        keepSessionAlive: true,
      });
      client = c;
      try {
        await withTimeout(c.connect(ep), MON_CONNECT_TIMEOUT_MS, "connect timeout");
        if (client !== c) throw new Error("superseded connection attempt");
        session = await withTimeout(c.createSession(), CREATE_SESSION_TIMEOUT_MS, "createSession timeout");
        ms.lastError = null;
      } catch (e) {
        ms.lastError = e.message;
        teardown();
        await new Promise(r => setTimeout(r, RECONNECT_INTERVAL_MS));
        continue;
      }
    }
    try {
      const s = session;
      const toRead = nodes.map(([, nodeId]) => ({ nodeId, attributeId: AttributeIds.Value }));
      const results = await withTimeout(s.read(toRead), 15000, "read timeout");
      if (session !== s) continue; // session was replaced while reading
      const out = {};
      results.forEach((r, i) => { out[nodes[i][0]] = r.value?.value ?? null; });
      const sample = { ok: true, ts: new Date().toISOString(), endpoint: ep, data: out };
      ms.lastError = null;
      ms.lastSuccessAt = Date.now();
      updateState(sample, ms, m.id);
      // Throttle CSV logging to ~1s per machine so the file doesn't bloat at high read rates.
      const logNow = Date.now();
      if (ms.last?.computed && logNow - ms.lastLogTs >= 1000) {
        ms.lastLogTs = logNow;
        logLiveData(m.id, ms.last.computed);
      }
      await new Promise(r => setTimeout(r, READ_INTERVAL_MS));
    } catch (e) {
      ms.lastError = e.message;
      teardown();
      // Reconnect right away (no extra sleep after a dropped session) so recovery is fast.
    }
  }
}

function startMonitors() {
  for (const m of machineList) {
    if (!machineStates[m.id]) machineStates[m.id] = makeMachineState();
    if (monitoredIds.has(m.id)) continue;
    monitoredIds.add(m.id);
    runMachineMonitor(m).catch(err => console.error(`${m.id}:`, err));
  }
}

function updateState(sample, ms, machineId) {
  const now = Date.now();
  const d = sample.data;
  const isMachineB = (n(d.ProdCycle) != null || n(d.ProdCount) != null);
  const ctRaw = isMachineB ? n(d.ProdCycle) : pairVal(d.CycTime_Low, d.CycTime_Hi);
  const shots = isMachineB ? n(d.ProdCount) : pairVal(d.OpenCnt_Low, d.OpenCnt_Hi);
  const ct = ctRaw == null ? null : (isMachineB ? ctRaw : ctRaw / 100.0);
  const cavityOpc = isMachineB ? n(d.MoldCavityStr) : n(d.MoldCavityNum);

  // running detection
  if (shots !== null) {
    if (ms.lastShots === null) {
      ms.lastShots = shots;
      ms.lastShotsChangeTs = now;
    } else if (shots !== ms.lastShots) {
      ms.lastShots = shots;
      ms.lastShotsChangeTs = now;
    }
  }
  const running = ms.lastShotsChangeTs != null && (now - ms.lastShotsChangeTs) <= 90000;
  ms.running = running;

  // run/stop counters per shift (production day: 8 AM → 8 AM, persisted across restarts)
  const shiftStart = getShiftStart(now);
  if (ms.shiftStartTs == null || shiftStart > ms.shiftStartTs) {
    ms.shiftStartTs = shiftStart;
    ms.runMs = 0;
  }
  if (ms.lastSampleTs != null) {
    const dt = Math.max(0, Math.min(10000, now - ms.lastSampleTs));
    if (running) ms.runMs += dt;
  }
  ms.lastSampleTs = now;
  // Downtime = everything since shift start that wasn't running (covers disconnects & restarts).
  ms.stopMs = Math.max(0, now - ms.shiftStartTs - ms.runMs);

  const temps = isMachineB
    ? [1, 2, 3, 4, 5, 6, 7].map(i => n(d[`TempZ${i}Now`]))
    : [1, 2, 3, 4, 5, 6, 7].map(i => n(d[`Temp${i}Real`]));

  const connRunCavity = Number(runningCt[machineId]);
  const effCavity = (connRunCavity > 0) ? connRunCavity : cavitySetting;
  const pieces = shots == null ? null : shots * effCavity;
  const connRej = rejectionByMachine[machineId];
  const effRejection = (connRej != null) ? Number(connRej) : rejectionQty;
  const oeeCalc = computeOee(ms.runMs, ms.stopMs, ct, pieces, effRejection, ct);

  ms.last = {
    ...sample,
    computed: {
      ctSec: ct,
      shots,
      pieces,
      cavity: effCavity,
      cavityOpc,
      running,
      runMs: ms.runMs,
      stopMs: ms.stopMs,
      rejectionQty: effRejection,
      idealCycleSec: ct,
      breakdownTime,
      moldState,
      availability: oeeCalc.availability,
      performance: oeeCalc.performance,
      quality: oeeCalc.quality,
      oee: oeeCalc.oee,
      temps,
    },
  };
}

function logLiveData(machineId, c) {
  try {
    if (!fs.existsSync(LIVE_DATA_LOG)) {
      fs.appendFileSync(LIVE_DATA_LOG, ["timestamp", "machine", "ct_sec", "shots", "pieces", "cavity", "running", "run_ms", "stop_ms", "rejection", "oee_pct", "availability_pct", "performance_pct", "quality_pct", "temp1", "temp2", "temp3", "temp4", "temp5", "temp6", "temp7"].join(",") + "\n");
    }
    const t = c.temps || [];
    const row = [
      new Date().toISOString(), machineId,
      c.ctSec, c.shots, c.pieces, c.cavity,
      c.running ? 1 : 0,
      c.runMs, c.stopMs,
      c.rejectionQty,
      c.oee != null ? (c.oee * 100).toFixed(2) : "",
      c.availability != null ? (c.availability * 100).toFixed(2) : "",
      c.performance != null ? (c.performance * 100).toFixed(2) : "",
      c.quality != null ? (c.quality * 100).toFixed(2) : "",
      t[0] ?? "", t[1] ?? "", t[2] ?? "", t[3] ?? "", t[4] ?? "", t[5] ?? "", t[6] ?? "",
    ].join(",");
    fs.appendFileSync(LIVE_DATA_LOG, row + "\n");
  } catch {}
}

async function pollLoop() {
  startMonitors();
}

// --- Google Sheet data-entry poll ---
const SHEET_ID = "1dKiGDeXHWayealgvjLAY9alvsD7LPDX3CYltx7WiIzA";
let gToken = null;
try { gToken = JSON.parse(fs.readFileSync(path.join(__dirname, "google-token.json"), "utf8")); } catch {}

async function getSheetAccessToken() {
  if (!gToken) return null;
  try {
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: gToken.client_id, client_secret: gToken.client_secret, refresh_token: gToken.refresh_token, grant_type: "refresh_token" }),
    });
    const j = await r.json();
    return j.access_token || null;
  } catch { return null; }
}

async function pollDataEntry() {
  const token = await getSheetAccessToken();
  if (!token) return;
  try {
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/DataEntry!A2:G100`, { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) return;
    const j = await r.json();
    const rows = j.values || [];
    let changed = false;
    for (const row of rows) {
      const machine = (row[0] || "").trim();
      if (!machine) continue;
      const moldName = (row[1] || "").trim();
      const actCt = row[2], runCt = row[3], rejection = row[4], lu = row[5], mt = row[6];
      if (moldName && moldNames[machine] !== moldName) { moldNames[machine] = moldName; changed = true; }
      if (actCt !== "" && actCt != null && Number.isFinite(Number(actCt)) && actualCt[machine] !== Number(actCt)) { actualCt[machine] = Number(actCt); changed = true; }
      if (runCt !== "" && runCt != null && Number.isFinite(Number(runCt)) && runningCt[machine] !== Number(runCt)) { runningCt[machine] = Number(runCt); changed = true; }
      if (rejection !== "" && rejection != null && Number.isFinite(Number(rejection)) && rejectionByMachine[machine] !== Number(rejection)) { rejectionByMachine[machine] = Number(rejection); changed = true; }
      if (!breakdownRecords[machine]) breakdownRecords[machine] = {};
      if (lu !== "" && lu != null && Number.isFinite(Number(lu)) && breakdownRecords[machine]["Load/Unload"] !== Number(lu)) { breakdownRecords[machine]["Load/Unload"] = Number(lu); changed = true; }
      if (mt !== "" && mt != null && Number.isFinite(Number(mt)) && breakdownRecords[machine]["Maintenance"] !== Number(mt)) { breakdownRecords[machine]["Maintenance"] = Number(mt); changed = true; }
    }
    if (changed) {
      saveCfg();
      console.log("Applied data entry from Google Sheet");
    }
  } catch {}
}

function saveCfg() {
  try { fs.writeFileSync(path.join(__dirname, "cfg.json"), JSON.stringify({ cavity: cavitySetting, rejectionQty, idealCycleSec, breakdownTime, moldState, moldNames, breakdownRecords, actualCt, runningCt, rejectionByMachine, machines: machineList })); } catch {}
}

// --- HTTP server ---
// --- Day-wise OEE / production aggregation from live-data.csv (production day: 8 AM → next day 8 AM, Bangladesh) ---
let dailyOeeCache = { at: 0, data: [] };

function computeDailyOee() {
  if (Date.now() - dailyOeeCache.at < 15000) return dailyOeeCache.data;
  const result = [];
  try {
    const content = fs.readFileSync(LIVE_DATA_LOG, "utf8");
    const lines = content.split("\n");
    const byDay = new Map(); // date -> { oeeSum, oeeN, pieces: Map(machine -> max) }
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith("timestamp")) continue;
      const p = line.split(",");
      if (p.length < 12) continue;
      // New format has the machine id in column 1 (contains "-"); old format has ct_sec there.
      const hasMachine = !!p[1] && p[1].includes("-");
      const ts = p[0];
      const machine = hasMachine ? p[1] : "__legacy__";
      const running = hasMachine ? p[6] : p[5];
      const pieces = hasMachine ? p[4] : p[3];
      const oeePct = hasMachine ? p[10] : p[9];
      const d = new Date(ts);
      if (isNaN(d.getTime())) continue;
      const date = shiftDateKey(d.getTime()); // production day: 8 AM → next day 8 AM (Bangladesh)
      let day = byDay.get(date);
      if (!day) { day = { oeeSum: 0, oeeN: 0, pieces: new Map() }; byDay.set(date, day); }
      if (running === "1" && oeePct !== "" && isFinite(Number(oeePct))) {
        day.oeeSum += Number(oeePct);
        day.oeeN++;
      }
      const pc = Number(pieces);
      if (isFinite(pc) && pc > 0) {
        const prev = day.pieces.get(machine) || 0;
        if (pc > prev) day.pieces.set(machine, pc);
      }
    }
    for (const [date, day] of byDay) {
      const oeeFrac = day.oeeN ? (day.oeeSum / day.oeeN) / 100 : 0;
      let good = 0;
      for (const v of day.pieces.values()) good += v;
      result.push({ date, oee: oeeFrac, good });
    }
    result.sort((a, b) => (a.date < b.date ? -1 : 1));
  } catch {}
  dailyOeeCache = { at: Date.now(), data: result };
  return result;
}

function buildDataPayload() {
  const machines = machineList.map(m => {
    const ms = machineStates[m.id] || makeMachineState();
    const ok = ms.lastSuccessAt != null && (Date.now() - ms.lastSuccessAt) < OFFLINE_AFTER_MS;
    const computed = ms.last?.computed || { running: false, runMs: 0, stopMs: 0, cavity: cavitySetting, cavityOpc: null, pieces: null, rejectionQty: rejectionQty, idealCycleSec: idealCycleSec, breakdownTime, moldState, availability: 0, performance: 0, quality: 0, oee: 0 };
    return { id: m.id, ip: m.ip, ok, connected: ok, error: ok ? undefined : (ms.lastError || undefined), computed };
  });
  let totalRunMs = 0, totalStopMs = 0, totalShots = 0, totalPieces = 0;
  for (const m of machines) {
    if (!m.ok || !(m.computed && m.computed.running)) continue;
    const c = m.computed || {};
    totalRunMs += c.runMs || 0;
    totalStopMs += c.stopMs || 0;
    totalShots += c.shots || 0;
    totalPieces += c.pieces || 0;
  }
  const connectedCount = machines.filter(m => m.ok).length;
  const runningCount = machines.filter(m => m.ok && m.computed?.running).length;
  return {
    machines,
    connectedCount,
    runningCount,
    totalMachines: machineList.length,
    moldNames,
    breakdownRecords,
    actualCt,
    runningCt,
    rejectionByMachine,
    aggregate: { runMs: totalRunMs, stopMs: totalStopMs, shots: totalShots, pieces: totalPieces },
    dailyOee: computeDailyOee(),
  };
}

function saveState() {
  try {
    const payload = buildDataPayload();
    payload.savedAt = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(payload));
    persistRuntime();
  } catch {}
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/config" && req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const j = JSON.parse(body);
      let changed = false;
      if (Number.isFinite(Number(j.cavity)) && Number(j.cavity) > 0 && Number(j.cavity) <= 999) { cavitySetting = Math.round(Number(j.cavity)); changed = true; }
      if (Number.isFinite(Number(j.rejectionQty)) && Number(j.rejectionQty) >= 0) { rejectionQty = Number(j.rejectionQty); changed = true; }
      if (Number.isFinite(Number(j.idealCycleSec)) && Number(j.idealCycleSec) > 0) { idealCycleSec = Number(j.idealCycleSec); changed = true; }
      if (Number.isFinite(Number(j.breakdownTime)) && Number(j.breakdownTime) >= 0) { breakdownTime = Number(j.breakdownTime); changed = true; }
      if (j.moldState === "LOADED" || j.moldState === "UNLOADED") { moldState = j.moldState; changed = true; }
      if (typeof j.machine === "string" && j.machine && typeof j.moldName === "string") { moldNames[j.machine] = j.moldName; changed = true; }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.actualCt)) && Number(j.actualCt) >= 0) { actualCt[j.machine] = Number(j.actualCt); changed = true; }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.runningCt)) && Number(j.runningCt) >= 0) { runningCt[j.machine] = Number(j.runningCt); changed = true; }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.rejection)) && Number(j.rejection) >= 0) { rejectionByMachine[j.machine] = Number(j.rejection); changed = true; }
      if (typeof j.bdMachine === "string" && j.bdMachine && (j.bdType === "Load/Unload" || j.bdType === "Maintenance") && Number.isFinite(Number(j.bdMinutes))) { if (!breakdownRecords[j.bdMachine]) breakdownRecords[j.bdMachine] = {}; breakdownRecords[j.bdMachine][j.bdType] = Number(j.bdMinutes); changed = true; }
      if (Array.isArray(j.machines) && j.machines.length) { machineList = j.machines; changed = true; }
      if (changed) saveCfg();
      if (Array.isArray(j.machines) && j.machines.length) startMonitors();
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ cavity: cavitySetting, rejectionQty, idealCycleSec, breakdownTime, moldState, moldNames, breakdownRecords, actualCt, runningCt, rejectionByMachine, machines: machineList }));
    return;
  }
  if (url.pathname === "/api/data") {
    const payload = buildDataPayload();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
    return;
  }
  if (url.pathname === "/chart.umd.min.js") {
    const js = fs.readFileSync(path.join(__dirname, "chart.umd.min.js"));
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
    res.end(js);
    return;
  }
  if (url.pathname === "/logo.jpg") {
    const img = fs.readFileSync(path.join(__dirname, "logo.jpg"));
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=3600" });
    res.end(img);
    return;
  }
  const file = path.join(__dirname, "index.html");
  const html = fs.readFileSync(file);
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" });
  res.end(html);
});

const port = Number(process.env.PORT || 8788);
server.listen(port, "127.0.0.1", () => {
  console.log(`Dashboard running at http://127.0.0.1:${port}`);
  console.log(`Monitoring ${machineList.length} machines: ${machineList.map(m => `${m.id}@${m.ip}`).join(", ")}`);
  restoreRuntime();
  pollLoop().catch(err => console.error(err));
  setInterval(pollDataEntry, 30000);
  pollDataEntry();
  saveState();
  setInterval(saveState, 5000);
});
