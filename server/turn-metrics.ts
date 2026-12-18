import { existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isSupportedProvider,
  type ContextWindowData,
  type FallbackUsageReport,
  type TurnMetricsEntry,
  type UsageBalanceCard,
  type UsageWindowCard,
} from "../shared/contracts";
import {
  buildPiTurnMetrics,
  cacheHitTone,
  computeCacheHitPercent,
  formatMetricCost,
  formatTokenPair,
  mergePiTurnMetrics,
  normalizeEffortTag,
  normalizeSessionMetricsToOpenCode,
  normalizeTurnMetricsToPi,
  totalIntervalsMs,
  type MeasuredTurnData,
  type TurnMetricRow,
} from "../shared/turn-metrics";
import {
  buildContextPromptFromEntries,
  computeNeedsSync,
  getStoredContextRecord,
  resolveAnchorStartIndex,
  type ContextTimelineEntry,
} from "./context-window";
import {
  findClaudeTranscript,
  findCodexRollout,
  findPiSessionFile,
  findPreResetBackup,
  type OpenCodePreResetBackup,
} from "./forkers";
import { getDevinSessionsDbPath, readDevinLogicalTurns, type DevinTurnMessage } from "./devin";
import { withLocalDaemon } from "./local-daemon";

interface NativeTurnStats {
  turnIndex: number;
  userText?: string;
  userMessageId?: string;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  hasOutput: boolean;
  data: MeasuredTurnData;
  lastStepContextTokens?: number | null;
  firstStepPromptTokens?: number | null;
  lastStepCacheHitPct?: number | null;
  modelContextWindow?: number | null;
}

export interface TimelineTurnTarget {
  turnNumber: number;
  provider: string;
  segmentIndex: number;
  boundarySeq?: number;
  boundarySeqStart?: number;
  boundaryMessageId?: string;
  boundaryTimestamp?: string;
  userText: string;
  userMessageIds: readonly string[];
  userTimestampMs: number | null;
  existingMetrics?: readonly unknown[];
}

export interface MetricsSegmentInput {
  provider: string;
  rawSessionId: string | null;
  nativeHandle: string | null;
}

interface CacheEntry {
  signature: string;
  turns: NativeTurnStats[];
}

const MAX_CACHE_ENTRIES = 32;
const parsedSessionCache = new Map<string, CacheEntry>();

function getFileSignature(filePath: string, includeWal = false): string | null {
  try {
    const st = statSync(filePath);
    let sig = `${st.mtimeMs}:${st.size}`;
    if (includeWal) {
      const walPath = `${filePath}-wal`;
      if (existsSync(walPath)) {
        try {
          const wst = statSync(walPath);
          sig += `|${wst.mtimeMs}:${wst.size}`;
        } catch {
          // Ignore transient WAL stat failure.
        }
      }
    }
    return sig;
  } catch {
    return null;
  }
}

function getCached(cacheKey: string, signature: string | null): NativeTurnStats[] | null {
  if (!signature) return null;
  const hit = parsedSessionCache.get(cacheKey);
  if (!hit || hit.signature !== signature) return null;
  parsedSessionCache.delete(cacheKey);
  parsedSessionCache.set(cacheKey, hit);
  return hit.turns;
}

function setCached(cacheKey: string, signature: string | null, turns: NativeTurnStats[]): void {
  if (!signature) return;
  if (parsedSessionCache.has(cacheKey)) parsedSessionCache.delete(cacheKey);
  parsedSessionCache.set(cacheKey, { signature, turns });
  if (parsedSessionCache.size > MAX_CACHE_ENTRIES) {
    const oldest = parsedSessionCache.keys().next().value;
    if (oldest !== undefined) parsedSessionCache.delete(oldest);
  }
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "")
    .replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "")
    .replace(/<USER_REQUEST>|<\/USER_REQUEST>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ============================================================================
// Antigravity (SQLite conversations/<sessionId>.db with protobuf metadata)
// ============================================================================

interface ProtoField {
  f: number;
  w: number;
  v?: number;
  s?: string;
  sub?: ProtoField[] | null;
}

function decodeProto(buf: Buffer, depth = 0): ProtoField[] | null {
  const out: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++]!;
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 35) return null;
    }
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0 || wire > 5) return null;

    if (wire === 0) {
      let val = 0n;
      let s = 0n;
      while (pos < buf.length) {
        const b = buf[pos++]!;
        val |= BigInt(b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7n;
        if (s > 70n) return null;
      }
      out.push({
        f: field,
        w: 0,
        v: val <= 9007199254740991n ? Number(val) : Number.NaN,
      });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
      out.push({ f: field, w: 1 });
    } else if (wire === 2) {
      let len = 0;
      let s = 0;
      while (pos < buf.length) {
        const b = buf[pos++]!;
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
        if (s > 35) return null;
      }
      if (len < 0 || pos + len > buf.length) return null;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      let printable = len > 0;
      for (let i = 0; i < slice.length; i += 1) {
        const c = slice[i]!;
        if (!(c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126))) {
          printable = false;
          break;
        }
      }
      if (printable) {
        out.push({ f: field, w: 2, s: slice.toString("utf8") });
      } else if (depth < 4 && len > 0) {
        out.push({ f: field, w: 2, sub: decodeProto(slice, depth + 1) });
      } else {
        out.push({ f: field, w: 2 });
      }
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
      out.push({ f: field, w: 5 });
    } else {
      return null;
    }
  }
  return out;
}

function protoFind(fields: readonly ProtoField[] | null | undefined, num: number): ProtoField | undefined {
  if (!Array.isArray(fields)) return undefined;
  return fields.find((item) => item.f === num);
}

function protoSub(fields: readonly ProtoField[] | null | undefined, num: number): ProtoField[] | null {
  const hit = protoFind(fields, num);
  return Array.isArray(hit?.sub) ? hit.sub : null;
}

function protoVarint(fields: readonly ProtoField[] | null | undefined, num: number): number | null {
  const hit = protoFind(fields, num);
  return typeof hit?.v === "number" && Number.isFinite(hit.v) && hit.v >= 0 ? hit.v : null;
}

function protoString(fields: readonly ProtoField[] | null | undefined, num: number): string | null {
  const hit = protoFind(fields, num);
  return typeof hit?.s === "string" && hit.s.length > 0 ? hit.s : null;
}

function protoTimestampOrDurationMs(sub: readonly ProtoField[] | null | undefined): number | null {
  if (!Array.isArray(sub) || sub.length === 0) return null;
  const secs = protoVarint(sub, 1) ?? 0;
  const nanos = protoVarint(sub, 2) ?? 0;
  return secs * 1000 + nanos / 1e6;
}

function extractAntigravityModelAndEffort(
  f1: readonly ProtoField[] | null | undefined,
): { model: string | null; effort: string | null } {
  const modelId = protoString(f1, 19);
  const modelLabel = protoString(f1, 21);
  let effort: string | null = null;
  if (modelLabel) {
    const paren = /\(([^()]+)\)\s*$/.exec(modelLabel.trim());
    if (paren?.[1]) effort = normalizeEffortTag(paren[1]);
  }
  if (modelId) {
    return { model: modelId, effort };
  }
  if (modelLabel) {
    const base = modelLabel.replace(/\s*\([^()]+\)\s*$/, "").trim();
    return { model: base || modelLabel, effort };
  }
  return { model: null, effort };
}

function readAntigravityDbTurns(dbPath: string): NativeTurnStats[] {
  if (!existsSync(dbPath)) return [];
  const sig = getFileSignature(dbPath, true);
  const cached = getCached(`agy:${dbPath}`, sig);
  if (cached) return cached;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const steps = db
      .prepare(
        "SELECT idx, step_type, metadata, CASE WHEN step_type = 14 THEN step_payload ELSE NULL END AS user_payload FROM steps ORDER BY idx ASC",
      )
      .all() as Array<{
      idx: number;
      step_type: number;
      metadata: Uint8Array | null;
      user_payload: Uint8Array | null;
    }>;

    const gens = db
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")
      .all() as Array<{ idx: number; data: Uint8Array | null }>;

    const genByReqId = new Map<string, ProtoField[]>();
    const genList: Array<ProtoField[] | null> = [];
    for (const row of gens) {
      if (!row.data) {
        genList.push(null);
        continue;
      }
      const decoded = decodeProto(Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength));
      const f1 = protoSub(decoded, 1);
      genList.push(f1);
      const usage = protoSub(f1, 4);
      const reqId = protoString(usage, 7);
      if (reqId && f1) {
        genByReqId.set(reqId, f1);
      }
    }

    const userIndices: number[] = [];
    for (let i = 0; i < steps.length; i += 1) {
      if (steps[i]!.step_type === 14) userIndices.push(i);
    }

    const turns: NativeTurnStats[] = [];
    let globalPlannerIdx = 0;

    for (let t = 0; t < userIndices.length; t += 1) {
      const start = userIndices[t]!;
      const end = t + 1 < userIndices.length ? userIndices[t + 1]! : steps.length;
      const userStep = steps[start]!;
      const uMeta = userStep.metadata
        ? decodeProto(Buffer.from(userStep.metadata.buffer, userStep.metadata.byteOffset, userStep.metadata.byteLength))
        : null;
      const startedAtMs = protoTimestampOrDurationMs(protoSub(uMeta, 1));
      const userText = userStep.user_payload
        ? Buffer.from(
            userStep.user_payload.buffer,
            userStep.user_payload.byteOffset,
            userStep.user_payload.byteLength,
          )
            .toString("utf8")
            .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ")
        : "";

      let stepCount = 0;
      let modelMs = 0;
      let hasModelMs = false;
      let ttftSum = 0;
      let ttftCount = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let lastEndMs = startedAtMs;
      let model: string | null = null;
      let effort: string | null = null;
      const toolIntervals: Array<[number, number]> = [];

      for (let i = start + 1; i < end; i += 1) {
        const s = steps[i]!;
        const meta = s.metadata
          ? decodeProto(Buffer.from(s.metadata.buffer, s.metadata.byteOffset, s.metadata.byteLength))
          : null;
        if (!meta) continue;

        if (s.step_type === 15) {
          const reqId = protoString(meta, 35);
          const f1 = (reqId ? genByReqId.get(reqId) : undefined) ?? genList[globalPlannerIdx] ?? null;
          globalPlannerIdx += 1;

          const sStart = protoTimestampOrDurationMs(protoSub(meta, 1));
          const sFirst = protoTimestampOrDurationMs(protoSub(meta, 6));
          const sEnd = protoTimestampOrDurationMs(protoSub(meta, 8));
          const usage = protoSub(f1, 4) ?? protoSub(meta, 9);

          const uIn = protoVarint(usage, 2);
          const uOut = protoVarint(usage, 3);
          const uCW = protoVarint(usage, 4);
          const uCR = protoVarint(usage, 5);
          if (uIn !== null || uOut !== null || uCR !== null) {
            hasUsage = true;
            const sIn = uIn ?? 0;
            const sOut = uOut ?? 0;
            const sCW = uCW ?? 0;
            const sCR = uCR ?? 0;
            inputTokens += sIn;
            outputTokens += sOut;
            cacheWriteTokens += sCW;
            cacheReadTokens += sCR;
            const stepPrompt = sIn + sCR + sCW;
            const stepContext = stepPrompt + sOut;
            if (firstStepPromptTokens === null && stepPrompt > 0) {
              firstStepPromptTokens = stepPrompt;
            }
            if (stepContext > 0) {
              lastStepContextTokens = stepContext;
            }
            const stepCachePct = computeCacheHitPercent({ input: sIn, cacheRead: sCR, cacheWrite: sCW });
            if (stepCachePct !== null) {
              lastStepCacheHitPct = stepCachePct;
            }
          }

          if (usage || sEnd !== null) {
            stepCount += 1;
          }

          const ttft =
            protoTimestampOrDurationMs(protoSub(f1, 11)) ??
            (sFirst !== null && sStart !== null && sFirst >= sStart ? sFirst - sStart : null);
          const stream =
            protoTimestampOrDurationMs(protoSub(f1, 12)) ??
            (sEnd !== null && sFirst !== null && sEnd >= sFirst ? sEnd - sFirst : null);

          if (ttft !== null && ttft >= 0) {
            ttftSum += ttft;
            ttftCount += 1;
          }
          if (ttft !== null && stream !== null) {
            modelMs += ttft + stream;
            hasModelMs = true;
          } else if (sEnd !== null && sStart !== null && sEnd >= sStart) {
            modelMs += sEnd - sStart;
            hasModelMs = true;
          }

          if (sEnd !== null && (lastEndMs === null || sEnd > lastEndMs)) {
            lastEndMs = sEnd;
          }

          const extracted = extractAntigravityModelAndEffort(f1);
          if (extracted.model) model = extracted.model;
          if (extracted.effort) effort = extracted.effort;
        } else if (protoSub(meta, 4)) {
          // Tool execution step (e.g. step_type=132): f4 carries tool call metadata, f6=start, f8=end.
          const tStart = protoTimestampOrDurationMs(protoSub(meta, 6));
          const tEnd = protoTimestampOrDurationMs(protoSub(meta, 8));
          if (tStart !== null && tEnd !== null && tEnd >= tStart) {
            toolIntervals.push([tStart, tEnd]);
            if (lastEndMs === null || tEnd > lastEndMs) lastEndMs = tEnd;
          }
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        startedAtMs !== null && lastEndMs !== null && lastEndMs >= startedAtMs
          ? lastEndMs - startedAtMs
          : hasModelMs
            ? modelMs + (toolMs ?? 0)
            : null;

      turns.push({
        turnIndex: t,
        userText,
        startedAtMs,
        endedAtMs: lastEndMs,
        hasOutput: stepCount > 0,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs: hasModelMs ? modelMs : null,
          toolMs,
          ttftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
          ttftCount: ttftCount > 0 ? ttftCount : null,
          steps: stepCount > 0 ? stepCount : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`agy:${dbPath}`, sig, turns);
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

// ============================================================================
// Codex (JSONL rollouts in ~/.codex/sessions, archived_sessions, account homes)
// ============================================================================

const CODEX_TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
]);
const CODEX_TOOL_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
]);

