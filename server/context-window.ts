import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ContextAnchor, StagedProviderSwitch } from "../shared/contracts";
import {
  extractRawSessionId,
  resetProviderSessionToEmpty,
  stripSwitchHandoffFromSession,
  type AgentPersistenceLike,
} from "./forkers";
import { cleanupDevinSwitchHandoff, seedDevinContextWindow } from "./devin";
import { withLocalDaemon } from "./local-daemon";

export interface ContextTimelineEntry {
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  rejected?: boolean;
  provider?: string | null;
  item: {
    type: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    name?: string;
    status?: string;
    images?: unknown[];
    attachments?: unknown[];
  };
}

export interface ContextAgentSnapshot {
  id: string;
  provider: string;
  cwd: string;
  title?: string | null;
  status?: string | null;
  persistence?: AgentPersistenceLike | null;
  runtimeInfo?: {
    provider?: string | null;
    sessionId?: string | null;
  } | null;
}

export interface StoredAgentContextState {
  selectedAnchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  appliedAtSeq: number;
  appliedSessionId: string | null;
  baseContextPrompt: string | null;
  suppressSwitchHandoff: boolean;
  updatedAt: string;
}

const MAX_CONTEXT_PROMPT_CHARS = 120_000;
const MAX_SINGLE_MESSAGE_CHARS = 32_000;

let stateCache: Map<string, StoredAgentContextState> | null = null;
const applyInFlight = new Map<string, Promise<{
  applied: boolean;
  resetPerformed: boolean;
  includedItems: number;
  appliedAnchorKey: string | null;
}>>();

function getStateFilePath(): string {
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "forkly", "context-state.json");
}

function loadStateMap(): Map<string, StoredAgentContextState> {
  if (stateCache) return stateCache;
  const map = new Map<string, StoredAgentContextState>();
  const filePath = getStateFilePath();
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, StoredAgentContextState>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [agentId, entry] of Object.entries(parsed)) {
          if (entry && typeof entry === "object") {
            map.set(agentId, {
              selectedAnchor: entry.selectedAnchor ?? null,
              appliedAnchorKey: typeof entry.appliedAnchorKey === "string" ? entry.appliedAnchorKey : null,
              appliedAtSeq: typeof entry.appliedAtSeq === "number" ? entry.appliedAtSeq : 0,
              appliedSessionId: typeof entry.appliedSessionId === "string" ? entry.appliedSessionId : null,
              baseContextPrompt: typeof entry.baseContextPrompt === "string" ? entry.baseContextPrompt : null,
              suppressSwitchHandoff: Boolean(entry.suppressSwitchHandoff),
              updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      // Start clean if persisted state file is corrupted.
    }
  }
  stateCache = map;
  return map;
}

function persistStateMap(): void {
  const map = loadStateMap();
  const filePath = getStateFilePath();
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const obj: Record<string, StoredAgentContextState> = {};
    for (const [k, v] of map.entries()) {
      if (v.selectedAnchor || v.appliedAnchorKey || v.baseContextPrompt) {
        obj[k] = v;
      }
    }
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Keep in-memory state even if disk persistence fails.
  }
}

export function computeNeedsSync(state: StoredAgentContextState | undefined): boolean {
  if (!state) return false;
  const selectedKey = state.selectedAnchor?.anchorKey ?? null;
  const appliedKey = state.appliedAnchorKey ?? null;
  return selectedKey !== appliedKey;
}

export function getAgentContextState(agentId: string): {
  anchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  needsSync: boolean;
} {
  const state = loadStateMap().get(agentId);
  return {
    anchor: state?.selectedAnchor ?? null,
    appliedAnchorKey: state?.appliedAnchorKey ?? null,
    needsSync: computeNeedsSync(state),
  };
}

export function getStoredContextRecord(agentId: string): StoredAgentContextState | undefined {
  return loadStateMap().get(agentId);
}

/** Fast synchronous lookup for `agent.open.before`. */
export function getActiveContextPromptForOpen(agentId: string): string | null {
  const state = loadStateMap().get(agentId);
  if (!state?.baseContextPrompt) return null;
  return state.baseContextPrompt;
}

