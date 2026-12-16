/**
 * Durable prefill ledger, its cache accounting, and the host-only session
 * projections over both.
 *
 * @module @deepseek-ai/dsh-prefill-context/state
 */

import { z as zod } from 'zod'
import { lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock, Message, ReasoningEffortId, TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { PrefillSelectionMode } from './config.ts'
import type {
  PrefillLedgerView,
  PrefillModelExchangeKind,
  PrefillModelExchangeView,
  PrefillRuntimeView,
  PrefillSavingsView,
  PrefillSelectionFallback,
  PrefillSelectionView,
} from './types.ts'

/** Cordis plugin name and durable source kind. */
export const name = 'prefill-context'

/** Reason code for a selection call that exceeded its deadline. */
export const PREFILL_SELECTION_TIMEOUT_CODE = 'PREFILL_SELECTION_TIMEOUT'

/** Projection key holding cumulative prefill savings. */
export const PREFILL_PROJECTION_KEY = 'prefillContext'

/** Projection key holding the visible file snapshot and its scan identity. */
export const PREFILL_LEDGER_PROJECTION_KEY = 'prefillLedger'

/** Which baseline ordering actually produced the visible snapshot. */
export type PrefillSelectionOutcome = PrefillSelectionMode

/** One path the selection call chose, with its short reason. */
export interface PrefillSelectionFile {
  /** Workspace-relative path that appeared in the candidate manifest. */
  readonly path: string
  /** Short model-written reason the path matters to the request. */
  readonly reason: string
}

/** Exact model-visible request recorded before one selection dispatch. */
export interface PrefillSelectionRequestEventData {
  /** Turn whose pre-step requested the baseline. */
  readonly turn: number
  /** Exact auxiliary LLM route. */
  readonly route: { readonly provider: string; readonly model: string }
  /** Exact auxiliary system prompt. */
  readonly system: string
  /** Exact auxiliary message list. */
  readonly messages: Message[]
  /** Exact auxiliary output-token cap. */
  readonly maxTokens: number
  /** Resolved reasoning effort when the call used one. */
  readonly reasoningEffort?: ReasoningEffortId
  /** Number of eligible candidate files in the scan. */
  readonly candidates: number
  /** Number of candidate paths shown to the model. */
  readonly shown: number
}

/** Result of one baseline selection, recorded after the call settles. */
export interface PrefillSelectionEventData {
  /** Turn whose pre-step requested the baseline. */
  readonly turn: number
  /** Baseline ordering that actually ran. */
  readonly selection: PrefillSelectionOutcome
  /** Reason the configured model selection was not used. */
  readonly fallback?: PrefillSelectionFallback
  /** Short diagnostic detail for a fallback. */
  readonly detail?: string
  /** Provider route the selection call used. */
  readonly provider?: string
  /** Exact model id the selection call used. */
  readonly model?: string
  /** Paths the model chose, in its priority order. */
  readonly files: readonly PrefillSelectionFile[]
  /** Valid-looking entries dropped as duplicates, unknown paths, or over the cap. */
  readonly dropped?: number
  /** End-to-end duration of the selection call. */
  readonly durationMs?: number
  /** Provider-reported usage of the selection call. */
  readonly usage?: TokenUsage
  /** Complete model output, retained so replay can reconstruct the call. */
  readonly rawOutput?: ContentBlock[]
  /** Marks one dispatched auxiliary stream call, including a failed parse. */
  readonly llmStreamCall?: true
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Log-only pre-dispatch record of one prefill selection request. */
    'prefill/selection-request': PrefillSelectionRequestEventData
    /** Log-only result of one baseline selection call. */
    'prefill/selection': PrefillSelectionEventData
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** One auxiliary prefill selection input; it never enters the conversation surface. */
    'prefill-selection': { kind: 'prefill-selection' }
  }
}

/** One file tracked by the current snapshot. */
export interface PrefillFileEntry {
  /** Workspace-relative path with `/` separators. */
  readonly path: string
  /** Opaque backend freshness token, or null when the backend omits it. */
  readonly version: string | null
  /** Content fingerprint used to detect real changes. */
  readonly digest: string
  /** UTF-8 byte length of the tracked content. */
  readonly bytes: number
  /** Model-written reason the path was selected, when the baseline was model-selected. */
  readonly reason?: string | undefined
}

/** One ledger transition committed with a prefill message. */
export type PrefillChange =
  | { readonly action: 'set'; readonly entry: PrefillFileEntry }
  | { readonly action: 'remove'; readonly path: string }

/** Durable source record for one baseline or append-only update. */
export interface PrefillContextSource {
  kind: 'prefill-context'
  /** Turn whose pre-step produced this scan. */
  readonly scannedTurn: number
  /** Absolute working directory the paths are relative to. */
  readonly root: string
  /** Marks the complete baseline rather than an update. */
  readonly baseline?: true | undefined
  /** Ledger transitions committed by this message. */
  readonly changes: readonly PrefillChange[]
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'prefill-context': PrefillContextSource
  }
}

