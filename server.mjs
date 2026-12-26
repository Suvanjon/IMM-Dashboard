import http from "http";
import fs from "fs";
import path from "path";
import net from "net";
import os from "os";
import { fileURLToPath } from "url";
import { OPCUAClient, AttributeIds } from "node-opcua";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let endpoint = process.env.OPCUA_ENDPOINT || "opc.tcp://192.168.0.152:4840";
// HMI setting "ProdCnt/Mold" (cavities). The OPC UA tag "Mold Cavity Num" reads 1 on this controller,
// so the dashboard uses this configurable value (default 2) for cavity/pieces calculations.
let cavitySetting = Number(process.env.CAVITY || 2);
let rejectionQty = Number(process.env.REJECTION_QTY || 0);
let idealCycleSec = Number(process.env.IDEAL_CYCLE_SEC || 25);
let breakdownTime = Number(process.env.BREAKDOWN_TIME || 0); // minutes
let moldState = process.env.MOLD_STATE || "LOADED";          // "LOADED" | "UNLOADED"
let moldNames = {};                                          // machineId -> mold name
let breakdownRecords = {};                                   // machineId -> { "Load/Unload": minutes, "Maintenance": minutes }
let actualCt = {};                                           // machineId -> actual cycle time (seconds)
let runningCt = {};                                          // machineId -> running cycle time (seconds)
let rejectionByMachine = {};                                 // machineId -> rejection qty
let connectedMachine = "IMM-128T-PC-B1";                     // which 24-machine ID is currently connected via OPC UA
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
  if (cfg.connectedMachine && typeof cfg.connectedMachine === "string") connectedMachine = cfg.connectedMachine;
} catch {}
let cavityOpcBaseline = null;

// Poll interval and per-attempt timeout (ms). A short timeout keeps the poll loop
// responsive so offline->online recovery is detected in ~0.5s.
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 100);
const CONNECT_TIMEOUT_MS = Number(process.env.CONNECT_TIMEOUT_MS || 500);
// After this long without a successful read, the dashboard is considered OFFLINE.
const OFFLINE_AFTER_MS = Number(process.env.OFFLINE_AFTER_MS || 8000);
// Persist last-known data across restarts so the dashboard always keeps showing data.
const STATE_FILE = path.join(__dirname, "state.json");
// Live data log (CSV) — appended every time the machine is successfully read (LIVE).
const LIVE_DATA_LOG = path.join(__dirname, "live-data.csv");