/**
 * Sets, switches, or toggles off the single active Context Start anchor for an agent.
 * Clicking the already-selected button unselects it; clicking another button switches to it.
 */
export function setAgentContextAnchor(
  agentId: string,
  anchor: ContextAnchor | null,
): {
  anchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  needsSync: boolean;
} {
  const map = loadStateMap();
  const existing = map.get(agentId);
  const nextAnchor =
    anchor && existing?.selectedAnchor?.anchorKey === anchor.anchorKey ? null : anchor;

  const next: StoredAgentContextState = {
    selectedAnchor: nextAnchor,
    appliedAnchorKey: existing?.appliedAnchorKey ?? null,
    appliedAtSeq: existing?.appliedAtSeq ?? 0,
    appliedSessionId: existing?.appliedSessionId ?? null,
    baseContextPrompt: existing?.baseContextPrompt ?? null,
    suppressSwitchHandoff: existing?.suppressSwitchHandoff ?? false,
    updatedAt: new Date().toISOString(),
  };

  if (!next.selectedAnchor && !next.appliedAnchorKey && !next.baseContextPrompt) {
    map.delete(agentId);
  } else {
    map.set(agentId, next);
  }
  persistStateMap();

  return {
    anchor: next.selectedAnchor,
    appliedAnchorKey: next.appliedAnchorKey,
    needsSync: computeNeedsSync(next),
  };
}

/** Copies active base context onto a forked agent if the fork point is after a context reset. */
export function inheritContextStateOnFork(
  sourceAgentId: string,
  newAgentId: string,
  cutoffMaxSeq: number | undefined,
): void {
  const src = loadStateMap().get(sourceAgentId);
  if (!src?.baseContextPrompt || !src.appliedAnchorKey) return;
  if (cutoffMaxSeq !== undefined && src.appliedAtSeq > 0 && cutoffMaxSeq <= src.appliedAtSeq) {
    return;
  }
  const map = loadStateMap();
  map.set(newAgentId, {
    selectedAnchor: null,
    appliedAnchorKey: null,
    appliedAtSeq: 0,
    appliedSessionId: null,
    baseContextPrompt: src.baseContextPrompt,
    suppressSwitchHandoff: false,
    updatedAt: new Date().toISOString(),
  });
  persistStateMap();
}

export function deleteAgentContextState(agentId: string): void {
  const map = loadStateMap();
  if (map.delete(agentId)) {
    persistStateMap();
  }
}

function normalizeText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n...[truncated]...\n";
  const avail = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(avail * 0.6);
  const tail = avail - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/** Resolves the 0-based index in `entries` where the selected anchor begins (inclusive). */
export function resolveAnchorStartIndex(
  entries: readonly ContextTimelineEntry[],
  anchor: ContextAnchor | null,
): number {
  if (!anchor || entries.length === 0) return 0;
  const targetType = anchor.kind === "user" ? "user_message" : "assistant_message";

  // 1. Exact sequence range match.
  if (typeof anchor.seq === "number" && Number.isFinite(anchor.seq)) {
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      if (
        typeof e.seqStart === "number" &&
        typeof e.seqEnd === "number" &&
        anchor.seq >= e.seqStart &&
        anchor.seq <= e.seqEnd
      ) {
        return i;
      }
      if (e.seqStart === anchor.seq || e.seqEnd === anchor.seq) {
        return i;
      }
    }
    // Nearest entry of targetType at or just before seq.
    let nearestBefore = -1;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (typeof e.seqStart === "number" && e.seqStart > anchor.seq) break;
      if (e.item.type === targetType) nearestBefore = i;
    }
    if (nearestBefore !== -1) return nearestBefore;
  }

  // 2. Exact messageId match.
  if (anchor.messageId) {
    const byId = entries.findIndex(
      (e) => e.item.type === targetType && e.item.messageId === anchor.messageId,
    );
    if (byId !== -1) return byId;
  }

  // 3. Timestamp + preview text match.
  const targetMs = anchor.timestamp ? Date.parse(anchor.timestamp) : Number.NaN;
  const targetPreview = normalizeText(anchor.preview);
  if (Number.isFinite(targetMs)) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      const ms = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
      if (!Number.isFinite(ms)) continue;
      const delta = Math.abs(ms - targetMs);
      if (delta <= 5000 && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) return bestIdx;
  }

  if (targetPreview.length > 0) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      const norm = normalizeText(e.item.text);
      if (norm === targetPreview || (targetPreview.length >= 16 && norm.startsWith(targetPreview.slice(0, 60)))) {
        return i;
      }
    }
  }

  throw new Error("Could not locate the selected context start message in this conversation.");
}

