/**
 * The prefill dashboard tab body: what the prefill snapshot carries, what the
 * provider's cache reports reused, and what the latest request cost.
 *
 * Every reading is a host-computed projection value; the body only formats and
 * lays them out. The two prefill keys (`prefillContext`, `prefillLedger`) are
 * merged by `@deepseek-ai/dsh-prefill-context/client`; `tokenUsage` and
 * `contextPressure` by `@deepseek-ai/dsh-token-meter/client`.
 */
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import type {
  PrefillEndpointScope,
  PrefillLedgerView,
  PrefillModelExchangeKind,
  PrefillModelExchangeView,
  PrefillRuntimeView,
  PrefillSavingsView,
  PrefillSelectionFallback,
  PrefillSelectionView,
} from '@deepseek-ai/dsh-prefill-context/client'
import type { ContextPressureProjection, TokenUsageProjection } from '@deepseek-ai/dsh-token-meter/client'
import type { PrefillKey } from './locales.ts'
import {
  billedInput,
  formatBytes,
  formatCacheHit,
  formatCount,
  formatDuration,
  formatPercent,
  formatSignedCount,
  formatTimestamp,
  type PrefillTranslate,
} from './format.ts'
import css from './PrefillDashboard.module.css'

/**
 * The projection reads this body makes, as the standard kit's `useProjection`
 * satisfies them.
 */
export interface PrefillProjectionReader {
  /** @param key - a projection key this body reads. @returns the served value, or undefined while absent. */
  (key: 'prefillContext'): PrefillSavingsView | undefined
  /** @param key - a projection key this body reads. @returns the served value, or undefined while absent. */
  (key: 'prefillLedger'): PrefillLedgerView | undefined
  /** @param key - a projection key this body reads. @returns the served value, or undefined while absent. */
  (key: 'tokenUsage'): TokenUsageProjection | undefined
  /** @param key - a projection key this body reads. @returns the served value, or undefined while absent. */
  (key: 'contextPressure'): ContextPressureProjection | undefined
}

/** Props of the dashboard body: projection reads and localized copy. */
export interface PrefillDashboardProps {
  /** Standard projection read seat. */
  readonly useProjection: PrefillProjectionReader
  /** The `prefill` namespace's translate seat. */
  readonly t: TranslateNS<'prefill'>
}

/** One label/value reading in the summary grid. */
function Tile({ label, value }: { readonly label: string; readonly value: string }): ReactNode {
  return (
    <div className={css.tile}>
      <span className={css.tileLabel}>{label}</span>
      <span className={css.tileValue}>{value}</span>
    </div>
  )
}

/** One row of the cache and token table. */
function UsageRow({ label, total, last }: {
  readonly label: string
  readonly total: string
  readonly last: string
}): ReactNode {
  return (
    <tr>
      <th scope="row" className={css.rowLabel}>{label}</th>
      <td>{total}</td>
      <td>{last}</td>
    </tr>
  )
}

