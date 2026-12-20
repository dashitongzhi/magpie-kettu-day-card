import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Directly scans Kettu's isolated multi-profile agent directories under ~/.kettu/agents/*
 * (matching the upstream Magpie #10765 patch in internal/sessions/kettu_homes.go):
 *   - antigravity~<slug>/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl
 *   - codex~<slug>/{sessions,archived_sessions}/.../rollout-*.jsonl
 *   - claude-code~<slug> (or claude~<slug>)/projects/<proj>/*.jsonl (incl. subagents)
 *
 * Strictly read-only: only reads token counts, timestamps, model names, and session IDs.
 * Never reads conversation text, credentials, or auth files.
 */

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function listDirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function statSafe(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function kettuAgentsRoot(customRoot) {
  if (customRoot) return customRoot;
  return join(homedir(), ".kettu", "agents");
}

function walkFiles(dir, predicate, maxDepth = 6, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  for (const ent of listDirSafe(dir)) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walkFiles(full, predicate, maxDepth, depth + 1, out);
    } else if (ent.isFile() && predicate(ent.name, full)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Parses a Codex rollout JSONL file and emits per-request token deltas.
 * Mirrors Codex's running-total format (event_msg.token_count).
 */
function parseCodexRollout(filePath, agentId, emitRow) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  let model = "";
  let prevTotal = null;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || (line.indexOf('"turn_context"') === -1 && line.indexOf('"token_count"') === -1)) {
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === "turn_context") {
      const m = obj.payload?.model;
      if (typeof m === "string" && m.trim()) model = m.trim();
      continue;
    }
    if (obj.type === "event_msg" && obj.payload?.type === "token_count") {
      const info = obj.payload?.info;
      if (!info) continue;
      let delta = null;
      const last = info.last_token_usage;
      const tot = info.total_token_usage;
      if (last && typeof last === "object") {
        delta = {
          input: Number(last.input_tokens) || 0,
          cached: Number(last.cached_input_tokens) || 0,
          cacheWrite: Number(last.cache_write_input_tokens) || 0,
          output: Number(last.output_tokens) || 0,
          reasoning: Number(last.reasoning_output_tokens) || 0,
        };
      } else if (tot && typeof tot === "object") {
        const cur = {
          input: Number(tot.input_tokens) || 0,
          cached: Number(tot.cached_input_tokens) || 0,
          cacheWrite: Number(tot.cache_write_input_tokens) || 0,
          output: Number(tot.output_tokens) || 0,
          reasoning: Number(tot.reasoning_output_tokens) || 0,
        };
        if (prevTotal) {
          delta = {
            input: Math.max(0, cur.input - prevTotal.input),
            cached: Math.max(0, cur.cached - prevTotal.cached),
            cacheWrite: Math.max(0, cur.cacheWrite - prevTotal.cacheWrite),
            output: Math.max(0, cur.output - prevTotal.output),
            reasoning: Math.max(0, cur.reasoning - prevTotal.reasoning),
          };
        } else {
          delta = cur;
        }
        prevTotal = cur;
      }
      if (!delta) continue;
      // Codex input_tokens includes cached_input_tokens and cache_write_input_tokens
      const nonCachedInput = Math.max(0, delta.input - delta.cached - delta.cacheWrite);
      if (nonCachedInput === 0 && delta.cached === 0 && delta.cacheWrite === 0 && delta.output === 0) {
        continue;
      }
      const at = Date.parse(obj.timestamp || "") || 0;
      if (!at) continue;
      emitRow({
        source: "kettu-dir",
        agent_id: agentId,
        model: model || "unknown",
        at,
        input: nonCachedInput,
        // Codex output_tokens already includes reasoning_output_tokens
        output: delta.output,
        reasoning: 0,
        cache_read: delta.cached,
        cache_write: delta.cacheWrite,
        cache_write_1h: 0,
        cost: null,
      });
    }
  }
}

/**
 * Parses an Antigravity CLI transcript_full.jsonl file (reads only MODEL steps with token fields).
 */