function formatImageNotes(images: readonly unknown[] | undefined): string {
  if (!Array.isArray(images) || images.length === 0) return "";
  const lines: string[] = [];
  for (const raw of images) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const img = raw as Record<string, unknown>;
    const name = typeof img.fileName === "string" && img.fileName ? img.fileName : "image";
    const filePath = typeof img.path === "string" && img.path ? img.path : null;
    lines.push(filePath ? `[Attached image: ${name} (${filePath})]` : `[Attached image: ${name}]`);
  }
  return lines.join("\n");
}

function stripEmbeddedSwitchSummary(text: string): string {
  return text.replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "").trim();
}

export function buildContextPromptFromEntries(params: {
  entries: readonly ContextTimelineEntry[];
  anchor: ContextAnchor | null;
  agent: Pick<ContextAgentSnapshot, "title" | "cwd">;
  forProviderSwitch?: boolean;
}): { prompt: string; includedItems: number; maxSeq: number; startIndex: number } {
  const { entries, anchor, agent, forProviderSwitch } = params;
  const startIndex = resolveAnchorStartIndex(entries, anchor);
  const sliced = entries.slice(startIndex);
  const maxSeq = entries.reduce(
    (max, e) => Math.max(max, typeof e.seqEnd === "number" ? e.seqEnd : (e.seqStart ?? 0)),
    0,
  );

  // Deduplicate chunked duplicate user_message entries sharing a messageId, and skip rejected turns.
  const blocks: string[] = [];
  let lastUserMsgId: string | null = null;
  let lastUserBlockIdx = -1;

  for (const entry of sliced) {
    if (entry.rejected) continue;
    const item = entry.item;

    if (item.type === "user_message") {
      const cleaned = stripEmbeddedSwitchSummary(item.text ?? "");
      const imgNotes = formatImageNotes(item.images);
      const body = [cleaned, imgNotes].filter(Boolean).join("\n").trim();
      if (!body) continue;

      const msgId = typeof item.messageId === "string" && item.messageId ? item.messageId : null;
      if (msgId && msgId === lastUserMsgId && lastUserBlockIdx >= 0) {
        // Keep the more complete chunk when ACP replays a split user_message_chunk.
        if (body.length > blocks[lastUserBlockIdx]!.length) {
          blocks[lastUserBlockIdx] = `User:\n${truncateMiddle(body, MAX_SINGLE_MESSAGE_CHARS)}`;
        }
        continue;
      }

      lastUserMsgId = msgId;
      lastUserBlockIdx = blocks.length;
      blocks.push(`User:\n${truncateMiddle(body, MAX_SINGLE_MESSAGE_CHARS)}`);
      continue;
    }

    lastUserMsgId = null;
    lastUserBlockIdx = -1;

    if (item.type === "assistant_message") {
      const text = (item.text ?? "").trim();
      if (!text) continue;
      blocks.push(`Assistant:\n${truncateMiddle(text, MAX_SINGLE_MESSAGE_CHARS)}`);
      continue;
    }

    if (item.type === "tool_call" && typeof item.name === "string" && item.name) {
      const status = typeof item.status === "string" && item.status ? item.status : "completed";
      blocks.push(`[Tool ${item.name}: ${status}]`);
    }
  }

  // Fit within MAX_CONTEXT_PROMPT_CHARS while always preserving the anchor block and newest blocks.
  let fittedBlocks = blocks;
  const totalLen = blocks.reduce((acc, b) => acc + b.length + 2, 0);
  if (totalLen > MAX_CONTEXT_PROMPT_CHARS && blocks.length > 1) {
    const anchorBlock = blocks[0]!;
    const keptTail: string[] = [];
    let remaining = MAX_CONTEXT_PROMPT_CHARS - anchorBlock.length - 80;
    for (let i = blocks.length - 1; i >= 1; i -= 1) {
      const block = blocks[i]!;
      if (block.length + 2 > remaining) break;
      keptTail.push(block);
      remaining -= block.length + 2;
    }
    keptTail.reverse();
    fittedBlocks = [anchorBlock, "[...middle turns truncated to fit context budget...]", ...keptTail];
  }

  const headerLines = [
    anchor
      ? "The user explicitly pinned the active conversation context to start from the message below."
      : "The user restored full conversation context for this session.",
    anchor
      ? "All earlier messages before this point were intentionally excluded. Treat ONLY the conversation below (plus any subsequent messages in this session) as active context, and do not reference or rely on omitted earlier messages."
      : "Treat the conversation below (plus any subsequent messages in this session) as the active conversation context.",
  ];
  if (forProviderSwitch) {
    headerLines.push(
      "IMPORTANT: If a <chat-history-summary> block is also attached to the next prompt by a harness switch, ignore any earlier turns in it that precede the messages listed inside this <forkly-active-context> block.",
    );
  }
  if (agent.title?.trim()) {
    headerLines.push(`Conversation: ${agent.title.trim()}`);
  }
  if (agent.cwd?.trim()) {
    headerLines.push(`Directory: ${agent.cwd.trim()}`);
  }

  const prompt = [
    "<forkly-active-context>",
    headerLines.join("\n"),
    "",
    fittedBlocks.join("\n\n"),
    "</forkly-active-context>",
  ].join("\n");

  return { prompt, includedItems: fittedBlocks.length, maxSeq, startIndex };
}

