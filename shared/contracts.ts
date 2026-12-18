import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SUPPORTED_PROVIDERS = ["antigravity", "pi", "codex", "claude", "opencode", "devin"] as const;
export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

export function isSupportedProvider(provider: string | null | undefined): boolean {
  if (!provider) return false;
  return (SUPPORTED_PROVIDERS as readonly string[]).includes(provider);
}

export const selectedAgentConfigSchema = z.object({
  provider: z.string().min(1).optional(),
  model: z.string().nullable().optional(),
  modeId: z.string().nullable().optional(),
  thinkingOptionId: z.string().nullable().optional(),
  options: z.record(z.string(), z.unknown()).nullable().optional(),
});

export type SelectedAgentConfig = z.infer<typeof selectedAgentConfigSchema>;

export const stagedProviderSwitchSchema = z.object({
  provider: z.string().min(1),
  model: z.string().nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
  providerOptions: z.record(z.string(), z.unknown()),
});

export type StagedProviderSwitch = z.infer<typeof stagedProviderSwitchSchema>;

export const turnSummarySchema = z.object({
  turnNumber: z.number().int().positive(),
  preview: z.string(),
  timestamp: z.string().optional(),
  turnId: z.string().optional(),
});

export type TurnSummary = z.infer<typeof turnSummarySchema>;

export const listTurnsRpc = defineRpc({
  name: "fork.list_turns",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    supported: z.boolean(),
    provider: z.string(),
    reason: z.string().optional(),
    turns: z.array(turnSummarySchema),
  }),
});

export const forkAtTurnRpc = defineRpc({
  name: "fork.create",
  input: z.object({
    agentId: z.string().min(1),
    cutoffTurn: z.number().int().positive().optional(),
    boundarySeq: z.number().int().nonnegative().optional(),
    boundaryMessageId: z.string().min(1).optional(),
    boundaryTimestamp: z.string().min(1).optional(),
    prompt: z.string().optional(),
    title: z.string().optional(),
    selectedConfig: selectedAgentConfigSchema.optional(),
  }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string().nullable(),
    keptTurns: z.number().int().positive(),
    totalTurns: z.number().int().positive(),
    title: z.string(),
    stagedProviderSwitch: stagedProviderSwitchSchema.nullable().optional(),
  }),
});

export const rewindToMessageRpc = defineRpc({
  name: "fork.rewind",
  input: z.object({
    agentId: z.string().min(1),
    messageId: z.string().optional(),
    timestamp: z.number().optional(),
    rewoundText: z.string(),
    selectedConfig: selectedAgentConfigSchema.optional(),
  }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string().nullable(),
    keptTurns: z.number().int().nonnegative(),
    totalTurns: z.number().int().positive(),
    rewoundTurn: z.number().int().positive(),
    rewoundText: z.string(),
    rewoundImages: z.array(z.record(z.string(), z.unknown())).optional(),
    rewoundAttachments: z.array(z.record(z.string(), z.unknown())).optional(),
    stagedProviderSwitch: stagedProviderSwitchSchema.nullable().optional(),
  }),
});

export const finalizeRewindRpc = defineRpc({
  name: "fork.finalize_rewind",
  input: z.object({
    sourceAgentId: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const syncSettingsRpc = defineRpc({
  name: "fork.sync_settings",
  input: z.object({
    agentId: z.string().min(1),
    expectedProvider: z.string().min(1),
    model: z.string().nullable().optional(),
    modeId: z.string().nullable().optional(),
    thinkingOptionId: z.string().nullable().optional(),
    options: z.record(z.string(), z.unknown()).nullable().optional(),
  }),
  output: z.object({
    synced: z.boolean(),
  }),
});

export const contextAnchorSchema = z.object({
  anchorKey: z.string().min(1),
  kind: z.enum(["user", "assistant"]),
  seq: z.number().int().nonnegative().optional(),
  messageId: z.string().min(1).optional(),
  timestamp: z.string().min(1).optional(),
  preview: z.string().optional(),
});

export type ContextAnchor = z.infer<typeof contextAnchorSchema>;

export const getContextStateRpc = defineRpc({
  name: "fork.context_get",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    anchor: contextAnchorSchema.nullable(),
    appliedAnchorKey: z.string().nullable(),
    needsSync: z.boolean(),
  }),
});

export const setContextAnchorRpc = defineRpc({
  name: "fork.context_set",
  input: z.object({
    agentId: z.string().min(1),
    anchor: contextAnchorSchema.nullable(),
  }),
  output: z.object({
    anchor: contextAnchorSchema.nullable(),
    appliedAnchorKey: z.string().nullable(),
    needsSync: z.boolean(),
  }),
});

export const applyContextWindowRpc = defineRpc({
  name: "fork.context_apply",
  input: z.object({
    agentId: z.string().min(1),
    stagedProviderSwitch: stagedProviderSwitchSchema.nullable().optional(),
  }),
  output: z.object({
    applied: z.boolean(),
    resetPerformed: z.boolean(),
    includedItems: z.number().int().nonnegative(),
    appliedAnchorKey: z.string().nullable(),
  }),
});

export const listingMediaItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  caption: z.string(),
  uri: z.string(),
});

