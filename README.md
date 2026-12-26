# IMM Dashboard

A real-time **Injection Molding Machine IoT Dashboard** for monitoring live production data from an injection molding machine (Chen Hsong / Haitian) over **OPC UA**.

## 🌐 Public dashboard (view-only, anyone can open)

**Short link (best to share):** https://is.gd/immdashboard

**Full link:** https://Suvanjon.github.io/IMM-Dashboard/

This is a permanent, read-only copy of the dashboard hosted on GitHub Pages. It shows the latest data pushed from the machine (auto-refreshes ~every 5 minutes). The live, editable dashboard runs locally at `http://127.0.0.1:8788/`.

## Features

- **Live KPI cards** — machine status (total / running / stopped), cycle time, shot count, production, run/stop time.
- **Rejection Qty + OEE** — manual rejection input, and OEE computed as `Availability × Performance × Quality`.
- **Run/stop time** tracked per daily shift window (default 8:00 AM → 8:00 AM, Bangladesh Standard Time).
- Light, modern 3D-styled UI (Pantone 7722 C accent, Cambria font) with the Akij Light Engineering logo.

## Tech stack

- **Node.js** + **node-opcua** (OPC UA client) — polls the machine every ~100 ms.
- Single-file dashboard (`index.html`) served by a built-in HTTP server.
- Persists last-known data and configuration to disk (`state.json`, `cfg.json`).

## Quick start

```bash
npm install
node server.mjs
```

Then open **http://127.0.0.1:8788/**.

## Configuration

| Setting | Where | Default |
|---------|-------|---------|
| OPC UA endpoint | `OPCUA_ENDPOINT` env var (or edit `server.mjs`) | `opc.tcp://192.168.0.15:4840` |
| Cavity (`ProdCnt/Mold`) | `cfg.json` → `cavity` (or the dashboard's MOLD CAVITY input) | `2` |
| Rejection qty | dashboard input → `cfg.json` → `rejectionQty` | `0` |
| Ideal cycle time (s) | `cfg.json` → `idealCycleSec` | `25` |
| Shift hour / timezone | `SHIFT_HOUR`, `SHIFT_TZ_OFFSET` env vars | `8`, `360` (UTC+6) |
| Port | `PORT` env var | `8788` |

## OPC UA tag mapping (Chen Hsong MK7 Pro)

| Dashboard value | OPC UA tag |
|-----------------|-----------|
| Cycle time | `CycTime` (÷100 → seconds) |
| Shot count | `OpenCnt` |
| Barrel/nozzle temps | `Temp1Real` … `Temp7Real` |
| Injection / holding / back pressure | `MaxInjPrs`, `MaxHoldPrs`, `BackPrs1Set` |
| Mold cavity | `MoldCavityNum` |

> **Note:** each machine brand/controller (e.g. Haitian Pilot5521) has its own OPC UA tag layout. Re-map the `nodes` array in `server.mjs` for other machines.
