import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isSupportedProvider,
  SUPPORTED_PROVIDERS,
  type applyContextWindowRpc,
  type finalizeRewindRpc,
  type forkAtTurnRpc,
  type getContextStateRpc,
  type getContextWindowDataRpc,
  type getDraftContextWindowDataRpc,
  type getTurnMetricsRpc,
  type listTurnsRpc,
  type refreshUsageReportRpc,
  type rewindToMessageRpc,
  type SelectedAgentConfig,
  type setContextAnchorRpc,
  type StagedProviderSwitch,
  type syncSettingsRpc,
  type TurnSummary,
} from "../shared/contracts";
import {
  applyContextWindowForAgent,
  deleteAgentContextState,
  getAgentContextState,
  getStoredContextRecord,
  inheritContextStateOnFork,
  setAgentContextAnchor,
} from "./context-window";
import {
  extractAppendedTextAttachments,
  extractRawSessionId,
  findPreResetBackup,
  forkAntigravitySession,
  forkClaudeSession,
  forkCodexSession,
  forkOpenCodeSession,
  forkPiSession,
  loadStoredAgentPreviousSessions,
  patchStoredAgentTimestamps,
  preserveMultiHarnessTimeline,
  readSourceTurnPromptMetadata,
  renameOpenCodeSessionBestEffort,
  restoreTimelineUserAttachments,
  splitFlattenedTextAttachments,
  type AgentPersistenceLike,
  type NativeCutoffHint,
  type NativeForkResult,
  type SourceTurnPromptMeta,
  type UserTurnAttachments,
} from "./forkers";
import { forkDevinSession, renameDevinSessionBestEffort } from "./devin";
import { type LocalDaemon, withLocalDaemon } from "./local-daemon";
import {
  collectAgentContextWindowData,
  collectAgentTurnMetrics,
  collectDraftContextWindowData,
  refreshFallbackUsageReport,
  type AgentLastUsageLike,
  type TimelineTurnTarget,
} from "./turn-metrics";

// Scopes agent deletion strictly to source chats that rewindToMessage just replaced.
const REWIND_DELETE_TTL_MS = 60_000;
const pendingRewindDeletions = new Map<string, number>();

function registerRewindDeletion(sourceAgentId: string): void {
  const now = Date.now();
  for (const [id, expiresAt] of pendingRewindDeletions) {
    if (expiresAt <= now) pendingRewindDeletions.delete(id);
  }
  pendingRewindDeletions.set(sourceAgentId, now + REWIND_DELETE_TTL_MS);
}

interface TimelineEntryLike {
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  rejected?: boolean;
  provider?: string | null;
  turnMetrics?: readonly unknown[];
  item: {
    type: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    name?: string;
    status?: string;
    images?: unknown[];
    attachments?: unknown[];
    fromProvider?: string | null;
    toProvider?: string | null;
    fromSessionId?: string | null;
    toSessionId?: string | null;
  };
}

/**
 * One logical user turn in the canonical timeline. Merges consecutive/chunked `user_message` rows
 * sharing a `messageId` (e.g. long Antigravity `<chat-history-summary>` chunks replayed as two
 * `user_message_chunk:1` rows) and skips rejected prompts that never reached the provider.
 */
interface LogicalUserTurn {
  turnNumber: number;
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  text: string;
  messageIds: string[];
  images: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
}

interface AuthoritativeAgentLike {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  title?: string | null;
  status?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  runtimeInfo?: {
    provider?: string | null;
    sessionId?: string | null;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
  } | null;
  persistence?: AgentPersistenceLike | null;
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  lastUserMessageAt?: string | Date | null;
  labels?: Record<string, string> | null;
  lastUsage?: AgentLastUsageLike | null;
  sessionMetrics?: readonly unknown[] | null;
}

interface InheritedTimestamps {
  sourceCreatedAt: string | null;
  sourceLastActivityAt: string | null;
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  return null;
}

function extractInheritedTimestamps(parent: AuthoritativeAgentLike): InheritedTimestamps {
  const labels = parent.labels ?? {};
  const rawCreatedAt = toIsoTimestamp(parent.createdAt);
  const rawUpdatedAt = toIsoTimestamp(parent.updatedAt);
  const rawLastUserMessageAt = toIsoTimestamp(parent.lastUserMessageAt);
  const inheritedCreatedAt = toIsoTimestamp(labels["forkly.sourceCreatedAt"]);
  const inheritedLastActivityAt = toIsoTimestamp(labels["forkly.sourceLastActivityAt"]);

  const sourceCreatedAt = inheritedCreatedAt ?? rawCreatedAt;
  // Prefer real prompt activity on the source chat; if the source was an untouched fork/rewind,
  // carry forward its inherited activity timestamp rather than treating fork creation as new activity.
  const sourceLastActivityAt =
    rawLastUserMessageAt ?? inheritedLastActivityAt ?? rawUpdatedAt ?? sourceCreatedAt;

  return { sourceCreatedAt, sourceLastActivityAt };
}

interface ResolvedLiveSelection {
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  options: Record<string, unknown> | null;
}

interface HarnessSegment {
  provider: string;
  rawSessionId: string | null;
  nativeHandle: string | null;
  switchSeq: number | null;
  globalStartTurn: number;
  globalEndTurn: number;
  localTurnCount: number;
}

async function fetchAuthoritativeAgent(agentId: string): Promise<AuthoritativeAgentLike> {
  return withLocalDaemon(async (daemon) => {
    const res = await daemon.fetchAgent(agentId);
    if (!res?.agent) {
      throw new Error(`Agent ${agentId} was not found.`);
    }
    return res.agent as unknown as AuthoritativeAgentLike;
  });
}

function toPlainRecordArray(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
}

function resolveLiveSelection(
  agent: AuthoritativeAgentLike,
  selectedConfig?: SelectedAgentConfig,
): ResolvedLiveSelection {
  const provider = selectedConfig?.provider?.trim() || agent.provider;
  const sameProvider = provider === agent.provider;

  const model =
    selectedConfig?.model !== undefined && (selectedConfig.model !== null || !sameProvider)
      ? selectedConfig.model
      : sameProvider
        ? (agent.model ?? agent.runtimeInfo?.model ?? null)
        : null;
  const modeId =
    selectedConfig?.modeId !== undefined && (selectedConfig.modeId !== null || !sameProvider)
      ? selectedConfig.modeId
      : sameProvider
        ? (agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null)
        : null;
  const thinkingOptionId =
    selectedConfig?.thinkingOptionId !== undefined &&
    (selectedConfig.thinkingOptionId !== null || !sameProvider)
      ? selectedConfig.thinkingOptionId
      : sameProvider
        ? (agent.thinkingOptionId ??
          agent.effectiveThinkingOptionId ??
          agent.runtimeInfo?.thinkingOptionId ??
          null)
        : null;
  const options =
    selectedConfig?.options !== undefined &&
    ((selectedConfig.options !== null && Object.keys(selectedConfig.options).length > 0) ||
      !sameProvider)
      ? selectedConfig.options
      : sameProvider
        ? (agent.options ?? null)
        : null;

  return { provider, model, modeId, thinkingOptionId, options };
}

