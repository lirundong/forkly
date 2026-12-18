import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  resolveCutoff,
  SWITCH_SUMMARY_BLOCK_RE,
  type NativeCutoffHint,
  type NativeForkResult,
  type NativeTurnDescriptor,
} from "./forkers";

// ============================================================================
// Devin CLI (SQLite message tree in $XDG_DATA_HOME/devin/cli/sessions.db)
//
// Devin stores every session as a forest of `message_nodes` linked by `parent_node_id`; the
// active conversation is the chain from `sessions.main_chain_id` back to its root. Node IDs grow
// monotonically per session, so "all nodes with node_id <= N" is an exact snapshot of the session
// as it was when node N was written. Compaction starts a new chain (system prefix -> summary ->
// replayed recent turns) whose summary node carries `metadata.summarized_from = <last summarized
// node>`, which keeps the pre-compaction chain reachable. Forkly's Context Start uses the same
// idea: it starts a fresh chain (system prefix -> `<forkly-active-context>` system node) and links
// back to the previous head via `metadata.extensions["forkly/context_from_node"]`, so the full
// native history stays in the tree and stays forkable without a separate backup file.
// ============================================================================

export const DEVIN_CONTEXT_LINK_KEY = "forkly/context_from_node";
const FORKLY_CONTEXT_TAG = "<forkly-active-context>";
const MAX_LINK_DEPTH = 32;

interface DevinChatMessage {
  message_id?: unknown;
  role?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: unknown;
  metadata?: Record<string, unknown> | null;
}

interface DevinNode {
  id: number;
  parentId: number | null;
  row: Record<string, unknown>;
  msg: DevinChatMessage | null;
  meta: Record<string, unknown> | null;
}

type SqlValue = string | number | bigint | Uint8Array | null;

export function getDevinSessionsDbPath(): string {
  const dataHome = process.env.XDG_DATA_HOME?.trim() || path.join(homedir(), ".local", "share");
  return path.join(dataHome, "devin", "cli", "sessions.db");
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function tableExists(db: DatabaseSync, table: string): boolean {
  return Boolean(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table),
  );
}

function assertDevinSchema(db: DatabaseSync): void {
  const required: Record<string, string[]> = {
    sessions: ["id", "main_chain_id", "last_activity_at"],
    message_nodes: ["session_id", "node_id", "parent_node_id", "chat_message", "metadata"],
  };
  for (const [table, cols] of Object.entries(required)) {
    const have = tableColumns(db, table);
    const missing = cols.filter((c) => !have.has(c));
    if (have.size === 0 || missing.length > 0) {
      throw new Error(
        `Unsupported Devin sessions.db schema (table "${table}" is missing ${have.size === 0 ? "entirely" : missing.join(", ")}). Forkly may need an update for this Devin CLI version.`,
      );
    }
  }
}