/** Cumulative prefill token accounting folded from durable events. */
export interface PrefillAccounting {
  /** Estimated tokens of prefill messages currently visible on the surface. */
  readonly visibleTokens: number
  /** Estimated tokens every visible prefill message introduced, each paid uncached once. */
  readonly injectedTokens: number
  /** Prompt tokens served from cache that held visible prefill content. */
  readonly reusedTokens: number
  /**
   * Visible prefill tokens already present in the previous request's prompt,
   * which bounds what the next reported cache read can attribute to prefill.
   */
  readonly prefixTokens: number
  /** Prompt and output tokens every dispatched selection call introduced. */
  readonly selectorTokens: number
  /** Number of dispatched selection calls whose usage is included in {@link selectorTokens}. */
  readonly selectorCalls: number
  /** Timestamp of the latest `step/start` event, or null between steps. */
  readonly stepStartedAt: number | null
  /** Wall-clock duration of the latest settled assistant step, or null before any settlement. */
  readonly lastStepMs: number | null
  /** Cumulative wall-clock duration across settled assistant steps. */
  readonly totalModelMs: number
  /** Total tokens processed during uncached (cold) assistant steps with positive duration. */
  readonly coldTokens: number
  /** Total wall-clock milliseconds spent on uncached (cold) assistant steps. */
  readonly coldDurationMs: number
}

/** Maximum characters retained in one model-send or model-output preview. */
const MAX_PREVIEW_CHARS = 4_000

/** Maximum recent model sending/output records kept in the ledger projection. */
const MAX_EXCHANGES = 12

/** Pending metadata captured from `prefill/selection-request` until `prefill/selection` settles. */
export interface PrefillPendingSelectionRequest {
  /** Turn whose pre-step dispatched the selection call. */
  readonly turn: number
  /** Total eligible candidates found by the scan. */
  readonly candidates: number
  /** Candidate paths included in the selection prompt. */
  readonly shown: number
  /** Reasoning effort requested for the selection call, or null. */
  readonly reasoningEffort: string | null
  /** Bounded preview of the prompt sent to the selection model, or null. */
  readonly requestPreview: string | null
}

/** Latest baseline selection, summarized for the ledger projection and dashboard. */
export interface PrefillSelectionState {
  /** Turn whose pre-step ran the selection. */
  readonly turn: number
  /** Baseline ordering that actually ran. */
  readonly selection: PrefillSelectionOutcome
  /** Fallback reason when the configured model selection was not used. */
  readonly fallback: PrefillSelectionFallback | null
  /** Short diagnostic detail for a fallback. */
  readonly detail: string | null
  /** Provider route the selection call used, or null without a call. */
  readonly provider: string | null
  /** Exact model id the selection call used, or null without a call. */
  readonly model: string | null
  /** Paths the model chose, in its priority order; empty for deterministic ordering. */
  readonly files: readonly PrefillSelectionFile[]
  /** Valid-looking entries dropped as duplicates, unknown paths, or over the cap. */
  readonly dropped: number
  /** End-to-end duration of the selection call, or null without a call. */
  readonly durationMs: number | null
  /** Reported prompt and output tokens of the selection call. */
  readonly tokens: number
  /** Total eligible candidates scanned, or null without a selection request. */
  readonly candidates: number | null
  /** Candidate paths shown in the selection prompt, or null without a selection request. */
  readonly shown: number | null
  /** Reasoning effort requested for the selection call, or null. */
  readonly reasoningEffort: string | null
  /** Bounded preview of the prompt sent to the selection model, or null. */
  readonly requestPreview: string | null
  /** Bounded preview of the raw text returned by the selection model, or null. */
  readonly outputPreview: string | null
}

/** Projection state: the visible file snapshot the pre-step reconciles against. */
export interface PrefillLedgerState {
  /** Absolute working directory of the tracked paths, or null before the first scan. */
  readonly root: string | null
  /** Sequence of the baseline message while it remains on the surface. */
  readonly baselineSeq: number | null
  /** Commit time of the baseline, or null when no baseline is visible. */
  readonly baselineAt: number | null
  /** Turn of the latest committed scan. */
  readonly lastScanTurn: number | null
  /** Sequence of every committed prefill message still on the surface. */
  readonly messageSeqs: readonly number[]
  /** Files currently represented in the visible snapshot and its updates. */
  readonly files: readonly PrefillFileEntry[]
  /** Latest baseline selection that produced or accompanies the visible snapshot. */
  readonly selection: PrefillSelectionState | null
  /** Latest pending selection request awaiting its outcome event. */
  readonly pendingSelectionRequest: PrefillPendingSelectionRequest | null
  /** Active provider observed from `model/selection`, or null. */
  readonly activeProvider: string | null
  /** Active model id observed from `model/selection`, or null. */
  readonly activeModel: string | null
  /** Timestamp of the latest `step/start` event, or null between steps. */
  readonly stepStartedAt: number | null
  /** Recent bounded records of prompts sent to models and outputs received from them. */
  readonly exchanges: readonly PrefillModelExchangeView[]
}

/** Projection state: cumulative cache accounting that survives ledger resets. */
export interface PrefillAccountingState {
  /** Root of the visible snapshot, or null when no prefill message is visible. */
  readonly root: string | null
  /** Commit time of the visible baseline, or null when none is visible. */
  readonly baselineAt: number | null
  /** Sequence of every committed prefill message still on the surface. */
  readonly messageSeqs: readonly number[]
  /** Cumulative cache savings; survives compaction, which resets only visibility. */
  readonly accounting: PrefillAccounting
}

