import { useState, type ChangeEvent } from 'react'
import { api, ApiError, type DocumentInfo } from './api'
import { strings } from './strings.it'
import { useDocuments, type DocumentsState } from './useDocuments'

interface DocumentsViewProps {
  documentsState?: DocumentsState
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
  const { documents, error: listError, refresh } = documentsState
  const [uploading, setUploading] = useState<string | null>(null)
  const [errors, setErrors] = useState<string[]>([])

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

  async function onDelete(doc: DocumentInfo) {
    if (!window.confirm(strings.confirmDeleteDocument(doc.name))) return
    try {
      await api.deleteDocument(doc.id)
    } catch (e) {
      setErrors([e instanceof ApiError ? e.message : strings.genericError])
    }
    await refresh()
  }

  const shownErrors = listError ? [listError, ...errors] : errors

  return (
    <section className="documents" aria-labelledby="documents-title">
      <h2 id="documents-title">{strings.tabDocuments}</h2>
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
      <div aria-live="polite">
        {uploading && <p className="muted">{strings.uploading(uploading)}</p>}
        {shownErrors.map((e) => (
          <p key={e} className="error">
            {e}
          </p>
        ))}
      </div>

      {documents.length === 0 ? (
        <p className="muted">{strings.documentsEmpty}</p>
      ) : (
        <table className="documents-table">
          <caption className="visually-hidden">{strings.documentsCaption}</caption>
          <thead>
            <tr>
              <th scope="col">{strings.columnName}</th>
              <th scope="col">{strings.columnStatus}</th>
              <th scope="col">{strings.columnPages}</th>
              <th scope="col">
                <span className="visually-hidden">{strings.columnActions}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {documents.map((doc) => (
              <tr key={doc.id}>
                <td>
                  <a href={api.documentFileUrl(doc.id)} target="_blank" rel="noreferrer">
                    {doc.name}
                  </a>
                </td>
                <td>
                  <span className={`status status-${doc.status}`}>
                    {strings.status[doc.status]}
                  </span>
                  {doc.error && <div className="error small">{doc.error}</div>}
                </td>
                <td>{doc.pages ?? '–'}</td>
                <td>
                  <button
                    type="button"
                    className="button"
                    onClick={() => void onDelete(doc)}
                    aria-label={strings.deleteDocument(doc.name)}
                  >
                    {strings.delete}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  )
}