function openDevinDb(options: { readOnly?: boolean } = {}): DatabaseSync {
  const dbPath = getDevinSessionsDbPath();
  if (!existsSync(dbPath)) {
    throw new Error(`Devin sessions database not found: ${dbPath}`);
  }
  // Devin CLI may hold the same DB open from a live `devin acp` process; wait on its locks.
  const db = new DatabaseSync(dbPath, { timeout: 10_000, readOnly: options.readOnly === true });
  try {
    assertDevinSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** `DatabaseSync#isTransaction` needs Node 22.16+; on older Node assume the transaction is gone. */
function isInTransaction(db: DatabaseSync): boolean {
  return (db as { isTransaction?: unknown }).isTransaction === true;
}

/** Runs `work` inside a short write transaction so concurrent Devin writers see an atomic change. */
function withDevinWriteTransaction<T>(work: (db: DatabaseSync) => T): T {
  const db = openDevinDb();
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure; the original error is more useful.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}

function loadSessionRow(db: DatabaseSync, sessionId: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(sessionId) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    throw new Error(`Devin session not found: ${sessionId} (${getDevinSessionsDbPath()})`);
  }
  return row;
}

function loadNodes(db: DatabaseSync, sessionId: string): Map<number, DevinNode> {
  const rows = db
    .prepare("SELECT * FROM message_nodes WHERE session_id = ? ORDER BY node_id ASC")
    .all(sessionId) as Array<Record<string, unknown>>;
  const nodes = new Map<number, DevinNode>();
  for (const row of rows) {
    const id = Number(row.node_id);
    if (!Number.isInteger(id)) continue;
    const parentRaw = row.parent_node_id;
    nodes.set(id, {
      id,
      parentId: parentRaw === null || parentRaw === undefined ? null : Number(parentRaw),
      row,
      msg: parseJsonObject(row.chat_message) as DevinChatMessage | null,
      meta: parseJsonObject(row.metadata),
    });
  }
  return nodes;
}

function walkChain(nodes: ReadonlyMap<number, DevinNode>, headId: number | null): DevinNode[] {
  const chain: DevinNode[] = [];
  const seen = new Set<number>();
  let cur = headId === null ? undefined : nodes.get(headId);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId === null ? undefined : nodes.get(cur.parentId);
  }
  return chain.reverse();
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function isUserTurn(node: DevinNode, requireUserInputFlag: boolean): boolean {
  if (node.msg?.role !== "user") return false;
  const flag = node.msg.metadata?.is_user_input;
  return requireUserInputFlag ? flag === true : flag !== false;
}

/** Newer Devin versions flag real user prompts with `is_user_input`; older ones do not. */
function usesUserInputFlag(nodes: ReadonlyMap<number, DevinNode>): boolean {
  return [...nodes.values()].some(
    (n) => n.msg?.role === "user" && typeof n.msg.metadata?.is_user_input === "boolean",
  );
}

function isForklyContextNode(node: DevinNode): boolean {
  return node.msg?.role === "system" && contentText(node.msg.content).startsWith(FORKLY_CONTEXT_TAG);
}

/** Node that a compaction summary or Forkly context window continues from, if any. */
function chainContinuationOf(node: DevinNode): number | null {
  const summarizedFrom = node.meta?.summarized_from;
  if (typeof summarizedFrom === "number" && Number.isInteger(summarizedFrom)) return summarizedFrom;
  const extensions = node.meta?.extensions;
  if (extensions && typeof extensions === "object" && !Array.isArray(extensions)) {
    const linked = (extensions as Record<string, unknown>)[DEVIN_CONTEXT_LINK_KEY];
    if (typeof linked === "number" && Number.isInteger(linked)) return linked;
  }
  return null;
}

/** Index of the last node on `chain` that links back to an earlier chain, or -1. */
function lastLinkIndex(nodes: ReadonlyMap<number, DevinNode>, chain: readonly DevinNode[]): number {
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const target = chainContinuationOf(chain[i]!);
    if (target !== null && nodes.has(target) && target < chain[i]!.id) return i;
  }
  return -1;
}

/**
 * Returns every logical user turn of the conversation ending at `headId`, oldest first, following
 * compaction and Context Start links back into earlier chains so turn numbering matches Paseo's
 * full timeline even after Devin summarized or Forkly scoped the active context.
 */
function collectLogicalUserTurns(
  nodes: ReadonlyMap<number, DevinNode>,
  headId: number,
  requireUserInputFlag: boolean,
  depth = 0,
): DevinNode[] {
  const chain = walkChain(nodes, headId);
  const linkIdx = lastLinkIndex(nodes, chain);
  const linkTarget = linkIdx === -1 ? null : chainContinuationOf(chain[linkIdx]!);
  const earlier =
    linkTarget !== null && depth < MAX_LINK_DEPTH
      ? collectLogicalUserTurns(nodes, linkTarget, requireUserInputFlag, depth + 1)
      : [];
  const later = chain.slice(linkIdx + 1).filter((n) => isUserTurn(n, requireUserInputFlag));
  return [...earlier, ...later];
}

