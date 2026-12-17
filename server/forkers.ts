import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface NativeForkResult {
  importSessionId: string;
  keptTurns: number;
  totalTurns: number;
}

export interface NativeCutoffHint {
  targetText?: string;
  targetMessageId?: string;
  expectedSegmentTurns?: number;
  overrideSourceFile?: string;
}

export interface NativeTurnDescriptor {
  id?: string;
  text?: string;
}

export interface AgentPersistenceLike {
  provider?: string | null;
  sessionId?: string | null;
  nativeHandle?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Extracts the raw provider session UUID from Paseo's persistence snapshot. */
export function extractRawSessionId(
  provider: string,
  persistence: AgentPersistenceLike | null | undefined,
): string | null {
  if (!persistence) return null;
  if (provider === "antigravity") {
    const meta = persistence.metadata as
      | { pluginProviderPersistence?: { data?: { sessionId?: unknown; conversationId?: unknown } } }
      | null
      | undefined;
    const fromMeta =
      meta?.pluginProviderPersistence?.data?.sessionId ??
      meta?.pluginProviderPersistence?.data?.conversationId;
    if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim();
    const raw = persistence.sessionId;
    if (typeof raw === "string" && raw.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(raw.slice("plugin:".length)) as {
          data?: { sessionId?: unknown; conversationId?: unknown };
        };
        const sid = parsed.data?.sessionId ?? parsed.data?.conversationId;
        if (typeof sid === "string" && sid.trim()) return sid.trim();
      } catch {
        // Fall through to raw string check.
      }
    }
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }
  const sid = persistence.sessionId ?? persistence.nativeHandle;
  return typeof sid === "string" && sid.trim() ? sid.trim() : null;
}

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

export function resolveCutoff(
  totalTurns: number,
  cutoffTurn?: number,
  nativeTurns?: readonly NativeTurnDescriptor[],
  hint?: NativeCutoffHint,
): number {
  if (totalTurns <= 0) {
    throw new Error("Source session has no user turns to fork.");
  }
  if (cutoffTurn === undefined) return totalTurns;
  if (cutoffTurn < 1) {
    throw new Error(`Turn ${cutoffTurn} is out of range (session has ${totalTurns} turn${totalTurns === 1 ? "" : "s"}).`);
  }

  // When timeline turn count differs from the provider's native turn count (e.g. chunked replay,
  // rejected/rate-limited turns, or steered coalescing), align by message ID or text first.
  const countMismatched =
    hint?.expectedSegmentTurns !== undefined && hint.expectedSegmentTurns !== totalTurns;

  if ((countMismatched || cutoffTurn > totalTurns) && nativeTurns && nativeTurns.length === totalTurns) {
    if (hint?.targetMessageId) {
      const byId = nativeTurns.findIndex((t) => t.id === hint.targetMessageId);
      if (byId !== -1) return byId + 1;
    }
    const targetNorm = normalizeMatchText(hint?.targetText);
    if (targetNorm.length > 0) {
      let bestIdx = -1;
      let bestDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < nativeTurns.length; i += 1) {
        const nativeNorm = normalizeMatchText(nativeTurns[i]!.text);
        if (!nativeNorm) continue;
        const matched =
          nativeNorm === targetNorm ||
          (targetNorm.length >= 12 && nativeNorm.includes(targetNorm)) ||
          (nativeNorm.length >= 12 && targetNorm.includes(nativeNorm));
        if (!matched) continue;
        const dist = Math.abs(i + 1 - cutoffTurn);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1) return bestIdx + 1;
    }
  }

  if (cutoffTurn > totalTurns) {
    // Only clamp when callers already validated cutoff against Paseo's timeline segment; explicit
    // out-of-range calls without expectedSegmentTurns still fail fast.
    if (hint?.expectedSegmentTurns !== undefined) {
      return totalTurns;
    }
    throw new Error(`Turn ${cutoffTurn} is out of range (session has ${totalTurns} turn${totalTurns === 1 ? "" : "s"}).`);
  }
  return cutoffTurn;
}

function replaceFixedLengthBytes(
  source: Uint8Array,
  replacements: ReadonlyArray<readonly [Buffer, Buffer]>,
): Uint8Array | null {
  let buf: Buffer | null = null;
  for (const [needle, target] of replacements) {
    if (needle.length === 0 || needle.length !== target.length) continue;
    const current = buf ?? Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    let idx = current.indexOf(needle);
    if (idx === -1) continue;
    if (!buf) buf = Buffer.from(source);
    while (idx !== -1) {
      target.copy(buf, idx);
      idx = buf.indexOf(needle, idx + target.length);
    }
  }
  return buf;
}

// ============================================================================
// Antigravity (SQLite conversation DB in ~/.gemini/antigravity-cli/conversations)
// ============================================================================

