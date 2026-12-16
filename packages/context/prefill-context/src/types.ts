/**
 * Browser-safe contracts of the prefill projections.
 *
 * This module holds the ONE declaration of the `prefillContext` and
 * `prefillLedger` projection keys, free of host-side value imports so the
 * `./client` namespace serves clients the same view types.
 *
 * @module @deepseek-ai/dsh-prefill-context/types
 */

import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

/**
 * Cache savings attributed to the prefill snapshot.
 *
 * The figures are estimates: token counts come from the message text at
 * `charsPerToken`, and saved time assumes the configured uncached prompt
 * throughput. A prompt prefix is served from cache in order, so one request's
 * cache reads are credited at most with the prefill tokens visible at the
 * previous settlement — the tokens its cached prefix can hold.
 */
export interface PrefillSavingsView {
  /** Estimated tokens of the prefill messages currently visible on the surface. */
  visibleTokens: number
  /** Estimated tokens every prefill message has introduced, each processed uncached once. */
  injectedTokens: number
  /** Provider-reported prompt tokens served from cache that held prefill content. */
  reusedTokens: number
  /** Prompt and output tokens every dispatched selection call has introduced. */
  selectorTokens: number
  /** Number of dispatched selection calls whose usage is included in {@link selectorTokens}. */
  selectorCalls: number
  /** Net tokens whose prompt processing the prefill avoided after selection cost; never negative. */
  savedTokens: number
  /** Signed net balance (`reusedTokens - injectedTokens - selectorTokens`); negative before break-even. */
  netTokens: number
  /** {@link savedTokens} at the configured uncached prompt throughput. */
  savedMs: number
  /** Uncached prompt throughput the saved time assumes, in tokens per second. */
  tokensPerSecond: number
  /** Wall-clock duration of the latest settled assistant step, or null before any settlement. */
  lastStepMs: number | null
  /** Cumulative wall-clock duration across settled assistant steps. */
  totalModelMs: number
  /** Measured cold prompt+output throughput in tokens/sec from uncached settlements, or null. */
  measuredTokensPerSecond: number | null
}

/** One file whose contents the visible prefill snapshot carries. */
export interface PrefillFileView {
  /** Workspace-relative path with `/` separators. */
  path: string
  /** UTF-8 byte length of the prefilled content. */
  bytes: number
  /** Model-written reason the path was selected, or null under deterministic ordering. */
  reason: string | null
}

/** One path the selection call chose, with its short reason. */
export interface PrefillSelectionFileView {
  /** Workspace-relative path that appeared in the candidate manifest. */
  path: string
  /** Short model-written reason the path matters to the request. */
  reason: string
}

/** Why the model selection did not produce the baseline ordering. */
export type PrefillSelectionFallback =
  | 'no-candidates'
  | 'no-request'
  | 'llm-unavailable'
  | 'no-route'
  | 'timeout'
  | 'stream-error'
  | 'invalid-response'

/** Latest baseline selection, as rendered by the dashboard. */
export interface PrefillSelectionView {
  /** Turn whose pre-step ran the selection. */
  turn: number
  /** Baseline ordering that actually ran. */
  selection: 'model' | 'deterministic'
  /** Reason the configured model selection was not used, or null. */
  fallback: PrefillSelectionFallback | null
  /** Short diagnostic detail for a fallback, or null. */
  detail: string | null
  /** Provider route the selection call used, or null without a call. */
  provider: string | null
  /** Exact model id the selection call used, or null without a call. */
  model: string | null
  /** Paths the model chose, in its priority order; empty for deterministic ordering. */
  files: readonly PrefillSelectionFileView[]
  /** Valid-looking entries dropped as duplicates, unknown paths, or over the cap. */
  dropped: number
  /** End-to-end duration of the selection call, or null without a call. */
  durationMs: number | null
  /** Reported prompt and output tokens of the selection call. */
  tokens: number
  /** Total candidate files discovered by the scan, or null without a selection request. */
  candidates: number | null
  /** Candidate paths included in the selection prompt, or null without a selection request. */
  shown: number | null
  /** Reasoning effort requested for the selection call, or null when unset. */
  reasoningEffort: string | null
  /** Bounded preview of the prompt sent to the selection model, or null. */
  requestPreview: string | null
  /** Bounded preview of the raw text output returned by the selection model, or null. */
  outputPreview: string | null
}

