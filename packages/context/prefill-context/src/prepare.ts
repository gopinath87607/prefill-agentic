/**
 * Budgeted file selection and change reconciliation for prefill snapshots.
 *
 * @module @deepseek-ai/dsh-prefill-context/prepare
 */

import { createHash } from 'node:crypto'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { ResolvedPrefillConfig } from './config.ts'
import type { ScanCandidate, ScanResult } from './scan.ts'
import type { PrefillChange, PrefillFileEntry, PrefillSelectionFile } from './state.ts'
import {
  estimateTokens,
  renderBaselineText,
  renderDeltaText,
  renderFileBlock,
  selectPathIndex,
  type PathIndex,
} from './render.ts'

/** Message text and ledger transitions prepared from one scan. */
export interface PreparedPrefill {
  /** Complete model-facing message text. */
  text: string
  /** Ledger transitions this message commits. */
  changes: PrefillChange[]
  /** Number of files whose contents appear in this message. */
  included: number
}

/** Scan-independent message identity. */
export interface PrepareContext {
  /** Turn whose pre-step requested the snapshot. */
  turn: number
  /** Root path shown to the model. */
  rootDisplay: string
  /**
   * Successful model selection whose path order and reasons replace the
   * deterministic shallow-first order, or undefined for deterministic ordering.
   */
  selection?: readonly PrefillSelectionFile[] | undefined
  /**
   * Candidate paths that existed during a model-selected baseline but were not
   * chosen. Later deltas skip them so Turn 2+ only appends genuinely new files
   * or changes to tracked files.
   */
  unselectedAtBaseline?: ReadonlySet<string> | undefined
  /**
   * When true (for example after restart of a model-selected session whose
   * unselected baseline set is no longer in memory), deltas update only
   * already-tracked files instead of dumping shallow unselected files.
   */
  skipUntracked?: boolean | undefined
}

interface LoadedFile {
  text: string
  bytes: number
  digest: string
}

type ReadOutcome =
  | { kind: 'ok'; file: LoadedFile }
  | { kind: 'oversize' }
  | { kind: 'unreadable'; detail: string }

const UNREADABLE_DETAIL_SEPARATOR = ': '

const EMPTY_PATH_INDEX: PathIndex = { paths: [], omitted: 0 }

/**
 * Select baseline files until the budget is full.
 *
 * Without a model selection, shallow files come first. A successful selection
 * supplies both the priority order and the paths considered, so unselected
 * files are not read; its path index names only selected files that did not
 * fit. Each committed entry records the model-written reason when one exists.
 * @param fileSystem - mounted filesystem service.
 * @param scan - completed workspace scan.
 * @param config - normalized budgets and limits.
 * @param context - turn, displayed root, and optional model selection.
 * @param signal - aborts file reads.
 * @returns the prepared baseline message.
 */
export async function prepareBaseline(
  fileSystem: FileSystem,
  scan: ScanResult,
  config: ResolvedPrefillConfig,
  context: PrepareContext,
  signal: AbortSignal | undefined,
): Promise<PreparedPrefill> {
  const budget = Math.max(0, config.budgetTokens - config.reserveTokens)
  const blocks: string[] = []
  const changes: PrefillChange[] = []
  const includedPaths = new Set<string>()
  let used = 0
  let oversize = 0
  let overFileTokens = 0
  let unreadable = 0
  let overBudget = 0
  const unreadableDetails: string[] = []
  const candidateByPath = new Map(scan.candidates.map(candidate => [candidate.path, candidate]))
  const reasonByPath = new Map(context.selection?.map(file => [file.path, file.reason]) ?? [])
  const ordered = context.selection === undefined
    ? [...scan.candidates].sort(compareCandidates)
    : context.selection.flatMap((file) => {
      const candidate = candidateByPath.get(file.path)
      return candidate === undefined ? [] : [candidate]
    })

  for (const candidate of ordered) {
    signal?.throwIfAborted()
    if (candidate.size !== undefined) {
      if (candidate.size > config.maxFileBytes) {
        oversize += 1
        continue
      }
      const sizeTokens = Math.ceil(candidate.size / config.charsPerToken)
      if (sizeTokens > config.maxFileTokens) {
        overFileTokens += 1
        continue
      }
      if (sizeTokens + used > budget) {
        overBudget += 1
        continue
      }
    }
    const outcome = await readCandidate(fileSystem, candidate, config.maxFileBytes, signal)
    if (outcome.kind === 'oversize') {
      oversize += 1
      continue
    }
    if (outcome.kind === 'unreadable') {
      unreadable += 1
      unreadableDetails.push(`${candidate.path}${UNREADABLE_DETAIL_SEPARATOR}${outcome.detail}`)
      continue
    }
    const block = renderFileBlock(candidate.path, undefined, outcome.file.text)
    const tokens = estimateTokens(block, config.charsPerToken)
    if (tokens > config.maxFileTokens) {
      overFileTokens += 1
      continue
    }
    if (used + tokens > budget) {
      overBudget += 1
      continue
    }
    blocks.push(block)
    includedPaths.add(candidate.path)
    const reason = reasonByPath.get(candidate.path)
    changes.push({
      action: 'set',
      entry: {
        path: candidate.path,
        version: candidate.version,
        digest: outcome.file.digest,
        bytes: outcome.file.bytes,
        ...reason === undefined ? {} : { reason },
      },
    })
    used += tokens
  }

  const indexPathList = context.selection === undefined
    ? scan.candidates.map(candidate => candidate.path).filter(path => !includedPaths.has(path)).sort(compareStrings)
    : ordered.map(candidate => candidate.path).filter(path => !includedPaths.has(path))
  const pathIndex = config.includePathIndex
    ? selectPathIndex(indexPathList, config.indexBudgetTokens, config.charsPerToken)
    : EMPTY_PATH_INDEX

  return {
    text: renderBaselineText({
      turn: context.turn,
      rootDisplay: context.rootDisplay,
      included: blocks.length,
      contentTokens: used,
      pathIndex,
      blocks,
      oversize,
      overFileTokens,
      unreadable,
      overBudget,
      incomplete: !scan.complete,
      errors: [...scan.errors, ...unreadableDetails],
    }),
    changes,
    included: blocks.length,
  }
}

