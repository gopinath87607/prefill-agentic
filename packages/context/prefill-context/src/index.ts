/**
 * Prefill-first workspace context: one deterministic snapshot followed by
 * append-only updates that keep the request prefix cacheable.
 *
 * @module @deepseek-ai/dsh-prefill-context
 */

import { arch, cpus, platform, totalmem } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Config, resolveConfig } from './config.ts'
import type { ResolvedPrefillConfig } from './config.ts'
import { prepareBaseline, prepareDelta } from './prepare.ts'
import { PREFILL_GUIDANCE } from './render.ts'
import { scanWorkspace } from './scan.ts'
import { messageText, selectPrefillFiles } from './selector.ts'
import {
  PREFILL_LEDGER_PROJECTION_KEY,
  PREFILL_PROJECTION_KEY,
  applyPrefillAccountingEvent,
  applyPrefillLedgerEvent,
  initPrefillAccountingState,
  initPrefillLedgerState,
  name,
  prefillLedgerView,
  prefillLedgerViewSchema,
  prefillSavingsSchema,
  prefillSavingsView,
  prefillAccountingStateSchema,
  prefillLedgerStateSchema,
  sameAccounting,
} from './state.ts'
import type {
  PrefillAccounting, PrefillContextSource, PrefillLedgerState, PrefillSelectionFile,
} from './state.ts'
import type {
  PrefillEndpointScope, PrefillLedgerView, PrefillRuntimeView, PrefillSavingsView,
} from './types.ts'

export { Config, name }
export { PREFILL_GUIDANCE } from './render.ts'
export { PREFILL_SELECTION_SYSTEM } from './selector.ts'
export { PREFILL_SELECTION_TIMEOUT_CODE } from './state.ts'
export type {
  PrefillAccounting, PrefillAccountingState, PrefillContextSource, PrefillFileEntry, PrefillLedgerState,
  PrefillPendingSelectionRequest, PrefillSelectionEventData, PrefillSelectionFile, PrefillSelectionOutcome,
  PrefillSelectionRequestEventData, PrefillSelectionState,
} from './state.ts'
export type { PrefillSelectionInput, PrefillSelectionResult } from './selector.ts'
export type { PrefillSelectionMode } from './config.ts'
export type {
  PrefillEndpointScope, PrefillFileView, PrefillLedgerView, PrefillModelExchangeKind,
  PrefillModelExchangeView, PrefillRuntimeView, PrefillSavingsView,
  PrefillSelectionFallback, PrefillSelectionFileView, PrefillSelectionView,
} from './types.ts'

/** DeepSeek Harness release version reported in runtime diagnostics. */
const HARNESS_VERSION = '0.2.3-alpha.4'

/** Services required to observe turns, resolve the workspace, and persist the ledger. */
export const inject = ['agents', 'workingDirectory', 'sessionProjections']