/** User turns on the active chain after its last link: what Paseo replays when importing it. */
function collectActiveChainUserTurns(
  nodes: ReadonlyMap<number, DevinNode>,
  headId: number,
  requireUserInputFlag: boolean,
): DevinNode[] {
  const chain = walkChain(nodes, headId);
  return chain
    .slice(lastLinkIndex(nodes, chain) + 1)
    .filter((n) => isUserTurn(n, requireUserInputFlag));
}

/**
 * Every node of the conversation ending at `headId` in logical order, following the same links as
 * `collectLogicalUserTurns`. Nodes before the latest Context Start link are marked `live: false`.
 */
function collectLogicalNodes(
  nodes: ReadonlyMap<number, DevinNode>,
  headId: number,
  depth = 0,
): Array<{ node: DevinNode; live: boolean }> {
  const chain = walkChain(nodes, headId);
  const linkIdx = lastLinkIndex(nodes, chain);
  const linkNode = linkIdx === -1 ? null : chain[linkIdx]!;
  const linkTarget = linkNode ? chainContinuationOf(linkNode) : null;
  let earlier =
    linkTarget !== null && depth < MAX_LINK_DEPTH ? collectLogicalNodes(nodes, linkTarget, depth + 1) : [];
  if (linkNode && typeof linkNode.meta?.summarized_from !== "number") {
    // A Context Start link: everything before it is outside the live context window.
    earlier = earlier.map((entry) => ({ ...entry, live: false }));
  }
  return [...earlier, ...chain.slice(linkIdx + 1).map((node) => ({ node, live: true }))];
}

export interface DevinTurnMessage {
  role: string;
  content: string;
  toolCallIds: string[];
  toolCallId: string | null;
  /** Devin's per-message metadata (`created_at`, `request_id`, `metrics`, `generation_model`, ...). */
  metadata: Record<string, unknown>;
}

export interface DevinLogicalTurn {
  user: DevinTurnMessage;
  /** Messages after the user prompt up to the next user turn (assistant steps, tool results, ...). */
  messages: DevinTurnMessage[];
  /** False for turns before the latest Context Start reset (the "backup" part of the session). */
  live: boolean;
}

function toTurnMessage(node: DevinNode): DevinTurnMessage {
  const metadata = node.msg?.metadata;
  return {
    role: typeof node.msg?.role === "string" ? node.msg.role : "",
    content: contentText(node.msg?.content),
    toolCallIds: toolCallIdsOf(node),
    toolCallId: typeof node.msg?.tool_call_id === "string" ? node.msg.tool_call_id : null,
    metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {},
  };
}

/**
 * Read-only: returns a Devin session's logical user turns (numbered like `forkDevinSession`) with
 * the messages of each turn, for Turn stats and Context Window data. Returns [] when the session
 * or database is unavailable.
 */
export function readDevinLogicalTurns(sessionId: string): DevinLogicalTurn[] {
  let db: DatabaseSync | null = null;
  try {
    db = openDevinDb({ readOnly: true });
    const session = db.prepare("SELECT main_chain_id FROM sessions WHERE id = ?").get(sessionId) as
      | { main_chain_id: unknown }
      | undefined;
    const headId =
      session?.main_chain_id === null || session?.main_chain_id === undefined
        ? null
        : Number(session.main_chain_id);
    if (headId === null) return [];
    const nodes = loadNodes(db, sessionId);
    if (!nodes.has(headId)) return [];
    const requireFlag = usesUserInputFlag(nodes);
    const turns: DevinLogicalTurn[] = [];
    for (const { node, live } of collectLogicalNodes(nodes, headId)) {
      if (isUserTurn(node, requireFlag)) {
        turns.push({ user: toTurnMessage(node), messages: [], live });
      } else if (turns.length > 0 && !isForklyContextNode(node)) {
        turns.at(-1)!.messages.push(toTurnMessage(node));
      }
    }
    return turns;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure.
    }
  }
}