function parseAgyTranscript(filePath, agentId, emitRow) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.indexOf("_tokens\"") === -1) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.source !== "MODEL") continue;
    const inp = Number(obj.input_tokens);
    const out = Number(obj.output_tokens);
    const cr = Number(obj.cache_read_tokens);
    if (!Number.isFinite(inp) && !Number.isFinite(out) && !Number.isFinite(cr)) continue;
    const input = Math.max(0, inp || 0);
    const output = Math.max(0, out || 0);
    const cacheRead = Math.max(0, cr || 0);
    if (input === 0 && output === 0 && cacheRead === 0) continue;
    const at = Date.parse(obj.created_at || "") || 0;
    if (!at) continue;
    const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : "unknown";
    emitRow({
      source: "kettu-dir",
      agent_id: agentId,
      model,
      at,
      input,
      output,
      reasoning: 0,
      cache_read: cacheRead,
      cache_write: 0,
      cache_write_1h: 0,
      cost: null,
    });
  }
}

/**
 * Parses a Claude Code session JSONL file, deduplicating streaming lines by message.id.
 */
function parseClaudeLog(filePath, agentId, emitRow) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  const byMsg = new Map();
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.indexOf('"usage"') === -1) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type !== "assistant") continue;
    const usage = obj.message?.usage;
    if (!usage || typeof usage !== "object") continue;
    const at = Date.parse(obj.timestamp || "") || 0;
    if (!at) continue;
    const msgId = typeof obj.message?.id === "string" && obj.message.id ? obj.message.id : `${filePath}:${i}`;
    const cw = Number(usage.cache_creation_input_tokens) || 0;
    const cw1h = Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0;
    const row = {
      source: "kettu-dir",
      agent_id: agentId,
      model: typeof obj.message?.model === "string" ? obj.message.model : "unknown",
      at,
      input: Math.max(0, Number(usage.input_tokens) || 0),
      output: Math.max(0, Number(usage.output_tokens) || 0),
      reasoning: 0,
      cache_read: Math.max(0, Number(usage.cache_read_input_tokens) || 0),
      cache_write: Math.max(0, cw),
      cache_write_1h: Math.max(0, cw1h),
      cost: null,
    };
    const prev = byMsg.get(msgId);
    if (!prev || row.output >= prev.output) {
      byMsg.set(msgId, row);
    }
  }
  for (const row of byMsg.values()) {
    if (row.input === 0 && row.output === 0 && row.cache_read === 0 && row.cache_write === 0) continue;
    emitRow(row);
  }
}

/**
 * Discovers all isolated Kettu agent profile directories and default directories.
 */
export function discoverKettuHomes(customRoot) {
  const root = kettuAgentsRoot(customRoot);
  const home = homedir();
  const seen = new Set();
  const profiles = [];

  const register = (agentId, harness, dir, kind) => {
    const real = safeRealpath(dir);
    if (seen.has(real)) return false;
    seen.add(real);
    profiles.push({ agentId, harness, dir, kind });
    return true;
  };

  // Mark default CLI homes first so symlinked Kettu profiles pointing back to default aren't double-counted
  const defaultCodex = join(home, ".codex");
  const defaultAgy = join(home, ".gemini", "antigravity-cli");
  const defaultClaude = join(home, ".claude");
  const defaults = new Set([
    safeRealpath(defaultCodex),
    safeRealpath(defaultAgy),
    safeRealpath(defaultClaude),
  ]);

  if (existsSync(root)) {
    for (const ent of listDirSafe(root)) {
      const name = ent.name;
      const full = join(root, name);
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      if (name.startsWith("antigravity~") && name.length > "antigravity~".length) {
        const agyDir = join(full, ".gemini", "antigravity-cli");
        if (existsSync(join(agyDir, "brain")) && !defaults.has(safeRealpath(agyDir))) {
          register(name, "antigravity", agyDir, "kettu-isolated");
        }
      } else if (name.startsWith("codex~") && name.length > "codex~".length) {
        if ((existsSync(join(full, "sessions")) || existsSync(join(full, "archived_sessions"))) && !defaults.has(safeRealpath(full))) {
          register(name, "codex", full, "kettu-isolated");
        }
      } else if (
        (name.startsWith("claude-code~") && name.length > "claude-code~".length) ||
        (name.startsWith("claude~") && name.length > "claude~".length)
      ) {
        if (existsSync(join(full, "projects")) && !defaults.has(safeRealpath(full))) {
          const normId = name.startsWith("claude~") ? `claude-code~${name.slice("claude~".length)}` : name;
          register(normId, "claude-code", full, "kettu-isolated");
        }
      }
    }
  }

  // Default dirs are also tracked separately (only used when user chooses "含默认目录" mode or standalone)
  if (existsSync(join(defaultAgy, "brain"))) {
    register("antigravity", "antigravity", defaultAgy, "default");
  }
  if (existsSync(join(defaultCodex, "sessions")) || existsSync(join(defaultCodex, "archived_sessions"))) {
    register("codex", "codex", defaultCodex, "default");
  }
  if (existsSync(join(defaultClaude, "projects"))) {
    register("claude-code", "claude-code", defaultClaude, "default");
  }

  return { root, profiles };
}