/**
 * Register the ledger and savings projections, the pre-step snapshot listener,
 * and the per-agent system-prompt guidance.
 *
 * The first eligible step injects a complete snapshot. Later turns append an
 * update when files changed, or every step with `refresh: 'step'`. A compaction
 * that shadows the baseline clears the visible ledger, and the next step
 * prepares a fresh snapshot.
 * @param ctx - plugin context; every registration and prompt section is disposed with it.
 * @param config - row configuration.
 * @throws TypeError when the configuration is invalid.
 * @returns when the plugin is ready.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const resolved = resolveConfig(config)
  // Both view closures are shared by every session's view call, so compare
  // values or references rather than assuming consecutive calls share a state.
  let viewAccounting: PrefillAccounting | undefined
  let viewValue: PrefillSavingsView | undefined
  await ctx.sessionProjections.register({
    key: PREFILL_PROJECTION_KEY,
    stateVersion: 5,
    stateSchema: prefillAccountingStateSchema,
    init: initPrefillAccountingState,
    apply: (state, event) => applyPrefillAccountingEvent(state, event, resolved.charsPerToken),
    wire: {
      viewSchema: prefillSavingsSchema,
      view: (state) => {
        if (viewValue === undefined || viewAccounting === undefined || !sameAccounting(viewAccounting, state.accounting)) {
          viewAccounting = state.accounting
          viewValue = prefillSavingsView(state.accounting, resolved.promptTokensPerSecond)
        }
        return viewValue
      },
    },
  })

  const runtime = collectRuntimeInfo(ctx, resolved)
  let ledgerRoot: string | null | undefined
  let ledgerTurn: number | null | undefined
  let ledgerFiles: PrefillLedgerState['files'] | undefined
  let ledgerSelection: PrefillLedgerState['selection'] | undefined
  let ledgerExchanges: PrefillLedgerState['exchanges'] | undefined
  let ledgerValue: PrefillLedgerView | undefined
  const ledger = await ctx.sessionProjections.register({
    key: PREFILL_LEDGER_PROJECTION_KEY,
    stateVersion: 4,
    stateSchema: prefillLedgerStateSchema,
    init: initPrefillLedgerState,
    apply: applyPrefillLedgerEvent,
    wire: {
      viewSchema: prefillLedgerViewSchema,
      summary: false,
      view: (state) => {
        if (ledgerValue === undefined || ledgerRoot !== state.root
          || ledgerTurn !== state.lastScanTurn || ledgerFiles !== state.files
          || ledgerSelection !== state.selection || ledgerExchanges !== state.exchanges) {
          ledgerRoot = state.root
          ledgerTurn = state.lastScanTurn
          ledgerFiles = state.files
          ledgerSelection = state.selection
          ledgerExchanges = state.exchanges
          ledgerValue = prefillLedgerView(state, runtime)
        }
        return ledgerValue
      },
    },
  })

  const promptFibers = new Map<Agent, ReturnType<Context['inject']>>()
  const baselineUnselected = new Map<string, ReadonlySet<string>>()
  const installGuidance = (agent: Agent): void => {
    if (!resolved.guidance || !isEligible(agent, resolved) || promptFibers.has(agent)) return
    const fiber = agent.ctx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.section({
        name: 'context:prefill',
        order: scope.systemPrompt.getSectionOrder('FILE_REFERENCE'),
        text: PREFILL_GUIDANCE,
      })
    })
    promptFibers.set(agent, fiber)
  }
  const disposeGuidance = (agent: Agent): void => {
    const fiber = promptFibers.get(agent)
    if (fiber === undefined) return
    promptFibers.delete(agent)
    void fiber.dispose().catch((error: unknown) => {
      ctx.logger.warn(`prefill-context: guidance cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  for (const agent of ctx.agents.list()) installGuidance(agent)
  ctx.on('agent/created', ({ agent }) => {
    installGuidance(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    baselineUnselected.delete(agent.session.id)
    disposeGuidance(agent)
  })
  ctx.effect(() => async () => {
    baselineUnselected.clear()
    const fibers = [...promptFibers.values()]
    promptFibers.clear()
    await Promise.all(fibers.map(fiber => fiber.dispose()))
  }, 'prefill-context: guidance')

  ctx.on('agent/pre-step', async (
    { agent, messages, turn, signal, modelSelection },
    next,
  ): Promise<PreStepDecision> => {
    ctx.fiber.assertActive()
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    if (!isEligible(agent, resolved)) return decision
    const state = ledger.stateOf(agent.session)
    const refreshDue = state.baselineAt === null
      || resolved.refresh === 'step'
      || (resolved.refresh === 'turn' && state.lastScanTurn !== turn)
    if (!refreshDue) return decision
    const fileSystem = ctx.get('fs')
    if (fileSystem === undefined) return decision
    const directory = await ctx.workingDirectory.ensure(agent, signal)
    ctx.fiber.assertActive()
    const root = await fileSystem.resolve(directory, { signal })
    const scan = await scanWorkspace(fileSystem, root, resolved, signal)
    ctx.fiber.assertActive()
    const rebaseline = state.baselineAt === null || state.root !== directory
    const entries = new Map(state.files.map(entry => [entry.path, entry]))
    let selection: readonly PrefillSelectionFile[] | undefined
    if (rebaseline) {
      const selected = await selectPrefillFiles(ctx, agent, resolved, {
        turn,
        request: requestText(messages, agent),
        candidates: scan.candidates,
        route: stepRoute(modelSelection),
      }, signal)
      if (selected.selection === 'model') selection = selected.files
      ctx.fiber.assertActive()
    }
    const unselectedAtBaseline = rebaseline ? undefined : baselineUnselected.get(agent.session.id)
    const skipUntracked = !rebaseline && unselectedAtBaseline === undefined && state.selection?.selection === 'model'
    const prepared = rebaseline
      ? await prepareBaseline(fileSystem, scan, resolved, {
        turn,
        rootDisplay: root.displayPath,
        ...selection === undefined ? {} : { selection },
      }, signal)
      : await prepareDelta(fileSystem, scan, resolved, entries, {
        turn,
        rootDisplay: root.displayPath,
        ...unselectedAtBaseline === undefined ? {} : { unselectedAtBaseline },
        ...skipUntracked ? { skipUntracked: true } : {},
      }, signal)
    ctx.fiber.assertActive()
    if (prepared === undefined) return decision
    if (rebaseline) {
      if (selection === undefined) {
        baselineUnselected.delete(agent.session.id)
      } else {
        const selectedPaths = new Set(selection.map(file => file.path))
        baselineUnselected.set(
          agent.session.id,
          new Set(scan.candidates.filter(candidate => !selectedPaths.has(candidate.path)).map(candidate => candidate.path)),
        )
      }
    }
    const source: PrefillContextSource = {
      kind: name,
      scannedTurn: turn,
      root: directory,
      ...(rebaseline ? { baseline: true } : {}),
      changes: prepared.changes,
    }
    const injected = createUserMessage({
      content: [{ type: 'text', text: prepared.text }],
      source,
    })
    const claimed = decision.messages.flatMap((message, index) => messages.includes(message) ? [index] : [])
    const lastClaimed = claimed.at(-1)
    const insertAt = resolved.position === 'before'
      ? claimed[0] ?? 0
      : lastClaimed === undefined ? decision.messages.length : lastClaimed + 1
    return { ...decision, messages: decision.messages.toSpliced(insertAt, 0, injected) }
  }, { prepend: true })
}

/**
 * Whether a session may receive snapshots and guidance under the configured scope.
 * @param agent - agent entering the step.
 * @param config - normalized configuration.
 * @returns false only for subagent sessions under the `main` scope.
 */