function toolCallIdsOf(node: DevinNode): string[] {
  const calls = node.msg?.tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls
    .map((c) => (c && typeof c === "object" ? (c as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

/** Moves the cut point before a trailing assistant step whose tool calls never got results. */
function trimDanglingToolCalls(nodes: ReadonlyMap<number, DevinNode>, cutId: number): number {
  let current = cutId;
  for (let guard = 0; guard < 8; guard += 1) {
    const chain = walkChain(nodes, current);
    const answered = new Set<string>();
    for (const n of chain) {
      if (n.msg?.role === "tool" && typeof n.msg.tool_call_id === "string") {
        answered.add(n.msg.tool_call_id);
      }
    }
    let lastCaller: DevinNode | undefined;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const n = chain[i]!;
      if (n.msg?.role === "user") break;
      if (n.msg?.role === "assistant" && toolCallIdsOf(n).length > 0) {
        lastCaller = n;
        break;
      }
    }
    if (!lastCaller || toolCallIdsOf(lastCaller).every((id) => answered.has(id))) {
      return current;
    }
    if (lastCaller.parentId === null) return current;
    current = lastCaller.parentId;
  }
  return current;
}

function generateDevinSessionId(db: DatabaseSync): string {
  const exists = db.prepare("SELECT 1 FROM sessions WHERE id = ?");
  for (let i = 0; i < 16; i += 1) {
    const candidate = `forkly-${randomBytes(4).toString("hex")}`;
    if (!exists.get(candidate)) return candidate;
  }
  throw new Error("Could not allocate a unique Devin session ID.");
}

function insertRow(db: DatabaseSync, table: string, row: Record<string, unknown>) {
  const cols = Object.keys(row);
  const sql = `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols
    .map(() => "?")
    .join(", ")})`;
  return db.prepare(sql).run(...cols.map((c) => (row[c] ?? null) as SqlValue));
}

function copySessionScopedRows(
  db: DatabaseSync,
  table: string,
  sourceSessionId: string,
  newSessionId: string,
  keep: (row: Record<string, unknown>) => boolean = () => true,
): void {
  if (!tableExists(db, table) || !tableColumns(db, table).has("session_id")) return;
  const rows = db
    .prepare(`SELECT * FROM "${table}" WHERE session_id = ?`)
    .all(sourceSessionId) as Array<Record<string, unknown>>;
  for (const row of rows) {
    if (!keep(row)) continue;
    insertRow(db, table, { ...row, session_id: newSessionId });
  }
}

/**
 * When a cut lands right at a chain boundary (a compaction summary or a Context Start node, or
 * only replayed copies after one) with no user turn after the boundary, forking that chain would
 * import a conversation with no visible history. Prefer the equivalent point on the earlier chain
 * instead (the linked node, or the original of a replayed copy, matched by `message_id`), which
 * mirrors the pre-reset backup Forkly uses for file-based providers.
 */
function preferVisibleHistoryCut(nodes: ReadonlyMap<number, DevinNode>, cutId: number): number {
  let current = cutId;
  for (let guard = 0; guard < MAX_LINK_DEPTH; guard += 1) {
    const chain = walkChain(nodes, current);
    const linkIdx = lastLinkIndex(nodes, chain);
    if (linkIdx === -1) return current;
    const afterLink = chain.slice(linkIdx + 1);
    if (afterLink.some((n) => n.msg?.role === "user")) return current;

    const linkNode = chain[linkIdx]!;
    let next: number | null = null;
    const tail = afterLink.at(-1);
    const tailMessageId = typeof tail?.msg?.message_id === "string" ? tail.msg.message_id : null;
    if (tail && tailMessageId) {
      const onChain = new Set(chain.map((n) => n.id));
      for (const candidate of nodes.values()) {
        if (candidate.id >= linkNode.id) break;
        if (!onChain.has(candidate.id) && candidate.msg?.message_id === tailMessageId) {
          next = candidate.id;
        }
      }
    }
    next ??= chainContinuationOf(linkNode);
    if (next === null || next >= current) return current;
    current = next;
  }
  return current;
}

/**
 * Clones a Devin session up to `cutoffTurn` user turns into a new session row in the same
 * sessions.db. The source session is never modified.
 */
export function forkDevinSession(
  sourceSessionId: string,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): NativeForkResult {
  return withDevinWriteTransaction((db) => {
    const session = loadSessionRow(db, sourceSessionId);
    const nodes = loadNodes(db, sourceSessionId);
    const headRaw = session.main_chain_id;
    const headId = headRaw === null || headRaw === undefined ? null : Number(headRaw);
    if (headId === null || !nodes.has(headId)) {
      throw new Error("This Devin session has no saved conversation yet. Send a message first.");
    }

    const requireFlag = usesUserInputFlag(nodes);
    // Paseo's timeline for this session holds either every logical turn (the chat that compacted
    // or pinned Context Start) or only the active chain (a chat imported from a compacted or scoped
    // session, which Paseo replays from `main_chain_id`). Number turns the same way Paseo does, so
    // repeated prompts such as "continue" cannot resolve to a turn from the wrong chain.
    const fullTurns = collectLogicalUserTurns(nodes, headId, requireFlag);
    const activeTurns = collectActiveChainUserTurns(nodes, headId, requireFlag);
    const expected = hint?.expectedSegmentTurns;
    const turns =
      expected !== undefined && expected !== fullTurns.length && expected === activeTurns.length
        ? activeTurns
        : fullTurns;
    const totalTurns = turns.length;
    const nativeTurns: NativeTurnDescriptor[] = turns.map((n) => ({
      id: typeof n.msg?.message_id === "string" ? n.msg.message_id : undefined,
      text: contentText(n.msg?.content),
    }));
    const keptTurns = resolveCutoff(totalTurns, cutoffTurn, nativeTurns, hint);

    let cutId: number;
    if (keptTurns < totalTurns) {
      const nextTurn = turns[keptTurns]!;
      if (nextTurn.parentId === null) {
        throw new Error("Devin session tree is missing the context before that message.");
      }
      cutId = nextTurn.parentId;
    } else {
      cutId = headId;
    }
    cutId = preferVisibleHistoryCut(nodes, cutId);
    cutId = trimDanglingToolCalls(nodes, cutId);

    const newSessionId = generateDevinSessionId(db);
    const nowSec = Math.floor(Date.now() / 1000);
    insertRow(db, "sessions", {
      ...session,
      id: newSessionId,
      main_chain_id: cutId,
      ...("created_at" in session ? { created_at: nowSec } : {}),
      last_activity_at: nowSec,
    });

    const nodeCols = tableColumns(db, "message_nodes");
    // Best-effort: keep forked turns searchable in Devin's contentless FTS index. Forking does not
    // depend on it, so a different index layout just skips indexing.
    let searchInsert: ReturnType<DatabaseSync["prepare"]> | null = null;
    if (tableExists(db, "message_search")) {
      try {
        searchInsert = db.prepare("INSERT INTO message_search(rowid, content) VALUES (?, ?)");
      } catch {
        searchInsert = null;
      }
    }
    const copiedToolCallIds = new Set<string>();
    const copiedNodeIds = new Set<number>();
    for (const node of nodes.values()) {
      if (node.id > cutId) continue;
      const row: Record<string, unknown> = {};
      for (const [col, value] of Object.entries(node.row)) {
        if (col === "row_id" || !nodeCols.has(col)) continue;
        row[col] = value;
      }
      row.session_id = newSessionId;
      const result = insertRow(db, "message_nodes", row);
      copiedNodeIds.add(node.id);
      for (const id of toolCallIdsOf(node)) copiedToolCallIds.add(id);
      if (typeof node.msg?.tool_call_id === "string") copiedToolCallIds.add(node.msg.tool_call_id);

      const role = node.msg?.role;
      const text = contentText(node.msg?.content).trim();
      if (searchInsert && text && (role === "user" || role === "assistant")) {
        try {
          searchInsert.run(result.lastInsertRowid, text);
        } catch (error) {
          // A statement error that rolled back the whole transaction must not be swallowed, or the
          // remaining inserts would autocommit on their own.
          if (!isInTransaction(db)) throw error;
          searchInsert = null;
        }
      }
    }

    copySessionScopedRows(db, "tool_call_state", sourceSessionId, newSessionId, (row) =>
      copiedToolCallIds.has(String(row.tool_call_id)),
    );
    copySessionScopedRows(db, "session_window_tools", sourceSessionId, newSessionId);
    copySessionScopedRows(db, "live_row_times", sourceSessionId, newSessionId);
    copySessionScopedRows(db, "subagent_heads", sourceSessionId, newSessionId, (row) =>
      copiedNodeIds.has(Number(row.chain_node_id)),
    );

    return { importSessionId: newSessionId, keptTurns, totalTurns };
  });
}

export function renameDevinSessionBestEffort(sessionId: string, title: string): void {
  try {
    withDevinWriteTransaction((db) => {
      db.prepare("UPDATE sessions SET title = ? WHERE id = ?").run(title, sessionId);
    });
  } catch {
    // Title is cosmetic inside Devin's own session list.
  }
}

/**
 * Scopes a Devin session's model context to `prompt` (a `<forkly-active-context>` transcript),
 * inside the caller's transaction.
 *
 * - `reset`: starts a new chain from the session's system prefix followed by a system node with
 *   the prompt, linked back to the previous head so earlier turns remain in the tree and forkable.
 * - `prepend`: inserts the prompt right after the system prefix and replays the rest of the
 *   current chain after it as copies (like Devin's own compaction replay), so the turns that
 *   already ran on this session stay inside the active window. Used right after a harness switch
 *   into Devin, whose unfiltered handoff summary has just been stripped.
 *
 * Paseo's ACP integration does not support `appendSystemPrompt`, so this native system node is
 * how Devin receives the active context window.
 */
function seedContextWindowInTransaction(
  db: DatabaseSync,
  rawSessionId: string,
  prompt: string,
  mode: "reset" | "prepend",
): void {
  const session = loadSessionRow(db, rawSessionId);
  const nodes = loadNodes(db, rawSessionId);
  const headRaw = session.main_chain_id;
  const headId = headRaw === null || headRaw === undefined ? null : Number(headRaw);
  const chain = headId === null ? [] : walkChain(nodes, headId);

  let parent: DevinNode | null = null;
  let prefixLength = 0;
  for (const node of chain) {
    if (
      node.msg?.role !== "system" ||
      chainContinuationOf(node) !== null ||
      isForklyContextNode(node)
    ) {
      break;
    }
    parent = node;
    prefixLength += 1;
  }
  const replayed =
    mode === "prepend" ? chain.slice(prefixLength).filter((n) => !isForklyContextNode(n)) : [];

  const maxRow = db
    .prepare("SELECT MAX(node_id) AS maxId FROM message_nodes WHERE session_id = ?")
    .get(rawSessionId) as { maxId: number | null } | undefined;
  const newNodeId = (maxRow?.maxId ?? -1) + 1;
  const now = new Date();
  const message = {
    message_id: randomUUID(),
    role: "system",
    content: prompt,
    metadata: {
      num_tokens: null,
      is_user_input: null,
      request_id: null,
      metrics: null,
      finish_reason: null,
      created_at: now.toISOString(),
      telemetry: { source: "system", operation: "unknown" },
    },
  };
  const rowMeta: Record<string, unknown> = {
    summarized_from: null,
    num_tokens_preceding: null,
    is_system_prefix: null,
    ...(mode === "reset" && headId !== null
      ? { extensions: { [DEVIN_CONTEXT_LINK_KEY]: headId } }
      : {}),
  };
  const nodeCols = tableColumns(db, "message_nodes");
  insertRow(db, "message_nodes", {
    session_id: rawSessionId,
    node_id: newNodeId,
    parent_node_id: parent?.id ?? null,
    chat_message: JSON.stringify(message),
    ...(nodeCols.has("created_at") ? { created_at: Math.floor(now.getTime() / 1000) } : {}),
    metadata: JSON.stringify(rowMeta),
  });
  let newHeadId = newNodeId;
  for (const original of replayed) {
    const row: Record<string, unknown> = {};
    for (const [col, value] of Object.entries(original.row)) {
      if (col === "row_id" || !nodeCols.has(col)) continue;
      row[col] = value;
    }
    const copyId = newHeadId + 1;
    insertRow(db, "message_nodes", { ...row, node_id: copyId, parent_node_id: newHeadId });
    newHeadId = copyId;
  }
  db.prepare("UPDATE sessions SET main_chain_id = ?, last_activity_at = ? WHERE id = ?").run(
    newHeadId,
    Math.floor(now.getTime() / 1000),
    rawSessionId,
  );
}

/**
 * Applies a Context Start window to a Devin session (see `seedContextWindowInTransaction`, `reset`
 * mode). Throws if the session is missing so callers never record a window that was not applied.
 */
export function seedDevinContextWindow(params: { rawSessionId: string; prompt: string }): void {
  withDevinWriteTransaction((db) =>
    seedContextWindowInTransaction(db, params.rawSessionId, params.prompt, "reset"),
  );
}

/** Removes Paseo's `<chat-history-summary>` handoff block from a Devin session's user messages. */
function stripSwitchHandoffInTransaction(db: DatabaseSync, rawSessionId: string): boolean {
  const rows = db
    .prepare(
      "SELECT node_id, chat_message FROM message_nodes WHERE session_id = ? AND instr(chat_message, '<chat-history-summary>') > 0",
    )
    .all(rawSessionId) as Array<{ node_id: number; chat_message: string }>;
  const update = db.prepare(
    "UPDATE message_nodes SET chat_message = ? WHERE session_id = ? AND node_id = ?",
  );
  let modified = false;
  for (const row of rows) {
    const msg = parseJsonObject(row.chat_message) as DevinChatMessage | null;
    if (!msg || msg.role !== "user") continue;
    let changed = false;
    const clean = (value: unknown): unknown => {
      if (typeof value === "string") {
        const next = value.replace(SWITCH_SUMMARY_BLOCK_RE, "");
        if (next !== value) changed = true;
        return next;
      }
      if (Array.isArray(value)) return value.map(clean);
      if (value && typeof value === "object") {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, clean(v)]),
        );
      }
      return value;
    };
    // Devin mirrors the prompt into metadata (e.g. ACP content blocks used for replay), so clean
    // every string in the message rather than only `content`.
    const next = clean(msg);
    if (!changed) continue;
    update.run(JSON.stringify(next), rawSessionId, row.node_id);
    modified = true;
  }
  return modified;
}

/**
 * After a harness switch into Devin with an active Context Start window: strips Paseo's unfiltered
 * handoff summary and, when given, carries the scoped `contextPrompt` natively in front of the turns
 * that already ran (`prepend` mode). Both happen in one transaction, so Devin never sees one without
 * the other. Returns whether the session changed; throws if the session is missing.
 */
export function cleanupDevinSwitchHandoff(params: {
  rawSessionId: string;
  contextPrompt?: string;
}): boolean {
  const { rawSessionId, contextPrompt } = params;
  return withDevinWriteTransaction((db) => {
    loadSessionRow(db, rawSessionId);
    const stripped = stripSwitchHandoffInTransaction(db, rawSessionId);
    if (!contextPrompt) return stripped;
    seedContextWindowInTransaction(db, rawSessionId, contextPrompt, "prepend");
    return true;
  });
}