/**
 * Reconcile the current workspace with the visible ledger.
 *
 * Content that does not fit the per-turn budget stays pending: its ledger entry
 * is not advanced, so a later turn offers it again. A complete scan reports
 * deleted paths; an incomplete scan never infers deletion. Files above
 * `maxFileTokens` or `maxFileBytes` are dropped from the ledger and named in
 * the update.
 * @param fileSystem - mounted filesystem service.
 * @param scan - completed workspace scan.
 * @param config - normalized budgets and limits.
 * @param ledger - files represented by the visible snapshot.
 * @param context - turn and displayed root.
 * @param signal - aborts file reads.
 * @returns the prepared update, or undefined when nothing changed.
 */
export async function prepareDelta(
  fileSystem: FileSystem,
  scan: ScanResult,
  config: ResolvedPrefillConfig,
  ledger: ReadonlyMap<string, PrefillFileEntry>,
  context: PrepareContext,
  signal: AbortSignal | undefined,
): Promise<PreparedPrefill | undefined> {
  const budget = config.deltaBudgetTokens
  const candidates = [...scan.candidates].sort(compareCandidates)
  const candidateByPath = new Map(candidates.map(candidate => [candidate.path, candidate]))
  const blocks: string[] = []
  const changes: PrefillChange[] = []
  const removedPaths: string[] = []
  const dropped: Array<{ path: string; reason: string }> = []
  const pendingPaths = new Set<string>()
  let added = 0
  let modified = 0
  let deferred = 0
  let oversize = 0
  let overFileTokens = 0
  let unreadable = 0
  let used = 0
  const unreadableDetails: string[] = []

  if (scan.complete) {
    for (const path of [...ledger.keys()].sort(compareStrings)) {
      if (!candidateByPath.has(path)) {
        removedPaths.push(path)
        changes.push({ action: 'remove', path })
      }
    }
  }

  for (const candidate of candidates) {
    signal?.throwIfAborted()
    const previous = ledger.get(candidate.path)
    if (previous === undefined
      && (context.skipUntracked === true || context.unselectedAtBaseline?.has(candidate.path) === true)) {
      continue
    }
    if (previous !== undefined
      && previous.version !== null
      && candidate.version === previous.version
      && (candidate.size === undefined || candidate.size === previous.bytes)) {
      continue
    }
    if (candidate.size !== undefined) {
      if (candidate.size > config.maxFileBytes) {
        oversize += 1
        dropTracked(candidate.path, previous, 'over the size limit', dropped, pendingPaths, changes)
        continue
      }
      if (Math.ceil(candidate.size / config.charsPerToken) > config.maxFileTokens) {
        overFileTokens += 1
        dropTracked(candidate.path, previous, 'over the per-file token limit', dropped, pendingPaths, changes)
        continue
      }
    }
    const outcome = await readCandidate(fileSystem, candidate, config.maxFileBytes, signal)
    if (outcome.kind === 'oversize') {
      oversize += 1
      dropTracked(candidate.path, previous, 'over the size limit', dropped, pendingPaths, changes)
      continue
    }
    if (outcome.kind === 'unreadable') {
      unreadable += 1
      unreadableDetails.push(`${candidate.path}${UNREADABLE_DETAIL_SEPARATOR}${outcome.detail}`)
      continue
    }
    if (previous !== undefined
      && previous.digest === outcome.file.digest
      && previous.bytes === outcome.file.bytes) {
      continue
    }
    const label = previous === undefined ? 'added' : 'modified'
    const block = renderFileBlock(candidate.path, label, outcome.file.text)
    const tokens = estimateTokens(block, config.charsPerToken)
    if (tokens > config.maxFileTokens) {
      overFileTokens += 1
      dropTracked(candidate.path, previous, 'over the per-file token limit', dropped, pendingPaths, changes)
      continue
    }
    if (used + tokens > budget) {
      deferred += 1
      pendingPaths.add(candidate.path)
      continue
    }
    blocks.push(block)
    changes.push({
      action: 'set',
      entry: {
        path: candidate.path,
        version: candidate.version,
        digest: outcome.file.digest,
        bytes: outcome.file.bytes,
        ...previous === undefined || previous.reason === undefined ? {} : { reason: previous.reason },
      },
    })
    if (previous === undefined) added += 1
    else modified += 1
    used += tokens
  }

  if (changes.length === 0) return undefined
  const pathIndex = config.includePathIndex
    ? selectPathIndex([...pendingPaths].sort(compareStrings), config.indexBudgetTokens, config.charsPerToken)
    : EMPTY_PATH_INDEX
  return {
    text: renderDeltaText({
      turn: context.turn,
      rootDisplay: context.rootDisplay,
      added,
      modified,
      deferred,
      pathIndex,
      blocks,
      removedPaths,
      dropped,
      oversize,
      overFileTokens,
      unreadable,
      overBudget: 0,
      incomplete: !scan.complete,
      errors: [...scan.errors, ...unreadableDetails],
    }),
    changes,
    included: blocks.length,
  }
}