const entrySchema = zod.object({
  path: zod.string().min(1),
  version: zod.string().nullable(),
  digest: zod.string().min(1),
  bytes: zod.number().int().nonnegative(),
  reason: zod.string().min(1).optional(),
})

const selectionFileSchema = zod.object({
  path: zod.string().min(1),
  reason: zod.string().min(1),
})

const selectionFallbackSchema = zod.union([
  zod.literal('no-candidates'),
  zod.literal('no-request'),
  zod.literal('llm-unavailable'),
  zod.literal('no-route'),
  zod.literal('timeout'),
  zod.literal('stream-error'),
  zod.literal('invalid-response'),
])

const pendingSelectionRequestSchema = zod.object({
  turn: zod.number().int().positive(),
  candidates: zod.number().int().nonnegative(),
  shown: zod.number().int().nonnegative(),
  reasoningEffort: zod.string().nullable(),
  requestPreview: zod.string().nullable(),
})

const selectionStateSchema = zod.object({
  turn: zod.number().int().positive(),
  selection: zod.union([zod.literal('model'), zod.literal('deterministic')]),
  fallback: selectionFallbackSchema.nullable(),
  detail: zod.string().nullable(),
  provider: zod.string().nullable(),
  model: zod.string().nullable(),
  files: zod.array(selectionFileSchema),
  dropped: zod.number().int().nonnegative(),
  durationMs: zod.number().int().nonnegative().nullable(),
  tokens: zod.number().int().nonnegative(),
  candidates: zod.number().int().nonnegative().nullable(),
  shown: zod.number().int().nonnegative().nullable(),
  reasoningEffort: zod.string().nullable(),
  requestPreview: zod.string().nullable(),
  outputPreview: zod.string().nullable(),
})

const exchangeKindSchema: zod.ZodType<PrefillModelExchangeKind> = zod.union([
  zod.literal('prefill-send'),
  zod.literal('user-send'),
  zod.literal('selector-send'),
  zod.literal('selector-output'),
  zod.literal('model-output'),
])

const modelExchangeSchema: zod.ZodType<PrefillModelExchangeView> = zod.object({
  seq: zod.number().int().nonnegative(),
  timestamp: zod.number(),
  kind: exchangeKindSchema,
  turn: zod.number().int().positive().nullable(),
  provider: zod.string().nullable(),
  model: zod.string().nullable(),
  summary: zod.string(),
  preview: zod.string().nullable(),
  thinkingPreview: zod.string().nullable(),
  toolCalls: zod.array(zod.string()),
  chars: zod.number().int().nonnegative(),
  inputTokens: zod.number().int().nonnegative().nullable(),
  outputTokens: zod.number().int().nonnegative().nullable(),
  durationMs: zod.number().int().nonnegative().nullable(),
}).strict()

const runtimeViewSchema: zod.ZodType<PrefillRuntimeView> = zod.object({
  platform: zod.string(),
  cpuModel: zod.string(),
  cpuCores: zod.number().int().nonnegative(),
  totalMemoryBytes: zod.number().int().nonnegative(),
  nodeVersion: zod.string(),
  harnessVersion: zod.string(),
  provider: zod.string().nullable(),
  model: zod.string().nullable(),
  endpoint: zod.string().nullable(),
  endpointScope: zod.union([zod.literal('local'), zod.literal('remote'), zod.literal('unknown')]),
  telemetryDisabled: zod.boolean(),
  respectGitignore: zod.boolean(),
  secretExclusionCount: zod.number().int().nonnegative(),
}).strict()

const changeSchema = zod.discriminatedUnion('action', [
  zod.object({ action: zod.literal('set'), entry: entrySchema }),
  zod.object({ action: zod.literal('remove'), path: zod.string().min(1) }),
])

const sourceSchema = zod.object({
  kind: zod.literal(name),
  scannedTurn: zod.number().int().positive(),
  root: zod.string().min(1),
  baseline: zod.literal(true).optional(),
  changes: zod.array(changeSchema),
})

const accountingSchema = zod.object({
  visibleTokens: zod.number().int().nonnegative(),
  injectedTokens: zod.number().int().nonnegative(),
  reusedTokens: zod.number().int().nonnegative(),
  prefixTokens: zod.number().int().nonnegative(),
  selectorTokens: zod.number().int().nonnegative(),
  selectorCalls: zod.number().int().nonnegative(),
  stepStartedAt: zod.number().nullable(),
  lastStepMs: zod.number().int().nonnegative().nullable(),
  totalModelMs: zod.number().int().nonnegative(),
  coldTokens: zod.number().int().nonnegative(),
  coldDurationMs: zod.number().int().nonnegative(),
})

/** Persisted-state validation for the visible file snapshot. */
export const prefillLedgerStateSchema: zod.ZodType<PrefillLedgerState> = zod.object({
  root: zod.string().nullable(),
  baselineSeq: zod.number().int().nonnegative().nullable(),
  baselineAt: zod.number().nullable(),
  lastScanTurn: zod.number().int().positive().nullable(),
  messageSeqs: zod.array(zod.number().int().nonnegative()),
  files: zod.array(entrySchema),
  selection: selectionStateSchema.nullable(),
  pendingSelectionRequest: pendingSelectionRequestSchema.nullable(),
  activeProvider: zod.string().nullable(),
  activeModel: zod.string().nullable(),
  stepStartedAt: zod.number().nullable(),
  exchanges: zod.array(modelExchangeSchema),
})