export async function applyContextWindowForAgent(params: {
  agentId: string;
  agent: ContextAgentSnapshot;
  entries: readonly ContextTimelineEntry[];
  stagedProviderSwitch?: StagedProviderSwitch | null;
}): Promise<{
  applied: boolean;
  resetPerformed: boolean;
  includedItems: number;
  appliedAnchorKey: string | null;
}> {
  const { agentId, agent, entries, stagedProviderSwitch } = params;
  const inflight = applyInFlight.get(agentId);
  if (inflight) return inflight;

  const task = (async () => {
    const map = loadStateMap();
    const existing = map.get(agentId);
    if (!computeNeedsSync(existing)) {
      return {
        applied: true,
        resetPerformed: false,
        includedItems: 0,
        appliedAnchorKey: existing?.appliedAnchorKey ?? null,
      };
    }

    const selectedAnchor = existing?.selectedAnchor ?? null;
    const selectedKey = selectedAnchor?.anchorKey ?? null;
    const firstUserIndex = entries.findIndex((e) => !e.rejected && e.item.type === "user_message");

    // Optimization: pinning the very first message on an untouched session needs no reset.
    if (selectedAnchor && !existing?.appliedAnchorKey) {
      const startIndex = resolveAnchorStartIndex(entries, selectedAnchor);
      if (firstUserIndex >= 0 && startIndex <= firstUserIndex) {
        const next: StoredAgentContextState = {
          selectedAnchor,
          appliedAnchorKey: selectedKey,
          appliedAtSeq: 0,
          appliedSessionId: existing?.appliedSessionId ?? null,
          baseContextPrompt: null,
          suppressSwitchHandoff: false,
          updatedAt: new Date().toISOString(),
        };
        map.set(agentId, next);
        persistStateMap();
        return {
          applied: true,
          resetPerformed: false,
          includedItems: entries.length,
          appliedAnchorKey: selectedKey,
        };
      }
    }

    const isSwitchingProvider = Boolean(
      stagedProviderSwitch?.provider && stagedProviderSwitch.provider !== agent.provider,
    );

    const { prompt, includedItems, maxSeq } = buildContextPromptFromEntries({
      entries,
      anchor: selectedAnchor,
      agent,
      forProviderSwitch: isSwitchingProvider,
    });

    if (isSwitchingProvider) {
      // Paseo's switchAgentProvider will launch a brand-new session on the target provider
      // and invoke `agent.open.before`, which injects `baseContextPrompt`.
      const next: StoredAgentContextState = {
        selectedAnchor,
        appliedAnchorKey: selectedKey,
        appliedAtSeq: maxSeq,
        appliedSessionId: null,
        baseContextPrompt: prompt,
        suppressSwitchHandoff: true,
        updatedAt: new Date().toISOString(),
      };
      map.set(agentId, next);
      persistStateMap();
      return {
        applied: true,
        resetPerformed: false,
        includedItems,
        appliedAnchorKey: selectedKey,
      };
    }

    const rawSid =
      extractRawSessionId(agent.provider, agent.persistence) ??
      (agent.runtimeInfo?.sessionId
        ? extractRawSessionId(agent.provider, { sessionId: agent.runtimeInfo.sessionId })
        : null);

    let resetPerformed = false;
    if (rawSid) {
      if (agent.status === "running") {
        const cancel = withLocalDaemon((d) => d.cancelAgent(agentId));
        // Devin writes its turn into the same message tree Forkly re-roots below, so only seed it
        // once the running turn has actually stopped.
        if (agent.provider === "devin") await cancel;
        else await cancel.catch(() => undefined);
      }
      if (agent.provider === "devin") {
        // Paseo's ACP integration ignores appendSystemPrompt, so Devin receives the active
        // context natively as a system node on a fresh chain linked to the previous head.
        seedDevinContextWindow({ rawSessionId: rawSid, prompt });
        resetPerformed = true;
      } else {
        resetPerformed = await resetProviderSessionToEmpty({
          agentId,
          provider: agent.provider,
          rawSessionId: rawSid,
          nativeHandle: agent.persistence?.nativeHandle ?? null,
          cwd: agent.cwd,
        });
      }
    }

    const next: StoredAgentContextState = {
      selectedAnchor,
      appliedAnchorKey: selectedKey,
      appliedAtSeq: maxSeq,
      appliedSessionId: rawSid,
      baseContextPrompt: prompt,
      suppressSwitchHandoff: false,
      updatedAt: new Date().toISOString(),
    };
    map.set(agentId, next);
    persistStateMap();

    // Reload the agent session so the provider opens the emptied session AND receives
    // the exact sliced context via our `agent.open.before` hook.
    await withLocalDaemon((d) => d.refreshAgent(agentId));

    return {
      applied: true,
      resetPerformed,
      includedItems,
      appliedAnchorKey: selectedKey,
    };
  })().finally(() => {
    applyInFlight.delete(agentId);
  });

  applyInFlight.set(agentId, task);
  return task;
}