const nodes = [
  // Machine A — numeric node IDs (Chen Hsong MK7)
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
  // Machine B — string node IDs ("injection" folder)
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

function n(v){ return (v === null || v === undefined) ? null : Number(v); }
function pairVal(low, hi){
  const l=n(low), h=n(hi);
  if(l===null && h===null) return null;
  return (l??0) + (h??0)*65536;
}

// OEE = Availability x Performance x Quality
function computeOee(runMs, stopMs, ctSec, pieces, rejection, idealCycle){
  const total = (runMs || 0) + (stopMs || 0);
  const availability = total > 0 ? (runMs || 0) / total : 0;
  const performance = (ctSec != null && ctSec > 0) ? Math.min((idealCycle || 0) / ctSec, 1) : 0;
  const quality = (pieces != null && pieces > 0) ? Math.max(0, 1 - (rejection || 0) / pieces) : 0;
  const oee = availability * performance * quality;
  return { availability, performance, quality, oee };
}

const state = {
  last: null,
  lastSuccessAt: null,
  lastError: null,
  history: [], // {ts, ct, shots, alarm, running}
  hourly: {},  // key "YYYY-MM-DD HH:00" -> {label, shots, startShots, lastShots, produced, pieces}
  dailyOee: {}, // key "YYYY-MM-DD" -> {date, oee, availability, performance, quality, shots, pieces}
  runMs: 0,
  stopMs: 0,
  shiftStartTs: null,
  lastSampleTs: null,
  lastShots: null,
  lastShotsChangeTs: null,
  running: false,
};

function withTimeout(promise, ms, msg) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(msg || `timeout after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function persistState() {
  try {
    const snapshot = {
      savedAt: new Date().toISOString(),
      last: state.last,
      history: state.history.slice(-300),
      hourly: state.hourly,
      dailyOee: state.dailyOee,
      runMs: state.runMs,
      stopMs: state.stopMs,
      shiftStartTs: state.shiftStartTs,
      running: state.running,
      lastShots: state.lastShots,
      lastShotsChangeTs: state.lastShotsChangeTs,
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(snapshot));
  } catch {}
}

function loadPersistedState() {
  try {
    const snap = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (snap && snap.last && snap.last.computed) {
      state.last = snap.last;
      state.history = Array.isArray(snap.history) ? snap.history : [];
      state.hourly = snap.hourly && typeof snap.hourly === "object" ? snap.hourly : {};
      state.dailyOee = snap.dailyOee && typeof snap.dailyOee === "object" ? snap.dailyOee : {};
      if (Number.isFinite(Number(snap.runMs))) state.runMs = Number(snap.runMs);
      if (Number.isFinite(Number(snap.stopMs))) state.stopMs = Number(snap.stopMs);
      if (Number.isFinite(Number(snap.shiftStartTs))) state.shiftStartTs = Number(snap.shiftStartTs);
      state.running = !!snap.running;
      if (snap.lastShots != null) state.lastShots = Number(snap.lastShots);
      if (snap.lastShotsChangeTs != null) state.lastShotsChangeTs = Number(snap.lastShotsChangeTs);
      console.log(`restored persisted dashboard data (last update ${snap.savedAt})`);
    }
  } catch {}
}

async function readData() {
  const client = OPCUAClient.create({
    endpointMustExist: false,
    connectionStrategy: { maxRetry: 1, initialDelay: 200, maxDelay: 500 },
    requestedSessionTimeout: 10000,
  });
  let session = null;
  try {
    await withTimeout(client.connect(endpoint), CONNECT_TIMEOUT_MS, "connect timeout");
    session = await client.createSession();
    const toRead = nodes.map(([, nodeId]) => ({ nodeId, attributeId: AttributeIds.Value }));
    const results = await withTimeout(session.read(toRead), CONNECT_TIMEOUT_MS, "read timeout");
    const out = {};
    results.forEach((r, i) => { out[nodes[i][0]] = r.value?.value ?? null; });
    await session.close();
    await client.disconnect();
    return { ok: true, ts: new Date().toISOString(), endpoint, data: out };
  } catch (e) {
    try { if (session) await session.close(); } catch {}
    try { await client.disconnect(); } catch {}
    return { ok: false, ts: new Date().toISOString(), endpoint, error: e.message };
  }
}

function hourKey(date){
  const d = new Date(date);
  const pad = (x)=>String(x).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:00`;
}

// Daily shift window: 8:00 AM -> next 8:00 AM in the factory timezone.
// Default SHIFT_TZ_OFFSET = +360 min (UTC+6, Bangladesh Standard Time).
const SHIFT_HOUR = Number(process.env.SHIFT_HOUR || 8);
const SHIFT_TZ_OFFSET_MIN = Number(process.env.SHIFT_TZ_OFFSET || 360);

function getShiftStart(date){
  const offMs = SHIFT_TZ_OFFSET_MIN * 60000;
  const shifted = date + offMs;                 // wall-clock in the factory timezone
  const d = new Date(shifted);
  const startShifted = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SHIFT_HOUR, 0, 0, 0);
  let start = startShifted - offMs;             // back to a real UTC timestamp
  if (date < start) start -= 24 * 3600 * 1000;  // before 8am -> shift started yesterday
  return start;
}

