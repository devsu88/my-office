import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { api, ApiError, type DocumentInfo } from './api'
import { CollectionFormDialog } from './CollectionSelector'
import ConfirmDialog from './ConfirmDialog'
import DocumentPreviewDrawer from './DocumentPreviewDrawer'
import {
  documentStageLabel,
  PROCESSING_STAGES,
  processingStageIndex,
} from './documentStage'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'
import { countDocuments, useDocuments, type DocumentsState } from './useDocuments'

interface DocumentsViewProps {
  documentsState?: DocumentsState
  collectionsState?: CollectionsState
  streaming?: boolean
}

function normalizeSearchText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

function isFileDrag(event: DragEvent<HTMLDivElement>): boolean {
  const types = event.dataTransfer?.types
  if (!types || types.length === 0) return true
  return Array.from(types).includes('Files')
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

export default function DocumentsView({
  documentsState,
  collectionsState,
  streaming = false,
}: DocumentsViewProps) {
  if (documentsState) {
    return (
      <DocumentsViewContent
        documentsState={documentsState}
        collectionsState={collectionsState}
        streaming={streaming}
      />
    )
  }
  return <StandaloneDocumentsView collectionsState={collectionsState} streaming={streaming} />
}

function StandaloneDocumentsView({
  collectionsState,
  streaming,
}: {
  collectionsState?: CollectionsState
  streaming: boolean
}) {
  const state = useDocuments()
  return (
    <DocumentsViewContent
      documentsState={state}
      collectionsState={collectionsState}
      streaming={streaming}
    />
  )
}

function DocumentsViewContent({
  documentsState,
  collectionsState,
  streaming,
}: {
  documentsState: DocumentsState
  collectionsState?: CollectionsState
  streaming: boolean
}) {
  const { documents, loading, error: listError, refresh } = documentsState
  const [uploading, setUploading] = useState<{
    fileName: string
    collectionName: string | null
  } | null>(null)
  const [busyDocs, setBusyDocs] = useState<Record<number, 'moving' | 'retrying' | 'deleting'>>({})
  const [errors, setErrors] = useState<Array<{ id: number; text: string }>>([])
  const [searchState, setSearchState] = useState<{ scope: string; value: string }>({
    scope: '',
    value: '',
  })
  const [pendingDelete, setPendingDelete] = useState<DocumentInfo | null>(null)
  const [previewDocId, setPreviewDocId] = useState<number | null>(null)
  const [collectionDialog, setCollectionDialog] = useState<'create' | 'rename' | null>(null)
  const [showAllForActive, setShowAllForActive] = useState<number | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [prevStages, setPrevStages] = useState<Map<number, string> | null>(null)
  const [stageAnnouncement, setStageAnnouncement] = useState('')
  const dragDepth = useRef(0)
  const nextErrorIdRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null)
  const searchId = useId()
  const lockHintId = useId()

  const hasCollections =
    collectionsState !== undefined && collectionsState.collections.length > 0
  const collectionsLoading = collectionsState?.loading === true
  const collectionsUnavailable =
    collectionsState !== undefined &&
    (collectionsState.loading ||
      collectionsState.error !== null ||
      collectionsState.collections.length === 0)
  const collectionsError =
    collectionsState === undefined
      ? null
      : (collectionsState.error ??
        (!collectionsState.loading && collectionsState.collections.length === 0
          ? strings.collectionsLoadError
          : null))
  const uploadBlocked = uploading !== null || collectionsUnavailable
  const activeCollectionId = hasCollections
    ? (collectionsState.activeId ?? collectionsState.defaultId)
    : undefined
  const activeCollection = useMemo(
    () =>
      hasCollections
        ? (collectionsState.collections.find((c) => c.id === activeCollectionId) ?? null)
        : null,
    [hasCollections, collectionsState, activeCollectionId],
  )
  // Derived filter: switching active collection from Chat automatically focuses that collection.
  const filterMode: 'all' | 'active' =
    activeCollectionId !== undefined && showAllForActive === activeCollectionId ? 'all' : 'active'

  const countsByCollection = useMemo(() => {
    const map = new Map<number, number>()
    if (!collectionsState) return map
    for (const c of collectionsState.collections) map.set(c.id, 0)
    for (const d of documents) {
      const cid = d.collection_id ?? collectionsState.defaultId
      map.set(cid, (map.get(cid) ?? 0) + 1)
    }
    return map
  }, [documents, collectionsState])

  const collectionFiltered = useMemo(() => {
    if (!hasCollections || filterMode === 'all' || activeCollectionId === undefined) {
      return documents
    }
    return documents.filter(
      (d) => (d.collection_id ?? collectionsState.defaultId) === activeCollectionId,
    )
  }, [documents, hasCollections, filterMode, activeCollectionId, collectionsState])

  const searchScope = `${filterMode}:${activeCollectionId ?? 'none'}`
  if (searchState.scope && searchState.scope !== searchScope) {
    setSearchState({ scope: searchScope, value: '' })
  }
  const searchQuery = searchState.scope === searchScope ? searchState.value : ''
  const setSearchQuery = (value: string) => setSearchState({ scope: searchScope, value })

  useEffect(() => {
    const resetDrag = () => {
      dragDepth.current = 0
      setIsDragging(false)
    }
    window.addEventListener('dragend', resetDrag)
    window.addEventListener('drop', resetDrag)
    return () => {
      window.removeEventListener('dragend', resetDrag)
      window.removeEventListener('drop', resetDrag)
    }
  }, [])

  const filtered = useMemo(() => {
    const q = normalizeSearchText(searchQuery.trim())
    if (!q) return collectionFiltered
    return collectionFiltered.filter((d) => normalizeSearchText(d.name).includes(q))
  }, [collectionFiltered, searchQuery])

  const visibleCounts = useMemo(() => countDocuments(collectionFiltered), [collectionFiltered])

  const currentStages = useMemo(() => {
    const map = new Map<number, string>()
    for (const d of documents) {
      map.set(d.id, `${d.status}:${d.stage ?? ''}`)
    }
    return map
  }, [documents])

  if (prevStages === null) {
    if (documents.length > 0) {
      setPrevStages(currentStages)
    }
  } else {
    let changed = currentStages.size !== prevStages.size
    const announced: string[] = []
    for (const d of documents) {
      const nextKey = `${d.status}:${d.stage ?? ''}`
      const prevKey = prevStages.get(d.id)
      if (prevKey !== nextKey) {
        changed = true
        if (prevKey !== undefined) {
          const label = d.status === 'failed' ? strings.status.failed : documentStageLabel(d)
          announced.push(strings.documentStageAnnouncement(d.name, label))
        }
      }
    }
    if (changed) {
      setPrevStages(currentStages)
      if (announced.length > 0) {
        setStageAnnouncement(announced.join(' · '))
      }
    }
  }

  async function syncAll() {
    await refresh()
    if (collectionsState) await collectionsState.refresh()
  }

  function makeError(text: string): { id: number; text: string } {
    nextErrorIdRef.current += 1
    return { id: nextErrorIdRef.current, text }
  }

  function setDocBusy(docId: number, op: 'moving' | 'retrying' | 'deleting' | null) {
    setBusyDocs((prev) => {
      if (op === null) {
        const next = { ...prev }
        delete next[docId]
        return next
      }
      return { ...prev, [docId]: op }
    })
  }

  async function uploadFiles(files: File[]) {
    if (files.length === 0 || collectionsUnavailable) return
    const targetCollectionId = activeCollectionId
    const targetCollectionName = activeCollection?.name ?? null
    const failures: Array<{ id: number; text: string }> = []
    for (const file of files) {
      setUploading({ fileName: file.name, collectionName: targetCollectionName })
      try {
        await api.uploadDocument(file, targetCollectionId)
      } catch (e) {
        failures.push(
          makeError(`${file.name}: ${e instanceof ApiError ? e.message : strings.genericError}`),
        )
      }
      await syncAll()
    }
    setUploading(null)
    setErrors(failures)
  }

  async function onFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = '' // allow choosing the same file again
    await uploadFiles(files)
  }

  function onDragEnter(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return
    event.preventDefault()
    if (uploadBlocked) return
    dragDepth.current += 1
    setIsDragging(true)
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    if (!isFileDrag(event)) return
    event.preventDefault()
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = uploadBlocked ? 'none' : 'copy'
    }
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) {
      setIsDragging(false)
    }
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    dragDepth.current = 0
    setIsDragging(false)
    if (uploadBlocked) return
    const dropped = Array.from(event.dataTransfer?.files ?? [])
    void uploadFiles(dropped)
  }

  async function onMoveDocument(doc: DocumentInfo, targetCollectionId: number) {
    if (busyDocs[doc.id]) return
    setDocBusy(doc.id, 'moving')
    setErrors([])
    try {
      await api.moveDocument(doc.id, targetCollectionId)
      await syncAll()
    } catch (e) {
      setErrors([makeError(e instanceof ApiError ? e.message : strings.genericError)])
    } finally {
      setDocBusy(doc.id, null)
    }
  }

  async function onRetryDocument(doc: DocumentInfo) {
    if (busyDocs[doc.id]) return
    setDocBusy(doc.id, 'retrying')
    setErrors([])
    try {
      await api.retryDocument(doc.id)
    } catch (e) {
      setErrors([makeError(e instanceof ApiError ? e.message : strings.genericError)])
    } finally {
      await syncAll()
      setDocBusy(doc.id, null)
    }
  }

  async function confirmDelete() {
    if (!pendingDelete || busyDocs[pendingDelete.id]) return
    const target = pendingDelete
    setPendingDelete(null)
    setDocBusy(target.id, 'deleting')
    try {
      await api.deleteDocument(target.id)
      if (collectionFiltered.length <= 1) {
        setSearchState({ scope: searchScope, value: '' })
      }
      uploadInputRef.current?.focus()
    } catch (e) {
      setErrors([makeError(e instanceof ApiError ? e.message : strings.genericError)])
    } finally {
      await syncAll()
      setDocBusy(target.id, null)
    }
  }

  const shownErrors =
    listError && documents.length > 0 ? [{ id: 0, text: listError }, ...errors] : errors
  const displayedTargetCollectionName = uploading ? uploading.collectionName : activeCollection?.name
  const previewDoc =
    previewDocId !== null ? (documents.find((d) => d.id === previewDocId) ?? null) : null
  const previewCollectionName = previewDoc
    ? (collectionsState?.collections.find(
        (c) => c.id === (previewDoc.collection_id ?? collectionsState.defaultId),
      )?.name ?? null)
    : null

  return (
    <section className="documents" aria-labelledby="documents-title">
      <DocumentPreviewDrawer
        doc={previewDoc}
        collectionName={previewCollectionName}
        returnFocusTo={previewTriggerRef}
        onClose={() => setPreviewDocId(null)}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={strings.deleteDocumentTitle}
        description={pendingDelete ? strings.confirmDeleteDocument(pendingDelete.name) : ''}
        confirmLabel={strings.delete}
        fallbackFocusRef={uploadInputRef}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />

      <div className="documents-header">
        <h2 id="documents-title">{strings.tabDocuments}</h2>
        <p className="muted small documents-summary">
          {strings.statusDocumentsSummary(
            visibleCounts.ready,
            visibleCounts.processing,
            visibleCounts.failed,
          )}
        </p>
      </div>

      {collectionsState && collectionsLoading && !hasCollections && (
        <p className="muted small scope-state-note" role="status">
          {strings.collectionsLoading}
        </p>
      )}

      {collectionsState && collectionsError && (
        <div className="scope-error" role="alert">
          <p className="error small">{collectionsError}</p>
          <button
            type="button"
            className="button"
            onClick={() => void collectionsState.refresh()}
          >
            {strings.retry}
          </button>
        </div>
      )}

      {hasCollections && collectionsState && (
        <div className="documents-filter-section">
          <div
            className="documents-filter-bar"
            role="group"
            aria-label={strings.collectionsLabel}
            aria-describedby={streaming ? lockHintId : undefined}
          >
            <button
              type="button"
              className="filter-pill"
              aria-pressed={filterMode === 'all'}
              onClick={() => setShowAllForActive(activeCollectionId ?? null)}
            >
              {strings.allCollectionsFilter(documents.length)}
            </button>
            {collectionsState.collections.map((col) => {
              const selected = filterMode === 'active' && col.id === activeCollectionId
              const total = countsByCollection.get(col.id) ?? col.documents_total
              const switchLocked = streaming && col.id !== activeCollectionId
              return (
                <button
                  key={col.id}
                  type="button"
                  className="filter-pill"
                  aria-pressed={selected}
                  disabled={switchLocked}
                  aria-describedby={switchLocked ? lockHintId : undefined}
                  onClick={() => {
                    if (streaming) return
                    collectionsState.setActiveId(col.id)
                    setShowAllForActive(null)
                  }}
                >
                  {strings.collectionFilterOption(col.name, total)}
                </button>
              )
            })}
          </div>
          {streaming && (
            <p id={lockHintId} className="hint small collection-lock-hint">
              {strings.streamingCollectionLocked}
            </p>
          )}
          <div className="documents-collection-actions">
            <button
              type="button"
              className="button collection-action-btn"
              disabled={streaming}
              onClick={() => setCollectionDialog('create')}
            >
              {strings.newCollection}
            </button>
            {activeCollection && (
              <button
                type="button"
                className="button collection-action-btn"
                disabled={streaming}
                onClick={() => setCollectionDialog('rename')}
              >
                {strings.renameCollection}
              </button>
            )}
          </div>
        </div>
      )}

      {collectionDialog === 'create' && collectionsState && (
        <CollectionFormDialog
          title={strings.newCollectionTitle}
          initialName=""
          submitLabel={strings.createCollectionSubmit}
          onSubmit={async (name) => {
            await collectionsState.createCollection(name)
            setShowAllForActive(null)
          }}
          onCancel={() => setCollectionDialog(null)}
        />
      )}

      {collectionDialog === 'rename' && collectionsState && activeCollection && (
        <CollectionFormDialog
          title={strings.renameCollectionTitle}
          initialName={activeCollection.name}
          submitLabel={strings.renameCollectionSubmit}
          onSubmit={async (name) => {
            await collectionsState.renameCollection(activeCollection.id, name)
          }}
          onCancel={() => setCollectionDialog(null)}
        />
      )}

      <div
        className={`upload${isDragging ? ' is-dragging' : ''}`}
        data-dragging={isDragging ? 'true' : undefined}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <label className="button primary">
          {strings.uploadLabel}
          <input
            ref={uploadInputRef}
            type="file"
            multiple
            accept=".pdf,.txt,.md,application/pdf,text/plain,text/markdown"
            onChange={onFiles}
            disabled={uploadBlocked}
            className="visually-hidden"
          />
        </label>
        <div className="upload-hints">
          <span className="hint">
            {isDragging ? strings.uploadDropActive : strings.uploadDropHint}
          </span>
          <span className="hint small">{strings.uploadHint}</span>
          {collectionsUnavailable ? (
            <span className="hint small">{strings.uploadBlockedCollections}</span>
          ) : (
            displayedTargetCollectionName && (
              <span className="hint small">
                {strings.uploadTargetCollection(displayedTargetCollectionName)}
              </span>
            )
          )}
        </div>
      </div>

      <div className="upload-feedback" aria-live="polite">
        {uploading && <p className="muted">{strings.uploading(uploading.fileName)}</p>}
        {shownErrors.map((e) => (
          <p key={e.id} className="error" role="alert">
            {e.text}
          </p>
        ))}
      </div>
      <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
        {stageAnnouncement}
      </p>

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
      ) : collectionFiltered.length === 0 ? (
        <div className="documents-state-card">
          <p className="muted">
            {documents.length === 0
              ? strings.documentsEmpty
              : activeCollection && filterMode === 'active'
                ? strings.documentsCollectionEmpty(activeCollection.name)
                : strings.documentsEmpty}
          </p>
        </div>
      ) : (
        <>
          <div className="documents-toolbar">
            <label htmlFor={searchId} className="visually-hidden">
              {strings.documentsSearchLabel}
            </label>
            <div className="search-field">
              <input
                ref={searchInputRef}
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
                  onClick={() => {
                    setSearchQuery('')
                    searchInputRef.current?.focus()
                  }}
                >
                  {strings.documentsSearchClear}
                </button>
              )}
            </div>
            <p className="muted small search-count" aria-live="polite">
              {searchQuery.trim()
                ? strings.documentsSearchCount(filtered.length, collectionFiltered.length)
                : ''}
            </p>
          </div>

          {filtered.length === 0 ? (
            <div className="documents-state-card">
              <p className="muted">{strings.documentsSearchCount(0, collectionFiltered.length)}</p>
            </div>
          ) : (
            <div className="documents-table-wrap">
              <table className="documents-table">
              <caption className="visually-hidden">{strings.documentsCaption}</caption>
              <thead>
                <tr>
                  <th scope="col">{strings.columnName}</th>
                  <th scope="col">{strings.columnFormat}</th>
                  <th scope="col">{strings.columnPages}</th>
                  <th scope="col">{strings.columnStatus}</th>
                  {hasCollections && <th scope="col">{strings.columnCollection}</th>}
                  <th scope="col">{strings.columnUploadedAt}</th>
                  <th scope="col">
                    <span className="visually-hidden">{strings.columnActions}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((doc) => {
                  const docCollectionId =
                    doc.collection_id ?? collectionsState?.defaultId ?? 1
                  return (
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
                          {documentStageLabel(doc)}
                        </span>
                        {doc.status === 'processing' && (
                          <div className="stage-steps" aria-hidden="true">
                            {PROCESSING_STAGES.map((stage, idx) => {
                              const current = processingStageIndex(doc.stage)
                              const cls =
                                idx < current
                                  ? 'stage-step is-done'
                                  : idx === current
                                    ? 'stage-step is-active'
                                    : 'stage-step'
                              return <span key={stage} className={cls} />
                            })}
                          </div>
                        )}
                        {doc.error && <div className="error small doc-error">{doc.error}</div>}
                      </td>
                      {hasCollections && collectionsState && (
                        <td data-label={strings.columnCollection}>
                          <select
                            className="collection-select"
                            aria-label={strings.moveDocumentLabel(doc.name)}
                            value={docCollectionId}
                            disabled={Boolean(busyDocs[doc.id])}
                            onChange={(e) =>
                              void onMoveDocument(doc, Number.parseInt(e.target.value, 10))
                            }
                          >
                            {collectionsState.collections.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}
                              </option>
                            ))}
                          </select>
                        </td>
                      )}
                      <td data-label={strings.columnUploadedAt} className="doc-date">
                        {formatDate(doc.created_at)}
                      </td>
                      <td className="doc-actions-cell">
                        <div className="doc-actions">
                          {doc.status === 'failed' && (
                            <button
                              type="button"
                              className="button"
                              disabled={Boolean(busyDocs[doc.id])}
                              onClick={() => void onRetryDocument(doc)}
                              aria-label={strings.retryDocument(doc.name)}
                            >
                              {strings.retry}
                            </button>
                          )}
                          <button
                            type="button"
                            className="button"
                            onClick={(e) => {
                              previewTriggerRef.current = e.currentTarget
                              setPreviewDocId(doc.id)
                            }}
                            aria-label={strings.previewDocument(doc.name)}
                          >
                            {strings.preview}
                          </button>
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
                            disabled={Boolean(busyDocs[doc.id])}
                            onClick={() => setPendingDelete(doc)}
                            aria-label={strings.deleteDocument(doc.name)}
                          >
                            {strings.delete}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  )
}