// Per-file incremental cache keyed by file path + mtimeMs + size
const fileRowCache = new Map();

function readCachedFile(filePath, parser, agentId) {
  const st = statSafe(filePath);
  if (!st || !st.isFile()) return [];
  const cached = fileRowCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.agentId === agentId) {
    return cached.rows;
  }
  const rows = [];
  parser(filePath, agentId, (r) => rows.push(r));
  fileRowCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, agentId, rows });
  return rows;
}

/**
 * Scans ~/.kettu/agents/* (and optionally default CLI dirs) and returns raw usage rows.
 * Only parses files that have changed since last scan.
 */
export function scanKettuAgentDirs({ customRoot, includeDefaults = false } = {}) {
  const { root, profiles } = discoverKettuHomes(customRoot);
  const selected = includeDefaults ? profiles : profiles.filter((p) => p.kind === "kettu-isolated");
  const rows = [];
  const summary = [];
  const seenFiles = new Set();

  for (const p of selected) {
    let files = [];
    let parser = null;
    if (p.harness === "antigravity") {
      const brainDir = join(p.dir, "brain");
      for (const ent of listDirSafe(brainDir)) {
        if (!ent.isDirectory()) continue;
        const tf = join(brainDir, ent.name, ".system_generated", "logs", "transcript_full.jsonl");
        if (existsSync(tf)) files.push(tf);
      }
      parser = parseAgyTranscript;
    } else if (p.harness === "codex") {
      const sessDir = join(p.dir, "sessions");
      const archDir = join(p.dir, "archived_sessions");
      if (existsSync(sessDir)) walkFiles(sessDir, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), 5, 0, files);
      if (existsSync(archDir)) walkFiles(archDir, (name) => name.startsWith("rollout-") && name.endsWith(".jsonl"), 5, 0, files);
      parser = parseCodexRollout;
    } else if (p.harness === "claude-code") {
      const projDir = join(p.dir, "projects");
      if (existsSync(projDir)) walkFiles(projDir, (name) => name.endsWith(".jsonl"), 5, 0, files);
      parser = parseClaudeLog;
    }

    let profileRows = 0;
    for (const f of files) {
      const real = safeRealpath(f);
      if (seenFiles.has(real)) continue;
      seenFiles.add(real);
      const fr = readCachedFile(f, parser, p.agentId);
      profileRows += fr.length;
      for (let i = 0; i < fr.length; i++) rows.push(fr[i]);
    }
    summary.push({
      agentId: p.agentId,
      harness: p.harness,
      kind: p.kind,
      dir: p.dir,
      files: files.length,
      rows: profileRows,
    });
  }

  return { root, profiles: summary, rows };
}