export const turnMetricRowSchema = z.object({
  label: z.string().min(1),
  value: z.string(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
});

export const turnMetricsEntrySchema = z.object({
  turnNumber: z.number().int().positive(),
  provider: z.string().min(1),
  boundarySeq: z.number().int().nonnegative().optional(),
  boundarySeqStart: z.number().int().nonnegative().optional(),
  boundaryMessageId: z.string().min(1).optional(),
  boundaryTimestamp: z.string().min(1).optional(),
  metrics: z.array(turnMetricRowSchema),
});

export type TurnMetricsEntry = z.infer<typeof turnMetricsEntrySchema>;

export const getTurnMetricsRpc = defineRpc({
  name: "fork.turn_metrics",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: z.object({
    turns: z.array(turnMetricsEntrySchema),
  }),
});

export const usageWindowCardSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  resetsAt: z.string().nullable().optional(),
  durationSeconds: z.number().nullable().optional(),
  runsOutAt: z.string().nullable().optional(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
});

export type UsageWindowCard = z.infer<typeof usageWindowCardSchema>;

export const usageBalanceCardSchema = z.object({
  id: z.string(),
  label: z.string(),
  formatted: z.string(),
  usedPct: z.number().nullable().optional(),
  remainingPct: z.number().nullable().optional(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
});

export type UsageBalanceCard = z.infer<typeof usageBalanceCardSchema>;

export const usageDetailCardSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
});

export const fallbackUsageReportSchema = z.object({
  id: z.string(),
  sourceId: z.string(),
  sourceLabel: z.string(),
  provider: z.string(),
  icon: z.string().nullable().optional(),
  planLabel: z.string().nullable().optional(),
  accountLabel: z.string().nullable().optional(),
  status: z.enum(["available", "unavailable", "error"]),
  message: z.string().nullable().optional(),
  windows: z.array(usageWindowCardSchema),
  balances: z.array(usageBalanceCardSchema),
  details: z.array(usageDetailCardSchema),
  successfulAt: z.string().nullable().optional(),
  refreshable: z.boolean().optional(),
});

export type FallbackUsageReport = z.infer<typeof fallbackUsageReportSchema>;

export const contextWindowDataSchema = z.object({
  supported: z.boolean(),
  provider: z.string(),
  maxTokens: z.number().nullable(),
  usedTokens: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  sessionMetrics: z.array(turnMetricRowSchema),
  anchorActive: z.boolean(),
  hasNativeAgentUsage: z.boolean(),
  fallbackUsageReports: z.array(fallbackUsageReportSchema),
});

export type ContextWindowData = z.infer<typeof contextWindowDataSchema>;

export const getContextWindowDataRpc = defineRpc({
  name: "fork.context_window",
  input: z.object({
    agentId: z.string().min(1),
  }),
  output: contextWindowDataSchema,
});

export const getDraftContextWindowDataRpc = defineRpc({
  name: "fork.draft_context_window",
  input: z.object({
    provider: z.string(),
    model: z.string().nullable().optional(),
    contextWindowMaxTokens: z.number().positive().nullable().optional(),
  }),
  output: contextWindowDataSchema,
});

export const refreshUsageReportRpc = defineRpc({
  name: "fork.refresh_usage",
  input: z.object({
    reportId: z.string().min(1),
    provider: z.string().min(1),
  }),
  output: z.object({
    report: fallbackUsageReportSchema.nullable(),
  }),
});

export const getListingAssetsRpc = defineRpc({
  name: "fork.listing_assets",
  input: z.object({}),
  output: z.object({
    iconUri: z.string().nullable(),
    media: z.array(listingMediaItemSchema),
    overview: z.string(),
    version: z.string(),
    description: z.string(),
  }),
});
