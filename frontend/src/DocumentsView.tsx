import { useCallback, useEffect, useState, type ChangeEvent } from 'react'
import { api, ApiError, type DocumentInfo } from './api'
import { strings } from './strings.it'

const POLL_MS = 2_000

export default function DocumentsView() {
  const [documents, setDocuments] = useState<DocumentInfo[]>([])
  const [uploading, setUploading] = useState<string | null>(null)
  const [errors, setErrors] = useState<string[]>([])

  const refresh = useCallback(async () => {
    try {
      setDocuments(await api.listDocuments())
    } catch (e) {
      setErrors([e instanceof ApiError ? e.message : strings.genericError])
    }
  }, [])

  useEffect(() => {
    let active = true
    api
      .listDocuments()
      .then((docs) => active && setDocuments(docs))
      .catch((e) => active && setErrors([e instanceof ApiError ? e.message : strings.genericError]))
    return () => {
      active = false
    }
  }, [])

  // FR-7: while something is being processed, poll so the status updates without a reload.
  const processing = documents.some((d) => d.status === 'processing')
  useEffect(() => {
    if (!processing) return
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(timer)
  }, [processing, refresh])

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
        {errors.map((e) => (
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