/** Persisted-state validation for the cumulative cache accounting. */
export const prefillAccountingStateSchema: zod.ZodType<PrefillAccountingState> = zod.object({
  root: zod.string().nullable(),
  baselineAt: zod.number().nullable(),
  messageSeqs: zod.array(zod.number().int().nonnegative()),
  accounting: accountingSchema,
})

/** Savings schema served to clients; the wire boundary validates every view. */
export const prefillSavingsSchema: zod.ZodType<PrefillSavingsView> = zod.object({
  visibleTokens: zod.number().int().nonnegative(),
  injectedTokens: zod.number().int().nonnegative(),
  reusedTokens: zod.number().int().nonnegative(),
  selectorTokens: zod.number().int().nonnegative(),
  selectorCalls: zod.number().int().nonnegative(),
  savedTokens: zod.number().int().nonnegative(),
  netTokens: zod.number().int(),
  savedMs: zod.number().int().nonnegative(),
  tokensPerSecond: zod.number().positive(),
  lastStepMs: zod.number().int().nonnegative().nullable(),
  totalModelMs: zod.number().int().nonnegative(),
  measuredTokensPerSecond: zod.number().positive().nullable(),
}).strict()

const selectionViewSchema: zod.ZodType<PrefillSelectionView> = zod.object({
  turn: zod.number().int().positive(),
  selection: zod.union([zod.literal('model'), zod.literal('deterministic')]),
  fallback: selectionFallbackSchema.nullable(),
  detail: zod.string().nullable(),
  provider: zod.string().nullable(),
  model: zod.string().nullable(),
  files: zod.array(zod.object({
    path: zod.string().min(1),
    reason: zod.string().min(1),
  }).strict()),
  dropped: zod.number().int().nonnegative(),
  durationMs: zod.number().int().nonnegative().nullable(),
  tokens: zod.number().int().nonnegative(),
  candidates: zod.number().int().nonnegative().nullable(),
  shown: zod.number().int().nonnegative().nullable(),
  reasoningEffort: zod.string().nullable(),
  requestPreview: zod.string().nullable(),
  outputPreview: zod.string().nullable(),
}).strict()

/** File-snapshot schema served to clients; only the renderable fields cross the wire. */
export const prefillLedgerViewSchema: zod.ZodType<PrefillLedgerView> = zod.object({
  root: zod.string().nullable(),
  lastScanTurn: zod.number().int().positive().nullable(),
  files: zod.array(zod.object({
    path: zod.string().min(1),
    bytes: zod.number().int().nonnegative(),
    reason: zod.string().nullable(),
  }).strict()),
  selection: selectionViewSchema.nullable(),
  exchanges: zod.array(modelExchangeSchema),
  runtime: runtimeViewSchema.nullable(),
}).strict()

const EMPTY_ACCOUNTING: PrefillAccounting = {
  visibleTokens: 0,
  injectedTokens: 0,
  reusedTokens: 0,
  prefixTokens: 0,
  selectorTokens: 0,
  selectorCalls: 0,
  stepStartedAt: null,
  lastStepMs: null,
  totalModelMs: 0,
  coldTokens: 0,
  coldDurationMs: 0,
}

/**
 * Validate one durable prefill source read back from the session log.
 * @param source - message source value from a committed user message.
 * @returns the validated source, or undefined when it is not a complete ledger record.
 */
export function parsePrefillSource(source: unknown): PrefillContextSource | undefined {
  const parsed = sourceSchema.safeParse(source)
  return parsed.success ? parsed.data : undefined
}

/**
 * Ledger state for a session with no visible prefill message.
 * @returns an empty snapshot.
 */
export function initPrefillLedgerState(): PrefillLedgerState {
  return {
    root: null,
    baselineSeq: null,
    baselineAt: null,
    lastScanTurn: null,
    messageSeqs: [],
    files: [],
    selection: null,
    pendingSelectionRequest: null,
    activeProvider: null,
    activeModel: null,
    stepStartedAt: null,
    exchanges: [],
  }
}

/**
 * Accounting state for a session with no visible prefill message.
 * @returns zero visibility and zero savings.
 */
export function initPrefillAccountingState(): PrefillAccountingState {
  return { root: null, baselineAt: null, messageSeqs: [], accounting: EMPTY_ACCOUNTING }
}

/** Drop visibility while keeping cumulative counts and timing readings. */
function clearAccounting(state: PrefillAccountingState): PrefillAccountingState {
  return {
    root: null,
    baselineAt: null,
    messageSeqs: [],
    accounting: { ...state.accounting, visibleTokens: 0, prefixTokens: 0 },
  }
}

/** Estimated tokens of one prefill message, using the configured density. */
function textTokens(content: readonly ContentBlock[], charsPerToken: number): number {
  let chars = 0
  for (const block of content) if (block.type === 'text') chars += block.text.length
  return chars === 0 ? 0 : Math.ceil(chars / charsPerToken)
}