function toStagedProviderSwitch(selection: ResolvedLiveSelection): StagedProviderSwitch {
  return {
    provider: selection.provider,
    model: selection.model,
    modeId: selection.modeId,
    thinkingOptionId: selection.thinkingOptionId,
    providerOptions: selection.options ? { ...selection.options } : {},
  };
}

/** Fetches up to 10,000 canonical timeline entries, oldest first. */
async function fetchCanonicalTimeline(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
): Promise<TimelineEntryLike[]> {
  const handle = paseo.agents.ref(agentId);
  const pages: TimelineEntryLike[][] = [];
  let page = await handle.timeline.refetch({
    projection: "canonical",
    direction: "tail",
    limit: 500,
  });
  pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  for (let i = 0; page.hasOlder && page.startCursor && i < 20; i += 1) {
    page = await handle.timeline.refetch({
      projection: "canonical",
      direction: "before",
      cursor: page.startCursor,
      limit: 500,
    });
    pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  }
  return pages.flat();
}

function mergeRecordArrays(
  target: Record<string, unknown>[],
  incoming: readonly Record<string, unknown>[],
): void {
  const seen = new Set(target.map((r) => (typeof r.id === "string" ? r.id : JSON.stringify(r))));
  for (const rec of incoming) {
    const key = typeof rec.id === "string" ? rec.id : JSON.stringify(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(rec);
  }
}

function extractLogicalUserTurns(entries: readonly TimelineEntryLike[]): LogicalUserTurn[] {
  const turns: LogicalUserTurn[] = [];
  let lastTurnInSegment: LogicalUserTurn | null = null;
  let lastMsgKey: string | null = null;

  for (const entry of entries) {
    if (entry.item.type === "provider_switch") {
      lastTurnInSegment = null;
      lastMsgKey = null;
      continue;
    }
    if (entry.item.type !== "user_message" || entry.rejected) continue;

    const msgId =
      typeof entry.item.messageId === "string" && entry.item.messageId
        ? entry.item.messageId
        : null;
    const clientMsgId =
      typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId
        ? entry.item.clientMessageId
        : null;
    const dedupKey = clientMsgId ?? msgId;

    const images = toPlainRecordArray(entry.item.images);
    const attachments = toPlainRecordArray(entry.item.attachments);
    const text = entry.item.text ?? "";

    if (dedupKey && dedupKey === lastMsgKey && lastTurnInSegment) {
      if (text.length > lastTurnInSegment.text.length) {
        lastTurnInSegment.text = text;
      }
      if (typeof entry.seqEnd === "number") {
        lastTurnInSegment.seqEnd = Math.max(lastTurnInSegment.seqEnd ?? entry.seqEnd, entry.seqEnd);
      }
      if (msgId && !lastTurnInSegment.messageIds.includes(msgId)) {
        lastTurnInSegment.messageIds.push(msgId);
      }
      mergeRecordArrays(lastTurnInSegment.images, images);
      mergeRecordArrays(lastTurnInSegment.attachments, attachments);
      continue;
    }

    const turn: LogicalUserTurn = {
      turnNumber: turns.length + 1,
      seqStart: entry.seqStart,
      seqEnd: entry.seqEnd ?? entry.seqStart,
      turnId: entry.turnId,
      timestamp: entry.timestamp,
      text,
      messageIds: msgId ? [msgId] : [],
      images: [...images],
      attachments: [...attachments],
    };
    turns.push(turn);
    lastTurnInSegment = turn;
    lastMsgKey = dedupKey;
  }

  return turns;
}

function summarizePrompt(raw: string | undefined, counts?: { images?: number; attachments?: number }): string {
  const cleaned = (raw ?? "")
    .replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
  const total = (counts?.images ?? 0) + (counts?.attachments ?? 0);
  if (total > 0) {
    return `[${total} attachment${total === 1 ? "" : "s"}]`;
  }
  return "(empty message)";
}

function extractTurns(entries: readonly TimelineEntryLike[]): TurnSummary[] {
  return extractLogicalUserTurns(entries).map((turn) => ({
    turnNumber: turn.turnNumber,
    preview: summarizePrompt(turn.text, {
      images: turn.images.length,
      attachments: turn.attachments.length,
    }),
    ...(turn.timestamp ? { timestamp: turn.timestamp } : {}),
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
  }));
}

/**
 * Partitions a single- or multi-harness canonical timeline into provider segments separated by
 * `provider_switch` markers so global logical turn indices map cleanly to each segment's native
 * session, even across multiple harness switches and chunked `user_message_chunk` replays.
 */
function buildHarnessSegments(
  entries: readonly TimelineEntryLike[],
  parent: AuthoritativeAgentLike,
  previousSessions: readonly AgentPersistenceLike[] = [],
): HarnessSegment[] {
  const segments: HarnessSegment[] = [];
  let totalTurns = 0;
  let segStartTurn = 1;
  let curProvider: string | null = null;
  let curRawSid: string | null = null;
  let curSwitchSeq: number | null = null;
  let lastDedupKey: string | null = null;

  const findPreviousHandle = (provider: string, rawSid: string | null): { rawSid: string | null; nativeHandle: string | null } => {
    for (const prev of previousSessions) {
      if (prev.provider !== provider) continue;
      const prevSid = extractRawSessionId(provider, prev);
      if (rawSid && prevSid === rawSid) {
        return { rawSid: prevSid, nativeHandle: prev.nativeHandle ?? null };
      }
    }
    if (!rawSid) {
      const match = previousSessions.find((p) => p.provider === provider);
      if (match) {
        return {
          rawSid: extractRawSessionId(provider, match),
          nativeHandle: match.nativeHandle ?? null,
        };
      }
    }
    return { rawSid, nativeHandle: null };
  };

  for (const entry of entries) {
    if (entry.item.type === "user_message" && !entry.rejected) {
      const dedupKey =
        (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
        (typeof entry.item.messageId === "string" && entry.item.messageId) ||
        null;
      if (!(dedupKey && dedupKey === lastDedupKey)) {
        totalTurns += 1;
        lastDedupKey = dedupKey;
      }
      continue;
    }
    if (entry.item.type !== "provider_switch") continue;

    lastDedupKey = null;
    const fromProvider = entry.item.fromProvider ?? curProvider;
    const fromRawSidCandidate =
      fromProvider && entry.item.fromSessionId
        ? extractRawSessionId(fromProvider, { sessionId: entry.item.fromSessionId })
        : curRawSid;
    const localTurnCount = totalTurns - (segStartTurn - 1);
    if (fromProvider && localTurnCount > 0) {
      const enriched = findPreviousHandle(fromProvider, fromRawSidCandidate);
      segments.push({
        provider: fromProvider,
        rawSessionId: enriched.rawSid,
        nativeHandle: enriched.nativeHandle,
        switchSeq: curSwitchSeq,
        globalStartTurn: segStartTurn,
        globalEndTurn: totalTurns,
        localTurnCount,
      });
    }

    curProvider = entry.item.toProvider ?? null;
    curRawSid =
      curProvider && entry.item.toSessionId
        ? extractRawSessionId(curProvider, { sessionId: entry.item.toSessionId })
        : null;
    curSwitchSeq = typeof entry.seqStart === "number" ? entry.seqStart : curSwitchSeq;
    segStartTurn = totalTurns + 1;
  }

  const finalProvider = parent.provider || curProvider || "";
  const finalRawSid =
    extractRawSessionId(finalProvider, parent.persistence) ??
    (parent.runtimeInfo?.sessionId
      ? extractRawSessionId(finalProvider, { sessionId: parent.runtimeInfo.sessionId })
      : null) ??
    curRawSid;
  const finalTurnCount = totalTurns - (segStartTurn - 1);
  if (finalProvider && (finalTurnCount > 0 || segments.length === 0)) {
    segments.push({
      provider: finalProvider,
      rawSessionId: finalRawSid,
      nativeHandle: parent.persistence?.nativeHandle ?? null,
      switchSeq: curSwitchSeq,
      globalStartTurn: segStartTurn,
      globalEndTurn: totalTurns,
      localTurnCount: finalTurnCount,
    });
  }

  return segments;
}

function resolveSegmentForGlobalTurn(
  segments: readonly HarnessSegment[],
  targetGlobalTurn: number,
): { segment: HarnessSegment; segmentIndex: number; localTurn: number } {
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (
      segment.localTurnCount > 0 &&
      targetGlobalTurn >= segment.globalStartTurn &&
      targetGlobalTurn <= segment.globalEndTurn
    ) {
      return {
        segment,
        segmentIndex: i,
        localTurn: targetGlobalTurn - (segment.globalStartTurn - 1),
      };
    }
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const fallback = segments[i]!;
    if (fallback.localTurnCount > 0) {
      return {
        segment: fallback,
        segmentIndex: i,
        localTurn: Math.max(
          1,
          Math.min(fallback.localTurnCount, targetGlobalTurn - (fallback.globalStartTurn - 1)),
        ),
      };
    }
  }
  throw new Error("Could not locate a persisted provider segment for that message.");
}

function selectPriorPreviousSessions(
  segments: readonly HarnessSegment[],
  segmentIndex: number,
  sourcePreviousSessions: readonly AgentPersistenceLike[],
): AgentPersistenceLike[] {
  if (segmentIndex <= 0 || sourcePreviousSessions.length === 0) return [];
  const priorSegments = segments.slice(0, segmentIndex);
  const matched: AgentPersistenceLike[] = [];
  const usedIndices = new Set<number>();

  for (const seg of priorSegments) {
    let idx = -1;
    if (seg.rawSessionId) {
      idx = sourcePreviousSessions.findIndex(
        (prev, i) =>
          !usedIndices.has(i) &&
          prev.provider === seg.provider &&
          extractRawSessionId(seg.provider, prev) === seg.rawSessionId,
      );
    }
    if (idx === -1) {
      idx = sourcePreviousSessions.findIndex(
        (prev, i) => !usedIndices.has(i) && prev.provider === seg.provider,
      );
    }
    if (idx !== -1) {
      usedIndices.add(idx);
      matched.push(sourcePreviousSessions[idx]!);
    }
  }
  return matched;
}

/** Maps a clicked assistant-turn boundary (seq / messageId / timestamp) to its 1-based logical user turn number. */
function resolveBoundaryCutoffTurn(
  entries: readonly TimelineEntryLike[],
  boundary: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
  },
): number | undefined {
  if (
    boundary.boundarySeq === undefined &&
    !boundary.boundaryMessageId &&
    !boundary.boundaryTimestamp
  ) {
    return undefined;
  }

  if (entries.length === 0) return undefined;

  const stepUserCount = (
    entry: TimelineEntryLike,
    state: { count: number; lastDedupKey: string | null },
  ) => {
    if (entry.item.type === "provider_switch") {
      state.lastDedupKey = null;
      return;
    }
    if (entry.item.type !== "user_message" || entry.rejected) return;
    const dedupKey =
      (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
      (typeof entry.item.messageId === "string" && entry.item.messageId) ||
      null;
    if (!(dedupKey && dedupKey === state.lastDedupKey)) {
      state.count += 1;
      state.lastDedupKey = dedupKey;
    }
  };

  if (boundary.boundarySeq !== undefined) {
    const state = { count: 0, lastDedupKey: null as string | null };
    let lastBefore = 0;
    for (const entry of entries) {
      if (typeof entry.seqStart === "number" && entry.seqStart > boundary.boundarySeq) {
        return lastBefore > 0 ? lastBefore : undefined;
      }
      stepUserCount(entry, state);
      lastBefore = state.count;
      if (
        typeof entry.seqStart === "number" &&
        typeof entry.seqEnd === "number" &&
        boundary.boundarySeq >= entry.seqStart &&
        boundary.boundarySeq <= entry.seqEnd
      ) {
        return state.count > 0 ? state.count : undefined;
      }
    }
    if (state.count > 0) return state.count;
  }

  if (boundary.boundaryMessageId) {
    const state = { count: 0, lastDedupKey: null as string | null };
    for (const entry of entries) {
      stepUserCount(entry, state);
      if (entry.item.messageId === boundary.boundaryMessageId) {
        return state.count > 0 ? state.count : undefined;
      }
    }
  }

  if (boundary.boundaryTimestamp) {
    const targetMs = Date.parse(boundary.boundaryTimestamp);
    if (Number.isFinite(targetMs)) {
      const state = { count: 0, lastDedupKey: null as string | null };
      let matchedTurn: number | undefined;
      for (const entry of entries) {
        stepUserCount(entry, state);
        const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        if (Number.isFinite(entryMs) && entryMs <= targetMs + 1000) {
          matchedTurn = state.count;
        }
      }
      if (matchedTurn && matchedTurn > 0) return matchedTurn;
    }
  }

  return undefined;
}

/** Locates the exact 1-based logical user turn matching a user message's id, timestamp, and text. */
function findUserTurnEntry(
  entries: readonly TimelineEntryLike[],
  query: { messageId?: string; timestamp?: number; rewoundText: string },
): { turnIndex: number; totalTurns: number; turn: LogicalUserTurn } {
  const userTurns = extractLogicalUserTurns(entries);
  const totalTurns = userTurns.length;
  if (totalTurns === 0) {
    throw new Error("This chat has no user messages to rewind.");
  }

  if (query.messageId) {
    const byId = userTurns.findIndex((t) => t.messageIds.includes(query.messageId!));
    if (byId !== -1) {
      return { turnIndex: byId + 1, totalTurns, turn: userTurns[byId]! };
    }
  }

  const targetText = query.rewoundText.trim();
  const targetMs = query.timestamp;

  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userTurns.length; i += 1) {
      const turn = userTurns[i]!;
      if (turn.text.trim() !== targetText) continue;
      const entryMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      return { turnIndex: bestIdx + 1, totalTurns, turn: userTurns[bestIdx]! };
    }
  }

  // Fallback: closest timestamp among matching text, or last matching text.
  let bestTextIdx = -1;
  let bestTextDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < userTurns.length; i += 1) {
    const turn = userTurns[i]!;
    if (turn.text.trim() !== targetText) continue;
    if (typeof targetMs === "number" && Number.isFinite(targetMs) && turn.timestamp) {
      const entryMs = Date.parse(turn.timestamp);
      if (Number.isFinite(entryMs)) {
        const delta = Math.abs(entryMs - targetMs);
        if (delta < bestTextDelta) {
          bestTextDelta = delta;
          bestTextIdx = i;
        }
        continue;
      }
    }
    bestTextIdx = i;
  }
  if (bestTextIdx !== -1) {
    return { turnIndex: bestTextIdx + 1, totalTurns, turn: userTurns[bestTextIdx]! };
  }

  // Timestamp-only fallback for attachment-only or transformed user messages.
  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestTsIdx = -1;
    let bestTsDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userTurns.length; i += 1) {
      const turn = userTurns[i]!;
      const entryMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestTsDelta) {
        bestTsDelta = delta;
        bestTsIdx = i;
      }
    }
    if (bestTsIdx !== -1) {
      return { turnIndex: bestTsIdx + 1, totalTurns, turn: userTurns[bestTsIdx]! };
    }
  }

  throw new Error("Could not locate that message in the conversation timeline.");
}