/** Direction and kind of one recorded model exchange. */
export type PrefillModelExchangeKind =
  | 'prefill-send'
  | 'user-send'
  | 'selector-send'
  | 'selector-output'
  | 'model-output'

/** One bounded record of what was sent to a model or returned by it. */
export interface PrefillModelExchangeView {
  /** Session event sequence number for stable ordering. */
  seq: number
  /** Wall-clock epoch milliseconds when the event was recorded. */
  timestamp: number
  /** Direction and kind of exchange. */
  kind: PrefillModelExchangeKind
  /** Turn number when known, or null. */
  turn: number | null
  /** Provider route when known, or null. */
  provider: string | null
  /** Exact model id when known, or null. */
  model: string | null
  /** Short summary line describing the message or settlement. */
  summary: string
  /** Bounded preview of the sent payload or returned text, or null when empty. */
  preview: string | null
  /** Bounded preview of reasoning/thinking output when present, or null. */
  thinkingPreview: string | null
  /** Tool names called in a model output, empty for other kinds. */
  toolCalls: readonly string[]
  /** Full character length of the text content before truncation. */
  chars: number
  /** Reported total input tokens when available, or null. */
  inputTokens: number | null
  /** Reported output tokens when available, or null. */
  outputTokens: number | null
  /** Measured latency in milliseconds for selector or assistant output, or null. */
  durationMs: number | null
}

/** Network scope of the active inference endpoint. */
export type PrefillEndpointScope = 'local' | 'remote' | 'unknown'

/** Host device, runtime, and privacy posture observed by the harness. */
export interface PrefillRuntimeView {
  /** Operating system platform and CPU architecture (for example `linux / x64`). */
  platform: string
  /** Primary CPU model reported by the host OS. */
  cpuModel: string
  /** Logical CPU core count. */
  cpuCores: number
  /** Total physical host memory in bytes. */
  totalMemoryBytes: number
  /** Node.js runtime version string. */
  nodeVersion: string
  /** Harness version string. */
  harnessVersion: string
  /** Configured default provider name, or null when unset. */
  provider: string | null
  /** Configured default model id, or null when unset. */
  model: string | null
  /** Sanitized inference endpoint URL (without credentials), or null when unset. */
  endpoint: string | null
  /** Whether the configured endpoint targets a local/private host, a remote host, or is unknown. */
  endpointScope: PrefillEndpointScope
  /** Whether OTel session telemetry is disabled in this runtime. */
  telemetryDisabled: boolean
  /** Whether `.gitignore` filtering is active for prefill scans. */
  respectGitignore: boolean
  /** Number of active secret/file exclusion rules (names and patterns). */
  secretExclusionCount: number
}

/**
 * Files represented by the visible prefill snapshot, recent model I/O, and
 * host device/privacy posture.
 *
 * The list is the ledger the pre-step reconciles against, so it names exactly
 * the files whose contents the model received. It is excluded from Session
 * summary payloads: a list row renders no file list.
 */
export interface PrefillLedgerView {
  /** Absolute workspace root the paths are relative to, or null before the first scan. */
  root: string | null
  /** Turn of the latest committed scan, or null before the first scan. */
  lastScanTurn: number | null
  /** Files whose contents are in the visible snapshot, sorted by path. */
  files: readonly PrefillFileView[]
  /** Latest baseline selection, or null before the first baseline. */
  selection: PrefillSelectionView | null
  /** Recent bounded records of prompts sent to models and outputs received from them. */
  exchanges: readonly PrefillModelExchangeView[]
  /** Host device, runtime, and privacy posture, or null when unavailable. */
  runtime: PrefillRuntimeView | null
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Cache savings attributed to the prefill snapshot; see {@link PrefillSavingsView}. */
    prefillContext: PrefillSavingsView
    /** Files in the visible prefill snapshot; see {@link PrefillLedgerView}. */
    prefillLedger: SessionProjectionSummaryExcluded<PrefillLedgerView>
  }
}