/** One label/value row of the definition lists. */
function MetaRow({ label, children }: {
  readonly label: string
  readonly children: ReactNode
}): ReactNode {
  return (
    <div className={css.metaRow}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

/** The prefill savings readings, including the file count when the ledger is served. */
function SavingsReadings({ savings, fileCount, t }: {
  readonly savings: PrefillSavingsView
  readonly fileCount: number | undefined
  readonly t: PrefillTranslate
}): ReactNode {
  return (
    <>
      <div className={css.tiles}>
        <Tile label={t('savings.files')} value={fileCount === undefined ? t('value.none') : formatCount(fileCount)} />
        <Tile label={t('savings.visible')} value={formatCount(savings.visibleTokens)} />
        <Tile label={t('savings.injected')} value={formatCount(savings.injectedTokens)} />
        <Tile label={t('savings.reused')} value={formatCount(savings.reusedTokens)} />
        <Tile label={t('savings.selectorCalls')} value={formatCount(savings.selectorCalls)} />
        <Tile label={t('savings.selectorTokens')} value={formatCount(savings.selectorTokens)} />
        <Tile label={t('savings.saved')} value={formatCount(savings.savedTokens)} />
        <Tile label={t('savings.net')} value={formatSignedCount(savings.netTokens)} />
        <Tile label={t('savings.time')} value={formatDuration(savings.savedMs, t)} />
        <Tile
          label={t('savings.lastStep')}
          value={savings.lastStepMs === null ? t('value.none') : formatDuration(savings.lastStepMs, t)}
        />
        <Tile label={t('savings.totalTime')} value={formatDuration(savings.totalModelMs, t)} />
        <Tile
          label={t('savings.measuredRate')}
          value={savings.measuredTokensPerSecond === null
            ? t('value.none')
            : t('savings.rateValue', { rate: formatCount(savings.measuredTokensPerSecond) })}
        />
      </div>
      <p className={css.note}>{t('savings.note', { rate: formatCount(savings.tokensPerSecond) })}</p>
      {savings.netTokens < 0 ? <p className={css.note}>{t('savings.netNote')}</p> : null}
      {savings.selectorCalls === 0 ? null : <p className={css.note}>{t('savings.selectorNote')}</p>}
      {savings.reusedTokens === 0 ? <p className={css.note}>{t('savings.pending')}</p> : null}
    </>
  )
}

/** Localized sentence for each reason a selection fell back to deterministic ordering. */
const FALLBACK_KEYS = {
  'no-candidates': 'fallback.no-candidates',
  'no-request': 'fallback.no-request',
  'llm-unavailable': 'fallback.llm-unavailable',
  'no-route': 'fallback.no-route',
  'timeout': 'fallback.timeout',
  'stream-error': 'fallback.stream-error',
  'invalid-response': 'fallback.invalid-response',
} satisfies Record<PrefillSelectionFallback, PrefillKey>

/** The files the visible prefill snapshot carries, with the scan that produced them. */
function FilesSection({ ledger, t }: {
  readonly ledger: PrefillLedgerView | undefined
  readonly t: PrefillTranslate
}): ReactNode {
  if (ledger === undefined || ledger.root === null) {
    return <p className={css.note}>{t('savings.noSnapshot')}</p>
  }
  return (
    <div className={css.subsection}>
      <h3 className={css.subheading}>{t('savings.filesTitle', { count: ledger.files.length })}</h3>
      <dl className={css.meta}>
        <MetaRow label={t('savings.root')}><span className={css.path}>{ledger.root}</span></MetaRow>
        <MetaRow label={t('savings.lastScan')}>
          {ledger.lastScanTurn === null ? t('value.none') : t('savings.turn', { turn: ledger.lastScanTurn })}
        </MetaRow>
      </dl>
      {ledger.files.length === 0
        ? <p className={css.note}>{t('savings.noFiles')}</p>
        : (
          <ul className={css.files}>
            {ledger.files.map(file => (
              <li key={file.path} className={css.file}>
                <span className={css.fileText}>
                  <span className={css.filePath}>{file.path}</span>
                  {file.reason === null ? null : <span className={css.fileReason}>{file.reason}</span>}
                </span>
                <span className={css.fileBytes}>{formatBytes(file.bytes, t)}</span>
              </li>
            ))}
          </ul>
        )}
    </div>
  )
}

/** Localized badge label for each inference endpoint scope. */
const ENDPOINT_SCOPE_KEYS = {
  local: 'runtime.scope.local',
  remote: 'runtime.scope.remote',
  unknown: 'runtime.scope.unknown',
} satisfies Record<PrefillEndpointScope, PrefillKey>

/** Localized label for each recorded model exchange kind. */
const EXCHANGE_KIND_KEYS = {
  'prefill-send': 'exchanges.kind.prefill-send',
  'user-send': 'exchanges.kind.user-send',
  'selector-send': 'exchanges.kind.selector-send',
  'selector-output': 'exchanges.kind.selector-output',
  'model-output': 'exchanges.kind.model-output',
} satisfies Record<PrefillModelExchangeKind, PrefillKey>

/** Host device, runtime, active engine route, and privacy posture. */
function RuntimeSection({ runtime, t }: {
  readonly runtime: PrefillRuntimeView
  readonly t: PrefillTranslate
}): ReactNode {
  const route = runtime.provider === null && runtime.model === null
    ? t('value.none')
    : [runtime.provider, runtime.model].filter(part => part !== null).join(' / ')
  return (
    <>
      <div className={css.badges}>
        <span className={css.badge}>{t(ENDPOINT_SCOPE_KEYS[runtime.endpointScope])}</span>
        <span className={css.badge}>
          {runtime.telemetryDisabled ? t('runtime.telemetryOff') : t('runtime.telemetryOn')}
        </span>
        <span className={css.badge}>
          {t('runtime.secretRules', { count: formatCount(runtime.secretExclusionCount) })}
        </span>
        <span className={css.badge}>
          {runtime.respectGitignore ? t('runtime.gitignoreOn') : t('runtime.gitignoreOff')}
        </span>
      </div>
      <dl className={css.meta}>
        <MetaRow label={t('runtime.route')}>{route}</MetaRow>
        <MetaRow label={t('runtime.endpoint')}>
          <span className={css.path}>{runtime.endpoint ?? t('value.none')}</span>
        </MetaRow>
        <MetaRow label={t('runtime.platform')}>{runtime.platform}</MetaRow>
        <MetaRow label={t('runtime.cpu')}>
          {t('runtime.cpuValue', { model: runtime.cpuModel, cores: formatCount(runtime.cpuCores) })}
        </MetaRow>
        <MetaRow label={t('runtime.memory')}>{formatBytes(runtime.totalMemoryBytes, t)}</MetaRow>
        <MetaRow label={t('runtime.node')}>{runtime.nodeVersion}</MetaRow>
        <MetaRow label={t('runtime.harness')}>{runtime.harnessVersion}</MetaRow>
      </dl>
    </>
  )
}

/** Recent prompts sent to models and outputs received from them, newest first. */
function ExchangesSection({ exchanges, t }: {
  readonly exchanges: readonly PrefillModelExchangeView[]
  readonly t: PrefillTranslate
}): ReactNode {
  if (exchanges.length === 0) {
    return <p className={css.note}>{t('exchanges.empty')}</p>
  }
  const recentFirst = [...exchanges].reverse()
  return (
    <ul className={css.exchanges}>
      {recentFirst.map((item) => {
        const route = item.provider !== null && item.model !== null
          ? `${item.provider} / ${item.model}`
          : item.model ?? item.provider
        return (
          <li key={item.seq} className={css.exchange}>
            <div className={css.exchangeHeader}>
              <span className={css.exchangeKind}>{t(EXCHANGE_KIND_KEYS[item.kind])}</span>
              <span className={css.exchangeMeta}>
                {`${formatTimestamp(item.timestamp)} · `}
                {item.turn === null ? null : `${t('savings.turn', { turn: item.turn })} · `}
                {item.durationMs === null ? null : `${formatDuration(item.durationMs, t)} · `}
                {t('exchanges.chars', { count: formatCount(item.chars) })}
              </span>
            </div>
            <span className={css.exchangeMeta}>
              {route === null ? item.summary : `${route} · ${item.summary}`}
            </span>
            {item.inputTokens !== null && item.outputTokens !== null ? (
              <span className={css.exchangeMeta}>
                {t('exchanges.tokens', {
                  input: formatCount(item.inputTokens),
                  output: formatCount(item.outputTokens),
                })}
              </span>
            ) : null}
            {item.toolCalls.length === 0 ? null : (
              <span className={css.exchangeMeta}>
                {t('exchanges.tools', { tools: item.toolCalls.join(', ') })}
              </span>
            )}
            {item.thinkingPreview === null ? null : (
              <details className={css.details}>
                <summary className={css.detailsSummary}>{t('exchanges.thinking')}</summary>
                <pre className={css.pre}>{item.thinkingPreview}</pre>
              </details>
            )}
            {item.preview === null ? null : (
              <details className={css.details}>
                <summary className={css.detailsSummary}>{t('exchanges.payload')}</summary>
                <pre className={css.pre}>{item.preview}</pre>
              </details>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** Which method ordered the latest baseline, its route and cost, and any fallback. */
function SelectionSection({ selection, t }: {
  readonly selection: PrefillSelectionView
  readonly t: PrefillTranslate
}): ReactNode {
  const route = selection.provider === null || selection.model === null
    ? t('value.none')
    : `${selection.provider} / ${selection.model}`
  return (
    <div className={css.subsection}>
      <h3 className={css.subheading}>{t('selection.title')}</h3>
      <dl className={css.meta}>
        <MetaRow label={t('selection.method')}>
          {selection.selection === 'model' ? t('selection.model') : t('selection.deterministic')}
        </MetaRow>
        <MetaRow label={t('selection.route')}>{route}</MetaRow>
        {selection.candidates === null || selection.shown === null ? null : (
          <MetaRow label={t('selection.candidatesLabel')}>
            {t('selection.candidates', {
              shown: formatCount(selection.shown),
              total: formatCount(selection.candidates),
            })}
          </MetaRow>
        )}
        {selection.reasoningEffort === null ? null : (
          <MetaRow label={t('selection.reasoning')}>{selection.reasoningEffort}</MetaRow>
        )}
        <MetaRow label={t('selection.chosen')}>{formatCount(selection.files.length)}</MetaRow>
        {selection.dropped === 0 ? null : (
          <MetaRow label={t('selection.dropped')}>{formatCount(selection.dropped)}</MetaRow>
        )}
        <MetaRow label={t('selection.duration')}>
          {selection.durationMs === null ? t('value.none') : formatDuration(selection.durationMs, t)}
        </MetaRow>
        <MetaRow label={t('selection.tokens')}>{formatCount(selection.tokens)}</MetaRow>
      </dl>
      {selection.fallback === null
        ? null
        : (
          <>
            <p className={css.note}>{t(FALLBACK_KEYS[selection.fallback])}</p>
            {selection.detail === null ? null : <p className={css.note}>{selection.detail}</p>}
          </>
        )}
      {selection.requestPreview === null ? null : (
        <details className={css.details}>
          <summary className={css.detailsSummary}>{t('selection.requestPreview')}</summary>
          <pre className={css.pre}>{selection.requestPreview}</pre>
        </details>
      )}
      {selection.outputPreview === null ? null : (
        <details className={css.details}>
          <summary className={css.detailsSummary}>{t('selection.outputPreview')}</summary>
          <pre className={css.pre}>{selection.outputPreview}</pre>
        </details>
      )}
      <p className={css.note}>{t('selection.note')}</p>
    </div>
  )
}

/** The session total and newest request, side by side in four disjoint buckets. */
function TokensSection({ usage, t }: {
  readonly usage: TokenUsageProjection | undefined
  readonly t: PrefillTranslate
}): ReactNode {
  if (usage === undefined || usage.last === undefined) {
    return <p className={css.note}>{t('tokens.unavailable')}</p>
  }
  const last = usage.last
  const totalPrompt = billedInput(usage)
  const lastPrompt = billedInput(last)
  const none = t('value.none')
  return (
    <>
      <table className={css.table}>
        <thead>
          <tr>
            <th scope="col" className={css.rowLabel}>{t('tokens.metric')}</th>
            <th scope="col">{t('tokens.session')}</th>
            <th scope="col">{t('tokens.last')}</th>
          </tr>
        </thead>
        <tbody>
          <UsageRow label={t('tokens.prompt')} total={formatCount(totalPrompt)} last={formatCount(lastPrompt)} />
          <UsageRow label={t('tokens.uncached')} total={formatCount(usage.uncachedInputTokens)} last={formatCount(last.uncachedInputTokens)} />
          <UsageRow label={t('tokens.cacheRead')} total={formatCount(usage.cacheReadTokens)} last={formatCount(last.cacheReadTokens)} />
          <UsageRow label={t('tokens.cacheWrite')} total={formatCount(usage.cacheWriteTokens)} last={formatCount(last.cacheWriteTokens)} />
          <UsageRow
            label={t('tokens.cacheHit')}
            total={formatCacheHit(usage.cacheReadTokens, totalPrompt, t) ?? none}
            last={formatCacheHit(last.cacheReadTokens, lastPrompt, t) ?? none}
          />
          <UsageRow label={t('tokens.output')} total={formatCount(usage.outputTokens)} last={formatCount(last.outputTokens)} />
        </tbody>
      </table>
      <p className={css.note}>{t('tokens.note')}</p>
    </>
  )
}

/** Occupancy of the next request's prompt against the newest advertised window. */
function ContextSection({ pressure, t }: {
  readonly pressure: ContextPressureProjection | undefined
  readonly t: PrefillTranslate
}): ReactNode {
  const used = pressure?.projectedTokens ?? pressure?.pressureTokens
  if (used === undefined) return <p className={css.note}>{t('context.unavailable')}</p>
  const window = pressure?.contextWindow
  if (window === undefined) {
    return (
      <>
        <p className={css.reading}>{t('context.used', { used: formatCount(used) })}</p>
        <p className={css.note}>{t('context.note')}</p>
      </>
    )
  }
  const percent = Math.min(100, used / window * 100)
  return (
    <>
      <div className={css.meterRow}>
        <span className={css.reading}>{t('context.usedOf', { used: formatCount(used), total: formatCount(window) })}</span>
        <span className={css.percent}>{formatPercent(percent, t)}</span>
      </div>
      <div
        className={css.meter}
        role="progressbar"
        aria-label={t('context.title')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(percent)}
      >
        <div className={css.meterFill} style={{ width: `${percent}%` }} />
      </div>
      <p className={css.note}>{t('context.note')}</p>
    </>
  )
}

/**
 * Render the prefill, token, and context readings for the current Session.
 * @param props - projection reads and localized copy.
 * @returns the dashboard, or one notice when the host serves none of its keys.
 */
export function PrefillDashboard({ useProjection, t }: PrefillDashboardProps): ReactNode {
  const savings = useProjection('prefillContext')
  const ledger = useProjection('prefillLedger')
  const usage = useProjection('tokenUsage')
  const pressure = useProjection('contextPressure')
  if (savings === undefined && ledger === undefined && usage === undefined && pressure === undefined) {
    return <div className={css.unavailable} role="status">{t('panel.unavailable')}</div>
  }
  return (
    <div className={css.panel}>
      <div className={css.content}>
        {ledger?.runtime === undefined || ledger.runtime === null ? null : (
          <section className={css.section} aria-label={t('runtime.title')}>
            <h2 className={css.heading}>{t('runtime.title')}</h2>
            <RuntimeSection runtime={ledger.runtime} t={t} />
          </section>
        )}
        <section className={css.section} aria-label={t('savings.title')}>
          <h2 className={css.heading}>{t('savings.title')}</h2>
          {savings === undefined
            ? <p className={css.note}>{t('savings.unavailable')}</p>
            : <SavingsReadings savings={savings} fileCount={ledger?.files.length} t={t} />}
          <FilesSection ledger={ledger} t={t} />
          {ledger === undefined || ledger.selection === null
            ? null
            : <SelectionSection selection={ledger.selection} t={t} />}
        </section>
        {ledger === undefined ? null : (
          <section className={css.section} aria-label={t('exchanges.title')}>
            <h2 className={css.heading}>{t('exchanges.title')}</h2>
            <ExchangesSection exchanges={ledger.exchanges} t={t} />
          </section>
        )}
        <section className={css.section} aria-label={t('tokens.title')}>
          <h2 className={css.heading}>{t('tokens.title')}</h2>
          <TokensSection usage={usage} t={t} />
        </section>
        <section className={css.section} aria-label={t('context.title')}>
          <h2 className={css.heading}>{t('context.title')}</h2>
          <ContextSection pressure={pressure} t={t} />
        </section>
      </div>
    </div>
  )
}
