import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { api, ApiError, type DocumentInfo, type DocumentPreview } from './api'
import { documentStageLabel } from './documentStage'
import { setInert, trapTabKey, useBackgroundInert } from './focusTrap'
import { strings } from './strings.it'

function documentFormat(mime: string): string {
  if (mime === 'application/pdf') return strings.formatPdf
  if (mime === 'text/markdown') return strings.formatMd
  if (mime === 'text/plain') return strings.formatTxt
  return mime
}

interface FetchState {
  docId: number | null
  attempt: number
  data: DocumentPreview | null
  error: string | null
}

const INITIAL_FETCH: FetchState = { docId: null, attempt: 0, data: null, error: null }

export interface DocumentPreviewDrawerProps {
  doc: DocumentInfo | null
  collectionName: string | null
  returnFocusTo: RefObject<HTMLElement | null>
  onClose: () => void
}

/** Lightweight extracted-text preview drawer for DocumentsView (MO-22, D10; no pdf.js). */
export default function DocumentPreviewDrawer({
  doc,
  collectionName,
  returnFocusTo,
  onClose,
}: DocumentPreviewDrawerProps) {
  const open = doc !== null
  const headingId = useId()
  const shellRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const wasOpenRef = useRef(false)
  const onCloseRef = useRef(onClose)
  const [retryToken, setRetryToken] = useState(0)
  const [fetchState, setFetchState] = useState<FetchState>(INITIAL_FETCH)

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

  const readyDocId = doc && doc.status === 'ready' ? doc.id : null

  useEffect(() => {
    if (readyDocId === null) return
    const controller = new AbortController()
    const attempt = retryToken
    void api
      .getDocumentPreview(readyDocId, { signal: controller.signal })
      .then((data) => {
        if (!controller.signal.aborted) {
          setFetchState({ docId: readyDocId, attempt, data, error: null })
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        const message = err instanceof ApiError ? err.message : strings.genericError
        setFetchState({ docId: readyDocId, attempt, data: null, error: message })
      })
    return () => controller.abort()
  }, [readyDocId, retryToken])

  const hasCurrentFetch =
    readyDocId !== null && fetchState.docId === readyDocId && fetchState.attempt === retryToken
  const loading = readyDocId !== null && !hasCurrentFetch
  const preview = hasCurrentFetch ? fetchState.data : null
  const fetchError = hasCurrentFetch ? fetchState.error : null
  const shownCollection = preview?.collection_name ?? collectionName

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
            {strings.previewTitle}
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
          {doc && (
            <>
              <div className="source-where">
                <div className="source-file">{doc.name}</div>
                <div className="source-page-line">
                  <span className="source-meta-pill">{documentFormat(doc.mime)}</span>
                  <span className={`status-pill status-${doc.status}`}>
                    {documentStageLabel(doc)}
                  </span>
                  {shownCollection && (
                    <span className="source-meta-pill">
                      {strings.previewCollectionLabel(shownCollection)}
                    </span>
                  )}
                  {doc.mime === 'application/pdf' && doc.pages !== null && (
                    <span className="source-meta-pill">
                      {doc.pages === 1 ? '1 pagina' : `${doc.pages} pagine`}
                    </span>
                  )}
                </div>
              </div>

              {doc.mime === 'application/pdf' && doc.status === 'ready' && (
                <p className="preview-notice">{strings.previewPdfNotice}</p>
              )}

              {doc.status === 'processing' && (
                <p className="muted preview-state-note">{strings.previewProcessingNote}</p>
              )}

              {doc.status === 'failed' && (
                <div className="preview-state-note">
                  <p className="muted">{strings.previewFailedNote}</p>
                  {doc.error && <p className="error small">{doc.error}</p>}
                </div>
              )}

              {doc.status === 'ready' && loading && (
                <p className="muted" role="status">
                  {strings.previewLoading}
                </p>
              )}

              {doc.status === 'ready' && fetchError && (
                <div className="scope-error" role="alert">
                  <p className="error small">{fetchError}</p>
                  <button
                    type="button"
                    className="button"
                    onClick={() => setRetryToken((n) => n + 1)}
                  >
                    {strings.retry}
                  </button>
                </div>
              )}

              {doc.status === 'ready' && !loading && !fetchError && preview && (
                <>
                  {preview.preview_pages.length === 0 ? (
                    <p className="muted preview-state-note">{strings.previewEmptyNote}</p>
                  ) : (
                    <div className="preview-pages">
                      {preview.preview_pages.map((p) => (
                        <section key={p.page} className="preview-page-block">
                          {doc.mime === 'application/pdf' && (
                            <h3 className="source-label preview-page-heading">
                              {strings.pageFull(p.page)}
                            </h3>
                          )}
                          <blockquote className="source-excerpt">{p.text}</blockquote>
                        </section>
                      ))}
                    </div>
                  )}
                  {preview.truncated && (
                    <p className="muted small preview-notice">{strings.previewTruncatedNote}</p>
                  )}
                </>
              )}
            </>
          )}
        </div>

        <div className="drawer-footer">
          {doc && (
            <a
              className="button primary"
              href={api.documentFileUrl(doc.id)}
              target="_blank"
              rel="noreferrer"
            >
              {strings.openOriginal}
            </a>
          )}
          <button type="button" className="button" onClick={onClose}>
            {strings.close}
          </button>
        </div>
      </aside>
    </div>
  )
}