function extractCodexUsageNumbers(
  usage: Record<string, unknown>,
  includesReasoningHint?: boolean,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  const rawIn = numOrNull(usage.input_tokens);
  const rawOut = numOrNull(usage.output_tokens);
  if (rawIn === null || rawOut === null) return null;
  const cacheRead = numOrNull(usage.cached_input_tokens) ?? 0;
  const cacheWrite = numOrNull(usage.cache_write_input_tokens) ?? 0;
  const reasoning = numOrNull(usage.reasoning_output_tokens) ?? 0;
  const total = numOrNull(usage.total_tokens);

  const uncachedInput = Math.max(0, rawIn - cacheRead);
  let output = rawOut;
  if (reasoning > 0) {
    if (includesReasoningHint === false) {
      output = rawOut + reasoning;
    } else if (rawOut < reasoning && (total === null || total <= rawIn + rawOut + 4)) {
      // Some Codex versions report non-reasoning text in output_tokens separately from reasoning_output_tokens.
      output = rawOut + reasoning;
    } else {
      output = Math.max(rawOut, reasoning);
    }
  }
  return { input: uncachedInput, output, cacheRead, cacheWrite };
}

async function readCodexFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`codex:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Skip partial trailing JSONL line during live streaming.
      }
    }

    const taskStartIndices: number[] = [];
    const fallbackUserIndices: number[] = [];
    for (let i = 1; i < entries.length; i += 1) {
      const e = entries[i]!;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.type === "event_msg" && p.type === "task_started") {
        taskStartIndices.push(i);
      } else if (
        e.type === "response_item" &&
        p.type === "message" &&
        p.role === "user" &&
        Array.isArray(p.content)
      ) {
        const firstText = p.content.find(
          (c): c is { text: string } =>
            typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
        )?.text;
        if (firstText && !firstText.trimStart().startsWith("<environment_context>")) {
          fallbackUserIndices.push(i);
        }
      }
    }

    const turnStarts = taskStartIndices.length > 0 ? taskStartIndices : fallbackUserIndices;
    const turns: NativeTurnStats[] = [];
    let inheritedModel: string | null = null;
    let inheritedEffort: string | null = null;
    let inheritedContextWindow: number | null = null;

    // Scan header lines before first turn for initial model/effort.
    const firstTurnIdx = turnStarts[0] ?? entries.length;
    for (let i = 0; i < firstTurnIdx; i += 1) {
      const e = entries[i]!;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.type === "turn_context") {
        if (typeof p.model === "string" && p.model) inheritedModel = p.model;
        if (typeof p.effort === "string") inheritedEffort = normalizeEffortTag(p.effort);
      } else if (e.type === "event_msg" && p.type === "thread_settings_applied") {
        const ts = p.thread_settings as Record<string, unknown> | undefined;
        if (typeof ts?.model === "string" && ts.model) inheritedModel = ts.model;
        if (typeof ts?.reasoning_effort === "string") {
          inheritedEffort = normalizeEffortTag(ts.reasoning_effort);
        }
      }
    }

    for (let t = 0; t < turnStarts.length; t += 1) {
      const startIdx = turnStarts[t]!;
      const endIdx = t + 1 < turnStarts.length ? turnStarts[t + 1]! : entries.length;
      const startEntry = entries[startIdx]!;
      const startPayload = (startEntry.payload ?? {}) as Record<string, unknown>;
      const startedAtMs = parseIsoMs(startEntry.timestamp) ?? parseIsoMs(startPayload.started_at);
      const startCtxWin = numOrNull(startPayload.model_context_window);
      if (startCtxWin !== null && startCtxWin > 0) inheritedContextWindow = startCtxWin;

      let userText = "";
      let model = inheritedModel;
      let effort = inheritedEffort;
      let modelContextWindow = inheritedContextWindow;
      let endedAtMs: number | null = null;
      let elapsedMs: number | null = null;
      let ttftMs: number | null = null;
      let hasError = false;
      let hasAgentText = false;
      let includesReasoningHint: boolean | undefined;

      const openTools = new Map<string, number>();
      const toolIntervals: Array<[number, number]> = [];
      const usageRecords: Array<{ ts: number | null; usage: Record<string, unknown> }> = [];
      const tokenCountSteps: Array<{ ts: number | null; usage: Record<string, unknown>; includesReasoning?: boolean }> = [];
      const seenTokenTotals = new Set<string>();

      let stepWindowStart = startedAtMs;
      let steppedModelMs = 0;
      let hasSteppedModelMs = false;

      for (let i = startIdx; i < endIdx; i += 1) {
        const e = entries[i]!;
        const ts = parseIsoMs(e.timestamp);
        const p = (e.payload ?? {}) as Record<string, unknown>;

        if (e.type === "turn_context") {
          if (typeof p.model === "string" && p.model) {
            model = p.model;
            inheritedModel = p.model;
          }
          if (typeof p.effort === "string") {
            effort = normalizeEffortTag(p.effort);
            inheritedEffort = effort;
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "thread_settings_applied") {
          const tsObj = p.thread_settings as Record<string, unknown> | undefined;
          if (typeof tsObj?.model === "string" && tsObj.model) {
            model = tsObj.model;
            inheritedModel = tsObj.model;
          }
          if (typeof tsObj?.reasoning_effort === "string") {
            effort = normalizeEffortTag(tsObj.reasoning_effort);
            inheritedEffort = effort;
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "user_message" && !userText) {
          if (typeof p.message === "string") userText = p.message;
          continue;
        }

        if (e.type === "event_msg" && p.type === "item_completed") {
          const item = p.item as Record<string, unknown> | undefined;
          if (item?.type === "UserMessage" && !userText && Array.isArray(item.content)) {
            userText = item.content
              .filter(
                (c): c is { text: string } =>
                  typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
              )
              .map((c) => c.text)
              .join("\n");
          } else if (item?.type === "AgentMessage") {
            hasAgentText = true;
          }
          continue;
        }

        if (e.type === "response_item") {
          if (p.type === "message" && p.role === "user" && !userText && Array.isArray(p.content)) {
            const joined = p.content
              .filter(
                (c): c is { text: string } =>
                  typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
              )
              .map((c) => c.text)
              .join("\n");
            if (joined && !joined.trimStart().startsWith("<environment_context>")) {
              userText = joined;
            }
          } else if (p.type === "message" && p.role === "assistant") {
            hasAgentText = true;
          } else if (typeof p.type === "string" && CODEX_TOOL_CALL_TYPES.has(p.type)) {
            const callId = typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : `idx:${i}`;
            if (ts !== null) openTools.set(callId, ts);
          } else if (typeof p.type === "string" && CODEX_TOOL_OUTPUT_TYPES.has(p.type)) {
            const callId = typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : "";
            const tStart = callId ? openTools.get(callId) : undefined;
            if (tStart !== undefined && ts !== null && ts >= tStart) {
              toolIntervals.push([tStart, ts]);
              openTools.delete(callId);
            }
            if (ts !== null) stepWindowStart = ts;
          }
          continue;
        }

        if (e.type === "token_usage_record") {
          if (typeof p.model === "string" && p.model) model = p.model;
          const u = p.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            usageRecords.push({ ts, usage: u });
            if (ts !== null && stepWindowStart !== null && ts >= stepWindowStart) {
              steppedModelMs += ts - stepWindowStart;
              hasSteppedModelMs = true;
              stepWindowStart = ts;
            }
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "token_count") {
          const info = p.info as Record<string, unknown> | undefined;
          const infoCtxWin = numOrNull(info?.model_context_window);
          if (infoCtxWin !== null && infoCtxWin > 0) {
            modelContextWindow = infoCtxWin;
            inheritedContextWindow = infoCtxWin;
          }
          if (typeof info?.last_usage_includes_reasoning === "boolean") {
            includesReasoningHint = info.last_usage_includes_reasoning;
          }
          const lastU = info?.last_token_usage as Record<string, unknown> | undefined;
          const totalU = info?.total_token_usage as Record<string, unknown> | undefined;
          if (lastU && typeof lastU === "object") {
            const totalKey = totalU
              ? `${totalU.input_tokens}:${totalU.output_tokens}:${totalU.reasoning_output_tokens}:${totalU.cached_input_tokens}`
              : `idx:${i}`;
            if (!seenTokenTotals.has(totalKey)) {
              seenTokenTotals.add(totalKey);
              tokenCountSteps.push({ ts, usage: lastU, includesReasoning: includesReasoningHint });
            }
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "task_complete") {
          if (p.error) hasError = true;
          if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
            hasAgentText = true;
          }
          const dMs = numOrNull(p.duration_ms);
          if (dMs !== null) elapsedMs = dMs;
          const tMs = numOrNull(p.time_to_first_token_ms);
          if (tMs !== null) ttftMs = tMs;
          endedAtMs = ts ?? parseIsoMs(p.completed_at);
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      if (elapsedMs === null && startedAtMs !== null && endedAtMs !== null && endedAtMs >= startedAtMs) {
        elapsedMs = endedAtMs - startedAtMs;
      }

      const activeSteps = usageRecords.length > 0 ? usageRecords : tokenCountSteps;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;

      for (const step of activeSteps) {
        const hint =
          "includesReasoning" in step
            ? (step as { includesReasoning?: boolean }).includesReasoning
            : includesReasoningHint;
        const parsed = extractCodexUsageNumbers(step.usage, hint);
        if (!parsed) continue;
        hasUsage = true;
        inputTokens += parsed.input;
        outputTokens += parsed.output;
        cacheReadTokens += parsed.cacheRead;
        cacheWriteTokens += parsed.cacheWrite;
        const stepPrompt = parsed.input + parsed.cacheRead + parsed.cacheWrite;
        const stepContext = stepPrompt + parsed.output;
        if (firstStepPromptTokens === null && stepPrompt > 0) {
          firstStepPromptTokens = stepPrompt;
        }
        if (stepContext > 0) {
          lastStepContextTokens = stepContext;
        }
        const stepCachePct = computeCacheHitPercent({
          input: parsed.input,
          cacheRead: parsed.cacheRead,
          cacheWrite: parsed.cacheWrite,
        });
        if (stepCachePct !== null) {
          lastStepCacheHitPct = stepCachePct;
        }
      }

      let modelMs: number | null = null;
      if (hasSteppedModelMs) {
        modelMs =
          elapsedMs !== null
            ? Math.min(steppedModelMs, Math.max(0, elapsedMs - (toolMs ?? 0)))
            : steppedModelMs;
      } else if (elapsedMs !== null) {
        modelMs = Math.max(0, elapsedMs - (toolMs ?? 0));
      }

      turns.push({
        turnIndex: t,
        userText,
        startedAtMs,
        endedAtMs,
        hasOutput: hasUsage || (hasAgentText && !hasError),
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        modelContextWindow,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs,
          toolMs,
          ttftMs,
          ttftCount: ttftMs !== null ? 1 : null,
          steps: activeSteps.length > 0 ? activeSteps.length : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`codex:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Claude Code (JSONL transcript in ~/.claude/projects/*/<sessionId>.jsonl)
// ============================================================================

function isClaudeToolResultOnly(entry: Record<string, unknown>): boolean {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result",
  );
}

function extractClaudeText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { text: string } =>
        typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("\n");
}

async function readClaudeFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`claude:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore partial line.
      }
    }

    const userIndices: number[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (
        e.type === "user" &&
        e.isSidechain !== true &&
        e.isMeta !== true &&
        !isClaudeToolResultOnly(e)
      ) {
        userIndices.push(i);
      }
    }

    const turns: NativeTurnStats[] = [];
    for (let t = 0; t < userIndices.length; t += 1) {
      const startIdx = userIndices[t]!;
      const endIdx = t + 1 < userIndices.length ? userIndices[t + 1]! : entries.length;
      const userEntry = entries[startIdx]!;
      const startedAtMs = parseIsoMs(userEntry.timestamp);
      const userMessageId = typeof userEntry.uuid === "string" ? userEntry.uuid : undefined;
      const userText = extractClaudeText((userEntry.message as { content?: unknown } | undefined)?.content);

      interface ClaudeStepAcc {
        reqStartMs: number | null;
        endMs: number | null;
        model: string | null;
        usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
      }

      const stepMap = new Map<string, ClaudeStepAcc>();
      const stepOrder: string[] = [];
      let pendingReqStartMs: number | null = startedAtMs;
      let configuredModel: string | null = null;
      let effort: string | null = null;
      let turnDurationMs: number | null = null;
      let lastEventMs: number | null = startedAtMs;

      const openTools = new Map<string, number>();
      const toolIntervals: Array<[number, number]> = [];

      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const e = entries[i]!;
        if (e.isSidechain === true) continue;
        const ts = parseIsoMs(e.timestamp);
        if (ts !== null && (lastEventMs === null || ts > lastEventMs)) {
          lastEventMs = ts;
        }

        if (e.type === "api-request") {
          if (ts !== null) pendingReqStartMs = ts;
          const params = e.params as Record<string, unknown> | undefined;
          if (typeof params?.model === "string" && params.model) {
            configuredModel = params.model;
          }
          const outCfg = params?.output_config as { effort?: unknown } | undefined;
          if (typeof outCfg?.effort === "string") {
            effort = normalizeEffortTag(outCfg.effort);
          }
          continue;
        }

        if (e.type === "system" && e.subtype === "turn_duration") {
          const d = numOrNull(e.durationMs ?? e.duration_ms);
          if (d !== null) turnDurationMs = d;
          continue;
        }

        if (e.type === "user" && isClaudeToolResultOnly(e)) {
          const content = (e.message as { content?: unknown } | undefined)?.content;
          if (Array.isArray(content) && ts !== null) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const b = block as { type?: unknown; tool_use_id?: unknown };
              if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
                const tStart = openTools.get(b.tool_use_id);
                if (tStart !== undefined && ts >= tStart) {
                  toolIntervals.push([tStart, ts]);
                  openTools.delete(b.tool_use_id);
                }
              }
            }
            pendingReqStartMs = ts;
          }
          continue;
        }

        if (e.type === "assistant") {
          const msg = e.message as Record<string, unknown> | undefined;
          if (!msg) continue;
          const msgId = typeof msg.id === "string" && msg.id ? msg.id : `line:${i}`;
          let acc = stepMap.get(msgId);
          if (!acc) {
            acc = {
              reqStartMs: pendingReqStartMs,
              endMs: ts,
              model: typeof msg.model === "string" && msg.model ? msg.model : null,
              usage: null,
            };
            stepMap.set(msgId, acc);
            stepOrder.push(msgId);
          } else {
            if (ts !== null && (acc.endMs === null || ts > acc.endMs)) acc.endMs = ts;
            if (typeof msg.model === "string" && msg.model) acc.model = msg.model;
          }

          const u = msg.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            const uIn = numOrNull(u.input_tokens);
            const uOut = numOrNull(u.output_tokens);
            if (uIn !== null && uOut !== null) {
              acc.usage = {
                input: uIn,
                output: uOut,
                cacheRead: numOrNull(u.cache_read_input_tokens) ?? 0,
                cacheWrite: numOrNull(u.cache_creation_input_tokens) ?? 0,
              };
            }
          }

          const content = msg.content;
          if (Array.isArray(content) && ts !== null) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const b = block as { type?: unknown; id?: unknown };
              if (b.type === "tool_use" && typeof b.id === "string") {
                openTools.set(b.id, ts);
              }
            }
          }
        }
      }

      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let modelMs = 0;
      let hasModelMs = false;
      let lastAsstModel: string | null = null;
      let endedAtMs: number | null = null;

      for (const id of stepOrder) {
        const step = stepMap.get(id)!;
        if (step.model) lastAsstModel = step.model;
        if (step.endMs !== null && (endedAtMs === null || step.endMs > endedAtMs)) {
          endedAtMs = step.endMs;
        }
        if (step.usage) {
          hasUsage = true;
          inputTokens += step.usage.input;
          outputTokens += step.usage.output;
          cacheReadTokens += step.usage.cacheRead;
          cacheWriteTokens += step.usage.cacheWrite;
          const stepPrompt = step.usage.input + step.usage.cacheRead + step.usage.cacheWrite;
          const stepContext = stepPrompt + step.usage.output;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({
            input: step.usage.input,
            cacheRead: step.usage.cacheRead,
            cacheWrite: step.usage.cacheWrite,
          });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
        if (step.reqStartMs !== null && step.endMs !== null && step.endMs >= step.reqStartMs) {
          modelMs += step.endMs - step.reqStartMs;
          hasModelMs = true;
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        turnDurationMs ??
        (startedAtMs !== null && lastEventMs !== null && lastEventMs >= startedAtMs
          ? lastEventMs - startedAtMs
          : null);

      turns.push({
        turnIndex: t,
        userText,
        userMessageId,
        startedAtMs,
        endedAtMs: endedAtMs ?? lastEventMs,
        hasOutput: stepOrder.length > 0,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model: configuredModel ?? lastAsstModel,
          effort,
          elapsedMs,
          modelMs: hasModelMs
            ? modelMs
            : elapsedMs !== null
              ? Math.max(0, elapsedMs - (toolMs ?? 0))
              : null,
          toolMs,
          steps: stepOrder.length > 0 ? stepOrder.length : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`claude:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// OpenCode (SQLite ~/.local/share/opencode/opencode.db, v2 and v1 schemas)
// ============================================================================

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function parseOpenCodeV2Turns(
  msgs: ReadonlyArray<{ id: string; type: string; time_created: number; data: string }>,
  partRows: ReadonlyArray<{ message_id: string; type: string; data: string }>,
): NativeTurnStats[] {
  if (msgs.length === 0) return [];
  const partsByMsg = new Map<string, Array<{ type: string; data: Record<string, unknown> }>>();
  for (const pr of partRows) {
    try {
      const parsed = JSON.parse(pr.data) as Record<string, unknown>;
      const list = partsByMsg.get(pr.message_id) ?? [];
      list.push({ type: pr.type, data: parsed });
      partsByMsg.set(pr.message_id, list);
    } catch {
      // Ignore malformed part row.
    }
  }

  const hasIdle = msgs.some((m) => m.type === "idle");
  interface OcTurnAcc {
    userId?: string;
    userText: string;
    startedAtMs: number | null;
    steps: Array<{ id: string; data: Record<string, unknown> }>;
  }
  const grouped: OcTurnAcc[] = [];
  let cur: OcTurnAcc | null = null;
  for (const m of msgs) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (m.type === "user" && (!hasIdle || !cur)) {
      const time = data.time as { created?: unknown } | undefined;
      cur = {
        userId: m.id,
        userText: typeof data.text === "string" ? data.text : "",
        startedAtMs: numOrNull(time?.created) ?? numOrNull(m.time_created),
        steps: [],
      };
      grouped.push(cur);
    } else if (m.type === "assistant" && cur) {
      cur.steps.push({ id: m.id, data });
    } else if (m.type === "idle") {
      cur = null;
    }
  }

  const turns: NativeTurnStats[] = [];
  for (let t = 0; t < grouped.length; t += 1) {
    const g = grouped[t]!;
    let modelMs = 0;
    let hasModelMs = false;
    const toolIntervals: Array<[number, number]> = [];
    let ttftSum = 0;
    let ttftCount = 0;
    let inTok = 0;
    let outTok = 0;
    let crTok = 0;
    let cwTok = 0;
    let hasUsage = false;
    let firstStepPromptTokens: number | null = null;
    let lastStepContextTokens: number | null = null;
    let lastStepCacheHitPct: number | null = null;
    let costUsd = 0;
    let hasCost = false;
    let lastEndMs: number | null = null;
    let model: string | null = null;
    let effort: string | null = null;

    for (const st of g.steps) {
      const time = st.data.time as { created?: unknown; firstToken?: unknown; completed?: unknown } | undefined;
      const created = numOrNull(time?.created);
      const firstToken = numOrNull(time?.firstToken);
      const completed = numOrNull(time?.completed);
      if (completed !== null && (lastEndMs === null || completed > lastEndMs)) {
        lastEndMs = completed;
      }
      const stepToolIntervals: Array<[number, number]> = [];
      for (const part of partsByMsg.get(st.id) ?? []) {
        if (part.type !== "tool") continue;
        const pTime = part.data.time as { ran?: unknown; completed?: unknown } | undefined;
        const ran = numOrNull(pTime?.ran);
        const ended = numOrNull(pTime?.completed);
        if (ran !== null && ended !== null && ended >= ran) {
          stepToolIntervals.push([ran, ended]);
          toolIntervals.push([ran, ended]);
        }
      }
      const stepToolMs = totalIntervalsMs(stepToolIntervals);
      if (created !== null && completed !== null && completed >= created) {
        modelMs += Math.max(0, completed - created - stepToolMs);
        hasModelMs = true;
        if (firstToken !== null && firstToken > created && firstToken <= completed) {
          ttftSum += firstToken - created;
          ttftCount += 1;
        }
      }

      const mObj = st.data.model as { id?: unknown; variant?: unknown } | undefined;
      if (typeof mObj?.id === "string" && mObj.id) model = mObj.id;
      if (typeof mObj?.variant === "string") effort = normalizeEffortTag(mObj.variant);

      const tok = st.data.tokens as {
        input?: unknown;
        output?: unknown;
        reasoning?: unknown;
        cache?: { read?: unknown; write?: unknown };
      } | undefined;
      if (tok && typeof tok === "object") {
        const uIn = numOrNull(tok.input);
        const uOut = numOrNull(tok.output);
        if (uIn !== null && uOut !== null) {
          hasUsage = true;
          const sOut = uOut + (numOrNull(tok.reasoning) ?? 0);
          const sCR = numOrNull(tok.cache?.read) ?? 0;
          const sCW = numOrNull(tok.cache?.write) ?? 0;
          inTok += uIn;
          outTok += sOut;
          crTok += sCR;
          cwTok += sCW;
          const stepPrompt = uIn + sCR + sCW;
          const stepContext = stepPrompt + sOut;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
      }
      const c = numOrNull(st.data.cost);
      if (c !== null && c > 0) {
        costUsd += c;
        hasCost = true;
      }
    }

    const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
    const elapsedMs =
      g.startedAtMs !== null && lastEndMs !== null && lastEndMs >= g.startedAtMs
        ? lastEndMs - g.startedAtMs
        : null;

    turns.push({
      turnIndex: t,
      userText: g.userText,
      userMessageId: g.userId,
      startedAtMs: g.startedAtMs,
      endedAtMs: lastEndMs,
      hasOutput: g.steps.length > 0,
      lastStepContextTokens,
      firstStepPromptTokens,
      lastStepCacheHitPct,
      data: {
        model,
        effort,
        elapsedMs,
        modelMs: hasModelMs ? modelMs : null,
        toolMs,
        ttftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
        ttftCount: ttftCount > 0 ? ttftCount : null,
        steps: g.steps.length > 0 ? g.steps.length : null,
        inputTokens: hasUsage ? inTok : null,
        outputTokens: hasUsage ? outTok : null,
        cacheReadTokens: hasUsage ? crTok : null,
        cacheWriteTokens: hasUsage ? cwTok : null,
        costUsd: hasCost ? costUsd : null,
      },
    });
  }
  return turns;
}

function parseOpenCodeV1Turns(
  msgs: ReadonlyArray<{ id: string; time_created: number; data: string }>,
  partRows: ReadonlyArray<{ message_id: string; data: string }>,
): NativeTurnStats[] {
  if (msgs.length === 0) return [];
  const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
  for (const pr of partRows) {
    try {
      const parsed = JSON.parse(pr.data) as Record<string, unknown>;
      const list = partsByMsg.get(pr.message_id) ?? [];
      list.push(parsed);
      partsByMsg.set(pr.message_id, list);
    } catch {
      // Ignore malformed part row.
    }
  }

  interface V1Turn {
    userId: string;
    userText: string;
    startedAtMs: number | null;
    steps: Array<{ id: string; data: Record<string, unknown> }>;
  }
  const grouped: V1Turn[] = [];
  let cur: V1Turn | null = null;
  for (const m of msgs) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (data.role === "user") {
      const textParts = (partsByMsg.get(m.id) ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
      const time = data.time as { created?: unknown } | undefined;
      cur = {
        userId: m.id,
        userText: textParts,
        startedAtMs: numOrNull(time?.created) ?? numOrNull(m.time_created),
        steps: [],
      };
      grouped.push(cur);
    } else if (data.role === "assistant" && cur) {
      cur.steps.push({ id: m.id, data });
    }
  }

  const turns: NativeTurnStats[] = [];
  for (let t = 0; t < grouped.length; t += 1) {
    const g = grouped[t]!;
    let modelMs = 0;
    let hasModelMs = false;
    const toolIntervals: Array<[number, number]> = [];
    let inTok = 0;
    let outTok = 0;
    let crTok = 0;
    let cwTok = 0;
    let hasUsage = false;
    let firstStepPromptTokens: number | null = null;
    let lastStepContextTokens: number | null = null;
    let lastStepCacheHitPct: number | null = null;
    let costUsd = 0;
    let hasCost = false;
    let lastEndMs: number | null = null;
    let model: string | null = null;
    let effort: string | null = null;

    for (const st of g.steps) {
      const time = st.data.time as { created?: unknown; completed?: unknown } | undefined;
      const created = numOrNull(time?.created);
      const completed = numOrNull(time?.completed);
      if (completed !== null && (lastEndMs === null || completed > lastEndMs)) lastEndMs = completed;
      const stepToolIntervals: Array<[number, number]> = [];
      for (const part of partsByMsg.get(st.id) ?? []) {
        if (part.type !== "tool") continue;
        const stateTime = (part.state as { time?: { start?: unknown; end?: unknown } } | undefined)?.time;
        const ran = numOrNull(stateTime?.start);
        const ended = numOrNull(stateTime?.end);
        if (ran !== null && ended !== null && ended >= ran) {
          stepToolIntervals.push([ran, ended]);
          toolIntervals.push([ran, ended]);
        }
      }
      const stepToolMs = totalIntervalsMs(stepToolIntervals);
      if (created !== null && completed !== null && completed >= created) {
        modelMs += Math.max(0, completed - created - stepToolMs);
        hasModelMs = true;
      }
      if (typeof st.data.modelID === "string" && st.data.modelID) model = st.data.modelID;
      if (typeof st.data.variant === "string") effort = normalizeEffortTag(st.data.variant);
      const tok = st.data.tokens as {
        input?: unknown;
        output?: unknown;
        reasoning?: unknown;
        cache?: { read?: unknown; write?: unknown };
      } | undefined;
      if (tok) {
        const uIn = numOrNull(tok.input);
        const uOut = numOrNull(tok.output);
        if (uIn !== null && uOut !== null) {
          hasUsage = true;
          const sOut = uOut + (numOrNull(tok.reasoning) ?? 0);
          const sCR = numOrNull(tok.cache?.read) ?? 0;
          const sCW = numOrNull(tok.cache?.write) ?? 0;
          inTok += uIn;
          outTok += sOut;
          crTok += sCR;
          cwTok += sCW;
          const stepPrompt = uIn + sCR + sCW;
          const stepContext = stepPrompt + sOut;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
      }
      const c = numOrNull(st.data.cost);
      if (c !== null && c > 0) {
        costUsd += c;
        hasCost = true;
      }
    }

    const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
    const elapsedMs =
      g.startedAtMs !== null && lastEndMs !== null && lastEndMs >= g.startedAtMs
        ? lastEndMs - g.startedAtMs
        : null;
    turns.push({
      turnIndex: t,
      userText: g.userText,
      userMessageId: g.userId,
      startedAtMs: g.startedAtMs,
      endedAtMs: lastEndMs,
      hasOutput: g.steps.length > 0,
      lastStepContextTokens,
      firstStepPromptTokens,
      lastStepCacheHitPct,
      data: {
        model,
        effort,
        elapsedMs,
        modelMs: hasModelMs ? modelMs : null,
        toolMs,
        steps: g.steps.length > 0 ? g.steps.length : null,
        inputTokens: hasUsage ? inTok : null,
        outputTokens: hasUsage ? outTok : null,
        cacheReadTokens: hasUsage ? crTok : null,
        cacheWriteTokens: hasUsage ? cwTok : null,
        costUsd: hasCost ? costUsd : null,
      },
    });
  }
  return turns;
}

function readOpenCodeDbTurns(sessionId: string): NativeTurnStats[] {
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share");
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  if (!existsSync(dbPath)) return [];
  const sig = getFileSignature(dbPath, true);
  const cacheKey = `opencode:${dbPath}:${sessionId}`;
  const cached = getCached(cacheKey, sig);
  if (cached) return cached;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let turns: NativeTurnStats[] = [];

    if (sqliteTableExists(db, "session_message")) {
      const msgs = db
        .prepare(
          "SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC",
        )
        .all(sessionId) as Array<{ id: string; type: string; time_created: number; data: string }>;

      if (msgs.length > 0) {
        const partRows = sqliteTableExists(db, "session_part")
          ? (db
              .prepare("SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
              .all(sessionId) as Array<{ message_id: string; type: string; data: string }>)
          : [];
        turns = parseOpenCodeV2Turns(msgs, partRows);
      }
    }

    // Fallback to OpenCode v1 schema (`message` + `part`) when v2 returned nothing.
    if (turns.length === 0 && sqliteTableExists(db, "message")) {
      const msgs = db
        .prepare("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC")
        .all(sessionId) as Array<{ id: string; time_created: number; data: string }>;
      const partRows =
        msgs.length > 0 && sqliteTableExists(db, "part")
          ? (db
              .prepare("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC")
              .all(sessionId) as Array<{ message_id: string; data: string }>)
          : [];
      turns = parseOpenCodeV1Turns(msgs, partRows);
    }

    setCached(cacheKey, sig, turns);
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

async function readOpenCodeBackupTurns(backupPath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(backupPath)) return [];
  const sig = getFileSignature(backupPath);
  const cacheKey = `opencode-bak:${backupPath}`;
  const cached = getCached(cacheKey, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(backupPath, "utf8");
    const parsed = JSON.parse(raw) as OpenCodePreResetBackup;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) return [];

    let turns: NativeTurnStats[] = [];
    if (parsed.schema === "v2") {
      const msgs = parsed.messages.map((m) => ({
        id: String(m.id ?? ""),
        type: String(m.type ?? ""),
        time_created: Number(m.time_created ?? 0),
        data: String(m.data ?? "{}"),
      }));
      const parts = (parsed.parts ?? []).map((p) => ({
        message_id: String(p.message_id ?? ""),
        type: String(p.type ?? ""),
        data: String(p.data ?? "{}"),
      }));
      turns = parseOpenCodeV2Turns(msgs, parts);
    } else if (parsed.schema === "v1") {
      const msgs = parsed.messages.map((m) => ({
        id: String(m.id ?? ""),
        time_created: Number(m.time_created ?? 0),
        data: String(m.data ?? "{}"),
      }));
      const parts = (parsed.parts ?? []).map((p) => ({
        message_id: String(p.message_id ?? ""),
        data: String(p.data ?? "{}"),
      }));
      turns = parseOpenCodeV1Turns(msgs, parts);
    }

    setCached(cacheKey, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Pi (JSONL session tree in ~/.pi/agent/sessions)
// ============================================================================

async function readPiFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`pi:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore partial line.
      }
    }
    if (entries.length <= 1) return [];

    const byId = new Map<string, Record<string, unknown>>();
    for (let i = 1; i < entries.length; i += 1) {
      const id = entries[i]!.id;
      if (typeof id === "string") byId.set(id, entries[i]!);
    }

    let activeBranch: Array<Record<string, unknown>>;
    const lastEntry = entries[entries.length - 1]!;
    if (typeof lastEntry.id === "string") {
      const chain: Array<Record<string, unknown>> = [];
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
      const e = activeBranch[i]!;
      const msg = e.message as { role?: unknown } | undefined;
      if (e.type === "message" && msg?.role === "user") userIndices.push(i);
    }

    const turns: NativeTurnStats[] = [];
    for (let t = 0; t < userIndices.length; t += 1) {
      const startIdx = userIndices[t]!;
      const endIdx = t + 1 < userIndices.length ? userIndices[t + 1]! : activeBranch.length;
      const uEntry = activeBranch[startIdx]!;
      const uMsg = uEntry.message as { content?: unknown; timestamp?: unknown } | undefined;
      const startedAtMs = parseIsoMs(uMsg?.timestamp) ?? parseIsoMs(uEntry.timestamp);
      const userText = extractClaudeText(uMsg?.content);
      const userMessageId = typeof uEntry.id === "string" ? uEntry.id : undefined;

      let stepCount = 0;
      let modelMs = 0;
      let hasModelMs = true;
      const toolIntervals: Array<[number, number]> = [];
      let inTok = 0;
      let outTok = 0;
      let crTok = 0;
      let cwTok = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let costUsd = 0;
      let hasCost = false;
      let lastEndMs: number | null = null;
      let model: string | null = null;
      let effort: string | null = null;

      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const e = activeBranch[i]!;
        if (e.type !== "message") continue;
        const msg = e.message as Record<string, unknown> | undefined;
        if (!msg) continue;

        if (msg.role === "assistant") {
          stepCount += 1;
          const mName =
            (typeof msg.responseModel === "string" && msg.responseModel) ||
            (typeof msg.model === "string" && msg.model) ||
            null;
          if (mName) model = mName;
          if (typeof msg.thinkingLevel === "string") effort = normalizeEffortTag(msg.thinkingLevel);

          const ts = numOrNull(msg.timestamp);
          const dur = numOrNull(msg.durationMs);
          if (dur !== null) {
            modelMs += dur;
          } else {
            hasModelMs = false;
          }
          if (ts !== null && dur !== null) {
            const end = ts + dur;
            if (lastEndMs === null || end > lastEndMs) lastEndMs = end;
          }

          const u = msg.usage as {
            input?: unknown;
            output?: unknown;
            cacheRead?: unknown;
            cacheWrite?: unknown;
            cost?: { total?: unknown };
          } | undefined;
          if (u && typeof u === "object") {
            const uIn = numOrNull(u.input);
            const uOut = numOrNull(u.output);
            if (uIn !== null && uOut !== null) {
              hasUsage = true;
              const sCR = numOrNull(u.cacheRead) ?? 0;
              const sCW = numOrNull(u.cacheWrite) ?? 0;
              inTok += uIn;
              outTok += uOut;
              crTok += sCR;
              cwTok += sCW;
              const stepPrompt = uIn + sCR + sCW;
              const stepContext = stepPrompt + uOut;
              if (firstStepPromptTokens === null && stepPrompt > 0) {
                firstStepPromptTokens = stepPrompt;
              }
              if (stepContext > 0) {
                lastStepContextTokens = stepContext;
              }
              const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
              if (stepCachePct !== null) {
                lastStepCacheHitPct = stepCachePct;
              }
            }
            const c = numOrNull(u.cost?.total);
            if (c !== null && c > 0) {
              costUsd += c;
              hasCost = true;
            }
          }
        } else if (msg.role === "toolResult") {
          const ts = numOrNull(msg.timestamp);
          const dur = numOrNull(msg.durationMs);
          if (ts !== null && dur !== null && dur <= ts) {
            toolIntervals.push([ts - dur, ts]);
            if (lastEndMs === null || ts > lastEndMs) lastEndMs = ts;
          }
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        startedAtMs !== null && lastEndMs !== null && lastEndMs >= startedAtMs
          ? lastEndMs - startedAtMs
          : null;

      turns.push({
        turnIndex: t,
        userText,
        userMessageId,
        startedAtMs,
        endedAtMs: lastEndMs,
        hasOutput: stepCount > 0,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs: stepCount > 0 && hasModelMs ? modelMs : null,
          toolMs,
          steps: stepCount > 0 ? stepCount : null,
          inputTokens: hasUsage ? inTok : null,
          outputTokens: hasUsage ? outTok : null,
          cacheReadTokens: hasUsage ? crTok : null,
          cacheWriteTokens: hasUsage ? cwTok : null,
          costUsd: hasCost ? costUsd : null,
        },
      });
    }

    setCached(`pi:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Segment Reader & Multi-Harness Timeline Alignment
// ============================================================================

// ============================================================================
// Devin CLI (SQLite $XDG_DATA_HOME/devin/cli/sessions.db, read-only)
// ============================================================================

function devinMessageMs(message: DevinTurnMessage): number | null {
  return parseIsoMs(message.metadata.created_at);
}

/** Builds per-turn stats from Devin's per-reply `metadata.metrics` (one entry per model request). */
function buildDevinTurnStats(
  turnIndex: number,
  user: DevinTurnMessage,
  messages: readonly DevinTurnMessage[],
): NativeTurnStats {
  const startedAtMs = devinMessageMs(user);
  let lastEventMs: number | null = startedAtMs;
  let model: string | null = null;
  let steps = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let hasUsage = false;
  let modelMs = 0;
  let hasModelMs = false;
  let ttftSum = 0;
  let ttftCount = 0;
  let firstStepPromptTokens: number | null = null;
  let lastStepContextTokens: number | null = null;
  let lastStepCacheHitPct: number | null = null;
  const seenRequests = new Set<string>();
  const openTools = new Map<string, number>();
  const toolIntervals: Array<[number, number]> = [];

  for (const message of messages) {
    const ts = devinMessageMs(message);
    if (message.role === "tool") {
      const toolStart = message.toolCallId ? openTools.get(message.toolCallId) : undefined;
      if (toolStart !== undefined && ts !== null && ts >= toolStart) {
        toolIntervals.push([toolStart, ts]);
        openTools.delete(message.toolCallId!);
      }
      if (ts !== null && (lastEventMs === null || ts > lastEventMs)) lastEventMs = ts;
      continue;
    }
    if (message.role !== "assistant") continue;
    if (ts !== null && (lastEventMs === null || ts > lastEventMs)) lastEventMs = ts;
    if (ts !== null) for (const id of message.toolCallIds) openTools.set(id, ts);

    const meta = message.metadata;
    if (typeof meta.generation_model === "string" && meta.generation_model) model = meta.generation_model;
    // A reply can be stored more than once for the same model request; count each request once.
    const requestKey = typeof meta.request_id === "string" && meta.request_id ? meta.request_id : null;
    if (requestKey) {
      if (seenRequests.has(requestKey)) continue;
      seenRequests.add(requestKey);
    }
    steps += 1;

    const metrics =
      meta.metrics && typeof meta.metrics === "object" ? (meta.metrics as Record<string, unknown>) : null;
    if (!metrics) continue;
    const stepIn = numOrNull(metrics.input_tokens);
    const stepOut = numOrNull(metrics.output_tokens);
    if (stepIn !== null && stepOut !== null) {
      // Devin reports `input_tokens` without cache reads/writes, like Anthropic usage.
      const stepCacheRead = numOrNull(metrics.cache_read_tokens) ?? 0;
      const stepCacheWrite = numOrNull(metrics.cache_creation_tokens) ?? 0;
      hasUsage = true;
      inputTokens += stepIn;
      outputTokens += stepOut;
      cacheReadTokens += stepCacheRead;
      cacheWriteTokens += stepCacheWrite;
      const stepPrompt =
        numOrNull(metrics.context_input_tokens) ?? stepIn + stepCacheRead + stepCacheWrite;
      if (firstStepPromptTokens === null && stepPrompt > 0) firstStepPromptTokens = stepPrompt;
      if (stepPrompt + stepOut > 0) lastStepContextTokens = stepPrompt + stepOut;
      const stepCachePct = computeCacheHitPercent({
        input: stepIn,
        cacheRead: stepCacheRead,
        cacheWrite: stepCacheWrite,
      });
      if (stepCachePct !== null) lastStepCacheHitPct = stepCachePct;
    }
    const totalMs = numOrNull(metrics.total_time_ms);
    if (totalMs !== null && totalMs >= 0) {
      modelMs += totalMs;
      hasModelMs = true;
    }
    const ttftMs = numOrNull(metrics.ttft_ms);
    if (ttftMs !== null && ttftMs >= 0) {
      ttftSum += ttftMs;
      ttftCount += 1;
    }
  }

  const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
  const elapsedMs =
    startedAtMs !== null && lastEventMs !== null && lastEventMs >= startedAtMs
      ? lastEventMs - startedAtMs
      : null;

  return {
    turnIndex,
    userText: user.content,
    startedAtMs,
    endedAtMs: lastEventMs,
    hasOutput: steps > 0,
    lastStepContextTokens,
    firstStepPromptTokens,
    lastStepCacheHitPct,
    data: {
      model,
      elapsedMs,
      modelMs: hasModelMs ? modelMs : null,
      toolMs,
      ttftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
      ttftCount: ttftCount > 0 ? ttftCount : null,
      steps: steps > 0 ? steps : null,
      inputTokens: hasUsage ? inputTokens : null,
      outputTokens: hasUsage ? outputTokens : null,
      cacheReadTokens: hasUsage ? cacheReadTokens : null,
      cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
    },
  };
}

const devinSplitCache = new Map<string, { signature: string; split: SplitNativeSegmentTurns }>();

/**
 * Devin keeps the whole conversation in one message tree, so a Context Start reset needs no backup
 * file: turns before the latest reset come back as `backup`, turns after it as `live`.
 */
function readDevinDbSplitTurns(sessionId: string): SplitNativeSegmentTurns {
  const dbPath = getDevinSessionsDbPath();
  if (!existsSync(dbPath)) return { merged: [], live: [], backup: [] };
  const signature = getFileSignature(dbPath);
  const cacheKey = `${dbPath}:${sessionId}`;
  const hit = devinSplitCache.get(cacheKey);
  if (signature && hit?.signature === signature) return hit.split;

  const logical = readDevinLogicalTurns(sessionId);
  const merged = logical.map((turn, idx) => buildDevinTurnStats(idx, turn.user, turn.messages));
  const split: SplitNativeSegmentTurns = {
    merged,
    live: merged.filter((_, idx) => logical[idx]!.live),
    backup: merged.filter((_, idx) => !logical[idx]!.live),
  };
  if (signature) {
    devinSplitCache.delete(cacheKey);
    devinSplitCache.set(cacheKey, { signature, split });
    if (devinSplitCache.size > MAX_CACHE_ENTRIES) {
      const oldest = devinSplitCache.keys().next().value;
      if (oldest !== undefined) devinSplitCache.delete(oldest);
    }
  }
  return split;
}

interface SplitNativeSegmentTurns {
  merged: NativeTurnStats[];
  live: NativeTurnStats[];
  backup: NativeTurnStats[];
}

async function readNativeSegmentSplitTurns(params: {
  agentId: string;
  provider: string;
  rawSessionId: string;
  nativeHandle: string | null;
  cwd: string;
}): Promise<SplitNativeSegmentTurns> {
  const { agentId, provider, rawSessionId, nativeHandle, cwd } = params;
  const backupFile = findPreResetBackup(agentId, provider, rawSessionId);

  const mergeWithBackup = (live: NativeTurnStats[], backup: NativeTurnStats[]): NativeTurnStats[] => {
    if (backup.length === 0) return live;
    if (live.length === 0) return backup;
    // Context Start resets the live file while saving earlier turns in backup; combine cleanly.
    const liveStart = live[0]?.startedAtMs ?? null;
    const preReset =
      liveStart !== null
        ? backup.filter((b) => b.startedAtMs === null || b.startedAtMs === undefined || b.startedAtMs < liveStart - 1000)
        : backup;
    return [...preReset, ...live].map((item, idx) => ({ ...item, turnIndex: idx }));
  };

  if (provider === "antigravity") {
    const dbPath = path.join(homedir(), ".gemini", "antigravity-cli", "conversations", `${rawSessionId}.db`);
    const live = readAntigravityDbTurns(dbPath);
    const backup = backupFile ? readAntigravityDbTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "codex") {
    let live: NativeTurnStats[] = [];
    try {
      const { filePath } = await findCodexRollout(rawSessionId);
      live = await readCodexFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readCodexFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "claude") {
    let live: NativeTurnStats[] = [];
    try {
      const filePath = await findClaudeTranscript(rawSessionId, cwd);
      live = await readClaudeFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readClaudeFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "opencode") {
    const live = readOpenCodeDbTurns(rawSessionId);
    const backup = backupFile ? await readOpenCodeBackupTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "devin") {
    return readDevinDbSplitTurns(rawSessionId);
  }

  if (provider === "pi") {
    let live: NativeTurnStats[] = [];
    try {
      const filePath = await findPiSessionFile(rawSessionId, nativeHandle);
      live = await readPiFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readPiFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  return { merged: [], live: [], backup: [] };
}

async function readNativeSegmentTurns(params: {
  agentId: string;
  provider: string;
  rawSessionId: string;
  nativeHandle: string | null;
  cwd: string;
}): Promise<NativeTurnStats[]> {
  const split = await readNativeSegmentSplitTurns(params);
  return split.merged;
}

function pairSegmentTurns(
  timelineTurns: readonly TimelineTurnTarget[],
  nativeTurns: readonly NativeTurnStats[],
): Map<number, NativeTurnStats> {
  const matched = new Map<number, NativeTurnStats>();
  if (timelineTurns.length === 0 || nativeTurns.length === 0) return matched;

  // Prefer turns with actual output when errored/empty native turns inflate the raw count.
  const outputNative = nativeTurns.filter((t) => t.hasOutput);
  const candidates =
    nativeTurns.length === timelineTurns.length
      ? nativeTurns
      : outputNative.length === timelineTurns.length
        ? outputNative
        : nativeTurns;

  if (candidates.length === timelineTurns.length) {
    for (let i = 0; i < timelineTurns.length; i += 1) {
      matched.set(timelineTurns[i]!.turnNumber, candidates[i]!);
    }
    return matched;
  }

  const usedNative = new Set<number>();

  // Pass 1: exact message ID match.
  for (const tl of timelineTurns) {
    if (tl.userMessageIds.length === 0) continue;
    const idx = candidates.findIndex(
      (n, i) => !usedNative.has(i) && Boolean(n.userMessageId && tl.userMessageIds.includes(n.userMessageId)),
    );
    if (idx !== -1) {
      usedNative.add(idx);
      matched.set(tl.turnNumber, candidates[idx]!);
    }
  }

  // Pass 2: normalized text + closest timestamp match.
  for (const tl of timelineTurns) {
    if (matched.has(tl.turnNumber)) continue;
    const targetNorm = normalizeMatchText(tl.userText);
    if (!targetNorm) continue;
    let bestIdx = -1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < candidates.length; i += 1) {
      if (usedNative.has(i)) continue;
      const cand = candidates[i]!;
      const candNorm = normalizeMatchText(cand.userText);
      if (!candNorm) continue;
      const textHit =
        candNorm === targetNorm ||
        (targetNorm.length >= 16 && candNorm.includes(targetNorm)) ||
        (candNorm.length >= 16 && targetNorm.includes(candNorm));
      if (!textHit) continue;
      const tsDelta =
        tl.userTimestampMs !== null && cand.startedAtMs != null
          ? Math.abs(tl.userTimestampMs - cand.startedAtMs)
          : Math.abs(i - timelineTurns.indexOf(tl)) * 60_000;
      if (tsDelta < bestScore) {
        bestScore = tsDelta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      usedNative.add(bestIdx);
      matched.set(tl.turnNumber, candidates[bestIdx]!);
    }
  }

  // Pass 3: timestamp proximity (within 30s) for attachment-only or transformed prompts.
  for (const tl of timelineTurns) {
    if (matched.has(tl.turnNumber) || tl.userTimestampMs === null) continue;
    let bestIdx = -1;
    let bestDelta = 30_000;
    for (let i = 0; i < candidates.length; i += 1) {
      if (usedNative.has(i)) continue;
      const cand = candidates[i]!;
      if (cand.startedAtMs == null) continue;
      const delta = Math.abs(tl.userTimestampMs - cand.startedAtMs);
      if (delta <= bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      usedNative.add(bestIdx);
      matched.set(tl.turnNumber, candidates[bestIdx]!);
    }
  }

  // Pass 4: sequential tail alignment for any remaining unmatched turns.
  const unmatchedTl = timelineTurns.filter((tl) => !matched.has(tl.turnNumber));
  const unmatchedNative = candidates.filter((_, i) => !usedNative.has(i) && candidates[i]!.hasOutput);
  if (unmatchedTl.length > 0 && unmatchedNative.length > 0) {
    const count = Math.min(unmatchedTl.length, unmatchedNative.length);
    for (let k = 0; k < count; k += 1) {
      const tl = unmatchedTl[unmatchedTl.length - 1 - k]!;
      const nat = unmatchedNative[unmatchedNative.length - 1 - k]!;
      matched.set(tl.turnNumber, nat);
    }
  }

  return matched;
}

export async function collectAgentTurnMetrics(params: {
  agentId: string;
  cwd: string;
  segments: readonly MetricsSegmentInput[];
  timelineTurns: readonly TimelineTurnTarget[];
}): Promise<TurnMetricsEntry[]> {
  const { agentId, cwd, segments, timelineTurns } = params;
  if (timelineTurns.length === 0) return [];

  const turnsBySegment = new Map<number, TimelineTurnTarget[]>();
  for (const tl of timelineTurns) {
    const list = turnsBySegment.get(tl.segmentIndex) ?? [];
    list.push(tl);
    turnsBySegment.set(tl.segmentIndex, list);
  }

  const nativeByTurn = new Map<number, NativeTurnStats>();
  await Promise.all(
    Array.from(turnsBySegment.entries()).map(async ([segIdx, segTurns]) => {
      const seg = segments[segIdx];
      if (!seg || !isSupportedProvider(seg.provider) || !seg.rawSessionId) return;
      const nativeTurns = await readNativeSegmentTurns({
        agentId,
        provider: seg.provider,
        rawSessionId: seg.rawSessionId,
        nativeHandle: seg.nativeHandle,
        cwd,
      });
      const paired = pairSegmentTurns(segTurns, nativeTurns);
      for (const [turnNumber, stats] of paired) {
        nativeByTurn.set(turnNumber, stats);
      }
    }),
  );

  const results: TurnMetricsEntry[] = [];
  for (const tl of timelineTurns) {
    if (!isSupportedProvider(tl.provider)) continue;
    const native = nativeByTurn.get(tl.turnNumber);
    const serverMetrics: TurnMetricRow[] = native ? buildPiTurnMetrics(native.data) : [];
    const merged =
      serverMetrics.length > 0
        ? mergePiTurnMetrics(tl.existingMetrics, serverMetrics)
        : normalizeTurnMetricsToPi(tl.existingMetrics);
    if (merged.length === 0) continue;
    results.push({
      turnNumber: tl.turnNumber,
      provider: tl.provider,
      ...(tl.boundarySeq !== undefined ? { boundarySeq: tl.boundarySeq } : {}),
      ...(tl.boundarySeqStart !== undefined ? { boundarySeqStart: tl.boundarySeqStart } : {}),
      ...(tl.boundaryMessageId ? { boundaryMessageId: tl.boundaryMessageId } : {}),
      ...(tl.boundaryTimestamp ? { boundaryTimestamp: tl.boundaryTimestamp } : {}),
      metrics: merged,
    });
  }

  return results;
}

// ============================================================================
// Unified Context Window Display & Subscription/Credits Usage Engine
// ============================================================================

export const SUBSCRIPTION_USAGE_PROVIDERS = new Set(["antigravity", "codex", "claude", "opencode"]);

interface ModelLimitCache {
  signature: string;
  exact: Map<string, number>;
  lower: Map<string, number>;
  bare: Map<string, number>;
}

let piModelsCache: ModelLimitCache | null = null;
let opencodeModelsCache: ModelLimitCache | null = null;
let codexConfigLimitCache: { signature: string; limit: number | null } | null = null;

function loadCodexConfigContextWindow(): number | null {
  const codexHome = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  const filePath = path.join(codexHome, "config.toml");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (codexConfigLimitCache?.signature === sig) return codexConfigLimitCache.limit;
  try {
    const raw = readFileSync(filePath, "utf8");
    const match = /^\s*model_context_window\s*=\s*(\d+)/m.exec(raw);
    const parsed = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
    const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    codexConfigLimitCache = { signature: sig, limit };
    return limit;
  } catch {
    return null;
  }
}

function loadPiModelLimits(): ModelLimitCache | null {
  const piDir = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
  const filePath = path.join(piDir, "models.json");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (piModelsCache?.signature === sig) return piModelsCache;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      providers?: Record<string, { models?: Array<{ id?: unknown; contextWindow?: unknown }> }>;
    };
    const exact = new Map<string, number>();
    const lower = new Map<string, number>();
    const bare = new Map<string, number>();
    for (const [provKey, prov] of Object.entries(parsed.providers ?? {})) {
      for (const m of prov?.models ?? []) {
        const id = typeof m.id === "string" ? m.id.trim() : "";
        const cw = numOrNull(m.contextWindow);
        if (!id || cw === null || cw <= 0) continue;
        const full = `${provKey}/${id}`;
        exact.set(full, cw);
        lower.set(full.toLowerCase(), cw);
        if (!bare.has(id.toLowerCase())) bare.set(id.toLowerCase(), cw);
      }
    }
    piModelsCache = { signature: sig, exact, lower, bare };
    return piModelsCache;
  } catch {
    return null;
  }
}

function loadOpenCodeModelLimits(): ModelLimitCache | null {
  const cfgHome = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config");
  const filePath = path.join(cfgHome, "opencode", "opencode.json");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (opencodeModelsCache?.signature === sig) return opencodeModelsCache;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      provider?: Record<string, { models?: Record<string, { limit?: { context?: unknown } }> }>;
    };
    const exact = new Map<string, number>();
    const lower = new Map<string, number>();
    const bare = new Map<string, number>();
    for (const [provKey, prov] of Object.entries(parsed.provider ?? {})) {
      for (const [id, m] of Object.entries(prov?.models ?? {})) {
        const cw = numOrNull(m?.limit?.context);
        if (!id || cw === null || cw <= 0) continue;
        const full = `${provKey}/${id}`;
        exact.set(full, cw);
        lower.set(full.toLowerCase(), cw);
        if (!bare.has(id.toLowerCase())) bare.set(id.toLowerCase(), cw);
      }
    }
    opencodeModelsCache = { signature: sig, exact, lower, bare };
    return opencodeModelsCache;
  } catch {
    return null;
  }
}

function lookupModelLimit(cache: ModelLimitCache | null, model: string): number | null {
  if (!cache || !model) return null;
  const trimmed = model.trim();
  const exact = cache.exact.get(trimmed);
  if (exact) return exact;
  const low = cache.lower.get(trimmed.toLowerCase());
  if (low) return low;
  const bareName = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return cache.bare.get(bareName.toLowerCase()) ?? null;
}

export function resolveModelContextWindow(params: {
  provider: string;
  model: string | null | undefined;
  nativeLimit?: number | null;
  liveMaxTokens?: number | null;
}): number | null {
  const { provider, model, nativeLimit, liveMaxTokens } = params;
  if (typeof liveMaxTokens === "number" && Number.isFinite(liveMaxTokens) && liveMaxTokens > 0) {
    return Math.round(liveMaxTokens);
  }
  if (typeof nativeLimit === "number" && Number.isFinite(nativeLimit) && nativeLimit > 0) {
    return Math.round(nativeLimit);
  }

  const m = (model ?? "").trim();
  if (provider === "pi") {
    const found = lookupModelLimit(loadPiModelLimits(), m) ?? lookupModelLimit(loadOpenCodeModelLimits(), m);
    if (found) return found;
  } else if (provider === "opencode") {
    const found = lookupModelLimit(loadOpenCodeModelLimits(), m) ?? lookupModelLimit(loadPiModelLimits(), m);
    if (found) return found;
  } else if (provider === "codex") {
    const configured = loadCodexConfigContextWindow();
    if (configured) return configured;
  }

  const lower = m.toLowerCase();
  if (provider === "antigravity") {
    if (lower.includes("claude") || lower.includes("gpt") || lower.includes("o3") || lower.includes("o4")) {
      return lower.includes("1m") ? 1_000_000 : 200_000;
    }
    return 1_048_576;
  }
  if (provider === "claude" || lower.includes("claude")) {
    return lower.includes("1m") ? 1_000_000 : 200_000;
  }
  if (lower.includes("gemini")) {
    return 1_048_576;
  }
  if (lower.includes("gpt-5.4")) {
    return 1_050_000;
  }
  if (provider === "codex" || lower.includes("gpt-5") || lower.includes("codex")) {
    return 400_000;
  }
  if (lower.includes("o3") || lower.includes("o4") || lower.includes("gpt-4.1")) {
    return lower.includes("gpt-4.1") ? 1_047_576 : 200_000;
  }
  if (lower.includes("deepseek") || lower.includes("qwen") || lower.includes("glm") || lower.includes("llama")) {
    return 128_000;
  }
  return null;
}

interface RawUsageReportEntryLike {
  id: string;
  sourceId: string;
  sourceLabel: string;
  icon?: string | null;
  account?: { label?: string | null } | null;
  fetchedAt?: string | null;
  successfulAt?: string | null;
  report: {
    status: string;
    planLabel?: string | null;
    windows?: Array<{
      id: string;
      label: string;
      usedPct?: number | null;
      remainingPct?: number | null;
      resetsAt?: string | null;
      durationSeconds?: number | null;
      runsOutAt?: string | null;
      tone?: string | null;
    }>;
    balances?: Array<{
      id: string;
      label: string;
      used?: number | null;
      remaining?: number | null;
      limit?: number | null;
      unit: string;
      tone?: string | null;
    }>;
    details?: Array<{
      id: string;
      label: string;
      value: string;
    }>;
    problem?: {
      kind: string;
      status?: number;
      detail?: string;
    };
    error?: string;
  };
}

function formatUsageBalanceAmount(amount: number, unit: string): string {
  if (unit === "usd") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: amount !== 0 && Math.abs(amount) < 1 ? 4 : 2,
    }).format(amount);
  }
  if (unit === "tokens") {
    return `${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(amount)} tok`;
  }
  const formatted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(amount);
  return unit === "credits" ? `${formatted} credits` : unit === "requests" ? `${formatted} req` : formatted;
}

