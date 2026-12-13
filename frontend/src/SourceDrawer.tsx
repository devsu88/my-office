import { useEffect, useId, useRef, type ReactNode, type RefObject } from 'react'
import { api, type Citation, type Span } from './api'
import { setInert, trapTabKey, useBackgroundInert } from './focusTrap'
import { strings } from './strings.it'

function documentFormat(name: string): string | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.pdf')) return strings.formatPdf
  if (lower.endsWith('.md')) return strings.formatMd
  if (lower.endsWith('.txt')) return strings.formatTxt
  return null
}

/** The cited passage, with the supporting sentences marked when the server picked any (FR-22). */
function Excerpt({ text, spans }: { text: string; spans: Span[] }) {
  const marked: Span[] = []
  let from = 0
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    const s = Math.max(start, from)
    const e = Math.min(end, text.length)
    if (s < e) marked.push([s, e])
    from = Math.max(from, e)
  }
  if (marked.length === 0) return <blockquote className="source-excerpt">{text}</blockquote>
  const parts: ReactNode[] = []
  let at = 0
  marked.forEach(([s, e]) => {
    if (s > at) parts.push(text.slice(at, s))
    parts.push(<mark key={s}>{text.slice(s, e)}</mark>)
    at = e
  })
  if (at < text.length) parts.push(text.slice(at))
  return <blockquote className="source-excerpt has-marks">{parts}</blockquote>
}

export interface SourceDrawerProps {
  source: Citation | null
  returnFocusTo: RefObject<HTMLElement | null>
  onClose: () => void
}

/** Right drawer (desktop ~520 px) / fullscreen sheet (mobile) for verifying citations (§4.5). */
export default function SourceDrawer({ source, returnFocusTo, onClose }: SourceDrawerProps) {
  const open = source !== null
  const headingId = useId()
  const shellRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const wasOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)

  useBackgroundInert(open, shellRef)

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    setInert(panelRef.current, !open)
    if (open && !wasOpenRef.current) {
      closeRef.current?.focus()
    } else if (!open && wasOpenRef.current) {
      returnFocusTo.current?.focus()
    }
    wasOpenRef.current = open
  }, [open, returnFocusTo])

  useEffect(() => {
    if (!open) return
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
  }, [open])

  const format = source ? documentFormat(source.document_name) : null
  const hasSpans = Boolean(source?.spans && source.spans.length > 0)

  return (
    <div
      ref={shellRef}
      className={`drawer-shell drawer-right ${open ? 'is-open' : ''}`}
      aria-hidden={!open}
    >
      <div className="scrim" onClick={onClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        className="drawer-panel source-drawer"
        role="dialog"
        aria-modal={open ? 'true' : undefined}
        aria-labelledby={headingId}
      >
        <div className="drawer-header">
          <h2 id={headingId} className="drawer-title">
            {strings.citedSource}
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

        <div className="drawer-body source-drawer-body">
          {/* Only file and page live inside aria-live="polite" so arriving highlights do not
              re-announce the passage a second time (FR-22). */}
          <div aria-live="polite" className="source-where">
            {source && (
              <>
                <div className="source-file">{source.document_name}</div>
                <div className="source-page-line">
                  <span className="source-page">{strings.pageFull(source.page)}</span>
                  {format && <span className="source-meta-pill">{format}</span>}
                  {!source.document_exists && (
                    <span className="source-deleted-pill">{strings.documentDeleted}</span>
                  )}
                </div>
              </>
            )}
          </div>

          {source && (
            <>
              <div className="source-label">{strings.excerptLabel}</div>
              <Excerpt text={source.excerpt} spans={source.spans ?? []} />
              {hasSpans && <p className="muted small source-hint">{strings.excerptHintMarked}</p>}
              {!source.document_exists && (
                <p className="source-deleted-note">{strings.documentDeletedHistoryNote}</p>
              )}
            </>
          )}
        </div>

        <div className="drawer-footer">
          {source && source.document_exists && (
            <a
              className="button primary"
              href={api.documentFileUrl(source.document_id, source.page)}
              target="_blank"
              rel="noreferrer"
            >
              {strings.openOriginalAtPage(source.page)}
            </a>
          )}
          <button type="button" className="button" onClick={onClose}>
            {strings.backToConversation}
          </button>
        </div>
      </aside>
    </div>
  )
}