function updateState(sample){
  const now = Date.now();
  const d = sample.data;
  // Detect which machine is connected: A = numeric tags, B = string ("injection") tags
  const isMachineB = (n(d.ProdCycle) != null || n(d.ProdCount) != null);
  const ctRaw = isMachineB ? n(d.ProdCycle) : pairVal(d.CycTime_Low, d.CycTime_Hi);
  const shots = isMachineB ? n(d.ProdCount) : pairVal(d.OpenCnt_Low, d.OpenCnt_Hi);
  const alarm = 0;
  const ct = ctRaw == null ? null : (isMachineB ? ctRaw : ctRaw / 100.0);
  const realOpenCnt = shots;
  const prodCntMold = isMachineB ? n(d.MoldCavityStr) : n(d.MoldCavityNum);
  const realProdCnt = (realOpenCnt == null || prodCntMold == null) ? null : realOpenCnt * prodCntMold;

  // cavity is now taken from the per-machine "Running Cavity" entry (data entry).
  // OPC UA cavity tag is kept only for display (cavityOpc); it no longer overrides.
  const cavityOpc = isMachineB ? n(d.MoldCavityStr) : n(d.MoldCavityNum);

  // running detection: shot count increased recently (within 90s)
  if (shots !== null) {
    if (state.lastShots === null) {
      state.lastShots = shots;
      state.lastShotsChangeTs = now;
    } else if (shots !== state.lastShots) {
      if (shots > state.lastShots) {
        // produced
      }
      state.lastShots = shots;
      state.lastShotsChangeTs = now;
    }
  }
  const running = state.lastShotsChangeTs != null && (now - state.lastShotsChangeTs) <= 90000;
  state.running = running;

  // reset run/stop counters at the daily 8:00 AM shift boundary (8am -> next 8am)
  const shiftStart = getShiftStart(now);
  if (state.shiftStartTs == null || shiftStart > state.shiftStartTs) {
    state.shiftStartTs = shiftStart;
    state.runMs = 0;
    state.stopMs = 0;
  }

  // accumulate run/stop
  if (state.lastSampleTs != null) {
    const dt = Math.max(0, Math.min(10000, now - state.lastSampleTs));
    if (running) state.runMs += dt; else state.stopMs += dt;
  }
  state.lastSampleTs = now;

  // hourly production
  if (shots !== null) {
    const key = hourKey(now);
    if (!state.hourly[key]) state.hourly[key] = { label: key.slice(11,16), hour: key, startShots: shots, lastShots: shots, produced: 0, pieces: 0 };
    const h = state.hourly[key];
    let delta = 0;
    if (shots >= h.lastShots) delta = shots - h.lastShots;
    else { // counter reset
      delta = shots;
      h.startShots = shots;
    }
    h.produced += delta;
    h.pieces += delta * cavitySetting;
    h.lastShots = shots;
  }

  const temps = isMachineB
    ? [1,2,3,4,5,6,7].map(i => n(d[`TempZ${i}Now`]))
    : [1,2,3,4,5,6,7].map(i => n(d[`Temp${i}Real`]));
  const tempSets = [];
  const injPrs = null;
  const holdPrs = null;
  const backPrs = null;
  const injSet = null;
  const holdSet = null;
  const connRunCavity = Number(runningCt[connectedMachine]);
  const effCavity = (connRunCavity > 0) ? connRunCavity : cavitySetting;
  const pieces = shots == null ? null : shots * effCavity;
  // rejection: use the connected machine's per-machine rejection qty when set, else global
  const connRej = rejectionByMachine[connectedMachine];
  const effRejection = (connRej != null) ? Number(connRej) : rejectionQty;
  // ideal cycle time tracks the live running CT automatically -> performance ~100%
  const oeeCalc = computeOee(state.runMs, state.stopMs, ct, pieces, effRejection, ct);
  const point = {
    ts: sample.ts,
    t: new Date(now).toLocaleTimeString(),
    ct, shots, alarm, running,
    temps, injPrs, holdPrs, backPrs,
  };
  state.last = {
    ...sample,
    computed: {
      ctSec: ct,
      shots,
      realOpenCnt,
      prodCntMold,
      realProdCnt,
      pieces,
      cavity: effCavity,
      cavityOpc,
      running,
      runMs: state.runMs,
      stopMs: state.stopMs,
      rejectionQty: effRejection,
      idealCycleSec: ct,
      breakdownTime,
      moldState,
      availability: oeeCalc.availability,
      performance: oeeCalc.performance,
      quality: oeeCalc.quality,
      oee: oeeCalc.oee,
      temps,
      tempSets,
      injPrs,
      holdPrs,
      backPrs,
      injSet,
      holdSet,
      operateState: null,
      alarm1: 0,
      alarm2: 0,
    },
  };
  state.history.push(point);
  if (state.history.length > 1800) state.history.shift(); // ~1h at 2s

  // keep last 24 hours buckets
  const keys = Object.keys(state.hourly).sort();
  while (keys.length > 24) { delete state.hourly[keys.shift()]; }

  // day-wise OEE snapshot (Bangladesh timezone date)
  const dayDate = new Date(now + SHIFT_TZ_OFFSET_MIN * 60000);
  const dk = `${dayDate.getUTCFullYear()}-${String(dayDate.getUTCMonth() + 1).padStart(2, '0')}-${String(dayDate.getUTCDate()).padStart(2, '0')}`;
  state.dailyOee[dk] = {
    date: dk,
    oee: oeeCalc.oee,
    availability: oeeCalc.availability,
    performance: oeeCalc.performance,
    quality: oeeCalc.quality,
    shots,
    pieces,
    rejection: rejectionQty,
    good: pieces != null ? Math.max(0, pieces - rejectionQty) : null,
  };
  const dKeys = Object.keys(state.dailyOee).sort();
  while (dKeys.length > 30) { delete state.dailyOee[dKeys.shift()]; }

  persistState();
}

