import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

/**
 * Reads Magpie's local gateway usage logs:
 *   - ~/.config/magpie/usage.jsonl (live)
 *   - ~/.config/magpie/usage-archive/usage-*.jsonl.gz (rotated archives)
 *
 * Strictly read-only: extracts only timestamps, agent/model/provider names, token counts,
 * and reported cost/errors. Never reads prompts, completions, keys, or account emails.
 */

function statSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function listDirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function normalizeGatewayAgent(raw) {
  const a = String(raw || "").trim().toLowerCase();
  if (!a) return "gateway";
  if (a === "claude" || a === "claude-code" || a === "claudecode") return "claude-code";
  if (a === "agy" || a === "antigravity" || a === "antigravity-cli") return "antigravity";
  if (a === "codex" || a === "codex-cli") return "codex";
  if (a === "pi" || a === "pi-coding-agent") return "pi";
  if (a === "omp") return "omp";
  if (a === "opencode") return "opencode";
  if (a === "zcode") return "zcode";
  if (a === "magpie" || a === "memory") return a;
  if (a === "chatgpt") return "chatgpt";
  if (a === "python-urllib") return "python";
  return a;
}

function parseGatewayLines(text, emitRow) {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.indexOf('"in"') === -1) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.kind === "mcp" || obj.operation === "execute_tool") continue;
    const inp = Math.max(0, Number(obj.in) || 0);
    const out = Math.max(0, Number(obj.out) || 0);
    const cr = Math.max(0, Number(obj.cache_read) || 0);
    const cw = Math.max(0, Number(obj.cache_write) || 0);
    const isErr = Boolean(obj.err) || (typeof obj.status === "number" && obj.status >= 400);
    if (inp === 0 && out === 0 && cr === 0 && cw === 0 && !isErr) continue;
    const at = Date.parse(obj.t || "") || 0;
    if (!at) continue;
    const cost = typeof obj.cost === "number" && Number.isFinite(obj.cost) && obj.cost > 0 ? obj.cost : null;
    emitRow({
      source: "magpie-gw",
      agent_id: normalizeGatewayAgent(obj.agent),
      provider: typeof obj.provider === "string" ? obj.provider : "",
      model: typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : (typeof obj.served === "string" ? obj.served.trim() : "unknown"),
      at,
      input: inp,
      output: out,
      reasoning: 0,
      cache_read: cr,
      cache_write: cw,
      cache_write_1h: 0,
      cost,
      error: isErr ? 1 : 0,
    });
  }
}

const fileCache = new Map();

function readLiveJsonl(filePath) {
  const st = statSafe(filePath);
  if (!st || !st.isFile()) return [];
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.rows;
  let content = "";
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const rows = [];
  parseGatewayLines(content, (r) => rows.push(r));
  fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, rows });
  return rows;
}

function readArchiveGz(filePath) {
  const st = statSafe(filePath);
  if (!st || !st.isFile()) return [];
  const cached = fileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.rows;
  let content = "";
  try {
    content = gunzipSync(readFileSync(filePath)).toString("utf8");
  } catch {
    return [];
  }
  const rows = [];
  parseGatewayLines(content, (r) => rows.push(r));
  fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, rows });
  return rows;
}

export function scanMagpieGateway({ includeArchive = true } = {}) {
  const base = join(homedir(), ".config", "magpie");
  const liveFile = join(base, "usage.jsonl");
  const archiveDir = join(base, "usage-archive");
  const rows = [];
  let files = 0;

  if (includeArchive && existsSync(archiveDir)) {
    for (const ent of listDirSafe(archiveDir)) {
      if (!ent.isFile() || !ent.name.endsWith(".jsonl.gz")) continue;
      files += 1;
      const ar = readArchiveGz(join(archiveDir, ent.name));
      for (let i = 0; i < ar.length; i++) rows.push(ar[i]);
    }
  }
  if (existsSync(liveFile)) {
    files += 1;
    const lr = readLiveJsonl(liveFile);
    for (let i = 0; i < lr.length; i++) rows.push(lr[i]);
  }
  return { base, files, rows };
}

/**
 * Merges CLI directory rows (Kettu isolated + default CLI dirs) with Magpie gateway rows,
 * deduplicating overlapping calls by exact (in + cache_read, out) signature within the same agent family
 * (so a Codex call routed through Magpie gateway is counted once, while direct CLI calls and
 * Magpie-only calls like memory/magpie/ChatGPT/armor/Python are all preserved).
 */
export function mergeAllUsageRows(cliRows, gwRows, extraDbRows = []) {
  const merged = [];
  // Index CLI rows by baseAgent|promptTotal|out so gateway rows matching an already-recorded CLI call are skipped
  const cliSig = new Map();
  const seenKey = new Set();

  for (let i = 0; i < cliRows.length; i++) {
    const r = cliRows[i];
    const base = String(r.agent_id || "").split("~")[0];
    const sig = `${base}|${(Number(r.input) || 0) + (Number(r.cache_read) || 0)}|${Number(r.output) || 0}`;
    cliSig.set(sig, (cliSig.get(sig) || 0) + 1);
    merged.push(r);
    // Secondary loose key for deduping Kettu usage.db rows from agents without CLI dirs (omp/deepseek/zcode)
    seenKey.add(`${base}|${Math.floor((Number(r.at) || 0) / 5000)}|${Number(r.input) || 0}|${Number(r.output) || 0}`);
  }

  let gwAdded = 0;
  let gwDeduped = 0;
  for (let i = 0; i < gwRows.length; i++) {
    const g = gwRows[i];
    const base = String(g.agent_id || "").split("~")[0];
    // For Codex/Claude/Antigravity, match against CLI rows to prevent double-counting gateway-routed CLI calls
    if (base === "codex" || base === "claude-code" || base === "antigravity") {
      const sig = `${base}|${(Number(g.input) || 0) + (Number(g.cache_read) || 0)}|${Number(g.output) || 0}`;
      const count = cliSig.get(sig) || 0;
      if (count > 0) {
        cliSig.set(sig, count - 1);
        gwDeduped += 1;
        continue;
      }
    }
    merged.push(g);
    gwAdded += 1;
  }

  // Add Kettu usage.db rows for harnesses whose logs aren't covered by CLI dirs or gateway (e.g. omp, deepseek, zcode)
  const dirAgents = new Set(["antigravity", "codex", "claude-code"]);
  let dbAdded = 0;
  for (let i = 0; i < extraDbRows.length; i++) {
    const d = extraDbRows[i];
    const base = String(d.agent_id || "").split("~")[0];
    if (dirAgents.has(base)) continue;
    const lk = `${base}|${Math.floor((Number(d.at) || 0) / 5000)}|${Number(d.input) || 0}|${Number(d.output) || 0}`;
    if (seenKey.has(lk)) continue;
    seenKey.add(lk);
    merged.push(d);
    dbAdded += 1;
  }

  return { rows: merged, stats: { cli: cliRows.length, gwAdded, gwDeduped, dbAdded } };
}
