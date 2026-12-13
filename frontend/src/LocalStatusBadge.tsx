import { useEffect, useId, useRef, useState } from 'react'
import { deriveLocalStatus, type HealthState } from './localStatus'
import { strings } from './strings.it'
import type { DocumentCounts } from './useDocuments'

interface LocalStatusBadgeProps {
  health: HealthState
  counts: DocumentCounts
  documentsError: string | null
}

export default function LocalStatusBadge({
  health,
  counts,
  documentsError,
}: LocalStatusBadgeProps) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const titleId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  const status = deriveLocalStatus(health, counts, documentsError)

  function closeAndRestoreFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [open])

  return (
    <div className="status-control" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`status-badge status-tone-${status.tone}`}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="status-dot" aria-hidden="true" />
        <span className="status-badge-text">{status.badgeLabel}</span>
        <svg
          className="status-chevron"
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <>
          <div className="status-scrim" onClick={closeAndRestoreFocus} aria-hidden="true" />
          <section
            id={panelId}
            className="status-panel"
            role="dialog"
            aria-labelledby={titleId}
          >
            <div className="status-panel-header">
              <h2 id={titleId} className="status-panel-title">
                {strings.statusPanelTitle}
              </h2>
              <button
                ref={closeRef}
                type="button"
                className="icon-button"
                onClick={closeAndRestoreFocus}
                aria-label={strings.close}
              >
                ×
              </button>
            </div>

            <dl className="status-rows">
              <div className="status-row">
                <dt>{strings.statusRowAssistant}</dt>
                <dd>
                  <strong className={`status-value status-tone-${status.tone}`}>
                    {status.assistantTitle}
                  </strong>
                  <p className="status-row-detail">{status.assistantDetail}</p>
                </dd>
              </div>

              <div className="status-row">
                <dt>{strings.statusRowDocuments}</dt>
                <dd>
                  {documentsError ? (
                    <span className="error">{documentsError}</span>
                  ) : (
                    <span className="status-counts">
                      {strings.statusDocumentsSummary(
                        counts.ready,
                        counts.processing,
                        counts.failed,
                      )}
                    </span>
                  )}
                </dd>
              </div>

              <div className="status-row">
                <dt>{strings.statusRowSearch}</dt>
                <dd>{status.searchState}</dd>
              </div>
            </dl>
          </section>
        </>
      )}
    </div>
  )
}