// --- OPC UA auto-discovery (find the machine on the local network) ---
function localSubnets() {
  const ifaces = os.networkInterfaces();
  const subs = new Set();
  for (const name of Object.keys(ifaces)) {
    for (const i of ifaces[name] || []) {
      if (i.family === "IPv4" && !i.internal && !i.address.startsWith("169.254.")) {
        const p = i.address.split(".");
        subs.add(`${p[0]}.${p[1]}.${p[2]}`);
      }
    }
  }
  return [...subs];
}

function tcpTest(ip, port, ms) {
  return new Promise((res) => {
    const s = new net.Socket();
    s.setTimeout(ms);
    s.once("connect", () => { s.destroy(); res(true); });
    s.once("timeout", () => { s.destroy(); res(false); });
    s.once("error", () => { s.destroy(); res(false); });
    s.connect(port, ip);
  });
}

async function discoverOpcUa() {
  for (const sub of localSubnets()) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${sub}.${i}`;
      if (await tcpTest(ip, 4840, 60)) return ip;
    }
  }
  return null;
}

// --- Read data entry written by the public dashboard (via Google Sheets) ---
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
    const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/DataEntry!A2:G25`, { headers: { Authorization: "Bearer " + token } });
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
      try { fs.writeFileSync(path.join(__dirname, "cfg.json"), JSON.stringify({ cavity: cavitySetting, rejectionQty, idealCycleSec, breakdownTime, moldState, moldNames, breakdownRecords, actualCt, runningCt, rejectionByMachine, connectedMachine })); } catch {}
      if (state.last?.computed) {
        const c = state.last.computed;
        const effC = (Number(runningCt[connectedMachine]) > 0) ? Number(runningCt[connectedMachine]) : cavitySetting;
        const connRej = rejectionByMachine[connectedMachine];
        const effRej = (connRej != null) ? Number(connRej) : rejectionQty;
        c.cavity = effC;
        c.rejectionQty = effRej;
        c.pieces = c.shots == null ? null : c.shots * effC;
        const o = computeOee(c.runMs || 0, c.stopMs || 0, c.ctSec, c.pieces, effRej, c.ctSec);
        c.availability = o.availability;
        c.performance = o.performance;
        c.quality = o.quality;
        c.oee = o.oee;
      }
      console.log("Applied data entry from Google Sheet");
    }
  } catch {}
}