/**
 * Cleans Paseo's unfiltered `<chat-history-summary>` from turn 1 on disk after a provider switch
 * completes when a Forkly context anchor was active during the switch.
 */
export async function cleanupPostSwitchHandoffIfNeeded(agentId: string): Promise<void> {
  const map = loadStateMap();
  const state = map.get(agentId);
  if (!state?.suppressSwitchHandoff) return;

  try {
    const agent = await withLocalDaemon(async (d) => {
      const res = await d.fetchAgent(agentId);
      return res?.agent as unknown as ContextAgentSnapshot | undefined;
    });
    if (!agent) return;
    const rawSid =
      extractRawSessionId(agent.provider, agent.persistence) ??
      (agent.runtimeInfo?.sessionId
        ? extractRawSessionId(agent.provider, { sessionId: agent.runtimeInfo.sessionId })
        : null);
    if (!rawSid) return;

    let stripped: boolean;
    if (agent.provider === "devin") {
      // Devin cannot receive `baseContextPrompt` via appendSystemPrompt, so carry it natively.
      stripped = cleanupDevinSwitchHandoff({
        rawSessionId: rawSid,
        contextPrompt: state.baseContextPrompt ?? undefined,
      });
    } else {
      stripped = await stripSwitchHandoffFromSession({
        provider: agent.provider,
        rawSessionId: rawSid,
        nativeHandle: agent.persistence?.nativeHandle ?? null,
        cwd: agent.cwd,
      });
    }

    state.suppressSwitchHandoff = false;
    state.appliedSessionId = rawSid;
    state.updatedAt = new Date().toISOString();
    map.set(agentId, state);
    persistStateMap();

    if (stripped) {
      await withLocalDaemon((d) => d.refreshAgent(agentId)).catch(() => undefined);
    }
  } catch {
    // Non-fatal; `<forkly-active-context>` system prompt still governs model behavior.
  }
}