/** Extract usage from top-level event data or the embedded raw stream record. */
function usageOf(
  event: SessionEvent<'assistant/message'> | SessionEvent<'assistant/attempt'>,
): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

/** Elapsed milliseconds since `stepStartedAt`, rounded non-negatively, or null. */
function elapsedMs(stepStartedAt: number | null, finishedAt: number): number | null {
  if (stepStartedAt === null) return null
  return Math.max(0, Math.round(finishedAt - stepStartedAt))
}

/**
 * Attribute one settled request's cache reads and wall-clock latency to prefill accounting.
 *
 * The cached prefix is the previous request's prompt, which held exactly the
 * prefill tokens visible at that settlement. The new prefill message committed
 * for this step is in the current request but not in the cached prefix, so it
 * cannot be credited here; it becomes credit for the NEXT settlement. Capping
 * the reported cache read by the previous settlement's visible tokens keeps
 * the figure at the prefill share of the cached prefix (an upper bound only
 * when the provider cached less than that whole prompt).
 */
function applyAssistantUsage(
  state: PrefillAccountingState,
  event: SessionEvent<'assistant/message'> | SessionEvent<'assistant/attempt'>,
): PrefillAccountingState {
  const usage = usageOf(event)
  const cacheRead = usage?.cacheReadTokens ?? 0
  const {
    visibleTokens, prefixTokens, reusedTokens, stepStartedAt, lastStepMs, totalModelMs, coldTokens, coldDurationMs,
  } = state.accounting
  const credited = reusedTokens + Math.min(cacheRead, prefixTokens)
  const nextPrefixTokens = event.type === 'assistant/message' ? visibleTokens : prefixTokens
  const stepMs = elapsedMs(stepStartedAt, event.time)
  const nextLastStepMs = stepMs ?? lastStepMs
  const nextTotalModelMs = stepMs === null ? totalModelMs : totalModelMs + stepMs
  const isCold = usage !== undefined && stepMs !== null && stepMs > 0 && cacheRead === 0
  const coldStepTokens = isCold
    ? (billedInputOf(usage) ?? 0) + usage.outputTokens
    : 0
  const nextColdTokens = coldTokens + coldStepTokens
  const nextColdDurationMs = coldStepTokens > 0 && stepMs !== null ? coldDurationMs + stepMs : coldDurationMs
  const nextStepStartedAt = event.type === 'assistant/attempt' ? event.time : null
  if (credited === reusedTokens
    && nextPrefixTokens === prefixTokens
    && nextStepStartedAt === stepStartedAt
    && nextLastStepMs === lastStepMs
    && nextTotalModelMs === totalModelMs
    && nextColdTokens === coldTokens
    && nextColdDurationMs === coldDurationMs) return state
  return {
    ...state,
    accounting: {
      ...state.accounting,
      reusedTokens: credited,
      prefixTokens: nextPrefixTokens,
      stepStartedAt: nextStepStartedAt,
      lastStepMs: nextLastStepMs,
      totalModelMs: nextTotalModelMs,
      coldTokens: nextColdTokens,
      coldDurationMs: nextColdDurationMs,
    },
  }
}

