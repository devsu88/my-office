import { useEffect, useId, useRef, type RefObject } from 'react'
import type { ConversationSummary } from './api'
import { setInert, trapTabKey, useBackgroundInert } from './focusTrap'
import { strings } from './strings.it'

export interface ConversationDrawerProps {
  id: string
  open: boolean
  conversations: ConversationSummary[]
  activeId: number | null
  streaming: boolean
  onClose: () => void
  onSelect: (id: number) => void
  onNew: () => void
  onRequestDelete: (conversation: ConversationSummary) => void
  returnFocusTo?: RefObject<HTMLElement | null>
  newButtonRef?: RefObject<HTMLButtonElement | null>
  suspendEscape?: boolean
}

/** Accessible conversation history drawer (FR-16, §4.8): focus-trapped when open, inert when closed. */
export default function ConversationDrawer({
  id,
  open,
  conversations,
  activeId,
  streaming,
  onClose,
  onSelect,
  onNew,
  onRequestDelete,
  returnFocusTo,
  newButtonRef,
  suspendEscape = false,
}: ConversationDrawerProps) {
  const titleId = useId()
  const lockHintId = useId()
  const shellRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)

  useBackgroundInert(open, shellRef)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    setInert(panelRef.current, !open)
    if (open && !wasOpenRef.current) {
      previousFocusRef.current = document.activeElement as HTMLElement | null
      closeRef.current?.focus()
    } else if (!open && wasOpenRef.current) {
      const target =
        returnFocusTo?.current ??
        (previousFocusRef.current && previousFocusRef.current !== document.body
          ? previousFocusRef.current
          : null)
      target?.focus()
    }
    wasOpenRef.current = open
  }, [open, returnFocusTo])

  useEffect(() => {
    if (!open || suspendEscape) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (panelRef.current) trapTabKey(panelRef.current, event)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, suspendEscape])

  return (
    <div
      ref={shellRef}
      className={`drawer-shell drawer-left ${open ? 'is-open' : ''}`}
      aria-hidden={!open}
    >
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <aside
        id={id}
        ref={panelRef}
        className="drawer-panel conversation-drawer"
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-labelledby={titleId}
      >
        <div className="drawer-header">
          <h2 id={titleId} className="drawer-title">
            {strings.conversationsLabel}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label={strings.close}
          >
            ×
          </button>
        </div>

        <div className="drawer-body">
          <button
            ref={newButtonRef}
            type="button"
            className="button primary full-width"
            onClick={() => {
              onNew()
              onClose()
            }}
            disabled={streaming}
            aria-describedby={streaming ? lockHintId : undefined}
          >
            {strings.newConversation}
          </button>

          {streaming && (
            <p id={lockHintId} className="hint small drawer-lock-hint">
              {strings.streamingSwitchLocked}
            </p>
          )}

          {conversations.length === 0 ? (
            <p className="muted small drawer-empty">{strings.noConversationsYet}</p>
          ) : (
            <ul className="conversation-list">
              {conversations.map((c) => {
                const title = c.title ?? strings.untitled
                return (
                  <li key={c.id} className={c.id === activeId ? 'active' : undefined}>
                    <button
                      type="button"
                      className="conversation-title"
                      aria-current={c.id === activeId ? 'true' : undefined}
                      onClick={() => {
                        onSelect(c.id)
                        onClose()
                      }}
                      disabled={streaming}
                      aria-describedby={streaming ? lockHintId : undefined}
                    >
                      {title}
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={strings.deleteConversation(title)}
                      title={strings.delete}
                      onClick={() => onRequestDelete(c)}
                      disabled={streaming}
                      aria-describedby={streaming ? lockHintId : undefined}
                    >
                      ×
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  )
}
