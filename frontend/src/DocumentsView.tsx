import { useId, useMemo, useState, type ChangeEvent } from 'react'
import { api, ApiError, type DocumentInfo } from './api'
import ConfirmDialog from './ConfirmDialog'
import { strings } from './strings.it'
import { useDocuments, type DocumentsState } from './useDocuments'

interface DocumentsViewProps {
  documentsState?: DocumentsState
}

function formatMime(mime: string): string {
  if (mime === 'application/pdf') return strings.formatPdf
  if (mime === 'text/markdown') return strings.formatMd
  if (mime === 'text/plain') return strings.formatTxt
  return mime
}

function formatDate(raw: string): string {
  // SQLite `datetime('now')` uses "YYYY-MM-DD HH:MM:SS" (UTC); normalize to ISO before formatting.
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

export default function DocumentsView({ documentsState }: DocumentsViewProps) {
  if (documentsState) return <DocumentsViewContent documentsState={documentsState} />
  return <StandaloneDocumentsView />
}

function StandaloneDocumentsView() {
  const state = useDocuments()
  return <DocumentsViewContent documentsState={state} />
}

function DocumentsViewContent({ documentsState }: { documentsState: DocumentsState }) {
  const { documents, loading, error: listError, refresh } = documentsState
  const [uploading, setUploading] = useState<string | null>(null)
  const [errors, setErrors] = useState<string[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [pendingDelete, setPendingDelete] = useState<DocumentInfo | null>(null)
  const searchId = useId()

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return documents
    return documents.filter((d) => d.name.toLowerCase().includes(q))
  }, [documents, searchQuery])

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = '' // allow choosing the same file again
    const failures: string[] = []
    for (const file of files) {
      setUploading(file.name)
      try {
        await api.uploadDocument(file)
      } catch (e) {
        failures.push(`${file.name}: ${e instanceof ApiError ? e.message : strings.genericError}`)
      }
      await refresh()
    }
    setUploading(null)
    setErrors(failures)
  }

  async function confirmDelete() {
    if (!pendingDelete) return
    const target = pendingDelete
    setPendingDelete(null)
    try {
      await api.deleteDocument(target.id)
    } catch (e) {
      setErrors([e instanceof ApiError ? e.message : strings.genericError])
    }
    await refresh()
  }

  const shownErrors = listError && documents.length > 0 ? [listError, ...errors] : errors

  return (
    <section className="documents" aria-labelledby="documents-title">
      <ConfirmDialog
        open={pendingDelete !== null}
        title={strings.deleteDocumentTitle}
        description={pendingDelete ? strings.confirmDeleteDocument(pendingDelete.name) : ''}
        confirmLabel={strings.delete}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />

      <div className="documents-header">
        <h2 id="documents-title">{strings.tabDocuments}</h2>
        <p className="muted small documents-summary">
          {strings.statusDocumentsSummary(
            documentsState.counts.ready,
            documentsState.counts.processing,
            documentsState.counts.failed,
          )}
        </p>
      </div>

      <div className="upload">
        <label className="button primary">
          {strings.uploadLabel}
          <input
            type="file"
            multiple
            accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
            onChange={onFiles}
            disabled={uploading !== null}
            className="visually-hidden"
          />
        </label>
        <span className="hint">{strings.uploadHint}</span>
      </div>

      <div className="upload-feedback" aria-live="polite">
        {uploading && <p className="muted">{strings.uploading(uploading)}</p>}
        {shownErrors.map((e) => (
          <p key={e} className="error" role="alert">
            {e}
          </p>
        ))}
      </div>

      {loading && documents.length === 0 ? (
        <div className="documents-state-card" role="status" aria-live="polite">
          <div className="skeleton-line skeleton-title" aria-hidden="true" />
          <div className="skeleton-line" aria-hidden="true" />
          <p className="muted">{strings.documentsLoading}</p>
        </div>
      ) : listError && documents.length === 0 ? (
        <div className="documents-state-card" role="alert">
          <p className="error">{listError}</p>
          <button type="button" className="button primary" onClick={() => void refresh()}>
            {strings.retry}
          </button>
        </div>
      ) : documents.length === 0 ? (
        <div className="documents-state-card">
          <p className="muted">{strings.documentsEmpty}</p>
        </div>
      ) : (
        <>
          <div className="documents-toolbar">
            <label htmlFor={searchId} className="visually-hidden">
              {strings.documentsSearchLabel}
            </label>
            <div className="search-field">
              <input
                id={searchId}
                type="search"
                className="search-input"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={strings.documentsSearchPlaceholder}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="button search-clear"
                  onClick={() => setSearchQuery('')}
                >
                  {strings.documentsSearchClear}
                </button>
              )}
            </div>
            <p className="muted small search-count" aria-live="polite">
              {searchQuery.trim()
                ? strings.documentsSearchCount(filtered.length, documents.length)
                : ''}
            </p>
          </div>

          {filtered.length === 0 ? (
            <div className="documents-state-card">
              <p className="muted">{strings.documentsSearchCount(0, documents.length)}</p>
            </div>
          ) : (
            <table className="documents-table">
              <caption className="visually-hidden">{strings.documentsCaption}</caption>
              <thead>
                <tr>
                  <th scope="col">{strings.columnName}</th>
                  <th scope="col">{strings.columnFormat}</th>
                  <th scope="col">{strings.columnPages}</th>
                  <th scope="col">{strings.columnStatus}</th>
                  <th scope="col">{strings.columnUploadedAt}</th>
                  <th scope="col">
                    <span className="visually-hidden">{strings.columnActions}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((doc) => (
                  <tr key={doc.id}>
                    <td data-label={strings.columnName}>
                      <a href={api.documentFileUrl(doc.id)} target="_blank" rel="noreferrer">
                        {doc.name}
                      </a>
                    </td>
                    <td data-label={strings.columnFormat}>
                      <span className="format-badge">{formatMime(doc.mime)}</span>
                    </td>
                    <td data-label={strings.columnPages}>
                      {doc.mime === 'application/pdf' ? (doc.pages ?? '–') : '–'}
                    </td>
                    <td data-label={strings.columnStatus}>
                      <span className={`status-pill status-${doc.status}`}>
                        {strings.status[doc.status]}
                      </span>
                      {doc.error && <div className="error small doc-error">{doc.error}</div>}
                    </td>
                    <td data-label={strings.columnUploadedAt} className="doc-date">
                      {formatDate(doc.created_at)}
                    </td>
                    <td className="doc-actions-cell">
                      <div className="doc-actions">
                        <a
                          className="button"
                          href={api.documentFileUrl(doc.id)}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={strings.openDocument(doc.name)}
                        >
                          {strings.openOriginal}
                        </a>
                        <button
                          type="button"
                          className="button danger"
                          onClick={() => setPendingDelete(doc)}
                          aria-label={strings.deleteDocument(doc.name)}
                        >
                          {strings.delete}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  )
}
