import { useEffect, useId, useRef, useState } from 'react'
import type { SystemStatus } from './api'
import { trapTabKey } from './focusTrap'
import { deriveLocalStatus, type HealthState } from './localStatus'
import { strings } from './strings.it'
import type { DocumentCounts } from './useDocuments'

function formatTimestamp(raw: string): string {
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return raw
  return new Intl.DateTimeFormat('it-IT', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

function formatModelLabel(raw: string): string {
  const withoutExt = raw.replace(/\.gguf$/i, '')
  const withoutQuant = withoutExt.replace(/-(?:I?Q\d+(?:_[A-Z0-9]+)*|B?F16)$/i, '')
  const cleaned = withoutQuant.replace(/[-_]+/g, ' ').trim()
  return cleaned || withoutExt || raw
}

interface LocalStatusBadgeProps {
  health: HealthState
  counts: DocumentCounts
  documentsError: string | null
  systemStatus?: SystemStatus | null
}

export default function LocalStatusBadge({
  health,
  counts,
  documentsError,
  systemStatus = null,
}: LocalStatusBadgeProps) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const titleId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)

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
        return
      }
      if (panelRef.current) trapTabKey(panelRef.current, event)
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
            ref={panelRef}
            className="status-panel"
            role="dialog"
            aria-modal="true"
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

              {systemStatus && (
                <>
                  <div className="status-row">
                    <dt>{strings.statusRowLastIndexed}</dt>
                    <dd>
                      {systemStatus.last_indexed_at
                        ? formatTimestamp(systemStatus.last_indexed_at)
                        : strings.statusLastIndexedNone}
                    </dd>
                  </div>

                  <div className="status-row">
                    <dt>{strings.statusRowModel}</dt>
                    <dd>
                      {systemStatus.chat_model ? (
                        <div className="status-model">
                          <span className="status-model-label">
                            {formatModelLabel(systemStatus.chat_model)}
                          </span>
                          <span className="status-model-tech mono">{systemStatus.chat_model}</span>
                        </div>
                      ) : (
                        <span className="mono">{strings.statusModelUnavailable}</span>
                      )}
                    </dd>
                  </div>

                  <div className="status-row">
                    <dt>{strings.statusRowVersion}</dt>
                    <dd className="mono">{systemStatus.version}</dd>
                  </div>
                </>
              )}
            </dl>
          </section>
        </>
      )}
    </div>
  )
}