function sanitizeTone(raw: unknown): "default" | "ok" | "warning" | "danger" | undefined {
  return raw === "default" || raw === "ok" || raw === "warning" || raw === "danger" ? raw : undefined;
}

function isOpenCodeGoNullSubscriptionError(sourceId: string, errorText: string | undefined): boolean {
  if (sourceId.toLowerCase() !== "opencode-go" || !errorText) return false;
  return /expected object,\s*received null/i.test(errorText);
}

function cleanUsageErrorMessage(raw: string | undefined): string {
  if (!raw) return "Unable to fetch usage";
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed[0] && typeof (parsed[0] as { message?: unknown }).message === "string") {
        return String((parsed[0] as { message: string }).message);
      }
      if (parsed && typeof parsed === "object" && typeof (parsed as { message?: unknown }).message === "string") {
        return String((parsed as { message: string }).message);
      }
    } catch {
      // Keep raw string below.
    }
  }
  return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
}

function normalizeUsageReportEntry(
  raw: RawUsageReportEntryLike,
  provider: string,
): FallbackUsageReport {
  const rep = raw.report;
  const base = {
    id: raw.id,
    sourceId: raw.sourceId,
    sourceLabel: raw.sourceLabel,
    provider,
    icon: raw.icon ?? null,
    planLabel: rep.planLabel ?? null,
    accountLabel: raw.account?.label ?? null,
    successfulAt: raw.successfulAt ?? raw.fetchedAt ?? null,
    refreshable: true,
  };

  if (rep.status === "available") {
    const windows: UsageWindowCard[] = (rep.windows ?? []).map((w) => ({
      id: w.id,
      label: w.label,
      usedPct: typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null,
      remainingPct:
        typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : null,
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
      durationSeconds:
        typeof w.durationSeconds === "number" && Number.isFinite(w.durationSeconds)
          ? w.durationSeconds
          : null,
      runsOutAt: typeof w.runsOutAt === "string" ? w.runsOutAt : null,
      ...(sanitizeTone(w.tone) ? { tone: sanitizeTone(w.tone) } : {}),
    }));

    const balances: UsageBalanceCard[] = (rep.balances ?? []).map((b) => {
      const limit = typeof b.limit === "number" && Number.isFinite(b.limit) && b.limit > 0 ? b.limit : null;
      const used =
        typeof b.used === "number" && Number.isFinite(b.used)
          ? b.used
          : limit !== null && typeof b.remaining === "number" && Number.isFinite(b.remaining)
            ? Math.max(0, limit - b.remaining)
            : null;
      const remaining =
        typeof b.remaining === "number" && Number.isFinite(b.remaining)
          ? b.remaining
          : limit !== null && used !== null
            ? Math.max(0, limit - used)
            : null;
      const usedPct = limit !== null && used !== null ? Math.max(0, Math.min(100, (used / limit) * 100)) : null;
      const remainingPct = usedPct !== null ? Math.max(0, Math.min(100, 100 - usedPct)) : null;
      const formatted =
        limit !== null && used !== null
          ? `${formatUsageBalanceAmount(used, b.unit)} / ${formatUsageBalanceAmount(limit, b.unit)}`
          : remaining !== null
            ? `${formatUsageBalanceAmount(remaining, b.unit)} left`
            : used !== null
              ? `${formatUsageBalanceAmount(used, b.unit)} used`
              : "—";
      return {
        id: b.id,
        label: b.label,
        formatted,
        usedPct,
        remainingPct,
        ...(sanitizeTone(b.tone) ? { tone: sanitizeTone(b.tone) } : {}),
      };
    });

    const details = (rep.details ?? []).map((d) => ({
      id: d.id,
      label: d.label,
      value: d.value,
    }));

    return {
      ...base,
      status: "available",
      message: null,
      windows,
      balances,
      details,
    };
  }

  if (rep.status === "unavailable") {
    let message = "Usage unavailable";
    if (rep.problem?.kind === "expired") {
      message = "Session expired — sign in again to view usage";
    } else if (rep.problem?.kind === "rejected") {
      message = `Usage request rejected (HTTP ${rep.problem.status ?? "error"})`;
    } else if (rep.problem?.kind === "no_quota" && rep.problem.detail) {
      message = rep.problem.detail;
    }
    return {
      ...base,
      status: "unavailable",
      message,
      windows: [],
      balances: [],
      details: [],
    };
  }

  if (isOpenCodeGoNullSubscriptionError(raw.sourceId, rep.error)) {
    return {
      ...base,
      status: "unavailable",
      message: "No active OpenCode Go subscription",
      windows: [],
      balances: [],
      details: [],
    };
  }

  return {
    ...base,
    status: "error",
    message: cleanUsageErrorMessage(rep.error),
    windows: [],
    balances: [],
    details: [],
  };
}

