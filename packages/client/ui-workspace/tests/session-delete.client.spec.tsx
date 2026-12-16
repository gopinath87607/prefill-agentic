// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  allowAllAccess, contextMenuHook, makeTranslate, responsiveHooks, themeHooks,
} from '@deepseek-ai/dsh-client-test-runtime'
import { WorkspaceDeleteSessionError, type WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { GlobalStandardProps } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { en } from '../src/client/locales.ts'
import { clearSessionBrowserData } from '../src/client/navigation.ts'
import { DeleteSessionRowButton, SessionDeleteConfirmDialog } from '../src/client/session-actions/DeleteSession.tsx'
import type { SessionDeleteConfirmRequest } from '../src/client/contract/slots.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

const t = makeTranslate(en)
const sid = (value: string): SessionId => value as SessionId

function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}

const sessions: SessionListState = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
const workspaces: WorkspaceSnapshot = {
  items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const noStatus: SessionStatusSnapshot = new Map()
const useResource = (() => (
  { status: 'none' as const, value: undefined, failure: undefined, reload: () => {} }
)) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })
const standard: GlobalStandardProps = {
  useSessions: hook(sessions),
  useSessionStatus: hook(noStatus),
  useSessionRetainInfo: () => undefined,
  usePanelInfo,
  useContextMenu: contextMenuHook(),
  ...responsiveHooks(),
  ...themeHooks(),
  useResource,
  useWorkspaces: hook(workspaces),
  ...allowAllAccess,
}

describe('session deletion UI', () => {
  it('renders the delete row button only when deletion is permitted', () => {
    const requestSessionDelete = vi.fn()
    const denied = render(
      <DeleteSessionRowButton
        {...standard}
        sessionId={sid('s-1')}
        displayTitle="Demo"
        useSessionAccess={() => false}
        requestSessionDelete={requestSessionDelete}
        t={t}
      />,
    )
    expect(denied.container.firstChild).toBeNull()
    cleanup()

    render(
      <DeleteSessionRowButton
        {...standard}
        sessionId={sid('s-1')}
        displayTitle="Demo"
        useSessionAccess={() => true}
        requestSessionDelete={requestSessionDelete}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Delete session' }))
    expect(requestSessionDelete).toHaveBeenCalledWith(sid('s-1'), 'Demo')
  })

  it('confirms deletion and escalates active refusal to stop-and-delete', async () => {
    const store = createSnapshotStore<SessionDeleteConfirmRequest | null>({
      sessionId: sid('s-2'),
      displayTitle: 'Active chat',
      activity: null,
    })
    const deleteSession = vi.fn()
      .mockRejectedValueOnce(new WorkspaceDeleteSessionError(
        new RemoteError('workspace/session-active', 'running', {
          sessionId: sid('s-2'),
          activity: [{ kind: 'turn' }],
        }),
      ))
      .mockResolvedValueOnce(undefined)
    const settleSessionDelete = vi.fn()

    render(
      <SessionDeleteConfirmDialog
        {...standard}
        useDeleteRequest={selector => selector(store.getSnapshot())}
        settleSessionDelete={settleSessionDelete}
        deleteSession={deleteSession}
        t={t}
      />,
    )

    expect(screen.getByText('Permanently delete this session?')).toBeTruthy()
    expect(screen.getByText(/All projects, workspaces, and project files stay untouched/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))

    await waitFor(() => {
      expect(screen.getByText('Stop and permanently delete this session?')).toBeTruthy()
    })
    expect(deleteSession).toHaveBeenNthCalledWith(1, sid('s-2'), {})

    fireEvent.click(screen.getByRole('button', { name: 'Stop and delete' }))
    await waitFor(() => {
      expect(deleteSession).toHaveBeenNthCalledWith(2, sid('s-2'), { stopActivity: true })
      expect(settleSessionDelete).toHaveBeenCalledOnce()
    })
  })

  it('clears only session-scoped localStorage keys and keeps global/workspace keys', () => {
    localStorage.setItem('dsh.sidebar-right.v1.session-abc', '{"tabs":[]}')
    localStorage.setItem('dsh.conversation.v1.session-abc', '{"draft":"x"}')
    localStorage.setItem('dsh.schedule.taskTabBindings.session-abc', '{}')
    localStorage.setItem('dsh.custom:session-abc', '1')
    localStorage.setItem('dsh.sidebar-right.v1.session-other', '{"tabs":[1]}')
    localStorage.setItem('dsh.sessionPanel.pinned', 'true')
    localStorage.setItem('dsh.workspace.order', '["w1"]')

    clearSessionBrowserData(sid('session-abc'))

    expect(localStorage.getItem('dsh.sidebar-right.v1.session-abc')).toBeNull()
    expect(localStorage.getItem('dsh.conversation.v1.session-abc')).toBeNull()
    expect(localStorage.getItem('dsh.schedule.taskTabBindings.session-abc')).toBeNull()
    expect(localStorage.getItem('dsh.custom:session-abc')).toBeNull()
    expect(localStorage.getItem('dsh.sidebar-right.v1.session-other')).toBe('{"tabs":[1]}')
    expect(localStorage.getItem('dsh.sessionPanel.pinned')).toBe('true')
    expect(localStorage.getItem('dsh.workspace.order')).toBe('["w1"]')
  })
})