/**
 * Remove a tracked path whose current contents cannot enter the snapshot, or
 * report a new path as pending without a ledger transition.
 * @param path - workspace-relative path.
 * @param previous - ledger entry when the path is already tracked.
 * @param reason - short reason rendered beside a dropped path.
 * @param dropped - collected dropped paths.
 * @param pending - collected paths without content.
 * @param changes - ledger transitions for this update.
 * @returns nothing.
 */
function dropTracked(
  path: string,
  previous: PrefillFileEntry | undefined,
  reason: string,
  dropped: Array<{ path: string; reason: string }>,
  pending: Set<string>,
  changes: PrefillChange[],
): void {
  if (previous === undefined) {
    pending.add(path)
    return
  }
  dropped.push({ path, reason })
  changes.push({ action: 'remove', path })
}

async function readCandidate(
  fileSystem: FileSystem,
  candidate: ScanCandidate,
  maxFileBytes: number,
  signal: AbortSignal | undefined,
): Promise<ReadOutcome> {
  let size = candidate.size
  if (size === undefined) {
    try {
      const info = await fileSystem.stat(candidate.target, signal)
      if (info === undefined) return { kind: 'unreadable', detail: 'file disappeared' }
      if (info.type !== 'file') return { kind: 'unreadable', detail: 'not a regular file' }
      size = info.size
    } catch (error: unknown) {
      if (signal?.aborted) throw error
      return { kind: 'unreadable', detail: messageOf(error) }
    }
  }
  if (size !== undefined && size > maxFileBytes) return { kind: 'oversize' }
  let text: string
  try {
    text = await fileSystem.readText(candidate.target, signal)
  } catch (error: unknown) {
    if (signal?.aborted) throw error
    return { kind: 'unreadable', detail: messageOf(error) }
  }
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxFileBytes) return { kind: 'oversize' }
  return {
    kind: 'ok',
    file: {
      text,
      bytes,
      digest: createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16),
    },
  }
}

/**
 * Deterministic source-first, shallow-first order shared by budgeted preparation
 * and the selection manifest: source/project files come before docs and hidden
 * dotfiles, then fewer path segments first, then path.
 * @param left - one candidate.
 * @param right - the other candidate.
 * @returns negative when `left` sorts first.
 */
export function compareCandidates(left: ScanCandidate, right: ScanCandidate): number {
  const tier = candidateTier(left.path) - candidateTier(right.path)
  if (tier !== 0) return tier
  const depth = depthOf(left.path) - depthOf(right.path)
  return depth === 0 ? compareStrings(left.path, right.path) : depth
}

/** Rank real source/project files (0) above docs/translations (1) and hidden dotfiles (2). */
function candidateTier(path: string): number {
  const segments = path.split('/')
  if (segments.some(segment => segment.startsWith('.'))) return 2
  const lower = path.toLowerCase()
  const base = segments.at(-1)?.toLowerCase() ?? lower
  if (lower.startsWith('docs/') || /\.zh\.md$|\.ja\.md$|\.es\.md$|\.fr\.md$|\.de\.md$|\.ru\.md$|\.pt\.md$/.test(base)) {
    return 1
  }
  return 0
}

function depthOf(path: string): number {
  let depth = 0
  for (const character of path) {
    if (character === '/') depth += 1
  }
  return depth
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