async function pollLoop(){
  while(true){
    const sample = await readData();
    if (sample.ok) {
      state.lastError = null;
      state.lastSuccessAt = Date.now();
      updateState(sample);
      logLiveData();
    } else {
      state.lastError = sample.error;
      // keep the last-known data (never blank the dashboard)
    }
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
}

function logLiveData() {
  if (!state.last?.computed) return;
  try {
    const c = state.last.computed;
    if (!fs.existsSync(LIVE_DATA_LOG)) {
      fs.appendFileSync(LIVE_DATA_LOG, ["timestamp","ct_sec","shots","pieces","cavity","running","run_ms","stop_ms","rejection","oee_pct","availability_pct","performance_pct","quality_pct","temp1","temp2","temp3","temp4","temp5","temp6","temp7","mold_state"].join(",") + "\n");
    }
    const t = c.temps || [];
    const row = [
      new Date().toISOString(),
      c.ctSec, c.shots, c.pieces, c.cavity,
      c.running ? 1 : 0,
      c.runMs, c.stopMs,
      c.rejectionQty,
      c.oee != null ? (c.oee * 100).toFixed(2) : "",
      c.availability != null ? (c.availability * 100).toFixed(2) : "",
      c.performance != null ? (c.performance * 100).toFixed(2) : "",
      c.quality != null ? (c.quality * 100).toFixed(2) : "",
      t[0] ?? "", t[1] ?? "", t[2] ?? "", t[3] ?? "", t[4] ?? "", t[5] ?? "", t[6] ?? "",
      c.moldState
    ].join(",");
    fs.appendFileSync(LIVE_DATA_LOG, row + "\n");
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
      if (Number.isFinite(Number(j.cavity)) && Number(j.cavity) > 0 && Number(j.cavity) <= 999) {
        cavitySetting = Math.round(Number(j.cavity));
        changed = true;
      }
      if (Number.isFinite(Number(j.rejectionQty)) && Number(j.rejectionQty) >= 0) {
        rejectionQty = Number(j.rejectionQty);
        changed = true;
      }
      if (Number.isFinite(Number(j.idealCycleSec)) && Number(j.idealCycleSec) > 0) {
        idealCycleSec = Number(j.idealCycleSec);
        changed = true;
      }
      if (Number.isFinite(Number(j.breakdownTime)) && Number(j.breakdownTime) >= 0) {
        breakdownTime = Number(j.breakdownTime);
        changed = true;
      }
      if (j.moldState === "LOADED" || j.moldState === "UNLOADED") {
        moldState = j.moldState;
        changed = true;
      }
      if (typeof j.machine === "string" && j.machine && typeof j.moldName === "string") {
        moldNames[j.machine] = j.moldName;
        changed = true;
      }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.actualCt)) && Number(j.actualCt) >= 0) {
        actualCt[j.machine] = Number(j.actualCt);
        changed = true;
      }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.runningCt)) && Number(j.runningCt) >= 0) {
        runningCt[j.machine] = Number(j.runningCt);
        changed = true;
      }
      if (typeof j.machine === "string" && j.machine && Number.isFinite(Number(j.rejection)) && Number(j.rejection) >= 0) {
        rejectionByMachine[j.machine] = Number(j.rejection);
        changed = true;
      }
      if (typeof j.bdMachine === "string" && j.bdMachine && (j.bdType === "Load/Unload" || j.bdType === "Maintenance") && Number.isFinite(Number(j.bdMinutes))) {
        if (!breakdownRecords[j.bdMachine]) breakdownRecords[j.bdMachine] = {};
        breakdownRecords[j.bdMachine][j.bdType] = Number(j.bdMinutes);
        changed = true;
      }
      if (changed) {
        try { fs.writeFileSync(path.join(__dirname, "cfg.json"), JSON.stringify({ cavity: cavitySetting, rejectionQty, idealCycleSec, breakdownTime, moldState, moldNames, breakdownRecords, actualCt, runningCt, rejectionByMachine, connectedMachine })); } catch {}
        if (state.last?.computed) {
          const c = state.last.computed;
          const effC = (Number(runningCt[connectedMachine]) > 0) ? Number(runningCt[connectedMachine]) : cavitySetting;
          const connRej = rejectionByMachine[connectedMachine];
          const effRej = (connRej != null) ? Number(connRej) : rejectionQty;
          c.cavity = effC;
          c.rejectionQty = effRej;
          c.idealCycleSec = idealCycleSec;
          c.breakdownTime = breakdownTime;
          c.moldState = moldState;
          c.pieces = c.shots == null ? null : c.shots * effC;
          const o = computeOee(c.runMs || 0, c.stopMs || 0, c.ctSec, c.pieces, effRej, c.ctSec);
          c.availability = o.availability;
          c.performance = o.performance;
          c.quality = o.quality;
          c.oee = o.oee;
        }
      }
    } catch {}
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ cavity: cavitySetting, rejectionQty, idealCycleSec, breakdownTime, moldState, moldNames, breakdownRecords, actualCt, runningCt, rejectionByMachine }));
    return;
  }
  if (url.pathname === "/api/data") {
    const showLast = !!state.last;
    const ok = state.lastSuccessAt != null && (Date.now() - state.lastSuccessAt) < OFFLINE_AFTER_MS;
    let computed = showLast ? state.last.computed : { running: state.running, runMs: state.runMs, stopMs: state.stopMs, cavity: cavitySetting, cavityOpc: null, pieces: null, rejectionQty, idealCycleSec, breakdownTime, moldState, availability: 0, performance: 0, quality: 0, oee: 0 };
    if (computed.breakdownTime == null) computed.breakdownTime = breakdownTime;
    if (computed.moldState == null) computed.moldState = moldState;
    const payload = {
      ok,
      ts: showLast ? state.last.ts : new Date().toISOString(),
      endpoint,
      cavitySetting,
      error: ok ? undefined : (state.lastError || undefined),
      data: showLast ? state.last.data : null,
      computed,
      moldNames,
      breakdownRecords,
      actualCt,
      runningCt,
      rejectionByMachine,
      connectedMachine,
      history: showLast ? state.history.slice(-300) : [],
      hourly: Object.keys(state.hourly).sort().map(k => ({ hour: k.slice(11,16), full: k, produced: state.hourly[k].produced, pieces: state.hourly[k].pieces, lastShots: state.hourly[k].lastShots })),
      dailyOee: Object.keys(state.dailyOee).sort().map(k => state.dailyOee[k]),
    };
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
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
});

const port = Number(process.env.PORT || 8788);
server.listen(port, "127.0.0.1", () => {
  console.log(`Dashboard running at http://127.0.0.1:${port}`);
  console.log(`OPC UA endpoint: ${endpoint}`);
  loadPersistedState();
  pollLoop().catch(err => console.error(err));

  // periodic auto-discovery: when offline, scan the local network for the machine's OPC UA server
  setInterval(async () => {
    if (state.lastSuccessAt != null && (Date.now() - state.lastSuccessAt) < 30000) return; // recently online, skip
    try {
      const host = await discoverOpcUa();
      if (host && `opc.tcp://${host}:4840` !== endpoint) {
        console.log(`Auto-discovered OPC UA server at ${host}; switching endpoint`);
        endpoint = `opc.tcp://${host}:4840`;
      }
    } catch {}
  }, 30000);

  // periodic data-entry poll: read entries written by the public dashboard via Google Sheets
  setInterval(pollDataEntry, 30000);
  pollDataEntry();
});