async function runNativeForker(
  provider: string,
  rawSid: string,
  cwd: string,
  nativeHandle: string | null | undefined,
  cutoffTurn?: number,
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  switch (provider) {
    case "antigravity":
      return forkAntigravitySession(rawSid, cutoffTurn, hint);
    case "pi":
      return forkPiSession(rawSid, nativeHandle, cutoffTurn, hint);
    case "codex":
      return forkCodexSession(rawSid, cutoffTurn, hint);
    case "claude":
      return forkClaudeSession(rawSid, cwd, cutoffTurn, hint);
    case "opencode":
      return forkOpenCodeSession(rawSid, cutoffTurn, hint);
    case "devin":
      return forkDevinSession(rawSid, cutoffTurn, hint);
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

/** Applies model -> mode -> thinking -> options in Paseo's required dependency order. */
async function mirrorAgentSettings(
  daemon: LocalDaemon,
  agentId: string,
  settings: {
    model: string | null | undefined;
    modeId: string | null | undefined;
    thinkingOptionId: string | null | undefined;
    options: Record<string, unknown> | null | undefined;
  },
): Promise<void> {
  if (settings.model) {
    await daemon.setAgentModel(agentId, settings.model).catch(() => undefined);
  }
  if (settings.modeId) {
    await daemon.setAgentMode(agentId, settings.modeId).catch(() => undefined);
  }
  if (settings.thinkingOptionId) {
    await daemon
      .setAgentThinkingOption(agentId, settings.thinkingOptionId)
      .catch(() => undefined);
  }
  if (settings.options && Object.keys(settings.options).length > 0) {
    await daemon.setAgentOptions(agentId, settings.options).catch(() => undefined);
  }
}

function extractSegmentUserAttachments(
  logicalTurns: readonly LogicalUserTurn[],
  segment: HarnessSegment,
  localTurnCount: number,
  promptMetaBySeq?: ReadonlyMap<number, SourceTurnPromptMeta>,
): UserTurnAttachments[] {
  if (localTurnCount <= 0) return [];
  return logicalTurns
    .slice(segment.globalStartTurn - 1, segment.globalStartTurn - 1 + localTurnCount)
    .map((turn) => {
      const meta = turn.seqStart !== undefined ? promptMetaBySeq?.get(turn.seqStart) : undefined;
      return {
        seqStart: turn.seqStart,
        text: turn.text,
        providerPromptText: meta?.providerPromptText ?? null,
        timestamp: turn.timestamp,
        images: turn.images,
        attachments: turn.attachments,
      };
    });
}

function buildCutoffHint(
  agentId: string,
  segment: HarnessSegment,
  logicalTurns: readonly LogicalUserTurn[],
  targetGlobalTurn: number,
): NativeCutoffHint {
  const targetTurn = logicalTurns[targetGlobalTurn - 1];
  const ctxRecord = getStoredContextRecord(agentId);
  let overrideSourceFile: string | undefined;
  if (
    ctxRecord &&
    ctxRecord.appliedSessionId === segment.rawSessionId &&
    ctxRecord.appliedAtSeq > 0 &&
    targetTurn?.seqStart !== undefined &&
    targetTurn.seqStart <= ctxRecord.appliedAtSeq
  ) {
    overrideSourceFile = segment.rawSessionId
      ? findPreResetBackup(agentId, segment.provider, segment.rawSessionId)
      : undefined;
  }

  return {
    targetText: targetTurn?.text,
    targetMessageId: targetTurn?.messageIds[0],
    expectedSegmentTurns: segment.localTurnCount,
    ...(overrideSourceFile ? { overrideSourceFile } : {}),
  };
}

async function importAndMirrorAgent(params: {
  provider: string;
  importSessionId: string;
  cwd: string;
  workspaceId: string | null | undefined;
  parentId: string;
  mirrorSettings: {
    model: string | null | undefined;
    modeId: string | null | undefined;
    thinkingOptionId: string | null | undefined;
    options: Record<string, unknown> | null | undefined;
  } | null;
  title: string | null | undefined;
  labelKey: string;
  inheritedTimestamps?: InheritedTimestamps;
  preserveHistoryFrom?: { sourceAgentId: string; switchSeq: number };
  priorPreviousSessions?: readonly AgentPersistenceLike[];
  sourceTurnAttachments?: readonly UserTurnAttachments[];
}): Promise<string> {
  return withLocalDaemon(async (daemon) => {
    const baseLabels: Record<string, string> = {
      [params.labelKey]: params.parentId,
      ...(params.inheritedTimestamps?.sourceCreatedAt
        ? { "forkly.sourceCreatedAt": params.inheritedTimestamps.sourceCreatedAt }
        : {}),
      ...(params.inheritedTimestamps?.sourceLastActivityAt
        ? { "forkly.sourceLastActivityAt": params.inheritedTimestamps.sourceLastActivityAt }
        : {}),
    };
    const baseImport = {
      provider: params.provider,
      sessionId: params.importSessionId,
      cwd: params.cwd,
      labels: baseLabels,
    };
    let imported;
    if (params.workspaceId) {
      try {
        imported = await daemon.importAgent({ ...baseImport, workspaceId: params.workspaceId });
      } catch (err) {
        if (err instanceof Error && /Workspace not found/i.test(err.message)) {
          imported = await daemon.importAgent(baseImport);
        } else {
          throw err;
        }
      }
    } else {
      imported = await daemon.importAgent(baseImport);
    }

    if (params.preserveHistoryFrom) {
      try {
        const importedAgent = imported as unknown as {
          persistence?: { sessionId?: string | null } | null;
          runtimeInfo?: { sessionId?: string | null } | null;
        };
        const newSegmentSessionId =
          importedAgent.persistence?.sessionId ??
          importedAgent.runtimeInfo?.sessionId ??
          params.importSessionId;
        preserveMultiHarnessTimeline({
          sourceAgentId: params.preserveHistoryFrom.sourceAgentId,
          targetAgentId: imported.id,
          switchSeq: params.preserveHistoryFrom.switchSeq,
          newSegmentSessionId,
        });
      } catch {
        // Non-fatal if the daemon uses an in-memory or custom timeline store.
      }
    }

    if (params.sourceTurnAttachments && params.sourceTurnAttachments.length > 0) {
      try {
        restoreTimelineUserAttachments(imported.id, params.sourceTurnAttachments);
      } catch {
        // Non-fatal if the daemon runs with an in-memory or custom timeline store.
      }
    }

    if (params.mirrorSettings) {
      await mirrorAgentSettings(daemon, imported.id, params.mirrorSettings);
    }
    const finalLabels: Record<string, string> = {
      ...baseLabels,
      "forkly.setupCompletedAt": new Date().toISOString(),
    };
    await daemon
      .updateAgent(imported.id, {
        ...(params.title ? { name: params.title } : {}),
        labels: finalLabels,
      })
      .catch(() => undefined);

    if (params.inheritedTimestamps || params.priorPreviousSessions?.length) {
      await patchStoredAgentTimestamps(imported.id, {
        ...(params.inheritedTimestamps
          ? {
              createdAt: params.inheritedTimestamps.sourceCreatedAt,
              updatedAt:
                params.inheritedTimestamps.sourceLastActivityAt ??
                params.inheritedTimestamps.sourceCreatedAt,
              lastUserMessageAt: params.inheritedTimestamps.sourceLastActivityAt,
            }
          : {}),
        ...(params.priorPreviousSessions?.length
          ? { previousSessions: params.priorPreviousSessions }
          : {}),
      }).catch(() => undefined);
    }

    return imported.id;
  });
}

async function createCleanRewoundAgent(params: {
  selection: ResolvedLiveSelection;
  cwd: string;
  workspaceId: string | null | undefined;
  title: string | null | undefined;
  parentId: string;
  inheritedTimestamps?: InheritedTimestamps;
}): Promise<string> {
  return withLocalDaemon(async (daemon) => {
    const baseLabels: Record<string, string> = {
      "forkly.rewound-from-agent-id": params.parentId,
      ...(params.inheritedTimestamps?.sourceCreatedAt
        ? { "forkly.sourceCreatedAt": params.inheritedTimestamps.sourceCreatedAt }
        : {}),
      ...(params.inheritedTimestamps?.sourceLastActivityAt
        ? { "forkly.sourceLastActivityAt": params.inheritedTimestamps.sourceLastActivityAt }
        : {}),
    };
    const baseCreate = {
      provider: params.selection.provider,
      cwd: params.cwd,
      ...(params.selection.model ? { model: params.selection.model } : {}),
      ...(params.selection.modeId ? { modeId: params.selection.modeId } : {}),
      ...(params.selection.thinkingOptionId
        ? { thinkingOptionId: params.selection.thinkingOptionId }
        : {}),
      ...(params.selection.options && Object.keys(params.selection.options).length > 0
        ? { providerOptions: params.selection.options }
        : {}),
      ...(params.title ? { title: params.title } : {}),
      labels: baseLabels,
    };

    let created;
    if (params.workspaceId) {
      try {
        created = await daemon.createAgent({ ...baseCreate, workspaceId: params.workspaceId });
      } catch (err) {
        if (err instanceof Error && /Workspace not found/i.test(err.message)) {
          created = await daemon.createAgent(baseCreate);
        } else {
          throw err;
        }
      }
    } else {
      created = await daemon.createAgent(baseCreate);
    }

    // Re-apply settings that a provider may not accept solely via create config.
    await mirrorAgentSettings(daemon, created.id, params.selection);
    const finalLabels: Record<string, string> = {
      ...baseLabels,
      "forkly.setupCompletedAt": new Date().toISOString(),
    };
    await daemon
      .updateAgent(created.id, {
        ...(params.title ? { name: params.title } : {}),
        labels: finalLabels,
      })
      .catch(() => undefined);

    if (params.inheritedTimestamps) {
      await patchStoredAgentTimestamps(created.id, {
        createdAt: params.inheritedTimestamps.sourceCreatedAt,
        updatedAt:
          params.inheritedTimestamps.sourceLastActivityAt ??
          params.inheritedTimestamps.sourceCreatedAt,
        lastUserMessageAt: params.inheritedTimestamps.sourceLastActivityAt,
      }).catch(() => undefined);
    }

    return created.id;
  });
}

export async function listTurns(
  { agentId }: RpcInput<typeof listTurnsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const agent = await fetchAuthoritativeAgent(agentId);
  const [entries, previousSessions] = await Promise.all([
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  const hasSupportedSegment = segments.some((s) => isSupportedProvider(s.provider));
  if (!hasSupportedSegment) {
    return {
      supported: false,
      provider: agent.provider,
      reason: `Forkly supports Antigravity, Pi, Codex, Claude Code, OpenCode, and Devin CLI (this chat uses ${agent.provider}).`,
      turns: [],
    };
  }
  const hasPersistedSession = segments.some((s) => isSupportedProvider(s.provider) && Boolean(s.rawSessionId));
  if (!hasPersistedSession) {
    return {
      supported: false,
      provider: agent.provider,
      reason: "Send at least one message first so the provider creates a saved session.",
      turns: [],
    };
  }
  return {
    supported: true,
    provider: agent.provider,
    turns: extractTurns(entries),
  };
}

export async function forkAtTurn(
  {
    agentId,
    cutoffTurn,
    boundarySeq,
    boundaryMessageId,
    boundaryTimestamp,
    prompt,
    title,
    selectedConfig,
  }: RpcInput<typeof forkAtTurnRpc>,
  { paseo }: PluginHandlerContext,
) {
  const parent = await fetchAuthoritativeAgent(agentId);
  const liveSelection = resolveLiveSelection(parent, selectedConfig);
  const [entries, previousSessions] = await Promise.all([
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const logicalTurns = extractLogicalUserTurns(entries);
  const totalGlobalTurns = logicalTurns.length;
  if (totalGlobalTurns === 0) {
    throw new Error("This chat has no user messages to fork yet. Send a message first.");
  }

  const resolvedCutoff =
    cutoffTurn ??
    resolveBoundaryCutoffTurn(entries, {
      boundarySeq,
      boundaryMessageId,
      boundaryTimestamp,
    }) ??
    totalGlobalTurns;

  if (resolvedCutoff < 1 || resolvedCutoff > totalGlobalTurns) {
    throw new Error(
      `Turn ${resolvedCutoff} is out of range (chat has ${totalGlobalTurns} turn${totalGlobalTurns === 1 ? "" : "s"}).`,
    );
  }

  const segments = buildHarnessSegments(entries, parent, previousSessions);
  const { segment, segmentIndex, localTurn } = resolveSegmentForGlobalTurn(
    segments,
    resolvedCutoff,
  );
  if (!isSupportedProvider(segment.provider)) {
    throw new Error(
      `Message #${resolvedCutoff} belongs to provider "${segment.provider}", which Forkly does not support. Supported: ${SUPPORTED_PROVIDERS.join(", ")}.`,
    );
  }
  if (!segment.rawSessionId) {
    throw new Error("This chat has no persisted provider session yet. Send a message first.");
  }

  const cutoffHint = buildCutoffHint(agentId, segment, logicalTurns, resolvedCutoff);
  const forkResult = await runNativeForker(
    segment.provider,
    segment.rawSessionId,
    parent.cwd,
    segment.nativeHandle,
    localTurn,
    cutoffHint,
  );

  const baseName = (parent.title?.trim() || "Chat")
    .replace(/\s*\(fork(?:\s+#\d+)?\)$/i, "")
    .replace(/\s+#\d+$/, "");
  const forkTitle = title?.trim() || `${baseName} #${resolvedCutoff}`;

  if (segment.provider === "opencode") {
    await renameOpenCodeSessionBestEffort(forkResult.importSessionId, forkTitle);
  } else if (segment.provider === "devin") {
    renameDevinSessionBestEffort(forkResult.importSessionId, forkTitle);
  }

  const inheritedTimestamps = extractInheritedTimestamps(parent);
  const priorPreviousSessions = selectPriorPreviousSessions(
    segments,
    segmentIndex,
    previousSessions,
  );
  const sameAsLiveHarness = segment.provider === liveSelection.provider;
  const promptMetaBySeq = readSourceTurnPromptMetadata(agentId);
  const importedId = await importAndMirrorAgent({
    provider: segment.provider,
    importSessionId: forkResult.importSessionId,
    cwd: parent.cwd,
    workspaceId: parent.workspaceId,
    parentId: parent.id,
    mirrorSettings: sameAsLiveHarness ? liveSelection : null,
    title: forkTitle,
    labelKey: "forkly.source-agent-id",
    inheritedTimestamps,
    ...(segment.switchSeq !== null
      ? { preserveHistoryFrom: { sourceAgentId: parent.id, switchSeq: segment.switchSeq } }
      : {}),
    ...(priorPreviousSessions.length > 0 ? { priorPreviousSessions } : {}),
    sourceTurnAttachments: extractSegmentUserAttachments(
      logicalTurns,
      segment,
      localTurn,
      promptMetaBySeq,
    ),
  });

  const cutoffMaxSeq = logicalTurns[resolvedCutoff - 1]?.seqEnd;
  inheritContextStateOnFork(agentId, importedId, cutoffMaxSeq);

  const stagedProviderSwitch = sameAsLiveHarness ? null : toStagedProviderSwitch(liveSelection);

  const trimmedPrompt = prompt?.trim();
  if (trimmedPrompt) {
    await paseo.agents.ref(importedId).send(trimmedPrompt);
  }

  return {
    agentId: importedId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: resolvedCutoff,
    totalTurns: totalGlobalTurns,
    title: forkTitle,
    stagedProviderSwitch,
  };
}

export async function rewindToMessage(
  { agentId, messageId, timestamp, rewoundText, selectedConfig }: RpcInput<typeof rewindToMessageRpc>,
  { paseo }: PluginHandlerContext,
) {
  const parent = await fetchAuthoritativeAgent(agentId);
  const liveSelection = resolveLiveSelection(parent, selectedConfig);

  // Stop any active turn so the provider session file is quiescent before cloning.
  if (parent.status === "running") {
    await withLocalDaemon((daemon) => daemon.cancelAgent(parent.id)).catch(() => undefined);
  }

  const [entries, previousSessions] = await Promise.all([
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const logicalTurns = extractLogicalUserTurns(entries);
  const { turnIndex: rewoundTurn, totalTurns, turn: matchedTurn } = findUserTurnEntry(entries, {
    messageId,
    timestamp,
    rewoundText,
  });

  const promptMetaBySeq = readSourceTurnPromptMetadata(agentId);
  const matchedPromptMeta =
    matchedTurn.seqStart !== undefined ? promptMetaBySeq.get(matchedTurn.seqStart) : undefined;
  const rewoundImages = matchedTurn.images;
  const rewoundAttachments = [...matchedTurn.attachments];
  let effectiveRewoundText = rewoundText || matchedTurn.text || "";

  if (rewoundAttachments.length === 0) {
    const recoveredFromProvider = extractAppendedTextAttachments(
      matchedTurn.text,
      matchedPromptMeta?.providerPromptText,
    );
    if (recoveredFromProvider.length > 0) {
      rewoundAttachments.push(...recoveredFromProvider);
    } else if (effectiveRewoundText) {
      const split = splitFlattenedTextAttachments(effectiveRewoundText);
      if (split && split.attachments.length > 0) {
        effectiveRewoundText = split.cleanText;
        rewoundAttachments.push(...split.attachments);
      }
    }
  }

  const inheritedTimestamps = extractInheritedTimestamps(parent);
  const keepTurns = rewoundTurn - 1;
  let newAgentId: string;
  let stagedProviderSwitch: StagedProviderSwitch | null = null;

  if (keepTurns === 0) {
    // Rewinding before message #1 starts a clean idle chat directly on the currently selected harness & settings.
    newAgentId = await createCleanRewoundAgent({
      selection: liveSelection,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      title: parent.title,
      parentId: parent.id,
      inheritedTimestamps,
    });
  } else {
    const segments = buildHarnessSegments(entries, parent, previousSessions);
    const { segment, segmentIndex, localTurn } = resolveSegmentForGlobalTurn(segments, keepTurns);
    if (!isSupportedProvider(segment.provider)) {
      throw new Error(
        `Cannot rewind before message #${rewoundTurn}: prior turn #${keepTurns} belongs to unsupported provider "${segment.provider}".`,
      );
    }
    if (!segment.rawSessionId) {
      throw new Error("This chat has no persisted provider session yet.");
    }

    const cutoffHint = buildCutoffHint(agentId, segment, logicalTurns, keepTurns);
    const forkResult = await runNativeForker(
      segment.provider,
      segment.rawSessionId,
      parent.cwd,
      segment.nativeHandle,
      localTurn,
      cutoffHint,
    );
    if (segment.provider === "opencode" && parent.title) {
      await renameOpenCodeSessionBestEffort(forkResult.importSessionId, parent.title);
    } else if (segment.provider === "devin" && parent.title) {
      renameDevinSessionBestEffort(forkResult.importSessionId, parent.title);
    }

    const priorPreviousSessions = selectPriorPreviousSessions(
      segments,
      segmentIndex,
      previousSessions,
    );
    const sameAsLiveHarness = segment.provider === liveSelection.provider;
    newAgentId = await importAndMirrorAgent({
      provider: segment.provider,
      importSessionId: forkResult.importSessionId,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      parentId: parent.id,
      mirrorSettings: sameAsLiveHarness ? liveSelection : null,
      title: parent.title,
      labelKey: "forkly.rewound-from-agent-id",
      inheritedTimestamps,
      ...(segment.switchSeq !== null
        ? { preserveHistoryFrom: { sourceAgentId: parent.id, switchSeq: segment.switchSeq } }
        : {}),
      ...(priorPreviousSessions.length > 0 ? { priorPreviousSessions } : {}),
      sourceTurnAttachments: extractSegmentUserAttachments(
        logicalTurns,
        segment,
        localTurn,
        promptMetaBySeq,
      ),
    });

    const keptMaxSeq = logicalTurns[keepTurns - 1]?.seqEnd;
    inheritContextStateOnFork(agentId, newAgentId, keptMaxSeq);

    if (!sameAsLiveHarness) {
      stagedProviderSwitch = toStagedProviderSwitch(liveSelection);
    }
  }

  registerRewindDeletion(parent.id);

  return {
    agentId: newAgentId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: keepTurns,
    totalTurns,
    rewoundTurn,
    rewoundText: effectiveRewoundText,
    ...(rewoundImages.length > 0 ? { rewoundImages } : {}),
    ...(rewoundAttachments.length > 0 ? { rewoundAttachments } : {}),
    stagedProviderSwitch,
  };
}

export async function finalizeRewind(
  { sourceAgentId }: RpcInput<typeof finalizeRewindRpc>,
) {
  const expiresAt = pendingRewindDeletions.get(sourceAgentId);
  if (!expiresAt || expiresAt <= Date.now()) {
    pendingRewindDeletions.delete(sourceAgentId);
    return { deleted: false };
  }
  pendingRewindDeletions.delete(sourceAgentId);
  await withLocalDaemon((daemon) => daemon.deleteAgent(sourceAgentId));
  deleteAgentContextState(sourceAgentId);
  return { deleted: true };
}

export async function syncSettings(
  { agentId, expectedProvider, model, modeId, thinkingOptionId, options }: RpcInput<typeof syncSettingsRpc>,
) {
  return withLocalDaemon(async (daemon) => {
    const res = await daemon.fetchAgent(agentId);
    if (!res?.agent || res.agent.provider !== expectedProvider) {
      return { synced: false };
    }
    await mirrorAgentSettings(daemon, agentId, {
      model: model ?? null,
      modeId: modeId ?? null,
      thinkingOptionId: thinkingOptionId ?? null,
      options: options ?? null,
    });
    return { synced: true };
  });
}

export async function getContextState({ agentId }: RpcInput<typeof getContextStateRpc>) {
  return getAgentContextState(agentId);
}

export async function setContextAnchor({ agentId, anchor }: RpcInput<typeof setContextAnchorRpc>) {
  return setAgentContextAnchor(agentId, anchor);
}

export async function applyContextWindow(
  { agentId, stagedProviderSwitch }: RpcInput<typeof applyContextWindowRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
  ]);
  return applyContextWindowForAgent({
    agentId,
    agent,
    entries,
    stagedProviderSwitch,
  });
}

function buildTimelineTurnTargets(
  entries: readonly TimelineEntryLike[],
  logicalTurns: readonly LogicalUserTurn[],
  segments: readonly HarnessSegment[],
): TimelineTurnTarget[] {
  if (logicalTurns.length === 0) {
    // Subagents or compacted histories may have assistant replies without user_message rows.
    const fallbackProvider = segments[segments.length - 1]?.provider ?? "";
    const fallbackSegIdx = Math.max(0, segments.length - 1);
    const targets: TimelineTurnTarget[] = [];
    for (const entry of entries) {
      if (entry.rejected || entry.item.type !== "assistant_message") continue;
      const boundarySeq =
        typeof entry.seqEnd === "number"
          ? entry.seqEnd
          : typeof entry.seqStart === "number"
            ? entry.seqStart
            : undefined;
      const tsMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
      targets.push({
        turnNumber: targets.length + 1,
        provider: fallbackProvider,
        segmentIndex: fallbackSegIdx,
        ...(boundarySeq !== undefined ? { boundarySeq } : {}),
        ...(typeof entry.seqStart === "number" ? { boundarySeqStart: entry.seqStart } : {}),
        ...(typeof entry.item.messageId === "string" && entry.item.messageId
          ? { boundaryMessageId: entry.item.messageId }
          : {}),
        ...(typeof entry.timestamp === "string" && entry.timestamp
          ? { boundaryTimestamp: entry.timestamp }
          : {}),
        userText: "",
        userMessageIds: [],
        userTimestampMs: Number.isFinite(tsMs) ? tsMs : null,
        ...(Array.isArray(entry.turnMetrics) && entry.turnMetrics.length > 0
          ? { existingMetrics: entry.turnMetrics }
          : {}),
      });
    }
    return targets;
  }

  const targets: TimelineTurnTarget[] = [];
  let turnIdx = -1;
  let lastDedupKey: string | null = null;
  let lastAssistant: TimelineEntryLike | null = null;
  let lastTool: TimelineEntryLike | null = null;
  let existingMetrics: readonly unknown[] | undefined;

  const findSegmentIndex = (turnNumber: number): number => {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (
        seg.localTurnCount > 0 &&
        turnNumber >= seg.globalStartTurn &&
        turnNumber <= seg.globalEndTurn
      ) {
        return i;
      }
    }
    return Math.max(0, segments.length - 1);
  };

  const flushCurrent = () => {
    if (turnIdx < 0 || turnIdx >= logicalTurns.length) return;
    const boundary = lastAssistant ?? lastTool;
    if (!boundary) return;
    const turn = logicalTurns[turnIdx]!;
    const segIdx = findSegmentIndex(turn.turnNumber);
    const seg = segments[segIdx];
    const provider = seg?.provider ?? "";
    const tsMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
    const boundarySeq =
      typeof boundary.seqEnd === "number"
        ? boundary.seqEnd
        : typeof boundary.seqStart === "number"
          ? boundary.seqStart
          : undefined;
    targets.push({
      turnNumber: turn.turnNumber,
      provider,
      segmentIndex: segIdx,
      ...(boundarySeq !== undefined ? { boundarySeq } : {}),
      ...(typeof boundary.seqStart === "number" ? { boundarySeqStart: boundary.seqStart } : {}),
      ...(typeof boundary.item.messageId === "string" && boundary.item.messageId
        ? { boundaryMessageId: boundary.item.messageId }
        : {}),
      ...(typeof boundary.timestamp === "string" && boundary.timestamp
        ? { boundaryTimestamp: boundary.timestamp }
        : {}),
      userText: turn.text,
      userMessageIds: turn.messageIds,
      userTimestampMs: Number.isFinite(tsMs) ? tsMs : null,
      ...(existingMetrics ? { existingMetrics } : {}),
    });
  };

  for (const entry of entries) {
    if (entry.item.type === "provider_switch") {
      flushCurrent();
      lastDedupKey = null;
      lastAssistant = null;
      lastTool = null;
      existingMetrics = undefined;
      continue;
    }

    if (entry.item.type === "user_message" && !entry.rejected) {
      const dedupKey =
        (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
        (typeof entry.item.messageId === "string" && entry.item.messageId) ||
        null;
      if (!(dedupKey && dedupKey === lastDedupKey)) {
        flushCurrent();
        turnIdx += 1;
        lastDedupKey = dedupKey;
        lastAssistant = null;
        lastTool = null;
        existingMetrics = undefined;
      }
      continue;
    }

    if (turnIdx < 0 || entry.rejected) continue;
    if (Array.isArray(entry.turnMetrics) && entry.turnMetrics.length > 0) {
      existingMetrics = entry.turnMetrics;
    }
    if (entry.item.type === "assistant_message") {
      lastAssistant = entry;
    } else if (entry.item.type === "tool_call") {
      lastTool = entry;
    }
  }

  flushCurrent();
  return targets;
}

export async function getTurnMetrics(
  { agentId }: RpcInput<typeof getTurnMetricsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries, previousSessions] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  if (!segments.some((seg) => isSupportedProvider(seg.provider))) {
    return { turns: [] };
  }
  const logicalTurns = extractLogicalUserTurns(entries);
  const timelineTurns = buildTimelineTurnTargets(entries, logicalTurns, segments);
  const turns = await collectAgentTurnMetrics({
    agentId,
    cwd: agent.cwd,
    segments,
    timelineTurns,
  });
  return { turns };
}

export async function getContextWindowData(
  { agentId }: RpcInput<typeof getContextWindowDataRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries, previousSessions] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  const logicalTurns = extractLogicalUserTurns(entries);
  const timelineTurns = buildTimelineTurnTargets(entries, logicalTurns, segments);
  return collectAgentContextWindowData({
    agentId,
    provider: agent.provider,
    model: agent.model ?? agent.runtimeInfo?.model ?? null,
    title: agent.title,
    cwd: agent.cwd,
    lastUsage: agent.lastUsage,
    liveSessionMetrics: agent.sessionMetrics,
    segments,
    entries,
    timelineTurns,
  });
}

export async function getDraftContextWindowData({
  provider,
  model,
  contextWindowMaxTokens,
}: RpcInput<typeof getDraftContextWindowDataRpc>) {
  return collectDraftContextWindowData({
    provider,
    model,
    contextWindowMaxTokens,
  });
}

export async function refreshUsageReport({
  reportId,
  provider,
}: RpcInput<typeof refreshUsageReportRpc>) {
  const report = await refreshFallbackUsageReport({ reportId, provider });
  return { report };
}