export async function forkAntigravitySession(
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  const baseDir = path.join(homedir(), ".gemini", "antigravity-cli");
  const convDir = path.join(baseDir, "conversations");
  const srcDb =
    hint?.overrideSourceFile && existsSync(hint.overrideSourceFile)
      ? hint.overrideSourceFile
      : path.join(convDir, `${sourceSessionId}.db`);
  if (!existsSync(srcDb)) {
    throw new Error(`Antigravity conversation DB not found: ${srcDb}`);
  }

  const newSessionId = randomUUID();
  const newTrajId = randomUUID();
  const dstDb = path.join(convDir, `${newSessionId}.db`);
  const createdFiles = [dstDb, `${dstDb}-wal`, `${dstDb}-shm`];

  try {
    await copyFile(srcDb, dstDb);
    for (const ext of ["-wal", "-shm"]) {
      if (existsSync(`${srcDb}${ext}`)) {
        await copyFile(`${srcDb}${ext}`, `${dstDb}${ext}`);
      }
    }

    const db = new DatabaseSync(dstDb);
    let keptTurns = 0;
    let totalTurns = 0;
      let cascadeId = sourceSessionId;
      const discoveredUploadDirs = new Set<string>([
        path.join(baseDir, "brain", sourceSessionId, ".user_uploaded"),
      ]);
      try {
        const metaRow = db
          .prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1")
          .get() as { trajectory_id: string; cascade_id: string } | undefined;
        if (!metaRow) {
          throw new Error("Antigravity DB is missing trajectory_meta.");
        }
        cascadeId = metaRow.cascade_id;

        const userRows = db
          .prepare("SELECT idx, step_payload AS data FROM steps WHERE step_type = 14 ORDER BY idx ASC")
          .all() as Array<{ idx: number; data: Uint8Array | null }>;
        totalTurns = userRows.length;
        const nativeTurns: NativeTurnDescriptor[] = userRows.map((row) => ({
          text: row.data
            ? Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength)
                .toString("utf8")
                .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ")
            : "",
        }));
        keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);

        if (keptTurns < totalTurns) {
          const cutIdx = userRows[keptTurns]!.idx;
          db.prepare("DELETE FROM steps WHERE idx >= ?").run(cutIdx);
          const plannerRow = db
            .prepare("SELECT count(*) AS cnt FROM steps WHERE step_type = 15")
            .get() as { cnt: number };
          db.prepare("DELETE FROM gen_metadata WHERE idx >= ?").run(plannerRow.cnt);
          db.prepare("DELETE FROM executor_metadata WHERE idx >= ?").run(keptTurns);
          db.prepare("DELETE FROM parent_references WHERE idx >= ?").run(cutIdx);
          db.prepare("DELETE FROM battle_mode_infos WHERE idx >= ?").run(cutIdx);
        }

        // Discover any .user_uploaded directories referenced by kept user steps (including shadow AGY homes).
        const idPattern = [metaRow.cascade_id, sourceSessionId]
          .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)
          .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|");
        if (idPattern) {
          const uploadDirRe = new RegExp(
            `(?:[A-Za-z]:)?[\\\\/][^\\x00-\\x1f"'<>]*[\\\\/]brain[\\\\/](?:${idPattern})[\\\\/]\\.user_uploaded`,
            "g",
          );
          const keptUserBlobs = db
            .prepare("SELECT step_payload AS data FROM steps WHERE step_type = 14 AND step_payload IS NOT NULL")
            .all() as Array<{ data: Uint8Array }>;
          for (const row of keptUserBlobs) {
            const latin1 = Buffer.from(
              row.data.buffer,
              row.data.byteOffset,
              row.data.byteLength,
            ).toString("latin1");
            const matches = latin1.match(uploadDirRe);
            if (matches) {
              for (const m of matches) discoveredUploadDirs.add(m);
            }
          }
        }

        db.prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?").run(
          newTrajId,
          newSessionId,
        );

        // Same 36-byte ASCII UUID length keeps protobuf wire framing valid.
        const replacements: Array<[Buffer, Buffer]> = [
          [Buffer.from(metaRow.cascade_id, "utf8"), Buffer.from(newSessionId, "utf8")],
          [Buffer.from(metaRow.trajectory_id, "utf8"), Buffer.from(newTrajId, "utf8")],
        ];

        const rewriteBlobColumn = (table: string, pkCol: string, blobCol: string) => {
          const rows = db
            .prepare(`SELECT ${pkCol} AS pk, ${blobCol} AS data FROM ${table} WHERE ${blobCol} IS NOT NULL`)
            .all() as Array<{ pk: string | number; data: Uint8Array }>;
          const update = db.prepare(`UPDATE ${table} SET ${blobCol} = ? WHERE ${pkCol} = ?`);
          for (const row of rows) {
            const next = replaceFixedLengthBytes(row.data, replacements);
            if (next) update.run(next, row.pk);
          }
        };

        rewriteBlobColumn("trajectory_metadata_blob", "id", "data");
        rewriteBlobColumn("steps", "idx", "step_payload");
        rewriteBlobColumn("steps", "idx", "metadata");

        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }

      // Preserve uploaded images referenced by steps in both default and shadow Antigravity brain dirs.
      for (const srcUploads of discoveredUploadDirs) {
        if (!existsSync(srcUploads)) continue;
        const dstUploads = srcUploads
          .replaceAll(cascadeId, newSessionId)
          .replaceAll(sourceSessionId, newSessionId);
        if (dstUploads === srcUploads) continue;
        await mkdir(path.dirname(dstUploads), { recursive: true });
        await cp(srcUploads, dstUploads, { recursive: true }).catch(() => undefined);
      }

    const importSessionId = `plugin:${JSON.stringify({
      version: 1,
      data: { sessionId: newSessionId },
    })}`;
    return { importSessionId, keptTurns, totalTurns };
  } catch (error) {
    for (const filePath of createdFiles) {
      await rm(filePath, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}

// ============================================================================
// Pi (JSONL session tree in ~/.pi/agent/sessions)
// ============================================================================

export async function findPiSessionFile(
  sessionId: string,
  nativeHandle?: string | null,
): Promise<string> {
  if (nativeHandle && existsSync(nativeHandle)) return nativeHandle;
  const piBase = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
  const sessionsRoot = path.join(piBase, "sessions");
  if (!existsSync(sessionsRoot)) {
    throw new Error(`Pi sessions directory not found: ${sessionsRoot}`);
  }
  const suffix = `_${sessionId}.jsonl`;
  const dirs = await readdir(sessionsRoot, { withFileTypes: true });
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const sub = path.join(sessionsRoot, dir.name);
    const files = await readdir(sub);
    const match = files.find((name) => name.endsWith(suffix) || name === `${sessionId}.jsonl`);
    if (match) return path.join(sub, match);
  }
  throw new Error(`Pi session file not found for session ${sessionId}`);
}

function extractPiEntryText(entry: Record<string, unknown>): string {
  const msg = entry.message as { content?: unknown } | undefined;
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content
      .filter((b): b is { type?: unknown; text: string } => typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

export async function forkPiSession(
  sourceSessionId: string,
  nativeHandle: string | null | undefined,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  const liveFile = await findPiSessionFile(sourceSessionId, nativeHandle);
  const sourceFile =
    hint?.overrideSourceFile && existsSync(hint.overrideSourceFile)
      ? hint.overrideSourceFile
      : liveFile;
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  if (lines.length === 0) {
    throw new Error(`Pi session file is empty: ${sourceFile}`);
  }

  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const header = entries[0]!;
  // Pi stores sessions as a parentId tree; walk the active branch from the last entry back to root
  // so dead/rewound branches do not throw off turn numbering or become the resumed leaf.
  const byId = new Map<string, Record<string, unknown>>();
  for (let i = 1; i < entries.length; i += 1) {
    const id = entries[i]!.id;
    if (typeof id === "string") byId.set(id, entries[i]!);
  }

  let activeBranch: Record<string, unknown>[];
  const lastEntry = entries[entries.length - 1]!;
  if (entries.length > 1 && typeof lastEntry.id === "string") {
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cur: Record<string, unknown> | undefined = lastEntry;
    while (cur) {
      const id = typeof cur.id === "string" ? cur.id : null;
      if (id && seen.has(id)) break;
      if (id) seen.add(id);
      chain.push(cur);
      const pid: string | null = typeof cur.parentId === "string" ? cur.parentId : null;
      cur = pid ? byId.get(pid) : undefined;
    }
    chain.reverse();
    activeBranch = chain;
  } else {
    activeBranch = entries.slice(1);
  }

  const userIndices: number[] = [];
  for (let i = 0; i < activeBranch.length; i += 1) {
    const entry = activeBranch[i]!;
    const msg = entry.message as { role?: unknown } | undefined;
    if (entry.type === "message" && msg?.role === "user") {
      userIndices.push(i);
    }
  }

  const totalTurns = userIndices.length;
  const nativeTurns: NativeTurnDescriptor[] = userIndices.map((idx) => {
    const entry = activeBranch[idx]!;
    return {
      id: typeof entry.id === "string" ? entry.id : undefined,
      text: extractPiEntryText(entry),
    };
  });
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
  const endIdx = keptTurns < totalTurns ? userIndices[keptTurns]! : activeBranch.length;
  const keptBranch = activeBranch.slice(0, endIdx);

  // Drop dangling assistant toolCall messages that lack matching toolResult entries.
  while (keptBranch.length > 0) {
    const last = keptBranch[keptBranch.length - 1]!;
    const msg = last.message as { role?: unknown; content?: unknown } | undefined;
    if (last.type === "message" && msg?.role === "assistant" && Array.isArray(msg.content)) {
      const hasToolCall = msg.content.some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "toolCall",
      );
      if (hasToolCall) {
        keptBranch.pop();
        continue;
      }
    }
    break;
  }

  const newSessionId = randomUUID();
  const nowIso = new Date().toISOString();
  const kept = [{ ...header, id: newSessionId, timestamp: nowIso }, ...keptBranch];

  const slug = nowIso.replace(/[:.]/g, "-");
  const targetFile = path.join(path.dirname(liveFile), `${slug}_${newSessionId}.jsonl`);
  await writeFile(targetFile, `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`, {
    flag: "wx",
    mode: 0o600,
  });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// Codex (JSONL rollouts in ~/.codex/sessions or account-switcher homes)
// ============================================================================

async function walkFindFile(
  rootDir: string,
  predicate: (filename: string) => boolean,
  maxDepth: number,
): Promise<string | null> {
  if (maxDepth < 0 || !existsSync(rootDir)) return null;
  let items;
  try {
    items = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const item of items) {
    const full = path.join(rootDir, item.name);
    if (item.isFile() && predicate(item.name)) return full;
    if (item.isDirectory()) {
      const found = await walkFindFile(full, predicate, maxDepth - 1);
      if (found) return found;
    }
  }
  return null;
}

export async function findCodexRollout(sessionId: string): Promise<{ filePath: string; codexHome: string }> {
  const homes: string[] = [];
  if (process.env.CODEX_HOME) homes.push(process.env.CODEX_HOME);
  homes.push(path.join(homedir(), ".codex"));
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const accountHomesDir = path.join(paseoHome, "paseo-accounts", "homes");
  if (existsSync(accountHomesDir)) {
    try {
      const entries = await readdir(accountHomesDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory()) homes.push(path.join(accountHomesDir, e.name));
      }
    } catch {
      // Ignore unreadable account homes.
    }
  }

  const suffix = `-${sessionId}.jsonl`;
  const matchRollout = (name: string) => name.startsWith("rollout-") && name.endsWith(suffix);

  for (const home of homes) {
    for (const subdir of ["sessions", "archived_sessions"]) {
      const found = await walkFindFile(path.join(home, subdir), matchRollout, 5);
      if (found) return { filePath: found, codexHome: home };
    }
  }
  throw new Error(`Codex rollout file not found for session ${sessionId}`);
}

export async function forkCodexSession(
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  const { filePath: liveFile, codexHome } = await findCodexRollout(sourceSessionId);
  const sourceFile =
    hint?.overrideSourceFile && existsSync(hint.overrideSourceFile)
      ? hint.overrideSourceFile
      : liveFile;
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  if (lines.length === 0) {
    throw new Error(`Codex rollout file is empty: ${sourceFile}`);
  }

  const parsed = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const taskStartIndices: number[] = [];
  const fallbackUserIndices: number[] = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const entry = parsed[i]!;
    const payload = (entry.payload ?? {}) as Record<string, unknown>;
    if (entry.type === "event_msg" && payload.type === "task_started") {
      taskStartIndices.push(i);
    } else if (
      entry.type === "response_item" &&
      payload.type === "message" &&
      payload.role === "user" &&
      Array.isArray(payload.content)
    ) {
      const firstText = payload.content.find(
        (c): c is { text: string } =>
          typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
      )?.text;
      if (firstText && !firstText.trimStart().startsWith("<environment_context>")) {
        fallbackUserIndices.push(i);
      }
    }
  }

  const turnStarts = taskStartIndices.length > 0 ? taskStartIndices : fallbackUserIndices;
  const totalTurns = turnStarts.length;
  const nativeTurns: NativeTurnDescriptor[] = turnStarts.map((startIdx, idx) => {
    const nextIdx = idx + 1 < turnStarts.length ? turnStarts[idx + 1]! : parsed.length;
    let text = "";
    for (let j = startIdx; j < nextIdx; j += 1) {
      const e = parsed[j]!;
      const payload = (e.payload ?? {}) as Record<string, unknown>;
      if (e.type === "response_item" && payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
        const joined = payload.content
          .filter((c): c is { text: string } => typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string")
          .map((c) => c.text)
          .join("\n");
        if (joined && !joined.trimStart().startsWith("<environment_context>")) {
          text = joined;
          break;
        }
      }
    }
    return { text };
  });
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
  const endLine = keptTurns < totalTurns ? turnStarts[keptTurns]! : lines.length;

  const newSessionId = randomUUID();
  const keptLines = lines.slice(0, endLine).map((ln) => ln.replaceAll(sourceSessionId, newSessionId));
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const nowSlug = now.toISOString().slice(0, 19).replace(/:/g, "-");
  // Always write active forks under sessions/YYYY/MM/DD so Codex can resume even when forked from an archived session.
  const targetDir = path.join(codexHome, "sessions", yyyy, mm, dd);
  await mkdir(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, `rollout-${nowSlug}-${newSessionId}.jsonl`);
  await writeFile(targetFile, `${keptLines.join("\n")}\n`, { flag: "wx", mode: 0o600 });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// Claude Code (JSONL transcript in ~/.claude/projects)
// ============================================================================

export async function findClaudeTranscript(sessionId: string, cwd: string): Promise<string> {
  const projectsDir = path.join(homedir(), ".claude", "projects");
  const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
  const expected = path.join(projectsDir, encoded, `${sessionId}.jsonl`);
  if (existsSync(expected)) return expected;
  if (existsSync(projectsDir)) {
    const dirs = await readdir(projectsDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(projectsDir, dir.name, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Claude Code transcript not found for session ${sessionId}`);
}

function isClaudeToolResultOnly(entry: Record<string, unknown>): boolean {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result",
  );
}

export async function forkClaudeSession(
  sourceSessionId: string,
  cwd: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  const liveFile = await findClaudeTranscript(sourceSessionId, cwd);
  const sourceFile =
    hint?.overrideSourceFile && existsSync(hint.overrideSourceFile)
      ? hint.overrideSourceFile
      : liveFile;
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const userIndices: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (
      entry.type === "user" &&
      entry.isSidechain !== true &&
      entry.isMeta !== true &&
      !isClaudeToolResultOnly(entry)
    ) {
      userIndices.push(i);
    }
  }

  const totalTurns = userIndices.length;
  const nativeTurns: NativeTurnDescriptor[] = userIndices.map((idx) => {
    const entry = entries[idx]!;
    const msg = entry.message as { content?: unknown } | undefined;
    const text =
      typeof msg?.content === "string"
        ? msg.content
        : Array.isArray(msg?.content)
          ? msg.content
              .filter((b): b is { text: string } => typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string")
              .map((b) => b.text)
              .join("\n")
          : "";
    return {
      id: typeof entry.uuid === "string" ? entry.uuid : undefined,
      text,
    };
  });
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
  const endLine = keptTurns < totalTurns ? userIndices[keptTurns]! : entries.length;
  const newSessionId = randomUUID();
  const kept = entries.slice(0, endLine).map((entry) =>
    entry.sessionId === sourceSessionId ? { ...entry, sessionId: newSessionId } : entry,
  );

  // Append synthetic failed tool_result for any unfinished tool_use calls on the last assistant message.
  const assistantEntries = kept.filter((e) => e.type === "assistant" && e.isSidechain !== true);
  const lastAssistantMsgId = (assistantEntries.at(-1)?.message as { id?: unknown } | undefined)?.id;
  if (lastAssistantMsgId !== undefined) {
    const answered = new Set<unknown>();
    for (const e of kept) {
      if (e.type !== "user") continue;
      const content = (e.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result") {
          answered.add((b as { tool_use_id?: unknown }).tool_use_id);
        }
      }
    }
    const pendingToolIds: string[] = [];
    for (const e of assistantEntries) {
      const msg = e.message as { id?: unknown; content?: unknown } | undefined;
      if (msg?.id !== lastAssistantMsgId || !Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (
          typeof b === "object" &&
          b !== null &&
          (b as { type?: unknown }).type === "tool_use" &&
          typeof (b as { id?: unknown }).id === "string" &&
          !answered.has((b as { id?: unknown }).id)
        ) {
          pendingToolIds.push((b as { id: string }).id);
        }
      }
    }
    if (pendingToolIds.length > 0) {
      const leaf = [...kept]
        .reverse()
        .find((e) => typeof e.uuid === "string" && e.isSidechain !== true);
      const lastMsg = [...kept].reverse().find((e) => e.type === "user" || e.type === "assistant");
      if (leaf && lastMsg) {
        kept.push({
          parentUuid: leaf.uuid,
          isSidechain: false,
          userType: lastMsg.userType,
          cwd: lastMsg.cwd,
          sessionId: newSessionId,
          version: lastMsg.version,
          gitBranch: lastMsg.gitBranch,
          type: "user",
          uuid: randomUUID(),
          timestamp: new Date().toISOString(),
          message: {
            role: "user",
            content: pendingToolIds.map((id) => ({
              type: "tool_result",
              tool_use_id: id,
              content: "Cancelled at fork point.",
              is_error: true,
            })),
          },
        });
      }
    }
  }

  const targetFile = path.join(path.dirname(liveFile), `${newSessionId}.jsonl`);
  await writeFile(targetFile, `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`, {
    flag: "wx",
    mode: 0o600,
  });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// OpenCode (v2 local HTTP service API + SQLite fallback for v2/v1 opencode.db)
// ============================================================================

const OPENCODE_ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastOpenCodeIdTs = 0;
let openCodeIdCounter = 0;

function createOpenCodeId(prefix: "ses" | "msg" | "prt", descending: boolean): string {
  const now = Date.now();
  if (now !== lastOpenCodeIdTs) {
    lastOpenCodeIdTs = now;
    openCodeIdCounter = 0;
  }
  openCodeIdCounter += 1;
  const current = BigInt(now) * 0x1000n + BigInt(openCodeIdCounter);
  const value = descending ? ~current : current;
  let timeHex = "";
  for (let i = 0; i < 6; i += 1) {
    timeHex += Number((value >> BigInt(40 - 8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  const rand = randomBytes(14);
  let suffix = "";
  for (const byte of rand) {
    suffix += OPENCODE_ID_CHARS[byte % 62];
  }
  return `${prefix}_${timeHex}${suffix}`;
}

interface OpenCodeServerInfo {
  url: string;
  password?: string;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

async function discoverOpenCodeServer(): Promise<OpenCodeServerInfo | null> {
  // 1. Explicit environment override (matches Paseo's OpenCode v2 resolution order).
  if (process.env.PASEO_OPENCODE_SERVER_URL) {
    return {
      url: process.env.PASEO_OPENCODE_SERVER_URL.replace(/\/+$/, ""),
      ...(process.env.PASEO_OPENCODE_SERVER_PASSWORD
        ? { password: process.env.PASEO_OPENCODE_SERVER_PASSWORD }
        : {}),
    };
  }

  // 2. Paseo provider config env overrides in $PASEO_HOME/config.json.
  let configuredStateHome: string | undefined;
  try {
    const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
    const cfg = JSON.parse(await readFile(path.join(paseoHome, "config.json"), "utf8")) as {
      providers?: { opencode?: { env?: Record<string, string> } };
    };
    const env = cfg.providers?.opencode?.env;
    if (env?.PASEO_OPENCODE_SERVER_URL) {
      return {
        url: env.PASEO_OPENCODE_SERVER_URL.replace(/\/+$/, ""),
        ...(env.PASEO_OPENCODE_SERVER_PASSWORD
          ? { password: env.PASEO_OPENCODE_SERVER_PASSWORD }
          : {}),
      };
    }
    if (env?.XDG_STATE_HOME) configuredStateHome = env.XDG_STATE_HOME;
  } catch {
    // Ignore unreadable Paseo config.
  }

  // 3. Discovered local OpenCode background service ($XDG_STATE_HOME/opencode/service.json).
  const stateHome =
    configuredStateHome ?? process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state");
  const serviceFile = path.join(stateHome, "opencode", "service.json");
  if (!existsSync(serviceFile)) return null;
  try {
    const info = JSON.parse(await readFile(serviceFile, "utf8")) as {
      url?: unknown;
      password?: unknown;
      auth?: { password?: unknown };
    };
    if (typeof info.url !== "string" || !isLoopbackUrl(info.url)) return null;
    const password =
      typeof info.password === "string"
        ? info.password
        : typeof info.auth?.password === "string"
          ? info.auth.password
          : undefined;
    return {
      url: info.url.replace(/\/+$/, ""),
      ...(password ? { password } : {}),
    };
  } catch {
    return null;
  }
}

function openCodeAuthHeaders(server: OpenCodeServerInfo, jsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (server.password) {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`;
  }
  if (jsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function forkOpenCodeViaHttp(
  server: OpenCodeServerInfo,
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult | null> {
  const headers = openCodeAuthHeaders(server);
  const encSid = encodeURIComponent(sourceSessionId);

  // Confirm session exists on this OpenCode v2 server; fall back to SQLite if unreachable.
  let probe: Response;
  try {
    probe = await fetchWithTimeout(`${server.url}/api/session/${encSid}`, { headers }, 4000);
  } catch {
    return null;
  }
  if (!probe.ok) return null;

  // Paginate ascending messages (OpenCode rejects combining cursor with order).
  const allMessages: Array<{ id: string; type: string }> = [];
  let cursor: string | undefined;
  for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
    const qs = cursor
      ? `cursor=${encodeURIComponent(cursor)}&limit=100`
      : "order=asc&limit=100";
    const resp = await fetchWithTimeout(
      `${server.url}/api/session/${encSid}/message?${qs}`,
      { headers },
      8000,
    );
    if (!resp.ok) {
      throw new Error(`OpenCode message list failed (${resp.status}).`);
    }
    const payload = (await resp.json()) as {
      data?: Array<{ id?: unknown; type?: unknown }>;
      cursor?: { next?: string | null };
    };
    for (const item of payload.data ?? []) {
      if (typeof item.id === "string" && typeof item.type === "string") {
        allMessages.push({ id: item.id, type: item.type });
      }
    }
    cursor = payload.cursor?.next ?? undefined;
    if (!cursor) break;
  }

  const userMessages = allMessages.filter((m) => m.type === "user");
  const totalTurns = userMessages.length;
  const nativeTurns: NativeTurnDescriptor[] = userMessages.map((m) => ({ id: m.id }));
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
  const before = keptTurns < totalTurns ? userMessages[keptTurns]!.id : undefined;

  const forkResp = await fetchWithTimeout(
    `${server.url}/api/session/${encSid}/fork`,
    {
      method: "POST",
      headers: openCodeAuthHeaders(server, true),
      body: JSON.stringify(before ? { before } : {}),
    },
    15_000,
  );
  if (!forkResp.ok) {
    const detail = await forkResp.text().catch(() => "");
    throw new Error(`OpenCode session fork failed (${forkResp.status})${detail ? `: ${detail}` : ""}`);
  }
  const forked = (await forkResp.json()) as { data?: { id?: unknown }; id?: unknown };
  const newSessionId =
    typeof forked.data?.id === "string"
      ? forked.data.id
      : typeof forked.id === "string"
        ? forked.id
        : null;
  if (!newSessionId) {
    throw new Error("OpenCode session fork response did not include a session ID.");
  }
  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

export async function renameOpenCodeSessionBestEffort(
  sessionId: string,
  title: string,
): Promise<void> {
  const server = await discoverOpenCodeServer();
  if (!server) return;
  try {
    await fetchWithTimeout(
      `${server.url}/api/session/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        headers: openCodeAuthHeaders(server, true),
        body: JSON.stringify({ title }),
      },
      4000,
    );
  } catch {
    // Best-effort title sync for OpenCode's own session list.
  }
}

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function insertRowFromObject(
  db: DatabaseSync,
  table: string,
  row: Record<string, unknown>,
): void {
  const cols = Object.keys(row);
  const colList = cols.map((c) => `"${c}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const values = cols.map((c) => row[c] as string | number | Uint8Array | null);
  db.prepare(`INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`).run(...values);
}

export interface OpenCodePreResetBackup {
  version: 1;
  schema: "v2" | "v1";
  sessionId: string;
  backedUpAt: string;
  session: Record<string, unknown>;
  messages: Array<Record<string, unknown>>;
  parts: Array<Record<string, unknown>>;
  blobRefs: Array<Record<string, unknown>>;
  instructionEntries: Array<Record<string, unknown>>;
  instructionState: Record<string, unknown> | null;
}

function readOpenCodeSessionSnapshot(
  db: DatabaseSync,
  rawSessionId: string,
): OpenCodePreResetBackup | null {
  if (sqliteTableExists(db, "session_v2")) {
    const session = db
      .prepare("SELECT * FROM session_v2 WHERE id = ?")
      .get(rawSessionId) as Record<string, unknown> | undefined;
    if (session) {
      const messages = sqliteTableExists(db, "session_message")
        ? (db
            .prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      const parts = sqliteTableExists(db, "session_part")
        ? (db
            .prepare("SELECT * FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      const blobRefs = sqliteTableExists(db, "blob_ref")
        ? (db
            .prepare("SELECT * FROM blob_ref WHERE session_id = ?")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      const instructionEntries = sqliteTableExists(db, "instruction_entry")
        ? (db
            .prepare("SELECT * FROM instruction_entry WHERE session_id = ?")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      const instructionState = sqliteTableExists(db, "instruction_state")
        ? ((db
            .prepare("SELECT * FROM instruction_state WHERE session_id = ?")
            .get(rawSessionId) as Record<string, unknown> | undefined) ?? null)
        : null;
      return {
        version: 1,
        schema: "v2",
        sessionId: rawSessionId,
        backedUpAt: new Date().toISOString(),
        session,
        messages,
        parts,
        blobRefs,
        instructionEntries,
        instructionState,
      };
    }
  }

  if (sqliteTableExists(db, "session")) {
    const session = db
      .prepare("SELECT * FROM session WHERE id = ?")
      .get(rawSessionId) as Record<string, unknown> | undefined;
    if (session) {
      const messages = sqliteTableExists(db, "message")
        ? (db
            .prepare("SELECT * FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      const parts = sqliteTableExists(db, "part")
        ? (db
            .prepare("SELECT * FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC")
            .all(rawSessionId) as Array<Record<string, unknown>>)
        : [];
      return {
        version: 1,
        schema: "v1",
        sessionId: rawSessionId,
        backedUpAt: new Date().toISOString(),
        session,
        messages,
        parts,
        blobRefs: [],
        instructionEntries: [],
        instructionState: null,
      };
    }
  }

  return null;
}

function forkOpenCodeViaSqlite(
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
  backup?: OpenCodePreResetBackup | null,
): NativeForkResult {
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share");
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  if (!existsSync(dbPath)) {
    throw new Error(`OpenCode database not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();

      // OpenCode v2 schema (`session_v2`, `session_message`, `session_part`).
      const useV2Backup = backup?.schema === "v2";
      if (sqliteTableExists(db, "session_v2") && (!backup || useV2Backup)) {
        const srcSession = useV2Backup
          ? backup.session
          : (db
              .prepare("SELECT * FROM session_v2 WHERE id = ?")
              .get(sourceSessionId) as Record<string, unknown> | undefined);
        if (srcSession) {
          const allMsgs = useV2Backup
            ? backup.messages
            : (db
                .prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC")
                .all(sourceSessionId) as Array<Record<string, unknown>>);
          const userMsgs = allMsgs.filter((m) => m.type === "user");
          const totalTurns = userMsgs.length;
          const nativeTurns: NativeTurnDescriptor[] = userMsgs.map((m) => ({ id: String(m.id) }));
          const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
          const cutSeq =
            keptTurns < totalTurns ? Number(userMsgs[keptTurns]!.seq) : Number.POSITIVE_INFINITY;
          const keptMsgs = allMsgs.filter((m) => Number(m.seq) < cutSeq);

          const newSessionId = createOpenCodeId("ses", true);
          const forkBoundary =
            keptTurns < totalTurns
              ? JSON.stringify({ type: "before", messageID: String(userMsgs[keptTurns]!.id) })
              : keptMsgs.length > 0
                ? JSON.stringify({ type: "through", messageID: String(keptMsgs.at(-1)!.id) })
                : null;

          const nextSession: Record<string, unknown> = { ...srcSession };
          nextSession.id = newSessionId;
          nextSession.parent_id = null;
          if ("fork_session_id" in nextSession) nextSession.fork_session_id = sourceSessionId;
          if ("fork_boundary" in nextSession) nextSession.fork_boundary = forkBoundary;
          if ("share_url" in nextSession) nextSession.share_url = null;
          if ("revert" in nextSession) nextSession.revert = null;
          if ("time_created" in nextSession) nextSession.time_created = now;
          if ("time_updated" in nextSession) nextSession.time_updated = now;
          if ("time_compacting" in nextSession) nextSession.time_compacting = null;
          if ("time_archived" in nextSession) nextSession.time_archived = null;
          if ("time_suspended" in nextSession) nextSession.time_suspended = null;
          if ("time_busy" in nextSession) nextSession.time_busy = null;
          if ("time_idle" in nextSession) nextSession.time_idle = now;
          insertRowFromObject(db, "session_v2", nextSession);

          const msgIdMap = new Map<string, string>();
          let maxSeq = 0;
          for (const msg of keptMsgs) {
            const oldId = String(msg.id);
            const seq = Number(msg.seq);
            if (seq > maxSeq) maxSeq = seq;
            const newMsgId = `${createOpenCodeId("msg", false)}_${seq}`;
            msgIdMap.set(oldId, newMsgId);
            insertRowFromObject(db, "session_message", {
              ...msg,
              id: newMsgId,
              session_id: newSessionId,
            });
          }

          if (sqliteTableExists(db, "session_part")) {
            const parts = useV2Backup
              ? backup.parts
              : (db
                  .prepare("SELECT * FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
                  .all(sourceSessionId) as Array<Record<string, unknown>>);
            for (const part of parts) {
              const mappedMsgId = msgIdMap.get(String(part.message_id));
              if (!mappedMsgId) continue;
              insertRowFromObject(db, "session_part", {
                ...part,
                message_id: mappedMsgId,
                session_id: newSessionId,
              });
            }
          }

          if (sqliteTableExists(db, "blob_ref")) {
            const refs = useV2Backup
              ? backup.blobRefs
              : (db
                  .prepare("SELECT * FROM blob_ref WHERE session_id = ?")
                  .all(sourceSessionId) as Array<Record<string, unknown>>);
            const hasBlobTable = sqliteTableExists(db, "blob");
            for (const ref of refs) {
              const mappedMsgId = msgIdMap.get(String(ref.message_id));
              if (!mappedMsgId) continue;
              if (useV2Backup && hasBlobTable && typeof ref.hash === "string") {
                // Skip orphaned blob references if OpenCode pruned the underlying blob after reset.
                const blobExists = db.prepare("SELECT 1 FROM blob WHERE hash = ?").get(ref.hash);
                if (!blobExists) continue;
              }
              insertRowFromObject(db, "blob_ref", {
                ...ref,
                session_id: newSessionId,
                message_id: mappedMsgId,
              });
            }
          }

          if (sqliteTableExists(db, "instruction_entry")) {
            const entries = useV2Backup
              ? backup.instructionEntries
              : (db
                  .prepare("SELECT * FROM instruction_entry WHERE session_id = ?")
                  .all(sourceSessionId) as Array<Record<string, unknown>>);
            for (const entry of entries) {
              insertRowFromObject(db, "instruction_entry", {
                ...entry,
                session_id: newSessionId,
              });
            }
          }

          const nextSeq = maxSeq + 1;
          if (sqliteTableExists(db, "instruction_state")) {
            const st = useV2Backup
              ? (backup.instructionState ?? undefined)
              : (db
                  .prepare("SELECT * FROM instruction_state WHERE session_id = ?")
                  .get(sourceSessionId) as Record<string, unknown> | undefined);
            if (st) {
              insertRowFromObject(db, "instruction_state", {
                ...st,
                session_id: newSessionId,
                epoch_start: nextSeq,
                through_seq: nextSeq,
              });
            }
          }

          if (sqliteTableExists(db, "event_sequence")) {
            insertRowFromObject(db, "event_sequence", {
              aggregate_id: newSessionId,
              seq: nextSeq,
              owner_id: null,
            });
          }

          db.exec("COMMIT");
          return { importSessionId: newSessionId, keptTurns, totalTurns };
        }
      }

      // Legacy OpenCode v1 schema (`session`, `message`, `part`).
      const useV1Backup = backup?.schema === "v1";
      if (sqliteTableExists(db, "session") && (!backup || useV1Backup)) {
        const srcSession = useV1Backup
          ? backup.session
          : (db
              .prepare("SELECT * FROM session WHERE id = ?")
              .get(sourceSessionId) as Record<string, unknown> | undefined);
        if (srcSession) {
          const allMsgs = useV1Backup
            ? backup.messages
            : (db
                .prepare("SELECT * FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
                .all(sourceSessionId) as Array<Record<string, unknown>>);

          const userIndices: number[] = [];
          for (let i = 0; i < allMsgs.length; i += 1) {
            try {
              const parsed = JSON.parse(String(allMsgs[i]!.data)) as { role?: unknown };
              if (parsed.role === "user") userIndices.push(i);
            } catch {
              // Ignore malformed data rows.
            }
          }

          const totalTurns = userIndices.length;
          const nativeTurns: NativeTurnDescriptor[] = userIndices.map((i) => ({ id: String(allMsgs[i]!.id) }));
          const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);
          const endIdx = keptTurns < totalTurns ? userIndices[keptTurns]! : allMsgs.length;
          const keptMsgs = allMsgs.slice(0, endIdx);

          const newSessionId = createOpenCodeId("ses", true);
          const nextSession: Record<string, unknown> = { ...srcSession };
          nextSession.id = newSessionId;
          nextSession.parent_id = null;
          if ("share_url" in nextSession) nextSession.share_url = null;
          if ("revert" in nextSession) nextSession.revert = null;
          if ("time_created" in nextSession) nextSession.time_created = now;
          if ("time_updated" in nextSession) nextSession.time_updated = now;
          if ("time_compacting" in nextSession) nextSession.time_compacting = null;
          if ("time_archived" in nextSession) nextSession.time_archived = null;
          insertRowFromObject(db, "session", nextSession);

          const msgIdMap = new Map<string, string>();
          for (const msg of keptMsgs) {
            msgIdMap.set(String(msg.id), createOpenCodeId("msg", false));
          }

          for (const msg of keptMsgs) {
            const oldId = String(msg.id);
            const newId = msgIdMap.get(oldId)!;
            let dataStr = String(msg.data);
            try {
              const parsed = JSON.parse(dataStr) as Record<string, unknown>;
              if (typeof parsed.parentID === "string" && msgIdMap.has(parsed.parentID)) {
                parsed.parentID = msgIdMap.get(parsed.parentID);
                dataStr = JSON.stringify(parsed);
              }
            } catch {
              // Keep raw data if non-JSON.
            }
            insertRowFromObject(db, "message", {
              ...msg,
              id: newId,
              session_id: newSessionId,
              data: dataStr,
            });
          }

          if (sqliteTableExists(db, "part")) {
            const parts = useV1Backup
              ? backup.parts
              : (db
                  .prepare("SELECT * FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC")
                  .all(sourceSessionId) as Array<Record<string, unknown>>);
            for (const part of parts) {
              const mappedMsgId = msgIdMap.get(String(part.message_id));
              if (!mappedMsgId) continue;
              insertRowFromObject(db, "part", {
                ...part,
                id: createOpenCodeId("prt", false),
                message_id: mappedMsgId,
                session_id: newSessionId,
              });
            }
          }

          db.exec("COMMIT");
          return { importSessionId: newSessionId, keptTurns, totalTurns };
        }
      }

      throw new Error(`OpenCode session not found in ${dbPath}: ${sourceSessionId}`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function forkOpenCodeSession(
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  if (hint?.overrideSourceFile && existsSync(hint.overrideSourceFile)) {
    const raw = await readFile(hint.overrideSourceFile, "utf8");
    const parsed = JSON.parse(raw) as OpenCodePreResetBackup;
    if (
      parsed &&
      parsed.version === 1 &&
      (parsed.schema === "v2" || parsed.schema === "v1") &&
      parsed.session &&
      Array.isArray(parsed.messages)
    ) {
      return forkOpenCodeViaSqlite(sourceSessionId, cutoffTurn, hint, parsed);
    }
  }
  const server = await discoverOpenCodeServer();
  if (server) {
    const viaHttp = await forkOpenCodeViaHttp(server, sourceSessionId, cutoffTurn, hint);
    if (viaHttp) return viaHttp;
  }
  return forkOpenCodeViaSqlite(sourceSessionId, cutoffTurn, hint);
}

// ============================================================================
// Paseo Timeline Attachment Restoration ($PASEO_HOME/paseo.db)
// ============================================================================

export interface UserTurnAttachments {
  seqStart?: number;
  text: string;
  providerPromptText?: string | null;
  timestamp?: string | null;
  images: readonly Record<string, unknown>[];
  attachments: readonly Record<string, unknown>[];
}

export interface SourceTurnPromptMeta {
  seqStart: number;
  text: string;
  providerPromptText: string | null;
  timestamp: string | null;
}

const WORKSPACE_FILE_BLOCK_RE = /^Workspace file: (.+?)(?:\nLines: (\d+)-(\d+))?$/;
const QUOTED_MESSAGE_BLOCK_RE =
  /^Quoted from (assistant message|user message|conversation)(?: \(@(quote-\d+)\))?:\n([\s\S]+)$/;
const PROMPT_ATTACHMENT_BOUNDARY_RE =
  /(?:^|\n\n)(?=Workspace file: |Quoted from (?:assistant message|user message|conversation)(?: \(@quote-\d+\))?:\n)/g;

function baseNameOfPath(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, "");
  if (!trimmed) return rawPath || "/";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

function buildQuotePreviewTitle(body: string, quoteRef: string | null): string {
  const normalized = body.replace(/\s+/g, " ").replace(/"/g, "'").trim();
  let preview = normalized || "Selected text";
  if (preview.length > 28) {
    const sliced = preview.slice(0, 27);
    const lastSpace = sliced.lastIndexOf(" ");
    const cut = lastSpace >= 15 ? sliced.slice(0, lastSpace) : sliced;
    preview = `${cut.trimEnd()}…`;
  }
  const numMatch = quoteRef ? /^quote-(\d+)$/.exec(quoteRef) : null;
  return numMatch ? `Quote #${numMatch[1]} · ${preview}` : preview;
}

function parseSingleAppendedTextAttachment(block: string): Record<string, unknown> | null {
  const trimmed = block.trim();
  if (!trimmed) return null;
  const quoteMatch = QUOTED_MESSAGE_BLOCK_RE.exec(trimmed);
  if (quoteMatch) {
    const quoteRef = quoteMatch[2] ?? null;
    const body = quoteMatch[3] ?? "";
    return {
      type: "text",
      mimeType: "text/plain",
      title: buildQuotePreviewTitle(body, quoteRef),
      text: trimmed,
    };
  }
  const wsMatch = WORKSPACE_FILE_BLOCK_RE.exec(trimmed);
  if (wsMatch?.[1]) {
    const wsPath = wsMatch[1].trim();
    if (!wsPath) return null;
    return {
      type: "text",
      mimeType: "text/plain",
      title: baseNameOfPath(wsPath),
      text: trimmed,
    };
  }
  return null;
}

function parseAppendedTextAttachmentSuffix(suffix: string): Record<string, unknown>[] {
  const trimmed = suffix.trim();
  if (!trimmed) return [];
  const starts: number[] = [];
  PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROMPT_ATTACHMENT_BOUNDARY_RE.exec(trimmed)) !== null) {
    const blockStart = match.index + match[0].length;
    starts.push(blockStart);
    PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = blockStart + 1;
  }
  if (starts.length === 0 || starts[0] !== 0) return [];

  const result: Record<string, unknown>[] = [];
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! - 2 : trimmed.length;
    const parsed = parseSingleAppendedTextAttachment(trimmed.slice(start, end));
    if (!parsed) return [];
    result.push(parsed);
  }
  return result;
}

/**
 * Extracts workspace-file/folder and message-quote text attachments appended inside Paseo's
 * `providerPromptText` beyond the clean `displayText`.
 */
export function extractAppendedTextAttachments(
  displayText: string,
  providerPromptText: string | null | undefined,
): Record<string, unknown>[] {
  if (!providerPromptText) return [];
  const clean = displayText.trim();
  const full = providerPromptText.trim();
  if (!full || full === clean) return [];
  if (!clean) return parseAppendedTextAttachmentSuffix(full);
  const prefix = `${clean}\n\n`;
  if (!full.startsWith(prefix)) return [];
  return parseAppendedTextAttachmentSuffix(full.slice(prefix.length));
}

export function splitFlattenedTextAttachments(rawText: string): {
  cleanText: string;
  attachments: Record<string, unknown>[];
} | null {
  const full = rawText.trim();
  if (!full) return null;
  PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROMPT_ATTACHMENT_BOUNDARY_RE.exec(full)) !== null) {
    const blockStart = match.index + match[0].length;
    const attachments = parseAppendedTextAttachmentSuffix(full.slice(blockStart));
    if (attachments.length > 0) {
      return {
        cleanText: full.slice(0, match.index).trimEnd(),
        attachments,
      };
    }
    PROMPT_ATTACHMENT_BOUNDARY_RE.lastIndex = blockStart + 1;
  }
  return null;
}

/** Reads source `user_message` rows from `$PASEO_HOME/paseo.db` to recover `providerPromptText`. */
export function readSourceTurnPromptMetadata(sourceAgentId: string): Map<number, SourceTurnPromptMeta> {
  const out = new Map<number, SourceTurnPromptMeta>();
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return out;

  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 3000 });
  try {
    const scope = db
      .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL")
      .get(sourceAgentId) as { id?: number } | undefined;
    if (!scope || typeof scope.id !== "number") return out;

    const rows = db
      .prepare(
        "SELECT seq_start, row FROM timeline_rows WHERE scope_id = ? AND item_type = 'user_message' AND retired_by IS NULL ORDER BY seq_start ASC",
      )
      .all(scope.id) as Array<{ seq_start: number; row: string }>;

    for (const raw of rows) {
      try {
        const parsed = JSON.parse(raw.row) as Record<string, unknown>;
        const item = parsed.item as Record<string, unknown> | undefined;
        if (!item || typeof item !== "object" || item.type !== "user_message") continue;
        out.set(raw.seq_start, {
          seqStart: raw.seq_start,
          text: typeof item.text === "string" ? item.text : "",
          providerPromptText:
            typeof parsed.providerPromptText === "string" ? parsed.providerPromptText : null,
          timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : null,
        });
      } catch {
        // Skip malformed timeline row JSON.
      }
    }
    return out;
  } catch {
    return out;
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error.
    }
  }
}

interface ParsedTargetUserRow {
  seqStart: number;
  parsed: Record<string, unknown>;
  item: Record<string, unknown>;
  normText: string;
}

function normalizeTurnText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function pairUserTurns(
  sourceTurns: readonly UserTurnAttachments[],
  targetRows: readonly ParsedTargetUserRow[],
): Array<{ source: UserTurnAttachments; target: ParsedTargetUserRow }> {
  if (sourceTurns.length === targetRows.length) {
    return targetRows.map((target, idx) => ({ source: sourceTurns[idx]!, target }));
  }

  // Monotonic text-based fallback if a provider skipped or inserted a turn on import.
  const sourceNorms = sourceTurns.map((s) => ({
    text: normalizeTurnText(s.text),
    provider: normalizeTurnText(s.providerPromptText ?? ""),
  }));
  const pairs: Array<{ source: UserTurnAttachments; target: ParsedTargetUserRow }> = [];
  let cursor = 0;

  for (const target of targetRows) {
    if (cursor >= sourceTurns.length) break;
    const tgtNorm = target.normText;
    let matchIdx = -1;

    if (tgtNorm.length > 0) {
      for (let i = cursor; i < sourceTurns.length; i += 1) {
        const src = sourceNorms[i]!;
        if ((src.provider && src.provider === tgtNorm) || src.text === tgtNorm) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) {
        for (let i = cursor; i < sourceTurns.length; i += 1) {
          const src = sourceNorms[i]!;
          const candidates = src.provider ? [src.provider, src.text] : [src.text];
          if (
            candidates.some(
              (c) =>
                (c.length >= 12 && tgtNorm.includes(c)) ||
                (tgtNorm.length >= 12 && c.includes(tgtNorm)),
            )
          ) {
            matchIdx = i;
            break;
          }
        }
      }
    } else {
      for (let i = cursor; i < sourceTurns.length; i += 1) {
        if (sourceNorms[i]!.text === "") {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx !== -1) {
      pairs.push({ source: sourceTurns[matchIdx]!, target });
      cursor = matchIdx + 1;
    }
  }

  return pairs;
}

/**
 * Restores Paseo-persisted `item.images`, `item.attachments`, original timestamps, and clean
 * `item.text` / `providerPromptText` separation onto imported `user_message` rows in
 * `$PASEO_HOME/paseo.db` so text/folder/quote attachments never flatten into visible message text
 * while provider history reconciliation (`row.providerPromptText ?? row.item.text`) stays exact.
 */
export function restoreTimelineUserAttachments(
  targetAgentId: string,
  sourceTurns: readonly UserTurnAttachments[],
): number {
  if (sourceTurns.length === 0) return 0;

  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return 0;

  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const scope = db
        .prepare(
          "SELECT id, active_segment_start_seq FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL",
        )
        .get(targetAgentId) as { id?: number; active_segment_start_seq?: number } | undefined;
      if (!scope || typeof scope.id !== "number") {
        db.exec("ROLLBACK");
        return 0;
      }

      const segmentStartSeq =
        typeof scope.active_segment_start_seq === "number" ? scope.active_segment_start_seq : 0;

      const rawRows = db
        .prepare(
          "SELECT seq_start, row FROM timeline_rows WHERE scope_id = ? AND seq_start > ? AND item_type = 'user_message' AND retired_by IS NULL ORDER BY seq_start ASC",
        )
        .all(scope.id, segmentStartSeq) as Array<{ seq_start: number; row: string }>;

      const targetRows: ParsedTargetUserRow[] = [];
      for (const raw of rawRows) {
        try {
          const parsed = JSON.parse(raw.row) as Record<string, unknown>;
          const item = parsed.item as Record<string, unknown> | undefined;
          if (!item || typeof item !== "object" || item.type !== "user_message") continue;
          targetRows.push({
            seqStart: raw.seq_start,
            parsed,
            item,
            normText: normalizeTurnText(typeof item.text === "string" ? item.text : ""),
          });
        } catch {
          // Skip malformed timeline row JSON.
        }
      }

      if (targetRows.length === 0) {
        db.exec("ROLLBACK");
        return 0;
      }

      const updateStmt = db.prepare(
        "UPDATE timeline_rows SET row = ? WHERE scope_id = ? AND seq_start = ?",
      );
      let patched = 0;

      for (const { source, target } of pairUserTurns(sourceTurns, targetRows)) {
        let changed = false;
        if (
          source.images.length > 0 &&
          (!Array.isArray(target.item.images) || target.item.images.length === 0)
        ) {
          target.item.images = [...source.images];
          changed = true;
        }
        if (
          source.attachments.length > 0 &&
          (!Array.isArray(target.item.attachments) || target.item.attachments.length === 0)
        ) {
          target.item.attachments = [...source.attachments];
          changed = true;
        }

        // Separate Paseo's appended text attachments (`Workspace file:`, `Quoted from ...`) back into
        // `providerPromptText` so imported bubbles show clean user text without breaking reconciliation.
        const rawTargetText = typeof target.item.text === "string" ? target.item.text : "";
        const hasTargetImages =
          Array.isArray(target.item.images) && target.item.images.length > 0;
        let resolvedCleanText: string | null = null;
        if (rawTargetText && rawTargetText !== source.text) {
          const srcProviderNorm = source.providerPromptText
            ? normalizeTurnText(source.providerPromptText)
            : "";
          const matchesProviderPrompt = Boolean(
            srcProviderNorm && srcProviderNorm === target.normText,
          );
          const startsWithSourcePrefix = Boolean(
            source.text.trim().length > 0 &&
              rawTargetText.trim().startsWith(`${source.text.trim()}\n\n`),
          );
          if (matchesProviderPrompt || startsWithSourcePrefix) {
            resolvedCleanText = source.text;
          }
        }
        if (resolvedCleanText === null && rawTargetText) {
          const split = splitFlattenedTextAttachments(rawTargetText);
          if (split && split.attachments.length > 0) {
            resolvedCleanText = split.cleanText;
          }
        }
        // Paseo's client drops user_message rows with empty text AND no images; only clean when safe.
        if (
          resolvedCleanText !== null &&
          resolvedCleanText !== rawTargetText &&
          (resolvedCleanText.trim().length > 0 || hasTargetImages)
        ) {
          if (typeof target.parsed.providerPromptText !== "string") {
            target.parsed.providerPromptText = rawTargetText;
          }
          target.item.text = resolvedCleanText;
          changed = true;
        }

        if (source.timestamp && target.parsed.timestamp !== source.timestamp) {
          target.parsed.timestamp = source.timestamp;
          changed = true;
        }
        if (changed) {
          updateStmt.run(JSON.stringify(target.parsed), scope.id, target.seqStart);
          patched += 1;
        }
      }

      db.exec("COMMIT");
      return patched;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

interface StoredTimelineRowRec {
  seq_start: number;
  seq_end: number;
  identity: string | null;
  identity_live: number;
  turn_id: string | null;
  turn_trigger: number;
  item_type: string;
  client_message_id: string | null;
  row: string;
}

interface StoredTimelineTextRec {
  seq_start: number;
  seq: number;
  text_json: string;
}

const LEADING_SWITCH_SUMMARY_RE = /^\s*<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/;

/**
 * Preserves full pre-switch conversation history in `$PASEO_HOME/paseo.db` when forking or
 * rewinding into a post-switch segment of a multi-harness session:
 * 1. Prepends every active pre-switch row (`seq_start <= switchSeq`, including earlier harness
 *    messages, replies, tool calls, images, and `provider_switch` markers) with contiguous seqs
 *    `1..P` and `active_segment_start_seq = P`.
 * 2. Moves Paseo's raw `<chat-history-summary>...</chat-history-summary>` handoff prefix off the
 *    imported segment's first `user_message.item.text` into `row.providerPromptText` (deduplicating
 *    Antigravity's split summary-only `user_message_chunk:1` prefix row when present) so the UI
 *    shows the clean user message while Paseo's provider-history reconciliation stays aligned.
 */
export function preserveMultiHarnessTimeline(params: {
  sourceAgentId: string;
  targetAgentId: string;
  switchSeq: number;
  newSegmentSessionId?: string | null;
}): { prependedRows: number; activeSegmentStartSeq: number } | null {
  const { sourceAgentId, targetAgentId, switchSeq, newSegmentSessionId } = params;
  if (!Number.isFinite(switchSeq) || switchSeq <= 0) return null;

  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return null;

  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const sourceScope = db
        .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL")
        .get(sourceAgentId) as { id?: number } | undefined;
      const targetScope = db
        .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL")
        .get(targetAgentId) as { id?: number } | undefined;
      if (
        !sourceScope ||
        typeof sourceScope.id !== "number" ||
        !targetScope ||
        typeof targetScope.id !== "number"
      ) {
        db.exec("ROLLBACK");
        return null;
      }

      const sourceScopeId = sourceScope.id;
      const targetScopeId = targetScope.id;

      const preRows = db
        .prepare(
          "SELECT seq_start, seq_end, identity, identity_live, turn_id, turn_trigger, item_type, client_message_id, row " +
            "FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL AND seq_start <= ? ORDER BY seq_start ASC",
        )
        .all(sourceScopeId, switchSeq) as unknown as StoredTimelineRowRec[];

      if (preRows.length === 0) {
        db.exec("ROLLBACK");
        return null;
      }

      const preTextsRaw = db
        .prepare(
          "SELECT seq_start, seq, text_json FROM timeline_text WHERE scope_id = ? AND seq_start <= ? ORDER BY seq_start ASC, seq ASC",
        )
        .all(sourceScopeId, switchSeq) as unknown as StoredTimelineTextRec[];
      const preTextBySeq = new Map<number, string[]>();
      for (const chunk of preTextsRaw) {
        const list = preTextBySeq.get(chunk.seq_start) ?? [];
        list.push(chunk.text_json);
        preTextBySeq.set(chunk.seq_start, list);
      }

      // Look up the source segment's clean first user_message (right after `switchSeq`).
      const srcSegFirstUserRec = db
        .prepare(
          "SELECT row FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL AND seq_start > ? AND item_type = 'user_message' ORDER BY seq_start ASC LIMIT 1",
        )
        .get(sourceScopeId, switchSeq) as { row?: string } | undefined;
      let srcFirstUser: {
        text?: string;
        timestamp?: string;
        images?: unknown[];
        attachments?: unknown[];
      } | null = null;
      if (srcSegFirstUserRec?.row) {
        try {
          const parsed = JSON.parse(srcSegFirstUserRec.row) as {
            timestamp?: string;
            item?: { text?: string; images?: unknown[]; attachments?: unknown[] };
          };
          srcFirstUser = {
            text: typeof parsed.item?.text === "string" ? parsed.item.text : undefined,
            timestamp: typeof parsed.timestamp === "string" ? parsed.timestamp : undefined,
            images: Array.isArray(parsed.item?.images) ? parsed.item.images : undefined,
            attachments: Array.isArray(parsed.item?.attachments)
              ? parsed.item.attachments
              : undefined,
          };
        } catch {
          srcFirstUser = null;
        }
      }

      const rawTargetRows = db
        .prepare(
          "SELECT seq_start, seq_end, identity, identity_live, turn_id, turn_trigger, item_type, client_message_id, row " +
            "FROM timeline_rows WHERE scope_id = ? AND retired_by IS NULL ORDER BY seq_start ASC",
        )
        .all(targetScope.id) as unknown as StoredTimelineRowRec[];

      const targetTextsRaw = db
        .prepare(
          "SELECT seq_start, seq, text_json FROM timeline_text WHERE scope_id = ? ORDER BY seq_start ASC, seq ASC",
        )
        .all(targetScope.id) as unknown as StoredTimelineTextRec[];
      const targetTextBySeq = new Map<number, string[]>();
      for (const chunk of targetTextsRaw) {
        const list = targetTextBySeq.get(chunk.seq_start) ?? [];
        list.push(chunk.text_json);
        targetTextBySeq.set(chunk.seq_start, list);
      }

      // Clean raw `<chat-history-summary>` handoff prefix off the imported segment's first user turn
      // (and collapse Antigravity's split summary-only `user_message_chunk:1` prefix row if present).
      const targetRows: Array<{
        rec: StoredTimelineRowRec;
        parsed: Record<string, unknown>;
        chunks: string[];
      }> = [];
      for (const rec of rawTargetRows) {
        try {
          targetRows.push({
            rec,
            parsed: JSON.parse(rec.row) as Record<string, unknown>,
            chunks: targetTextBySeq.get(rec.seq_start) ?? [],
          });
        } catch {
          // Skip malformed rows.
        }
      }

      const firstUserIdx = targetRows.findIndex((r) => r.rec.item_type === "user_message");
      if (firstUserIdx !== -1) {
        const firstEntry = targetRows[firstUserIdx]!;
        const firstItem = firstEntry.parsed.item as Record<string, unknown> | undefined;
        const firstText = typeof firstItem?.text === "string" ? firstItem.text : "";
        const firstMsgId =
          typeof firstItem?.messageId === "string" && firstItem.messageId
            ? firstItem.messageId
            : null;

        if (LEADING_SWITCH_SUMMARY_RE.test(firstText)) {
          // Check if Antigravity split turn 1 into consecutive `user_message` chunks sharing messageId.
          let groupEnd = firstUserIdx;
          if (firstMsgId) {
            while (groupEnd + 1 < targetRows.length) {
              const next = targetRows[groupEnd + 1]!;
              if (next.rec.item_type !== "user_message") break;
              const nextItem = next.parsed.item as Record<string, unknown> | undefined;
              const nextMsgId =
                typeof nextItem?.messageId === "string" ? nextItem.messageId : null;
              const nextText = typeof nextItem?.text === "string" ? nextItem.text : "";
              if (nextMsgId !== firstMsgId || !LEADING_SWITCH_SUMMARY_RE.test(nextText)) break;
              groupEnd += 1;
            }
          }

          // Drop earlier summary-only duplicate chunks, keeping the final chunk (which holds the full prompt).
          if (groupEnd > firstUserIdx) {
            targetRows.splice(firstUserIdx, groupEnd - firstUserIdx);
          }

          const kept = targetRows[firstUserIdx]!;
          const keptItem = kept.parsed.item as Record<string, unknown>;
          const rawPrompt = typeof keptItem.text === "string" ? keptItem.text : "";
          const stripped = rawPrompt.replace(LEADING_SWITCH_SUMMARY_RE, "").trim();
          const cleanText =
            srcFirstUser?.text && !LEADING_SWITCH_SUMMARY_RE.test(srcFirstUser.text)
              ? srcFirstUser.text
              : stripped || rawPrompt;

          kept.parsed.providerPromptText = rawPrompt;
          keptItem.text = cleanText;
          if (srcFirstUser?.timestamp) {
            kept.parsed.timestamp = srcFirstUser.timestamp;
          }
          if (
            srcFirstUser?.images?.length &&
            (!Array.isArray(keptItem.images) || keptItem.images.length === 0)
          ) {
            keptItem.images = [...srcFirstUser.images];
          }
          if (
            srcFirstUser?.attachments?.length &&
            (!Array.isArray(keptItem.attachments) || keptItem.attachments.length === 0)
          ) {
            keptItem.attachments = [...srcFirstUser.attachments];
          }
        }
      }

      // Replace target scope rows/text/ranges atomically with contiguous 1..N sequence numbers.
      db.prepare("DELETE FROM timeline_text WHERE scope_id = ?").run(targetScope.id);
      db.prepare("DELETE FROM timeline_source_ranges WHERE scope_id = ?").run(targetScope.id);
      db.prepare("DELETE FROM timeline_retirements WHERE scope_id = ?").run(targetScope.id);
      db.prepare("DELETE FROM timeline_retired_keys WHERE scope_id = ?").run(targetScope.id);
      db.prepare("DELETE FROM timeline_rows WHERE scope_id = ?").run(targetScope.id);

      const insertRowStmt = db.prepare(
        "INSERT INTO timeline_rows (scope_id, seq_start, seq_end, retired_by, span_start, identity, identity_live, turn_id, turn_trigger, item_type, client_message_id, row) " +
          "VALUES (?, ?, ?, NULL, 1, ?, ?, ?, ?, ?, ?, ?)",
      );
      const insertTextStmt = db.prepare(
        "INSERT INTO timeline_text (scope_id, seq_start, seq, text_json) VALUES (?, ?, ?, ?)",
      );
      const insertRangeStmt = db.prepare(
        "INSERT INTO timeline_source_ranges (scope_id, start_seq, end_seq, row_seq_start) VALUES (?, ?, ?, ?)",
      );

      let cursor = 1;
      let activeSegmentStartSeq = 0;

      const writeContiguousRow = (
        rec: StoredTimelineRowRec,
        parsed: Record<string, unknown>,
        chunks: readonly string[],
        identityLive: number,
      ): number => {
        const newSeqStart = cursor;
        const newSeqEnd = chunks.length > 0 ? cursor + chunks.length - 1 : cursor;
        cursor = newSeqEnd + 1;

        parsed.seqStart = newSeqStart;
        parsed.seqEnd = newSeqEnd;
        parsed.seq = newSeqEnd;
        parsed.sourceSeqRanges = [{ startSeq: newSeqStart, endSeq: newSeqEnd }];

        insertRowStmt.run(
          targetScopeId,
          newSeqStart,
          newSeqEnd,
          rec.identity,
          identityLive,
          rec.turn_id,
          rec.turn_trigger,
          rec.item_type,
          rec.client_message_id,
          JSON.stringify(parsed),
        );
        for (let i = 0; i < chunks.length; i += 1) {
          insertTextStmt.run(targetScopeId, newSeqStart, newSeqStart + i, chunks[i]!);
        }
        insertRangeStmt.run(targetScopeId, newSeqStart, newSeqEnd, newSeqStart);
        return newSeqStart;
      };

      for (const rec of preRows) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rec.row) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (
          rec.seq_start === switchSeq &&
          rec.item_type === "provider_switch" &&
          newSegmentSessionId &&
          parsed.item &&
          typeof parsed.item === "object"
        ) {
          (parsed.item as Record<string, unknown>).toSessionId = newSegmentSessionId;
        }
        const chunks = preTextBySeq.get(rec.seq_start) ?? [];
        const assignedSeq = writeContiguousRow(rec, parsed, chunks, 0);
        if (rec.item_type === "provider_switch") {
          activeSegmentStartSeq = assignedSeq;
        }
      }

      for (const entry of targetRows) {
        writeContiguousRow(entry.rec, entry.parsed, entry.chunks, entry.rec.identity_live);
      }

      const activeCount = preRows.length + targetRows.length;
      const activeMaxSeqEnd = cursor > 1 ? cursor - 1 : 0;

      db.prepare(
        "UPDATE timeline_scopes SET epoch = ?, min_seq = ?, next_seq = ?, active_count = ?, active_max_seq_end = ?, retirement_count = 0, rewind = NULL, provider_switch = NULL, active_segment_start_seq = ? WHERE id = ?",
      ).run(
        randomUUID(),
        activeCount > 0 ? 1 : 0,
        cursor,
        activeCount,
        activeMaxSeqEnd,
        activeSegmentStartSeq,
        targetScope.id,
      );

      db.exec("COMMIT");
      return { prependedRows: preRows.length, activeSegmentStartSeq };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

// ============================================================================
// Stored Agent Metadata & Session Reset / Backup Helpers (Context Window)
// ============================================================================

function getPaseoHome(): string {
  return process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
}

function getBackupFilePath(agentId: string, provider: string, rawSessionId: string): string {
  const safeAgent = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeSid = rawSessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const ext =
    provider === "antigravity" ? ".db" : provider === "opencode" ? ".json" : ".jsonl";
  return path.join(getPaseoHome(), "plugin-data", "forkly", "backups", safeAgent, `${provider}_${safeSid}${ext}`);
}

export function findPreResetBackup(
  agentId: string,
  provider: string,
  rawSessionId: string,
): string | undefined {
  // Devin keeps pre-reset turns in its own message tree instead of a backup file.
  if (provider === "devin") return undefined;
  const candidate = getBackupFilePath(agentId, provider, rawSessionId);
  return existsSync(candidate) ? candidate : undefined;
}

/** Reads `previousSessions` from `$PASEO_HOME/agents/<scope>/<agentId>.json` if present. */
export async function loadStoredAgentPreviousSessions(
  agentId: string,
): Promise<AgentPersistenceLike[]> {
  const agentsDir = path.join(getPaseoHome(), "agents");
  if (!existsSync(agentsDir)) return [];
  const targetName = `${agentId}.json`;
  const found = await walkFindFile(agentsDir, (name) => name === targetName, 2);
  if (!found) return [];
  try {
    const raw = await readFile(found, "utf8");
    const parsed = JSON.parse(raw) as { previousSessions?: unknown };
    if (!Array.isArray(parsed.previousSessions)) return [];
    return parsed.previousSessions.filter(
      (item): item is AgentPersistenceLike =>
        typeof item === "object" && item !== null && !Array.isArray(item),
    );
  } catch {
    return [];
  }
}

/**
 * Aligns `$PASEO_HOME/agents/<scope>/<agentId>.json` timestamps and prior multi-harness
 * `previousSessions` with the source chat so a forked or rewound tab keeps its source creation
 * time, last-activity time, and pre-switch session handles across restarts and chained forks.
 */
export async function patchStoredAgentTimestamps(
  agentId: string,
  timestamps: {
    createdAt?: string | null;
    updatedAt?: string | null;
    lastUserMessageAt?: string | null;
    previousSessions?: readonly AgentPersistenceLike[];
  },
): Promise<boolean> {
  if (
    !timestamps.createdAt &&
    !timestamps.updatedAt &&
    timestamps.lastUserMessageAt === undefined &&
    !timestamps.previousSessions?.length
  ) {
    return false;
  }
  const agentsDir = path.join(getPaseoHome(), "agents");
  if (!existsSync(agentsDir)) return false;
  const targetName = `${agentId}.json`;
  let found: string | null = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    found = await walkFindFile(agentsDir, (name) => name === targetName, 2);
    if (found) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  if (!found) return false;
  try {
    const raw = await readFile(found, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (timestamps.createdAt) parsed.createdAt = timestamps.createdAt;
    if (timestamps.updatedAt) parsed.updatedAt = timestamps.updatedAt;
    if (timestamps.lastUserMessageAt !== undefined) {
      parsed.lastUserMessageAt = timestamps.lastUserMessageAt;
    }
    if (timestamps.previousSessions && timestamps.previousSessions.length > 0) {
      parsed.previousSessions = [...timestamps.previousSessions];
    }
    const tmp = `${found}.forkly-${process.pid}-${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(parsed, null, 2), { mode: 0o600 });
    await rename(tmp, found);
    return true;
  } catch {
    return false;
  }
}

async function backupFileOnce(srcPath: string, dstPath: string): Promise<void> {
  if (existsSync(dstPath)) return;
  await mkdir(path.dirname(dstPath), { recursive: true });
  await copyFile(srcPath, dstPath);
}

/**
 * Backs up the active provider session (once) and clears its conversation turns to 0 while
 * keeping the same session ID/header so `daemon.refreshAgent(agentId)` resumes cleanly with
 * zero prior turns and receives only the active context window via `agent.open.before`.
 */
export async function resetProviderSessionToEmpty(params: {
  agentId: string;
  provider: string;
  rawSessionId: string;
  nativeHandle?: string | null;
  cwd: string;
}): Promise<boolean> {
  const { agentId, provider, rawSessionId, nativeHandle, cwd } = params;

  if (provider === "antigravity") {
    const dbPath = path.join(
      homedir(),
      ".gemini",
      "antigravity-cli",
      "conversations",
      `${rawSessionId}.db`,
    );
    if (!existsSync(dbPath)) return false;

    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } finally {
      db.close();
    }

    const bakPath = getBackupFilePath(agentId, provider, rawSessionId);
    await backupFileOnce(dbPath, bakPath);

    const clearDb = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      clearDb.exec(
        "BEGIN IMMEDIATE; DELETE FROM steps; DELETE FROM gen_metadata; DELETE FROM executor_metadata; DELETE FROM parent_references; DELETE FROM battle_mode_infos; COMMIT; PRAGMA wal_checkpoint(TRUNCATE);",
      );
    } finally {
      clearDb.close();
    }
    return true;
  }

  if (provider === "pi") {
    const filePath = await findPiSessionFile(rawSessionId, nativeHandle);
    const bakPath = getBackupFilePath(agentId, provider, rawSessionId);
    await backupFileOnce(filePath, bakPath);

    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    if (lines.length === 0) return false;
    const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const kept: Record<string, unknown>[] = [entries[0]!];
    for (let i = 1; i < entries.length; i += 1) {
      const entry = entries[i]!;
      if (entry.type === "model_change" || entry.type === "thinking_level_change") {
        const prev = kept.length > 1 ? kept[kept.length - 1]! : null;
        kept.push({
          ...entry,
          parentId: prev && typeof prev.id === "string" ? prev.id : null,
        });
      }
    }
    await writeFile(filePath, `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`, { mode: 0o600 });
    return true;
  }

  if (provider === "codex") {
    const { filePath } = await findCodexRollout(rawSessionId);
    const bakPath = getBackupFilePath(agentId, provider, rawSessionId);
    await backupFileOnce(filePath, bakPath);

    const raw = await readFile(filePath, "utf8");
    const firstNewline = raw.indexOf("\n");
    const headerLine = firstNewline === -1 ? raw.trim() : raw.slice(0, firstNewline).trim();
    if (!headerLine) return false;
    await writeFile(filePath, `${headerLine}\n`, { mode: 0o600 });
    return true;
  }

  if (provider === "claude") {
    const filePath = await findClaudeTranscript(rawSessionId, cwd);
    const bakPath = getBackupFilePath(agentId, provider, rawSessionId);
    await backupFileOnce(filePath, bakPath);
    await writeFile(filePath, "", { mode: 0o600 });
    return true;
  }

  if (provider === "opencode") {
    const dataHome = process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share");
    const dbPath = path.join(dataHome, "opencode", "opencode.db");
    if (!existsSync(dbPath)) return false;

    const bakPath = getBackupFilePath(agentId, provider, rawSessionId);
    if (!existsSync(bakPath)) {
      const readDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
      let snapshot: OpenCodePreResetBackup | null = null;
      try {
        snapshot = readOpenCodeSessionSnapshot(readDb, rawSessionId);
      } finally {
        readDb.close();
      }
      if (!snapshot) return false;
      // Save one-time pre-reset JSON snapshot atomically before deleting any rows.
      await mkdir(path.dirname(bakPath), { recursive: true });
      const tmp = `${bakPath}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
      await rename(tmp, bakPath);
    }

    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (sqliteTableExists(db, "session_v2")) {
          const exists = db
            .prepare("SELECT 1 FROM session_v2 WHERE id = ?")
            .get(rawSessionId);
          if (exists) {
            if (sqliteTableExists(db, "session_part")) {
              db.prepare("DELETE FROM session_part WHERE session_id = ?").run(rawSessionId);
            }
            if (sqliteTableExists(db, "blob_ref")) {
              db.prepare("DELETE FROM blob_ref WHERE session_id = ?").run(rawSessionId);
            }
            if (sqliteTableExists(db, "session_message")) {
              db.prepare("DELETE FROM session_message WHERE session_id = ?").run(rawSessionId);
            }
            db.exec("COMMIT");
            return true;
          }
        }
        if (sqliteTableExists(db, "session")) {
          const exists = db
            .prepare("SELECT 1 FROM session WHERE id = ?")
            .get(rawSessionId);
          if (exists) {
            if (sqliteTableExists(db, "part")) {
              db.prepare("DELETE FROM part WHERE session_id = ?").run(rawSessionId);
            }
            if (sqliteTableExists(db, "message")) {
              db.prepare("DELETE FROM message WHERE session_id = ?").run(rawSessionId);
            }
            db.exec("COMMIT");
            return true;
          }
        }
        db.exec("ROLLBACK");
        return false;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
    } finally {
      db.close();
    }
  }

  return false;
}

export const SWITCH_SUMMARY_BLOCK_RE = /<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g;

/**
 * Strips Paseo's unfiltered `<chat-history-summary>...</chat-history-summary>` from turn 1 of a
 * newly provider-switched session when a Forkly context anchor was active during the switch, so
 * subsequent turns on the new harness do not carry pre-anchor tokens.
 */
export async function stripSwitchHandoffFromSession(params: {
  provider: string;
  rawSessionId: string;
  nativeHandle?: string | null;
  cwd: string;
}): Promise<boolean> {
  const { provider, rawSessionId, nativeHandle, cwd } = params;

  if (provider === "antigravity") {
    const dbPath = path.join(
      homedir(),
      ".gemini",
      "antigravity-cli",
      "conversations",
      `${rawSessionId}.db`,
    );
    if (!existsSync(dbPath)) return false;
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const row = db
        .prepare("SELECT idx, step_payload AS data FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1")
        .get() as { idx: number; data: Uint8Array | null } | undefined;
      if (!row?.data) return false;
      const buf = Buffer.from(row.data);
      const startTag = Buffer.from("<chat-history-summary>", "utf8");
      const endTag = Buffer.from("</chat-history-summary>", "utf8");
      const startIdx = buf.indexOf(startTag);
      const endIdx = startIdx !== -1 ? buf.indexOf(endTag, startIdx) : -1;
      if (startIdx === -1 || endIdx === -1) return false;
      // Preserve exact byte length so protobuf string wire lengths remain valid.
      buf.fill(0x20, startIdx, endIdx + endTag.length);
      db.prepare("UPDATE steps SET step_payload = ? WHERE idx = ?").run(buf, row.idx);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      return true;
    } finally {
      db.close();
    }
  }

  if (provider === "pi" || provider === "codex" || provider === "claude") {
    const filePath =
      provider === "pi"
        ? await findPiSessionFile(rawSessionId, nativeHandle)
        : provider === "codex"
          ? (await findCodexRollout(rawSessionId)).filePath
          : await findClaudeTranscript(rawSessionId, cwd);
    const raw = await readFile(filePath, "utf8");
    if (!raw.includes("<chat-history-summary>")) return false;
    const lines = raw.split("\n");
    let modified = false;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || !line.includes("<chat-history-summary>")) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        const cleanStrings = (node: unknown): unknown => {
          if (typeof node === "string") {
            const cleaned = node.replace(SWITCH_SUMMARY_BLOCK_RE, "");
            if (cleaned !== node) modified = true;
            return cleaned;
          }
          if (Array.isArray(node)) return node.map(cleanStrings);
          if (node && typeof node === "object") {
            const next: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
              next[k] = cleanStrings(v);
            }
            return next;
          }
          return node;
        };
        lines[i] = JSON.stringify(cleanStrings(parsed));
      } catch {
        // Leave non-JSON lines intact.
      }
    }
    if (!modified) return false;
    await writeFile(filePath, lines.join("\n"), { mode: 0o600 });
    return true;
  }

  return false;
}