/** Truncate a preview string to {@link MAX_PREVIEW_CHARS}, marking real truncation. */
function boundPreview(text: string): string | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length <= MAX_PREVIEW_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_PREVIEW_CHARS - 1)}…`
}

/** Extract joined text, reasoning/thinking, and tool-call names from content blocks. */
function extractBlocks(blocks: readonly ContentBlock[]): {
  text: string
  thinking: string
  toolCalls: string[]
} {
  const textParts: string[] = []
  const thinkingParts: string[] = []
  const toolCalls: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') textParts.push(block.text)
    else if (block.type === 'reasoning') thinkingParts.push(block.text)
    else if (block.type === 'tool-call') toolCalls.push(block.name)
  }
  return {
    text: textParts.join(''),
    thinking: thinkingParts.join('\n'),
    toolCalls,
  }
}

/** Append one model exchange while capping the retained history to {@link MAX_EXCHANGES}. */
function appendExchange(
  current: readonly PrefillModelExchangeView[],
  entry: PrefillModelExchangeView,
): readonly PrefillModelExchangeView[] {
  const next = [...current, entry]
  return next.length <= MAX_EXCHANGES ? next : next.slice(next.length - MAX_EXCHANGES)
}

/** Total billed input tokens from one usage report, or null when omitted. */
function billedInputOf(usage: TokenUsage | undefined): number | null {
  if (usage === undefined) return null
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

/** Clear visible snapshot fields while preserving recent exchanges, route, and step start time. */
function clearSnapshot(state: PrefillLedgerState): PrefillLedgerState {
  return {
    ...initPrefillLedgerState(),
    activeProvider: state.activeProvider,
    activeModel: state.activeModel,
    stepStartedAt: state.stepStartedAt,
    exchanges: state.exchanges,
  }
}

/**
 * Fold one committed session event into the visible file snapshot and recent
 * model exchange log.
 *
 * A baseline replaces the snapshot and records its own sequence. An update
 * applies its transitions. A surface replacement that shadows any prefill
 * message clears the snapshot, so the next pre-step prepares a fresh baseline,
 * while retaining the recent model exchange log.
 * @param state - state covering every earlier event.
 * @param event - next committed event.
 * @returns the next state, or the same reference when the event is unrelated.
 */
export function applyPrefillLedgerEvent(state: PrefillLedgerState, event: SessionEvent): PrefillLedgerState {
  if (event.type === 'step/start') {
    if (state.stepStartedAt === event.time) return state
    return { ...state, stepStartedAt: event.time }
  }
  if (event.type === 'turn/end') {
    if (state.stepStartedAt === null) return state
    return { ...state, stepStartedAt: null }
  }
  if (event.type === 'model/selection') {
    const provider = event.data.provider
    const model = event.data.model
    if (state.activeProvider === provider && state.activeModel === model) return state
    return { ...state, activeProvider: provider, activeModel: model }
  }
  if (event.type === 'prefill/selection-request') {
    const requestText = event.data.messages.map(m => extractBlocks(m.content).text).join('\n\n')
    const requestPreview = boundPreview(requestText)
    const pending: PrefillPendingSelectionRequest = {
      turn: event.data.turn,
      candidates: event.data.candidates,
      shown: event.data.shown,
      reasoningEffort: event.data.reasoningEffort ?? null,
      requestPreview,
    }
    const exchange: PrefillModelExchangeView = {
      seq: event.seq,
      timestamp: event.time,
      kind: 'selector-send',
      turn: event.data.turn,
      provider: event.data.route.provider,
      model: event.data.route.model,
      summary: `${String(event.data.shown)} / ${String(event.data.candidates)} candidates`,
      preview: requestPreview,
      thinkingPreview: null,
      toolCalls: [],
      chars: requestText.length,
      inputTokens: null,
      outputTokens: null,
      durationMs: null,
    }
    return {
      ...state,
      pendingSelectionRequest: pending,
      exchanges: appendExchange(state.exchanges, exchange),
    }
  }
  if (event.type === 'prefill/selection') {
    const pending = state.pendingSelectionRequest?.turn === event.data.turn
      ? state.pendingSelectionRequest
      : null
    const selection = selectionStateOf(event.data, pending)
    const extracted = event.data.rawOutput === undefined
      ? { text: '', thinking: '', toolCalls: [] }
      : extractBlocks(event.data.rawOutput)
    const summary = event.data.selection === 'model'
      ? `${String(event.data.files.length)} files selected`
      : `fallback: ${event.data.fallback ?? 'deterministic'}`
    const exchange: PrefillModelExchangeView = {
      seq: event.seq,
      timestamp: event.time,
      kind: 'selector-output',
      turn: event.data.turn,
      provider: event.data.provider ?? null,
      model: event.data.model ?? null,
      summary,
      preview: boundPreview(extracted.text),
      thinkingPreview: boundPreview(extracted.thinking),
      toolCalls: extracted.toolCalls,
      chars: extracted.text.length + extracted.thinking.length,
      inputTokens: billedInputOf(event.data.usage),
      outputTokens: event.data.usage?.outputTokens ?? null,
      durationMs: event.data.durationMs ?? null,
    }
    return {
      ...state,
      selection,
      pendingSelectionRequest: null,
      exchanges: appendExchange(state.exchanges, exchange),
    }
  }
  if (event.type === 'assistant/message') {
    const extracted = extractBlocks(event.data.message.content)
    const usage = usageOf(event)
    const parts: string[] = []
    if (extracted.toolCalls.length > 0) parts.push(`${String(extracted.toolCalls.length)} tool call(s)`)
    if (extracted.text.trim().length > 0) parts.push(`${String(extracted.text.length)} chars`)
    if (extracted.thinking.trim().length > 0) parts.push(`${String(extracted.thinking.length)} thinking chars`)
    if (event.data.interrupted === true) parts.push('interrupted')
    const exchange: PrefillModelExchangeView = {
      seq: event.seq,
      timestamp: event.time,
      kind: 'model-output',
      turn: event.data.turn,
      provider: state.activeProvider,
      model: state.activeModel,
      summary: parts.length > 0 ? parts.join(' · ') : 'empty response',
      preview: boundPreview(extracted.text),
      thinkingPreview: boundPreview(extracted.thinking),
      toolCalls: extracted.toolCalls,
      chars: extracted.text.length + extracted.thinking.length,
      inputTokens: billedInputOf(usage),
      outputTokens: usage?.outputTokens ?? null,
      durationMs: elapsedMs(state.stepStartedAt, event.time),
    }
    return {
      ...state,
      stepStartedAt: null,
      exchanges: appendExchange(state.exchanges, exchange),
    }
  }
  if (event.type !== 'user/message') return state
  if (event.data.source.kind === name) {
    const source = parsePrefillSource(event.data.source)
    if (source === undefined) return state
    const extracted = extractBlocks(event.data.content)
    const exchange: PrefillModelExchangeView = {
      seq: event.seq,
      timestamp: event.time,
      kind: 'prefill-send',
      turn: source.scannedTurn,
      provider: state.activeProvider,
      model: state.activeModel,
      summary: source.baseline === true
        ? `baseline (${String(source.changes.filter(c => c.action === 'set').length)} files)`
        : `delta (${String(source.changes.length)} changes)`,
      preview: boundPreview(extracted.text),
      thinkingPreview: null,
      toolCalls: [],
      chars: extracted.text.length,
      inputTokens: null,
      outputTokens: null,
      durationMs: null,
    }
    if (source.baseline === true) {
      return {
        ...state,
        root: source.root,
        baselineSeq: event.seq,
        baselineAt: event.time,
        lastScanTurn: source.scannedTurn,
        messageSeqs: [event.seq],
        files: sortEntries(source.changes.flatMap(change => change.action === 'set' ? [change.entry] : [])),
        selection: state.selection?.turn === source.scannedTurn ? state.selection : null,
        exchanges: appendExchange(state.exchanges, exchange),
      }
    }
    if (state.root !== source.root || state.baselineAt === null) {
      return {
        ...clearSnapshot(state),
        exchanges: appendExchange(state.exchanges, exchange),
      }
    }
    return {
      ...state,
      lastScanTurn: source.scannedTurn,
      messageSeqs: [...state.messageSeqs, event.seq],
      files: sortEntries(applyChanges(state.files, source.changes)),
      exchanges: appendExchange(state.exchanges, exchange),
    }
  }
  const operation = event.surfaceOp
  let nextState = state
  if (operation !== 'append'
    && state.messageSeqs.some(seq => operation.startSeq <= seq && seq <= operation.endSeq)) {
    nextState = clearSnapshot(state)
  }
  const extracted = extractBlocks(event.data.content)
  if (extracted.text.trim().length === 0) return nextState
  const exchange: PrefillModelExchangeView = {
    seq: event.seq,
    timestamp: event.time,
    kind: 'user-send',
    turn: null,
    provider: nextState.activeProvider,
    model: nextState.activeModel,
    summary: `${String(extracted.text.length)} chars`,
    preview: boundPreview(extracted.text),
    thinkingPreview: null,
    toolCalls: [],
    chars: extracted.text.length,
    inputTokens: null,
    outputTokens: null,
    durationMs: null,
  }
  return {
    ...nextState,
    exchanges: appendExchange(nextState.exchanges, exchange),
  }
}

/**
 * Fold one committed session event into cumulative prefill cache accounting.
 *
 * Visibility follows the same rules as the ledger: a baseline replaces it, an
 * update extends it, and a surface replacement or root change clears it.
 * Cumulative injected and reused counts survive every reset.
 * @param state - state covering every earlier event.
 * @param event - next committed event.
 * @param charsPerToken - fixed density used to estimate prefill message tokens.
 * @returns the next state, or the same reference when the event is unrelated.
 */
export function applyPrefillAccountingEvent(
  state: PrefillAccountingState,
  event: SessionEvent,
  charsPerToken: number,
): PrefillAccountingState {
  if (event.type === 'step/start') {
    if (state.accounting.stepStartedAt === event.time) return state
    return { ...state, accounting: { ...state.accounting, stepStartedAt: event.time } }
  }
  if (event.type === 'turn/end') {
    if (state.accounting.stepStartedAt === null) return state
    return { ...state, accounting: { ...state.accounting, stepStartedAt: null } }
  }
  if (event.type === 'assistant/message' || event.type === 'assistant/attempt') return applyAssistantUsage(state, event)
  if (event.type === 'prefill/selection') return applySelectionUsage(state, event.data)
  if (event.type !== 'user/message') return state
  if (event.data.source.kind === name) {
    const source = parsePrefillSource(event.data.source)
    if (source === undefined) return state
    const tokens = textTokens(event.data.content, charsPerToken)
    if (source.baseline === true) {
      return {
        root: source.root,
        baselineAt: event.time,
        messageSeqs: [event.seq],
        accounting: {
          ...state.accounting,
          visibleTokens: tokens,
          injectedTokens: state.accounting.injectedTokens + tokens,
          prefixTokens: 0,
        },
      }
    }
    if (state.root !== source.root || state.baselineAt === null) return clearAccounting(state)
    return {
      ...state,
      messageSeqs: [...state.messageSeqs, event.seq],
      accounting: {
        ...state.accounting,
        visibleTokens: state.accounting.visibleTokens + tokens,
        injectedTokens: state.accounting.injectedTokens + tokens,
      },
    }
  }
  const operation = event.surfaceOp
  if (operation !== 'append'
    && state.messageSeqs.some(seq => operation.startSeq <= seq && seq <= operation.endSeq)) {
    return clearAccounting(state)
  }
  return state
}

/**
 * Fold one selection call's reported usage into cumulative accounting.
 *
 * A dispatched call counts even when the provider omitted usage; its tokens
 * stay zero, and the call count still shows that selection ran.
 * @param state - state covering every earlier event.
 * @param data - durable selection result.
 * @returns the next state, or the same reference when no call was dispatched.
 */
function applySelectionUsage(
  state: PrefillAccountingState,
  data: PrefillSelectionEventData,
): PrefillAccountingState {
  const dispatched = data.llmStreamCall === true
  const tokens = usageTokens(data.usage)
  if (!dispatched && tokens === 0) return state
  return {
    ...state,
    accounting: {
      ...state.accounting,
      selectorTokens: state.accounting.selectorTokens + tokens,
      selectorCalls: state.accounting.selectorCalls + (dispatched ? 1 : 0),
    },
  }
}

/** Prompt and output tokens of one usage report. */
function usageTokens(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return usage.totalTokens ?? usage.inputTokens + usage.outputTokens
}

/** Summarize one durable selection result for the ledger projection. */
function selectionStateOf(
  data: PrefillSelectionEventData,
  pending: PrefillPendingSelectionRequest | null,
): PrefillSelectionState {
  const outputText = data.rawOutput === undefined ? '' : extractBlocks(data.rawOutput).text
  return {
    turn: data.turn,
    selection: data.selection,
    fallback: data.fallback ?? null,
    detail: data.detail ?? null,
    provider: data.provider ?? null,
    model: data.model ?? null,
    files: data.files.map(file => ({ path: file.path, reason: file.reason })),
    dropped: data.dropped ?? 0,
    durationMs: data.durationMs ?? null,
    tokens: usageTokens(data.usage),
    candidates: pending?.candidates ?? null,
    shown: pending?.shown ?? null,
    reasoningEffort: pending?.reasoningEffort ?? null,
    requestPreview: pending?.requestPreview ?? null,
    outputPreview: boundPreview(outputText),
  }
}

/**
 * Whether two accounting snapshots hold the same client-visible counts.
 * @param left - one accounting snapshot.
 * @param right - another accounting snapshot.
 * @returns true when every count rendered by the savings view is equal.
 */
export function sameAccounting(left: PrefillAccounting, right: PrefillAccounting): boolean {
  return left.visibleTokens === right.visibleTokens
    && left.injectedTokens === right.injectedTokens
    && left.reusedTokens === right.reusedTokens
    && left.selectorTokens === right.selectorTokens
    && left.selectorCalls === right.selectorCalls
    && left.lastStepMs === right.lastStepMs
    && left.totalModelMs === right.totalModelMs
    && left.coldTokens === right.coldTokens
    && left.coldDurationMs === right.coldDurationMs
}

/**
 * Client view of the cumulative prefill accounting.
 * @param accounting - folded prefill token counts and timing.
 * @param tokensPerSecond - configured uncached prompt throughput.
 * @returns current prefill size, net/saved tokens, timing readings, and estimated processing time.
 */
export function prefillSavingsView(accounting: PrefillAccounting, tokensPerSecond: number): PrefillSavingsView {
  const netTokens = accounting.reusedTokens - accounting.injectedTokens - accounting.selectorTokens
  const savedTokens = Math.max(0, netTokens)
  const measuredTokensPerSecond = accounting.coldDurationMs > 0 && accounting.coldTokens > 0
    ? Math.round((accounting.coldTokens * 1_000 / accounting.coldDurationMs) * 10) / 10
    : null
  return {
    visibleTokens: accounting.visibleTokens,
    injectedTokens: accounting.injectedTokens,
    reusedTokens: accounting.reusedTokens,
    selectorTokens: accounting.selectorTokens,
    selectorCalls: accounting.selectorCalls,
    savedTokens,
    netTokens,
    savedMs: Math.round(savedTokens * 1_000 / tokensPerSecond),
    tokensPerSecond,
    lastStepMs: accounting.lastStepMs,
    totalModelMs: accounting.totalModelMs,
    measuredTokensPerSecond,
  }
}

/**
 * Client view of the visible file snapshot, recent model I/O, and runtime posture.
 * @param state - folded ledger state.
 * @param runtime - host device, runtime, and privacy posture, or null when omitted.
 * @returns the renderable root, scan turn, file sizes, latest selection, exchanges, and runtime info.
 */
export function prefillLedgerView(
  state: PrefillLedgerState,
  runtime: PrefillRuntimeView | null = null,
): PrefillLedgerView {
  return {
    root: state.root,
    lastScanTurn: state.lastScanTurn,
    files: state.files.map(entry => ({
      path: entry.path,
      bytes: entry.bytes,
      reason: entry.reason ?? null,
    })),
    selection: state.selection === null ? null : selectionView(state.selection),
    exchanges: state.exchanges,
    runtime,
  }
}

function selectionView(selection: PrefillSelectionState): PrefillSelectionView {
  return {
    turn: selection.turn,
    selection: selection.selection,
    fallback: selection.fallback,
    detail: selection.detail,
    provider: selection.provider,
    model: selection.model,
    files: selection.files.map(file => ({ path: file.path, reason: file.reason })),
    dropped: selection.dropped,
    durationMs: selection.durationMs,
    tokens: selection.tokens,
    candidates: selection.candidates,
    shown: selection.shown,
    reasoningEffort: selection.reasoningEffort,
    requestPreview: selection.requestPreview,
    outputPreview: selection.outputPreview,
  }
}

function applyChanges(
  current: readonly PrefillFileEntry[],
  changes: readonly PrefillChange[],
): PrefillFileEntry[] {
  const byPath = new Map(current.map(entry => [entry.path, entry]))
  for (const change of changes) {
    if (change.action === 'set') byPath.set(change.entry.path, change.entry)
    else byPath.delete(change.path)
  }
  return [...byPath.values()]
}

function sortEntries(entries: Iterable<PrefillFileEntry>): PrefillFileEntry[] {
  return [...entries].sort((left, right) => (
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  ))
}