function usageSourceMatchesProvider(sourceId: string, provider: string): boolean {
  const src = sourceId.toLowerCase();
  const prov = provider.toLowerCase();
  if (prov === "opencode") return src === "opencode-go" || src === "opencode";
  return src === prov;
}

function createUnavailableProviderUsagePlaceholder(provider: string): FallbackUsageReport {
  switch (provider) {
    case "claude":
      return {
        id: "forkly-fallback:claude",
        sourceId: "claude",
        sourceLabel: "Claude",
        provider: "claude",
        icon: null,
        planLabel: null,
        accountLabel: null,
        status: "unavailable",
        message: "Sign in to Claude to view subscription limits",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    case "codex":
      return {
        id: "forkly-fallback:codex",
        sourceId: "codex",
        sourceLabel: "Codex",
        provider: "codex",
        icon: null,
        planLabel: null,
        accountLabel: null,
        status: "unavailable",
        message: "Sign in to Codex to view usage limits",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    case "opencode":
      return {
        id: "forkly-fallback:opencode",
        sourceId: "opencode-go",
        sourceLabel: "OpenCode Go",
        provider: "opencode",
        icon: null,
        planLabel: null,
        accountLabel: null,
        status: "unavailable",
        message: "No active OpenCode Go subscription",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    default:
      return {
        id: `forkly-fallback:${provider}`,
        sourceId: provider,
        sourceLabel: provider === "antigravity" ? "Antigravity" : provider,
        provider,
        icon: null,
        planLabel: null,
        accountLabel: null,
        status: "unavailable",
        message: `Sign in to ${provider === "antigravity" ? "Antigravity" : provider} to view quota limits`,
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
  }
}

const HOST_USAGE_CACHE_TTL_MS = 15_000;
let hostUsageCache: { fetchedAt: number; reports: RawUsageReportEntryLike[] } | null = null;

async function fetchHostFallbackUsageState(
  provider: string,
): Promise<{ hasNativeAgentUsage: boolean; fallbackUsageReports: FallbackUsageReport[] }> {
  if (!SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) {
    return { hasNativeAgentUsage: false, fallbackUsageReports: [] };
  }

  return withLocalDaemon(async (daemon) => {
    const now = Date.now();
    let hostReports: RawUsageReportEntryLike[];
    if (hostUsageCache && now - hostUsageCache.fetchedAt < HOST_USAGE_CACHE_TTL_MS) {
      hostReports = hostUsageCache.reports;
    } else {
      try {
        const res = await daemon.listUsageReports({ forceRefresh: false });
        hostReports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
        hostUsageCache = { fetchedAt: now, reports: hostReports };
      } catch {
        hostReports = [];
      }
    }

    const matched = hostReports.filter((r) => usageSourceMatchesProvider(r.sourceId, provider));
    if (matched.length > 0) {
      return {
        hasNativeAgentUsage: false,
        fallbackUsageReports: matched.map((r) => normalizeUsageReportEntry(r, provider)),
      };
    }

    return {
      hasNativeAgentUsage: false,
      fallbackUsageReports: [createUnavailableProviderUsagePlaceholder(provider)],
    };
  }).catch(() => ({
    hasNativeAgentUsage: false,
    fallbackUsageReports: [createUnavailableProviderUsagePlaceholder(provider)],
  }));
}

async function fetchProviderUsageState(
  agentId: string,
  provider: string,
): Promise<{ hasNativeAgentUsage: boolean; fallbackUsageReports: FallbackUsageReport[] }> {
  if (!SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) {
    return { hasNativeAgentUsage: false, fallbackUsageReports: [] };
  }

  return withLocalDaemon(async (daemon) => {
    let agentReports: RawUsageReportEntryLike[] = [];
    try {
      const res = await daemon.listUsageReports({ agentId, forceRefresh: false });
      agentReports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
    } catch {
      agentReports = [];
    }

    if (agentReports.length > 0) {
      const hasRawOpenCodeNullError = agentReports.some(
        (r) => r.report.status === "error" && isOpenCodeGoNullSubscriptionError(r.sourceId, r.report.error),
      );
      if (!hasRawOpenCodeNullError) {
        return { hasNativeAgentUsage: true, fallbackUsageReports: [] };
      }
      return {
        hasNativeAgentUsage: false,
        fallbackUsageReports: agentReports.map((r) => normalizeUsageReportEntry(r, provider)),
      };
    }

    return fetchHostFallbackUsageState(provider);
  }).catch(() => ({
    hasNativeAgentUsage: false,
    fallbackUsageReports: [createUnavailableProviderUsagePlaceholder(provider)],
  }));
}

export async function collectDraftContextWindowData(params: {
  provider: string;
  model?: string | null;
  contextWindowMaxTokens?: number | null;
}): Promise<ContextWindowData> {
  const provider = params.provider.trim();
  const supported = isSupportedProvider(provider);
  const maxTokens = resolveModelContextWindow({
    provider,
    model: params.model ?? null,
    liveMaxTokens: params.contextWindowMaxTokens ?? null,
  });
  const usageState = supported
    ? await fetchHostFallbackUsageState(provider)
    : { hasNativeAgentUsage: false, fallbackUsageReports: [] };

  const sessionMetrics: TurnMetricRow[] = supported
    ? [
        { label: "Tokens", value: formatTokenPair(0, 0) },
        { label: "Cache (last reply)", value: "0%" },
      ]
    : [];

  return {
    supported,
    provider,
    maxTokens,
    usedTokens: maxTokens !== null ? 0 : null,
    totalCostUsd: null,
    sessionMetrics,
    anchorActive: false,
    ...usageState,
  };
}

export async function refreshFallbackUsageReport(params: {
  reportId: string;
  provider: string;
}): Promise<FallbackUsageReport | null> {
  const { reportId, provider } = params;
  if (!SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) return null;
  hostUsageCache = null;

  return withLocalDaemon(async (daemon) => {
    const isPlaceholder = reportId.startsWith("forkly-fallback:");
    const res = await daemon.listUsageReports(
      isPlaceholder ? { forceRefresh: true } : { reportIds: [reportId], forceRefresh: true },
    );
    const reports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
    if (!isPlaceholder) {
      const exact = reports.find((r) => r.id === reportId);
      if (exact) return normalizeUsageReportEntry(exact, provider);
    }
    const matched = reports.find((r) => usageSourceMatchesProvider(r.sourceId, provider));
    if (matched) return normalizeUsageReportEntry(matched, provider);
    return createUnavailableProviderUsagePlaceholder(provider);
  });
}

export interface AgentLastUsageLike {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  totalCostUsd?: number | null;
  contextWindowMaxTokens?: number | null;
  contextWindowUsedTokens?: number | null;
}

function sumTurnsUsage(turns: readonly NativeTurnStats[]): {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  hasTokens: boolean;
  lastStepContextTokens: number | null;
  lastStepCacheHitPct: number | null;
  nativeContextWindow: number | null;
  lastModel: string | null;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let hasTokens = false;
  let lastStepContextTokens: number | null = null;
  let lastStepCacheHitPct: number | null = null;
  let nativeContextWindow: number | null = null;
  let lastModel: string | null = null;

  for (const t of turns) {
    if (t.modelContextWindow && t.modelContextWindow > 0) nativeContextWindow = t.modelContextWindow;
    if (t.data.model) lastModel = t.data.model;
    if (typeof t.data.inputTokens === "number" && typeof t.data.outputTokens === "number") {
      hasTokens = true;
      inputTokens += t.data.inputTokens;
      outputTokens += t.data.outputTokens;
    }
    if (typeof t.data.costUsd === "number" && t.data.costUsd > 0) {
      costUsd += t.data.costUsd;
    }
    if (typeof t.lastStepContextTokens === "number" && t.lastStepContextTokens > 0) {
      lastStepContextTokens = t.lastStepContextTokens;
    }
    if (typeof t.lastStepCacheHitPct === "number") {
      lastStepCacheHitPct = t.lastStepCacheHitPct;
    }
  }

  return {
    inputTokens,
    outputTokens,
    costUsd,
    hasTokens,
    lastStepContextTokens,
    lastStepCacheHitPct,
    nativeContextWindow,
    lastModel,
  };
}

function buildOpenCodeSessionMetrics(params: {
  inputTokens: number | null;
  outputTokens: number | null;
  cachePct: number | null;
  costUsd: number | null;
}): TurnMetricRow[] {
  const rows: TurnMetricRow[] = [];
  if (
    typeof params.inputTokens === "number" &&
    typeof params.outputTokens === "number" &&
    (params.inputTokens > 0 || params.outputTokens > 0)
  ) {
    rows.push({
      label: "Tokens",
      value: formatTokenPair(params.inputTokens, params.outputTokens),
    });
  }
  if (typeof params.cachePct === "number" && Number.isFinite(params.cachePct)) {
    const pct = Math.max(0, Math.min(100, Math.round(params.cachePct)));
    const tone = cacheHitTone(pct);
    rows.push({
      label: "Cache (last reply)",
      value: `${pct}%`,
      ...(tone ? { tone } : {}),
    });
  }
  const formattedCost = formatMetricCost(params.costUsd);
  if (formattedCost) {
    rows.push({ label: "Cost", value: formattedCost });
  }
  return rows;
}

function estimateBaseOverheadTokens(
  turns: readonly NativeTurnStats[],
  fullUsedTokens: number | null,
): number {
  const firstTurn = turns.find(
    (t) => typeof t.firstStepPromptTokens === "number" && t.firstStepPromptTokens > 0,
  );
  if (firstTurn?.firstStepPromptTokens) {
    const userApprox = Math.ceil((firstTurn.userText?.length ?? 0) / 4);
    const measured = firstTurn.firstStepPromptTokens - userApprox;
    if (measured >= 500 && measured <= 35_000) {
      return measured;
    }
  }
  if (typeof fullUsedTokens === "number" && fullUsedTokens > 0) {
    return Math.min(8_000, Math.max(500, Math.round(fullUsedTokens * 0.4)));
  }
  return 4_000;
}

function estimateTimelineChars(entries: readonly ContextTimelineEntry[]): number {
  let chars = 0;
  for (const e of entries) {
    if (e.rejected) continue;
    if (e.item.type === "user_message" || e.item.type === "assistant_message") {
      chars += (e.item.text ?? "").length;
    } else if (e.item.type === "tool_call") {
      chars += 64;
    }
  }
  return chars;
}

export async function collectAgentContextWindowData(params: {
  agentId: string;
  provider: string;
  model: string | null | undefined;
  title: string | null | undefined;
  cwd: string;
  lastUsage: AgentLastUsageLike | null | undefined;
  liveSessionMetrics: readonly unknown[] | null | undefined;
  segments: readonly MetricsSegmentInput[];
  entries: readonly ContextTimelineEntry[];
  timelineTurns: readonly TimelineTurnTarget[];
}): Promise<ContextWindowData> {
  const {
    agentId,
    provider,
    model,
    title,
    cwd,
    lastUsage,
    liveSessionMetrics,
    segments,
    entries,
    timelineTurns,
  } = params;

  const supported = isSupportedProvider(provider);
  const usagePromise = supported
    ? fetchProviderUsageState(agentId, provider)
    : Promise.resolve({ hasNativeAgentUsage: false, fallbackUsageReports: [] });

  if (!supported) {
    const usageState = await usagePromise;
    return {
      supported: false,
      provider,
      maxTokens: numOrNull(lastUsage?.contextWindowMaxTokens),
      usedTokens: numOrNull(lastUsage?.contextWindowUsedTokens),
      totalCostUsd: numOrNull(lastUsage?.totalCostUsd),
      sessionMetrics: normalizeSessionMetricsToOpenCode(liveSessionMetrics ?? undefined),
      anchorActive: false,
      ...usageState,
    };
  }

  const activeSegmentIndex = Math.max(0, segments.length - 1);
  const activeSegment = segments[activeSegmentIndex];
  const splitPromise =
    activeSegment && isSupportedProvider(activeSegment.provider) && activeSegment.rawSessionId
      ? readNativeSegmentSplitTurns({
          agentId,
          provider: activeSegment.provider,
          rawSessionId: activeSegment.rawSessionId,
          nativeHandle: activeSegment.nativeHandle,
          cwd,
        })
      : Promise.resolve<SplitNativeSegmentTurns>({ merged: [], live: [], backup: [] });

  const [usageState, split] = await Promise.all([usagePromise, splitPromise]);

  const mergedSummary = sumTurnsUsage(split.merged);
  const liveSummary = sumTurnsUsage(split.live);
  const resolvedModel = model || mergedSummary.lastModel;

  const liveMax = numOrNull(lastUsage?.contextWindowMaxTokens);
  const maxTokens = resolveModelContextWindow({
    provider,
    model: resolvedModel,
    nativeLimit: mergedSummary.nativeContextWindow,
    liveMaxTokens: liveMax && liveMax > 0 ? liveMax : null,
  });

  const liveUsedRaw = numOrNull(lastUsage?.contextWindowUsedTokens);
  const liveInRaw = numOrNull(lastUsage?.inputTokens);
  const liveCachedRaw = numOrNull(lastUsage?.cachedInputTokens);
  const liveOutRaw = numOrNull(lastUsage?.outputTokens);
  const liveFallbackUsed =
    liveInRaw !== null || liveOutRaw !== null
      ? (liveInRaw ?? 0) + (liveCachedRaw ?? 0) + (liveOutRaw ?? 0)
      : null;

  const fullUsedTokens =
    liveUsedRaw !== null && liveUsedRaw > 0
      ? Math.round(liveUsedRaw)
      : mergedSummary.lastStepContextTokens !== null && mergedSummary.lastStepContextTokens > 0
        ? Math.round(mergedSummary.lastStepContextTokens)
        : liveFallbackUsed !== null && liveFallbackUsed > 0
          ? Math.round(liveFallbackUsed)
          : null;

  const liveCostRaw = numOrNull(lastUsage?.totalCostUsd);
  const baseTotalCost =
    liveCostRaw !== null && liveCostRaw > 0
      ? liveCostRaw
      : mergedSummary.costUsd > 0
        ? mergedSummary.costUsd
        : null;

  const buildBaselineSessionMetrics = (): TurnMetricRow[] => {
    const normalizedLive = normalizeSessionMetricsToOpenCode(liveSessionMetrics ?? undefined);
    const hasLiveTokens = normalizedLive.some((r) => r.label === "Tokens");
    const hasLiveCache = normalizedLive.some((r) => r.label === "Cache (last reply)");
    const hasLiveCost = normalizedLive.some((r) => r.label === "Cost");

    const rows = [...normalizedLive];
    if (!hasLiveTokens) {
      if (mergedSummary.hasTokens && (mergedSummary.inputTokens > 0 || mergedSummary.outputTokens > 0)) {
        rows.push({
          label: "Tokens",
          value: formatTokenPair(mergedSummary.inputTokens, mergedSummary.outputTokens),
        });
      } else if (
        (liveInRaw !== null && liveInRaw > 0) ||
        (liveOutRaw !== null && liveOutRaw > 0)
      ) {
        rows.push({
          label: "Tokens",
          value: formatTokenPair(liveInRaw ?? 0, liveOutRaw ?? 0),
        });
      }
    }
    if (!hasLiveCache) {
      const liveCachePct =
        liveInRaw !== null && liveCachedRaw !== null
          ? computeCacheHitPercent({ input: liveInRaw, cacheRead: liveCachedRaw, cacheWrite: 0 })
          : null;
      const pct = mergedSummary.lastStepCacheHitPct ?? liveCachePct;
      if (pct !== null) {
        const tone = cacheHitTone(pct);
        rows.push({
          label: "Cache (last reply)",
          value: `${pct}%`,
          ...(tone ? { tone } : {}),
        });
      }
    }
    if (!hasLiveCost && baseTotalCost !== null && baseTotalCost > 0) {
      const formatted = formatMetricCost(baseTotalCost);
      if (formatted) rows.push({ label: "Cost", value: formatted });
    }
    return normalizeSessionMetricsToOpenCode(rows);
  };

  const ctxRecord = getStoredContextRecord(agentId);
  const selectedAnchor = ctxRecord?.selectedAnchor ?? null;
  const appliedAnchorKey = ctxRecord?.appliedAnchorKey ?? null;
  const needsSync = computeNeedsSync(ctxRecord);
  const anchorActive = selectedAnchor !== null;
  const baseOverheadTokens = estimateBaseOverheadTokens(split.merged, fullUsedTokens);

  const isBrandNewFreshAgent = timelineTurns.length === 0 && fullUsedTokens === null && maxTokens !== null;

  let usedTokens: number | null = isBrandNewFreshAgent ? 0 : fullUsedTokens;
  let totalCostUsd: number | null = baseTotalCost;
  let sessionMetrics: TurnMetricRow[] = buildBaselineSessionMetrics();
  if (isBrandNewFreshAgent && sessionMetrics.length === 0) {
    sessionMetrics = [
      { label: "Tokens", value: formatTokenPair(0, 0) },
      { label: "Cache (last reply)", value: "0%" },
    ];
  }

  if (selectedAnchor && needsSync) {
    // User selected or moved Context Start (not yet applied to the live provider session).
    let startIndex = 0;
    try {
      startIndex = resolveAnchorStartIndex(entries, selectedAnchor);
    } catch {
      startIndex = 0;
    }
    const firstUserIndex = entries.findIndex((e) => !e.rejected && e.item.type === "user_message");
    const isUntouchedFirstMessagePin =
      !appliedAnchorKey && firstUserIndex >= 0 && startIndex <= firstUserIndex;

    if (!isUntouchedFirstMessagePin && entries.length > 0) {
      const { prompt } = buildContextPromptFromEntries({
        entries,
        anchor: selectedAnchor,
        agent: { title, cwd },
      });
      const slicedPromptTokens = Math.max(1, Math.ceil(prompt.length / 4));
      let adjustedUsed = baseOverheadTokens + slicedPromptTokens;

      if (!appliedAnchorKey && fullUsedTokens !== null && fullUsedTokens > 0) {
        if (adjustedUsed >= fullUsedTokens && startIndex > Math.max(0, firstUserIndex)) {
          const fullChars = Math.max(1, estimateTimelineChars(entries));
          const slicedChars = estimateTimelineChars(entries.slice(startIndex));
          const ratio = Math.max(0.05, Math.min(0.95, slicedChars / fullChars));
          const scaled = Math.round(
            baseOverheadTokens + Math.max(0, fullUsedTokens - baseOverheadTokens) * ratio,
          );
          adjustedUsed = Math.min(fullUsedTokens - 1, Math.max(slicedPromptTokens, scaled));
        } else {
          adjustedUsed = Math.min(adjustedUsed, fullUsedTokens);
        }
      }

      // Compute token totals for turns at/after the selected anchor.
      const anchorEntry = entries[startIndex];
      const anchorSeq = anchorEntry?.seqStart ?? anchorEntry?.seqEnd ?? selectedAnchor.seq;
      const activeSegTargets = timelineTurns.filter((t) => t.segmentIndex === activeSegmentIndex);
      const pairedNative = pairSegmentTurns(activeSegTargets, split.merged);

      let keptIn = 0;
      let keptOut = 0;
      let keptCost = 0;
      let keptTurnCount = 0;
      for (const tl of activeSegTargets) {
        const tlSeq = tl.boundarySeqStart ?? tl.boundarySeq;
        const afterAnchor =
          typeof anchorSeq === "number" && typeof tlSeq === "number"
            ? tlSeq >= anchorSeq
            : false;
        if (!afterAnchor) continue;
        // If pinned on an assistant reply, only count turns strictly after that assistant reply.
        if (
          selectedAnchor.kind === "assistant" &&
          typeof anchorSeq === "number" &&
          typeof tl.boundarySeq === "number" &&
          tl.boundarySeq <= anchorSeq
        ) {
          continue;
        }
        const nat = pairedNative.get(tl.turnNumber);
        if (!nat) continue;
        if (typeof nat.data.inputTokens === "number" && typeof nat.data.outputTokens === "number") {
          keptIn += nat.data.inputTokens;
          keptOut += nat.data.outputTokens;
          keptTurnCount += 1;
        }
        if (typeof nat.data.costUsd === "number" && nat.data.costUsd > 0) {
          keptCost += nat.data.costUsd;
        }
      }

      usedTokens = Math.max(1, Math.round(adjustedUsed));
      totalCostUsd = keptCost > 0 ? keptCost : null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: keptTurnCount > 0 && (keptIn > 0 || keptOut > 0) ? keptIn : slicedPromptTokens,
        outputTokens: keptTurnCount > 0 && (keptIn > 0 || keptOut > 0) ? keptOut : 0,
        cachePct: 0,
        costUsd: totalCostUsd,
      });
    }
  } else if (selectedAnchor && !needsSync && ctxRecord?.baseContextPrompt) {
    // Context Start was applied via session reset + `<forkly-active-context>`.
    if (split.live.length > 0 && (liveSummary.hasTokens || liveSummary.lastStepContextTokens !== null)) {
      usedTokens =
        liveUsedRaw !== null && liveUsedRaw > 0
          ? Math.round(liveUsedRaw)
          : liveSummary.lastStepContextTokens !== null
            ? Math.round(liveSummary.lastStepContextTokens)
            : fullUsedTokens;
      totalCostUsd = liveSummary.costUsd > 0 ? liveSummary.costUsd : null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: liveSummary.hasTokens ? liveSummary.inputTokens : null,
        outputTokens: liveSummary.hasTokens ? liveSummary.outputTokens : null,
        cachePct: liveSummary.lastStepCacheHitPct,
        costUsd: totalCostUsd,
      });
    } else {
      const basePromptTokens = Math.max(1, Math.ceil(ctxRecord.baseContextPrompt.length / 4));
      usedTokens = baseOverheadTokens + basePromptTokens;
      totalCostUsd = null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: basePromptTokens,
        outputTokens: 0,
        cachePct: 0,
        costUsd: null,
      });
    }
  } else if (!selectedAnchor && needsSync && appliedAnchorKey) {
    // User cleared an applied Context Start pin to restore full context on next send.
    const { prompt } = buildContextPromptFromEntries({
      entries,
      anchor: null,
      agent: { title, cwd },
    });
    const fullPromptTokens = Math.max(1, Math.ceil(prompt.length / 4));
    usedTokens = baseOverheadTokens + fullPromptTokens;
    totalCostUsd = mergedSummary.costUsd > 0 ? mergedSummary.costUsd : null;
    sessionMetrics = buildOpenCodeSessionMetrics({
      inputTokens: mergedSummary.hasTokens ? mergedSummary.inputTokens : fullPromptTokens,
      outputTokens: mergedSummary.hasTokens ? mergedSummary.outputTokens : 0,
      cachePct: 0,
      costUsd: totalCostUsd,
    });
  }

  return {
    supported: true,
    provider,
    maxTokens,
    usedTokens,
    totalCostUsd,
    sessionMetrics,
    anchorActive,
    ...usageState,
  };
}
