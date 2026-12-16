/** Permanent Session delete hover button and confirmation dialog. */
import { useCallback, useState } from 'react'
import type { SessionActivity } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { Button, IconTrashOutlineRegular, Modal, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  DeleteSessionInjected, SessionDeleteConfirmInjected, SessionDeleteConfirmProps, SessionDeleteConfirmRequest,
  SessionRowActionProps,
} from '../contract/slots.ts'
import { activityLine } from './ArchiveSession.tsx'
import css from '../rows/Rows.module.css'
import browserCss from '../rows/WorkspaceBrowser.module.css'

/**
 * Hover button (order 300): permanently delete a Session while keeping all
 * projects/workspaces and project files intact.
 * @param props - owner share, access Hook, delete trigger, and locale seat.
 * @returns the button, or nothing when deletion is disallowed for this Session.
 */
export function DeleteSessionRowButton({
  sessionId, displayTitle, useSessionAccess, requestSessionDelete, t,
}: SessionRowActionProps<DeleteSessionInjected>) {
  const allowed = useSessionAccess(sessionId, 'workspace/deleteSession')
  if (!allowed) return null
  return (
    <Tooltip label={t('actions.deleteSession')} side="bottom" align="end" delayMs={500} portal>
      <button
        type="button"
        className={css.iconButton}
        aria-label={t('menu.deleteSession')}
        onClick={() => { requestSessionDelete(sessionId, displayTitle) }}
      >
        <IconTrashOutlineRegular size={14} />
      </button>
    </Tooltip>
  )
}

/**
 * The `shell.overlay` confirmation dialog for permanent Session deletion.
 * Explains that history, logs, images, caches, and session-scoped web state are
 * removed while every project and its files stay untouched. If the Host refuses
 * because work is still running, displays that activity and offers Stop and delete.
 * @param props - pending request hook, settlement callback, delete action, and locale seat.
 * @returns the open dialog, or null when idle.
 */
export function SessionDeleteConfirmDialog({
  useDeleteRequest, settleSessionDelete, deleteSession, t,
}: SessionDeleteConfirmProps) {
  const request = useDeleteRequest(pending => pending)
  if (request === null) return null
  return (
    <DeleteConfirmForm
      key={request.sessionId}
      request={request}
      deleteSession={deleteSession}
      onSettle={settleSessionDelete}
      t={t}
    />
  )
}

function DeleteConfirmForm({ request, deleteSession, onSettle, t }: {
  request: SessionDeleteConfirmRequest
  deleteSession: SessionDeleteConfirmInjected['deleteSession']
  onSettle: () => void
  t: SessionDeleteConfirmProps['t']
}) {
  const [deleting, setDeleting] = useState(false)
  const [activity, setActivity] = useState<readonly SessionActivity[] | null>(request.activity)
  const [error, setError] = useState<string | null>(null)
  const close = useCallback((): void => {
    if (deleting) return
    onSettle()
  }, [deleting, onSettle])
  const confirm = useCallback((): void => {
    setDeleting(true)
    setError(null)
    const stopActivity = activity !== null && activity.length > 0
    deleteSession(request.sessionId, stopActivity ? { stopActivity: true } : {}).then(() => {
      setDeleting(false)
      onSettle()
    }).catch((reason: unknown) => {
      setDeleting(false)
      const active = activeDeleteRefusal(reason)
      if (active !== undefined) {
        setActivity(active)
        return
      }
      setError(reason instanceof Error ? reason.message : String(reason))
    })
  }, [activity, deleteSession, onSettle, request.sessionId])
  const hasActivity = activity !== null && activity.length > 0
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('close')}
      title={t(hasActivity ? 'deleteSession.activeTitle' : 'deleteSession.title')}
      description={t('deleteSession.desc', { title: request.displayTitle })}
      footer={(
        <>
          <Button variant="outline" disabled={deleting} onClick={close}>{t('cancel')}</Button>
          <Button
            variant="outline"
            className={browserCss.deleteAction}
            disabled={deleting}
            onClick={confirm}
          >
            {t(hasActivity ? 'deleteSession.stopAndDelete' : 'deleteSession.confirm')}
          </Button>
        </>
      )}
    >
      {hasActivity && (
        <ul className={browserCss.archiveActivity} aria-label={t('archive.confirm.activity')}>
          {activity.map((entry, index) => (
            <li key={`${entry.kind}-${String(index)}`}>{activityLine(entry, t)}</li>
          ))}
        </ul>
      )}
      {deleting && <div className={browserCss.deleteStatus} role="status">{t('deleteSession.pending')}</div>}
      {error !== null && <div className={browserCss.renameError} role="alert">{error}</div>}
    </Modal>
  )
}

function activeDeleteRefusal(reason: unknown): readonly SessionActivity[] | undefined {
  if (!(reason instanceof Error) || reason.name !== 'WorkspaceDeleteSessionError') return undefined
  type Shape = Error & {
    readonly rpcError?: {
      readonly code?: string
      readonly details?: { readonly activity?: readonly SessionActivity[] }
    }
  }
  const rpcError = (reason as Shape).rpcError
  return rpcError?.code === 'workspace/session-active' ? rpcError.details?.activity : undefined
}
