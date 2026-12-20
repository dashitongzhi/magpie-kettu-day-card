import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { Database } from "bun:sqlite";
import { fileURLToPath } from "node:url";
import { scanKettuAgentDirs } from "./lib/kettu-dirs.mjs";
import { mergeAllUsageRows, scanMagpieGateway } from "./lib/magpie-gateway.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const PAGE_DIR = resolve(HERE, "page");
const PRICES = JSON.parse(readFileSync(join(HERE, "lib/prices.json"), "utf8"));
const ICONS = JSON.parse(readFileSync(join(HERE, "lib/icons-data.json"), "utf8"));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

function optionsFilePath() {
  const home = homedir();
  const dir = join(home, ".config", "magpie", "plugin-data", "magpie-kettu-day-card");
  return { dir, file: join(dir, "options.json") };
}

function readSavedOptions() {
  try {
    const { file } = optionsFilePath();
    if (!existsSync(file)) return {};
    return JSON.parse(readFileSync(file, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeSavedOptions(obj) {
  const { dir, file } = optionsFilePath();
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(obj, null, 2), "utf8");
}

const EFFORT_SUFFIXES = [
  "-tiered-xhigh",
  "-tiered-high",
  "-tiered-medium",
  "-tiered-low",
  "-minimal",
  "-low",
  "-medium",
  "-high",
  "-xhigh",
  "-max",
  "-none",
  "-thinking",
];

const AGENT_NAMES = {
  antigravity: "Antigravity",
  codex: "Codex",
  "claude-code": "Claude Code",
  claude: "Claude",
  deepseek: "DeepSeek",
  omp: "OMP",
  opencode: "OpenCode",
  pi: "Pi",
  zcode: "ZCode",
  kimi: "Kimi",
  qoder: "Qoder",
  grok: "Grok",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  devin: "Devin",
  dsh: "DSH",
  magpie: "Magpie",
  memory: "Magpie Memory",
  chatgpt: "ChatGPT",
  python: "Python / API",
  bun: "Bun / API",
  gateway: "Gateway",
  hermes: "Hermes",
  openbot: "OpenBot",
  mirasim: "Mirasim",
  hindsight: "Hindsight",
};

const MODEL_PRICE_CACHE = new Map();
const RAW_MODELS = PRICES.models || {};

export function normalizeModel(name) {
  let m = String(name || "").trim().toLowerCase();
  m = m.replace(/\[[^\]]*\]$/, "");
  const parts = m.split("/").filter(Boolean);
  if (parts.length > 1 && ["minimal", "low", "medium", "high", "xhigh", "max", "none"].includes(parts[parts.length - 1])) {
    parts.pop();
  }
  m = parts[parts.length - 1] ?? "";
  m = m.replace(/-\d{8}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return m;
}

export function priceFor(modelName) {
  const key = normalizeModel(modelName);
  if (!key) return null;
  if (MODEL_PRICE_CACHE.has(key)) return MODEL_PRICE_CACHE.get(key);

  const tryKeys = [key];
  // Alias commonly observed short/prefixed names in Kettu and Magpie models.dev
  if (key === "gemini-helium" || key === "gemini-4-helium") {
    tryKeys.push("gemini-helium", "gemini-4-helium", "gemini-4-helium-eap");
  }
  if (key === "gemini-neon") tryKeys.push("gemini-4-neon");
  if (key === "gemini-carbon") tryKeys.push("gemini-4-carbon");
  if (key === "gemini-hydrogen") tryKeys.push("gemini-4-hydrogen");

// Strip routing/effort/variant suffixes (mirrors Kettu #7246 fix)
  let cur = key;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    if (cur.startsWith("auto-")) {
      cur = cur.slice(5);
      tryKeys.push(cur);
      changed = true;
    }
    if (cur.startsWith("codex-")) {
      cur = cur.slice(6);
      tryKeys.push(cur);
      changed = true;
    }
    if (cur.startsWith("sn-")) {
      cur = cur.slice(3);
      tryKeys.push(cur);
      changed = true;
    }
    for (const sfx of EFFORT_SUFFIXES) {
      if (cur.endsWith(sfx)) {
        cur = cur.slice(0, -sfx.length);
        tryKeys.push(cur);
        changed = true;
      }
    }
    if (/-worker-agy$/.test(cur)) {
      cur = cur.replace(/-worker-agy$/, "");
      tryKeys.push(cur);
      changed = true;
    }
    if (!changed) break;
  }

  // Handle provider-prefixed gateway aliases (e.g. maas-api-antdigital-deepseek-v4.1-flash-1214)
  for (const k of [...tryKeys]) {
    const dsIdx = k.indexOf("deepseek-");
    if (dsIdx > 0) tryKeys.push(k.slice(dsIdx));
  }

  // Handle dotted vs dashed versions (e.g., m3-1 -> m3.1, v4-1 -> v4.1)
  for (const k of [...tryKeys]) {
    if (/-(\d+)-(\d+)/.test(k)) tryKeys.push(k.replace(/-(\d+)-(\d+)/g, "-$1.$2"));
    if (/v(\d+)-(\d+)/.test(k)) tryKeys.push(k.replace(/v(\d+)-(\d+)/g, "v$1.$2"));
  }

  // Handle short/prefixed aliases observed in Kettu and Magpie models.dev
  for (const k of [...tryKeys]) {
    if (k === "gemini-helium" || k === "gemini-4-helium") {
      tryKeys.push("gemini-helium", "gemini-4-helium", "gemini-4-helium-eap");
    }
    if (k === "gemini-neon") tryKeys.push("gemini-4-neon");
    if (k === "gemini-carbon") tryKeys.push("gemini-4-carbon");
    if (k === "gemini-hydrogen") tryKeys.push("gemini-4-hydrogen");
  }

  let found = null;
  for (const k of tryKeys) {
    if (RAW_MODELS[k]) {
      found = RAW_MODELS[k];
      break;
    }
  }
  MODEL_PRICE_CACHE.set(key, found);
  return found;
}

export function rowCost(row) {
  if (typeof row.cost === "number" && Number.isFinite(row.cost) && row.cost >= 0) {
    return { cost: row.cost, priced: true };
  }
  const p = priceFor(row.model);
  if (!p) return { cost: 0, priced: false };
  const input = Number(row.input) || 0;
  const output = Number(row.output) || 0;
  const reasoning = Number(row.reasoning) || 0;
  const cacheRead = Number(row.cache_read) || 0;
  const cacheWrite = Number(row.cache_write) || 0;
  const cacheWrite1h = Number(row.cache_write_1h) || 0;
  const cw5m = Math.max(0, cacheWrite - cacheWrite1h);
  const cw1hRate = typeof p.cacheWrite1h === "number" ? p.cacheWrite1h : p.cacheWrite;
  const cost =
    input * (p.input || 0) +
    (output + reasoning) * (p.output || 0) +
    cacheRead * (p.cacheRead || 0) +
    cw5m * (p.cacheWrite || 0) +
    cacheWrite1h * (cw1hRate || 0);
  return { cost, priced: true };
}

function defaultKettuDbPaths() {
  const home = homedir();
  const list = [];
  if (process.env.KETTU_USAGE_DB) list.push(process.env.KETTU_USAGE_DB);
  if (process.platform === "darwin") {
    list.push(join(home, "Library", "Application Support", "Kettu", "state", "usage.db"));
  } else if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    list.push(join(appData, "Kettu", "state", "usage.db"));
  } else {
    const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
    list.push(join(xdg, "Kettu", "state", "usage.db"));
    list.push(join(home, ".kettu", "state", "usage.db"));
  }
  return list;
}

export function findKettuDb(customPath) {
  if (customPath && existsSync(customPath)) return customPath;
  for (const p of defaultKettuDbPaths()) {
    if (existsSync(p)) return p;
  }
  return null;
}

function readMagpieCurrency() {
  const home = homedir();
  const candidates = [
    join(home, ".config", "magpie", "settings.json"),
    join(home, "Library", "Application Support", "magpie", "settings.json"),
  ];
  for (const p of candidates) {
    try {
      const s = JSON.parse(readFileSync(p, "utf8"));
      let c = s?.currency;
      if (c === "provider") c = s?.totalCurrency;
      if (c === "cny" || c === "usd") return c;
    } catch {
      /* ignore */
    }
  }
  return "usd";
}

function readFxRate() {
  const home = homedir();
  const candidates = [
    join(home, ".cache", "magpie", "fxrate.json"),
    join(home, "Library", "Caches", "magpie", "fxrate.json"),
  ];
  for (const p of candidates) {
    try {
      const data = JSON.parse(readFileSync(p, "utf8"));
      if (typeof data?.rate === "number" && data.rate > 0) return data.rate;
    } catch {
      // ignore
    }
  }
  return 0;
}

const DTF_CACHE = new Map();
const DATE_HOUR_CACHE = new Map();

function formatDateInZone(ms, tz) {
  const key = tz || "";
  const halfHour = Math.floor(ms / 1800000);
  const cKey = `${key}|${halfHour}`;
  const hit = DATE_HOUR_CACHE.get(cKey);
  if (hit) return hit;

  let dtf = DTF_CACHE.get(key);
  if (!dtf) {
    try {
      dtf = new Intl.DateTimeFormat("en-CA", {
        timeZone: tz || undefined,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      dtf = null;
    }
    DTF_CACHE.set(key, dtf);
  }
  const d = new Date(ms);
  let out;
  if (dtf) {
    const parts = dtf.formatToParts(d);
    let y = "", m = "", day = "";
    for (const p of parts) {
      if (p.type === "year") y = p.value;
      else if (p.type === "month") m = p.value;
      else if (p.type === "day") day = p.value;
    }
    out = `${y}-${m}-${day}`;
  } else {
    const p = (n) => String(n).padStart(2, "0");
    out = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  // Cache half-hour slot only when start and end of the slot fall on the same date (safe across midnight/DST).
  if (dtf) {
    const startMs = halfHour * 1800000;
    const endMs = startMs + 1799999;
    const sp = dtf.format(new Date(startMs));
    const ep = dtf.format(new Date(endMs));
    if (sp === ep && /^\d{4}-\d{2}-\d{2}$/.test(sp)) {
      if (DATE_HOUR_CACHE.size > 50000) DATE_HOUR_CACHE.clear();
      DATE_HOUR_CACHE.set(cKey, out);
    }
  }
  return out;
}

function iconKeyForAgent(baseId) {
  if (ICONS[baseId]) return baseId;
  if (baseId.includes("claude")) return "claude-code";
  if (baseId.includes("codex")) return "codex";
  if (baseId.includes("antigravity")) return "antigravity";
  if (baseId.includes("gemini")) return "gemini";
  if (baseId.includes("deepseek")) return "deepseek";
  if (baseId.includes("omp")) return "omp";
  if (baseId.includes("opencode")) return "opencode";
  if (baseId.includes("pi")) return "pi";
  if (baseId.includes("zcode")) return "zcode";
  if (baseId === "chatgpt") return "openai";
  if (baseId === "magpie" || baseId === "memory" || baseId === "gateway") return "magpie";
  return "kettu";
}

function iconKeyForModel(model) {
  const m = String(model || "").toLowerCase();
  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || m.startsWith("o1") || m.startsWith("o3") || m.startsWith("o4")) return "openai";
  if (m.includes("gemini")) return "google";
  if (m.includes("deepseek")) return "deepseek";
  if (m.includes("grok")) return "grok";
  if (m.includes("kimi")) return "kimi";
  if (m.includes("minimax")) return "minimax";
  return "";
}

function displayAgentName(agentId, groupProfiles) {
  const raw = String(agentId || "");
  if (!raw) return "";
  const [base, profile] = raw.split("~");
  const baseName = AGENT_NAMES[base] || base;
  if (groupProfiles || !profile) return baseName;
  return `${baseName} (${profile})`;
}

// Determine which source to count per agent when source === "merged":
// mirror Kettu's own "computer" scope (prefer "log" when an agent has log rows, else "kettu").
function buildSourceFilter(db, sourceMode) {
  if (sourceMode === "kettu") return { mode: "kettu", logAgents: new Set() };
  if (sourceMode === "log") return { mode: "log", logAgents: new Set() };
  const rows = db.query("SELECT DISTINCT agent_id FROM usage WHERE source = 'log'").all();
  return { mode: "merged", logAgents: new Set(rows.map((r) => r.agent_id)) };
}

function shouldKeepRow(row, filter) {
  if (filter.mode === "kettu") return row.source === "kettu";
  if (filter.mode === "log") return row.source === "log";
  // merged: prefer log for agents that have imported logs, fallback to kettu for others
  if (filter.logAgents.has(row.agent_id)) return row.source === "log";
  return row.source === "kettu";
}

function emptyTotals() {
  return {
    calls: 0,
    errors: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    cost: 0,
    unpriced: 0,
    cacheUnknown: 0,
  };
}

function addTotals(target, row, pricedInfo) {
  target.calls += 1;
  if (row.error) target.errors += 1;
  target.input += Number(row.input) || 0;
  target.output += Number(row.output) || 0;
  target.cacheRead += Number(row.cache_read) || 0;
  target.cacheWrite += Number(row.cache_write) || 0;
  target.reasoning += Number(row.reasoning) || 0;
  if (pricedInfo.priced) target.cost += pricedInfo.cost;
  else target.unpriced += 1;
}

let cachedDb = { path: null, mtimeMs: 0, walMtimeMs: 0, data: null };

function loadRows(dbPath, tz, sourceMode) {
  let mtimeMs = 0;
  let walMtimeMs = 0;
  try {
    mtimeMs = statSync(dbPath).mtimeMs;
  } catch { /* ignore */ }
  try {
    walMtimeMs = statSync(`${dbPath}-wal`).mtimeMs;
  } catch { /* ignore */ }

  const key = `${dbPath}|${tz}|${sourceMode}`;
  if (
    cachedDb.path === key &&
    cachedDb.mtimeMs === mtimeMs &&
    cachedDb.walMtimeMs === walMtimeMs &&
    cachedDb.data
  ) {
    return cachedDb.data;
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const filter = buildSourceFilter(db, sourceMode);
    const allRows = db
      .query("SELECT source, agent_id, model, at, input, output, reasoning, cache_read, cache_write, cache_write_1h, cost FROM usage")
      .all();

    const byDate = new Map();
    const keptDates = [];
    for (const row of allRows) {
      if (!shouldKeepRow(row, filter)) continue;
      const d = formatDateInZone(Number(row.at) || 0, tz);
      const pricedInfo = rowCost(row);
      let dayBucket = byDate.get(d);
      if (!dayBucket) {
        dayBucket = { date: d, calls: 0, tokens: 0, cost: 0, rows: [] };
        byDate.set(d, dayBucket);
        keptDates.push(d);
      }
      dayBucket.calls += 1;
      dayBucket.tokens +=
        (Number(row.input) || 0) +
        (Number(row.output) || 0) +
        (Number(row.cache_read) || 0) +
        (Number(row.cache_write) || 0);
      if (pricedInfo.priced) dayBucket.cost += pricedInfo.cost;
      dayBucket.rows.push({ row, pricedInfo });
    }
    keptDates.sort();
    const data = { byDate, dates: keptDates, totalRows: allRows.length, logAgentsCount: filter.logAgents.size };
    cachedDb = { path: key, mtimeMs, walMtimeMs, data };
    return data;
  } finally {
    db.close();
  }
}

let cachedDirScan = { key: null, data: null };

function bucketRowsByDate(allRows, tz, meta = {}) {
  const byDate = new Map();
  const keptDates = [];
  for (const row of allRows) {
    const d = formatDateInZone(Number(row.at) || 0, tz);
    const pricedInfo = rowCost(row);
    let dayBucket = byDate.get(d);
    if (!dayBucket) {
      dayBucket = { date: d, calls: 0, tokens: 0, cost: 0, rows: [] };
      byDate.set(d, dayBucket);
      keptDates.push(d);
    }
    dayBucket.calls += 1;
    dayBucket.tokens +=
      (Number(row.input) || 0) +
      (Number(row.output) || 0) +
      (Number(row.cache_read) || 0) +
      (Number(row.cache_write) || 0);
    if (pricedInfo.priced) dayBucket.cost += pricedInfo.cost;
    dayBucket.rows.push({ row, pricedInfo });
  }
  keptDates.sort();
  return { byDate, dates: keptDates, totalRows: allRows.length, ...meta };
}

function fileSig(p) {
  try {
    const s = statSync(p);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "";
  }
}

function loadAllUnifiedRows(tz, dbPath) {
  const home = homedir();
  const resolvedDb = findKettuDb(dbPath);
  const sig = `${tz}|${fileSig(join(home, ".config/magpie/usage.jsonl"))}|${resolvedDb ? fileSig(resolvedDb) + fileSig(resolvedDb + "-wal") : ""}`;
  const dirRes = scanKettuAgentDirs({ includeDefaults: true });
  const key = `unified|${sig}|${dirRes.rows.length}`;
  if (cachedDirScan.key === key && cachedDirScan.data) {
    return cachedDirScan.data;
  }
  const gwRes = scanMagpieGateway({ includeArchive: true });
  let extraDbRows = [];
  if (resolvedDb) {
    const db = new Database(resolvedDb, { readonly: true });
    try {
      extraDbRows = db
        .query("SELECT source, agent_id, model, at, input, output, reasoning, cache_read, cache_write, cache_write_1h, cost FROM usage WHERE agent_id NOT LIKE 'antigravity%' AND agent_id NOT LIKE 'codex%' AND agent_id NOT LIKE 'claude%'")
        .all();
    } finally {
      db.close();
    }
  }
  const merged = mergeAllUsageRows(dirRes.rows, gwRes.rows, extraDbRows);
  const data = bucketRowsByDate(merged.rows, tz, {
    profiles: dirRes.profiles,
    mergeStats: merged.stats,
  });
  cachedDirScan = { key, data };
  return data;
}

function loadRowsFromDirs(tz, includeDefaults) {
  const res = scanKettuAgentDirs({ includeDefaults });
  const key = `dirs|${tz}|${includeDefaults}|${res.rows.length}|${res.profiles.map((p) => `${p.agentId}:${p.rows}`).join(",")}`;
  if (cachedDirScan.key === key && cachedDirScan.data) {
    return cachedDirScan.data;
  }
  const data = bucketRowsByDate(res.rows, tz, { profiles: res.profiles });
  cachedDirScan = { key, data };
  return data;
}

let cachedDeltaScan = { key: null, data: null };

function loadKettuIsolatedDeltaRows(tz) {
  const home = homedir();
  const dirRes = scanKettuAgentDirs({ includeDefaults: false });
  const liveSig = fileSig(join(home, ".config", "magpie", "usage.jsonl"));
  const archDir = join(home, ".config", "magpie", "usage-archive");
  let archSig = "";
  try {
    if (existsSync(archDir)) {
      archSig = fileSig(archDir);
    }
  } catch { /* ignore */ }
  const dirSig = dirRes.profiles.map((p) => `${p.agentId}:${p.files}:${p.rows}`).join(",");
  const key = `delta|${tz}|${liveSig}|${archSig}|${dirSig}`;
  if (cachedDeltaScan.key === key && cachedDeltaScan.data) {
    return cachedDeltaScan.data;
  }

  // Deduplicate Kettu isolated calls that were already routed through Magpie's gateway
  // (and therefore already counted in Magpie's official `usage:day` response).
  const gwRes = scanMagpieGateway({ includeArchive: true });
  const gwSig = new Map();
  for (let i = 0; i < gwRes.rows.length; i++) {
    const r = gwRes.rows[i];
    const base = String(r.agent_id || "").split("~")[0];
    const sig = `${base}|${(Number(r.input) || 0) + (Number(r.cache_read) || 0)}|${Number(r.output) || 0}`;
    gwSig.set(sig, (gwSig.get(sig) || 0) + 1);
  }

  const deltaRows = [];
  let dedupedViaGw = 0;
  for (let i = 0; i < dirRes.rows.length; i++) {
    const r = dirRes.rows[i];
    const base = String(r.agent_id || "").split("~")[0];
    const sig = `${base}|${(Number(r.input) || 0) + (Number(r.cache_read) || 0)}|${Number(r.output) || 0}`;
    const cnt = gwSig.get(sig) || 0;
    if (cnt > 0) {
      if (cnt === 1) gwSig.delete(sig);
      else gwSig.set(sig, cnt - 1);
      dedupedViaGw += 1;
      continue;
    }
    deltaRows.push(r);
  }

  const data = bucketRowsByDate(deltaRows, tz, {
    profiles: dirRes.profiles,
    deltaStats: {
      totalIsolated: dirRes.rows.length,
      dedupedViaGw,
      addedDelta: deltaRows.length,
    },
  });
  cachedDeltaScan = { key, data };
  return data;
}

export function queryKettuDelta({
  date = "",
  from = "",
  tz = "",
  groupProfiles = true,
} = {}) {
  const zone = tz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const today = formatDateInZone(Date.now(), zone);
  const endDate = date || today;
  const loaded = loadKettuIsolatedDeltaRows(zone);

  const firstDate = from === "all"
    ? (loaded.dates.find((d) => d <= endDate) || endDate)
    : (from || endDate);

  const totals = emptyTotals();
  const agentMap = new Map();
  const days = [];

  for (const d of loaded.dates) {
    if (d > endDate) break;
    const bucket = loaded.byDate.get(d);
    if (!bucket) continue;
    days.push({
      date: d,
      calls: bucket.calls,
      tokens: bucket.tokens,
      cost: bucket.cost,
    });
    if (d < firstDate) continue;
    for (const { row, pricedInfo } of bucket.rows) {
      addTotals(totals, row, pricedInfo);
      const rawId = String(row.agent_id || "");
      const baseId = rawId.split("~")[0];
      const keyId = groupProfiles ? baseId : rawId;
      let ag = agentMap.get(keyId);
      if (!ag) {
        ag = {
          id: keyId,
          name: displayAgentName(keyId, groupProfiles),
          icon: iconKeyForAgent(baseId),
          ...emptyTotals(),
          modelMap: new Map(),
        };
        agentMap.set(keyId, ag);
      }
      addTotals(ag, row, pricedInfo);
      const mName = String(row.model || "unknown").trim() || "unknown";
      let mod = ag.modelMap.get(mName);
      if (!mod) {
        mod = {
          model: mName,
          provider: row.provider || "",
          providerName: row.provider || "",
          icon: iconKeyForModel(mName),
          ...emptyTotals(),
        };
        ag.modelMap.set(mName, mod);
      }
      addTotals(mod, row, pricedInfo);
    }
  }

  const agents = [...agentMap.values()].map((ag) => {
    const models = [...ag.modelMap.values()].sort((a, b) => (b.cost - a.cost) || (b.calls - a.calls));
    const { modelMap, ...rest } = ag;
    return {
      ...rest,
      models,
    };
  }).sort((a, b) => (b.cost - a.cost) || (b.calls - a.calls));

  const icons = {};
  for (const ag of agents) {
    if (ag.icon && ICONS[ag.icon]) icons[ag.icon] = ICONS[ag.icon];
    for (const m of ag.models) {
      if (m.icon && ICONS[m.icon]) icons[m.icon] = ICONS[m.icon];
    }
  }

  return {
    from: firstDate,
    date: endDate,
    today,
    ...totals,
    agents,
    days,
    icons,
    _meta: {
      source: "kettu-delta",
      deltaStats: loaded.deltaStats,
      pricesAsOf: PRICES.asOf || "",
    },
  };
}

export function queryKettuSpan({
  dbPath,
  date = "",
  from = "",
  tz = "",
  source = "all",
  groupProfiles = true,
  currency = "usd",
} = {}) {
  const zone = tz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const today = formatDateInZone(Date.now(), zone);
  const endDate = date || today;

  let loaded;
  let resolvedDb = null;
  let modeUsed = source;

  if (source === "all") {
    resolvedDb = findKettuDb(dbPath);
    loaded = loadAllUnifiedRows(zone, dbPath);
  } else if (source === "kettu-dirs" || source === "all-dirs") {
    loaded = loadRowsFromDirs(zone, source === "all-dirs");
  } else {
    resolvedDb = findKettuDb(dbPath);
    if (!resolvedDb) {
      loaded = loadAllUnifiedRows(zone, dbPath);
      modeUsed = "all";
    } else {
      loaded = loadRows(resolvedDb, zone, source);
    }
  }

  const { byDate, dates } = loaded;

  const firstDate = from === "all" ? (dates[0] || endDate) : (from || endDate);

  const totals = emptyTotals();
  const agentMap = new Map();
  const days = [];

  for (const d of dates) {
    if (d > endDate) break;
    const b = byDate.get(d);
    days.push({ date: d, calls: b.calls, tokens: b.tokens, cost: b.cost });
    if (d < firstDate) continue;
    for (const { row, pricedInfo } of b.rows) {
      addTotals(totals, row, pricedInfo);
      const rawId = String(row.agent_id || "");
      const baseId = rawId.split("~")[0] || "";
      const keyId = groupProfiles ? baseId : rawId;
      let ag = agentMap.get(keyId);
      if (!ag) {
        ag = {
          id: keyId,
          name: displayAgentName(keyId, groupProfiles),
          icon: iconKeyForAgent(baseId),
          ...emptyTotals(),
          _models: new Map(),
        };
        agentMap.set(keyId, ag);
      }
      addTotals(ag, row, pricedInfo);
      const mName = normalizeModel(row.model) || row.model || "unknown";
      let mod = ag._models.get(mName);
      if (!mod) {
        mod = {
          model: mName,
          provider: "",
          providerName: "",
          icon: iconKeyForModel(mName),
          ...emptyTotals(),
        };
        ag._models.set(mName, mod);
      }
      addTotals(mod, row, pricedInfo);
    }
  }

  const byCost = (a, b) => (b.cost - a.cost) || ((b.input + b.output + b.cacheRead + b.cacheWrite) - (a.input + a.output + a.cacheRead + a.cacheWrite));
  const sortedAgents = [...agentMap.values()].sort(byCost).map((ag) => {
    const models = [...ag._models.values()].sort(byCost);
    const keepModels = models.slice(0, 12);
    const { _models, ...rest } = ag;
    return {
      ...rest,
      models: keepModels,
      ...(models.length > 12 ? { moreModels: models.length - 12 } : {}),
    };
  });

  const keepAgents = sortedAgents.slice(0, 12);
  const icons = {};
  for (const ag of keepAgents) {
    if (ag.icon && ICONS[ag.icon]) icons[ag.icon] = ICONS[ag.icon];
    for (const m of ag.models) {
      if (m.icon && ICONS[m.icon]) icons[m.icon] = ICONS[m.icon];
    }
  }

  const rate = readFxRate();
  const resolvedCurrency = currency === "cny" ? "cny" : currency === "usd" ? "usd" : readMagpieCurrency();
  return {
    from: firstDate,
    date: endDate,
    today,
    ...totals,
    agents: keepAgents,
    ...(sortedAgents.length > 12 ? { moreAgents: sortedAgents.length - 12 } : {}),
    days,
    icons,
    currency: resolvedCurrency,
    rate,
    zone,
    _meta: {
      source: modeUsed,
      groupProfiles,
      dbPath: resolvedDb,
      profilesCount: loaded.profiles ? loaded.profiles.length : undefined,
      mergeStats: loaded.mergeStats,
      pricesAsOf: PRICES.asOf || "",
    },
  };
}

let runningServer = null;

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin === "null" || !origin) {
    res.setHeader("Access-Control-Allow-Origin", "*");
  } else {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(req, res, status, obj) {
  setCorsHeaders(req, res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        rejectBody(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function serveStatic(res, relPath, port) {
  const clean = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const full = resolve(PAGE_DIR, clean);
  const rel = relative(PAGE_DIR, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    res.statusCode = 403;
    res.end("forbidden");
    return;
  }
  if (!existsSync(full) || statSync(full).isDirectory()) {
    res.statusCode = 404;
    res.end("not found");
    return;
  }
  const ext = extname(full).toLowerCase();
  res.statusCode = 200;
  res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", ext === ".html" ? "no-store" : "no-cache");
  if (ext === ".html") {
    const own = `http://127.0.0.1:${port} http://localhost:${port}`;
    res.setHeader(
      "Content-Security-Policy",
      `default-src 'self' ${own} data: blob:; script-src 'self' ${own} 'unsafe-inline'; style-src 'self' ${own} 'unsafe-inline'; img-src 'self' ${own} data: blob:; font-src 'self' ${own} data:; connect-src 'self' ${own}; frame-ancestors 'self' wails://localhost http://wails.localhost http://127.0.0.1:* http://localhost:*`,
    );
  }
  res.end(readFileSync(full));
}

export async function start(options = {}) {
  if (runningServer) return runningServer;
  const port = Number(options.port) > 0 ? Number(options.port) : 43839;

  const srv = createServer(async (req, res) => {
    const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    if (req.method === "OPTIONS") {
      setCorsHeaders(req, res);
      res.statusCode = 204;
      res.end();
      return;
    }
    if (u.pathname === "/api/health") {
      const dbPath = findKettuDb(options.dbPath);
      const scanned = scanKettuAgentDirs({ includeDefaults: true });
      sendJson(req, res, 200, {
        ok: true,
        kettuDbFound: Boolean(dbPath),
        kettuDbPath: dbPath,
        isolatedProfiles: scanned.profiles.filter((p) => p.kind === "kettu-isolated"),
        defaultProfiles: scanned.profiles.filter((p) => p.kind === "default"),
        pricesAsOf: PRICES.asOf || "",
      });
      return;
    }
    if (u.pathname === "/api/profiles") {
      const includeDefaults = u.searchParams.get("includeDefaults") === "1";
      const scanned = scanKettuAgentDirs({ includeDefaults });
      sendJson(req, res, 200, {
        root: scanned.root,
        profiles: scanned.profiles,
        totalRows: scanned.rows.length,
      });
      return;
    }
    if (u.pathname === "/api/options") {
      if (req.method === "POST") {
        try {
          const raw = await readBody(req, 128 * 1024);
          const next = JSON.parse(raw || "{}");
          if (typeof next !== "object" || next === null || Array.isArray(next)) {
            sendJson(req, res, 400, { error: "invalid options" });
            return;
          }
          writeSavedOptions(next);
          sendJson(req, res, 200, next);
        } catch (err) {
          sendJson(req, res, 400, { error: err.message || String(err) });
        }
        return;
      }
      sendJson(req, res, 200, readSavedOptions());
      return;
    }
    if (u.pathname === "/api/kettu-delta") {
      try {
        const date = u.searchParams.get("date") || "";
        const from = u.searchParams.get("from") || "";
        const tz = u.searchParams.get("tz") || "";
        const groupProfiles = u.searchParams.has("groupProfiles")
          ? u.searchParams.get("groupProfiles") !== "0" && u.searchParams.get("groupProfiles") !== "false"
          : options.groupProfiles !== false;
        sendJson(req, res, 200, queryKettuDelta({ date, from, tz, groupProfiles }));
      } catch (err) {
        sendJson(req, res, 500, {
          error: err.message || String(err),
          code: err.code || "ERR",
        });
      }
      return;
    }
    if (u.pathname === "/api/day") {
      try {
        const date = u.searchParams.get("date") || "";
        const from = u.searchParams.get("from") || "";
        const tz = u.searchParams.get("tz") || "";
        const source = u.searchParams.get("source") || options.source || "all";
        const groupProfiles = u.searchParams.has("groupProfiles")
          ? u.searchParams.get("groupProfiles") !== "0" && u.searchParams.get("groupProfiles") !== "false"
          : options.groupProfiles !== false;
        const currency = u.searchParams.get("currency") || "auto";
        const result = queryKettuSpan({
          dbPath: options.dbPath,
          date,
          from,
          tz,
          source,
          groupProfiles,
          currency,
        });
        sendJson(req, res, 200, result);
      } catch (err) {
        sendJson(req, res, err.code === "KETTU_DB_NOT_FOUND" ? 404 : 500, {
          error: err.message || String(err),
          code: err.code || "ERR",
        });
      }
      return;
    }
    if (u.pathname === "/" || u.pathname === "/card.html") {
      serveStatic(res, "card.html", port);
      return;
    }
    serveStatic(res, u.pathname.slice(1), port);
  });

  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve());
  });
  runningServer = srv;
  return srv;
}

export const KettuDayCard = async (input, options) => {
  if (input?.project?.id && input.project.id !== "magpie") return {};
  try {
    await start(options || {});
  } catch (err) {
    console.error("[magpie-kettu-day-card]", err?.message || err);
  }
  return {};
};

export default {
  id: "magpie-kettu-day-card",
  async server(input, options) {
    return KettuDayCard(input, options);
  },
};