function isEligible(agent: Agent, config: ResolvedPrefillConfig): boolean {
  return config.agents === 'all' || agent.session.header.origin !== 'subagent'
}

/**
 * Latest request text the selection call can see: this step's claimed user
 * messages, else the most recent non-prefill user message already in the log.
 * @param messages - user messages claimed by this step.
 * @param agent - agent whose session log supplies the fallback.
 * @returns concatenated request text, or an empty string when none is visible.
 */
function requestText(messages: readonly UserMessage[], agent: Agent): string {
  const claimed = messages
    .map(message => messageText(message.content))
    .filter(text => text.trim().length > 0)
    .join('\n\n')
  if (claimed.length > 0) return claimed
  const previous = agent.session.deriveMessages()
    .filter(message => message.role === 'user' && message.source.kind !== 'prefill-context')
    .at(-1)
  return previous === undefined ? '' : messageText(previous.content)
}

/**
 * Route the selection call uses: the route captured for this step.
 * @param modelSelection - provider/model pair captured by the loop for the step.
 * @returns the pair the auxiliary call dispatches to.
 */
function stepRoute(modelSelection: Readonly<ModelSelection>): { provider: string; model: string } {
  return { provider: modelSelection.provider, model: modelSelection.model }
}

/** Classify whether an inference endpoint targets a loopback/private local host or a remote host. */
function classifyEndpoint(rawUrl: string | undefined): { endpoint: string | null; scope: PrefillEndpointScope } {
  if (rawUrl === undefined || rawUrl.trim().length === 0) return { endpoint: null, scope: 'unknown' }
  try {
    const parsed = new URL(rawUrl.trim())
    parsed.username = ''
    parsed.password = ''
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    const isLocal = host === 'localhost'
      || host === '127.0.0.1'
      || host === '::1'
      || host.endsWith('.local')
      || host.startsWith('10.')
      || host.startsWith('192.168.')
      || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    return { endpoint: parsed.toString().replace(/\/$/, ''), scope: isLocal ? 'local' : 'remote' }
  } catch {
    return { endpoint: null, scope: 'unknown' }
  }
}

/** Resolve the configured endpoint URL for the active provider from the process environment. */
function activeEndpointEnv(provider: string | null): string | undefined {
  if (provider === 'maya') return process.env['MAYA_BASE_URL']
  if (provider === 'satarata') return process.env['SATARATA_BASE_URL']
  return process.env['MAYA_BASE_URL'] ?? process.env['SATARATA_BASE_URL'] ?? process.env['DEEPSEEK_BASE_URL']
}

/** Collect host device, runtime, and privacy posture once at plugin startup. */
function collectRuntimeInfo(ctx: Context, resolved: ResolvedPrefillConfig): PrefillRuntimeView {
  const cpuList = cpus()
  const cpuModel = cpuList[0]?.model.trim() || 'unknown'
  const provider = process.env['DSH_PROVIDER']?.trim() || null
  const model = process.env['DSH_MODEL']?.trim()
    || (provider === 'maya' ? process.env['MAYA_MODEL']?.trim() : process.env['SATARATA_MODEL']?.trim())
    || null
  const { endpoint, scope } = classifyEndpoint(activeEndpointEnv(provider))
  const envTelemetryOff = Boolean(process.env['DSH_TELEMETRY_DISABLED'])
    || process.env['DSH_TELEMETRY_MODE'] === 'DISABLED'
  const registry = ctx.get('registry')
  const hasTelemetryPlugin = registry === undefined ? false : [...registry.values()].some(
    state => state.name === '@deepseek-ai/dsh-session-telemetry-otel'
      || state.name === 'session-telemetry-otel'
      || state.name === '@deepseek-ai/dsh-host-product-telemetry-otel'
      || state.name === '@deepseek-ai/dsh-client-product-analytics',
  )
  return {
    platform: `${platform()} / ${arch()}`,
    cpuModel,
    cpuCores: cpuList.length,
    totalMemoryBytes: totalmem(),
    nodeVersion: process.version,
    harnessVersion: HARNESS_VERSION,
    provider,
    model,
    endpoint,
    endpointScope: scope,
    telemetryDisabled: envTelemetryOff || !hasTelemetryPlugin,
    respectGitignore: resolved.respectGitignore,
    secretExclusionCount: resolved.excludedFileNames.size + resolved.excludedFilePatterns.length,
  }
}
