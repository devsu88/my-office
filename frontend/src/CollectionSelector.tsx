import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ApiError, type CollectionInfo } from './api'
import ConfirmDialog from './ConfirmDialog'
import { trapTabKey, useBackgroundInert } from './focusTrap'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'

interface CollectionFormDialogProps {
  open: boolean
  title: string
  initialName: string
  submitLabel: string
  onSubmit: (name: string) => Promise<void>
  onCancel: () => void
}

export function CollectionFormDialog({
  title,
  initialName,
  submitLabel,
  onSubmit,
  onCancel,
}: Omit<CollectionFormDialogProps, 'open'>) {
  const [name, setName] = useState(initialName)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const titleId = useId()
  const inputId = useId()
  const layerRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCancelRef = useRef(onCancel)

  useBackgroundInert(true, layerRef)

  useEffect(() => {
    onCancelRef.current = onCancel
  }, [onCancel])

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null
    inputRef.current?.focus()
    inputRef.current?.select()

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCancelRef.current()
        return
      }
      if (dialogRef.current) trapTabKey(dialogRef.current, event)
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      previousFocusRef.current?.focus()
    }
  }, [])

  async function handleSubmit(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError(null)
    try {
      await onSubmit(name)
      onCancel()
    } catch (e) {
      setError(e instanceof ApiError ? e.message : strings.genericError)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div ref={layerRef} className="dialog-layer">
      <div className="scrim" onClick={onCancel} aria-hidden="true" />
      <div
        ref={dialogRef}
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId} className="confirm-dialog-title">
          {title}
        </h2>
        <form onSubmit={(e) => void handleSubmit(e)} className="collection-form">
          <label htmlFor={inputId} className="collection-form-label">
            {strings.collectionNameLabel}
          </label>
          <input
            ref={inputRef}
            id={inputId}
            type="text"
            className="search-input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={strings.collectionNamePlaceholder}
            maxLength={80}
            disabled={saving}
          />
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
          <div className="confirm-dialog-actions">
            <button type="button" className="button" onClick={onCancel} disabled={saving}>
              {strings.cancel}
            </button>
            <button type="submit" className="button primary" disabled={saving || !name.trim()}>
              {submitLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export interface CollectionSelectorProps {
  collectionsState: CollectionsState
  readyCountByCollection: ReadonlyMap<number, number>
  streaming: boolean
  panelId?: string
  tabIdPrefix?: string
}

/**
 * Accessible collection tablist with arrow-key navigation and CRUD dialogs (FR-26, §4.3, B6).
 * Rendered only once end-to-end backend collection search filtering (B3) is active.
 */
export default function CollectionSelector({
  collectionsState,
  readyCountByCollection,
  streaming,
  panelId,
  tabIdPrefix,
}: CollectionSelectorProps) {
  const { collections, activeId, setActiveId, createCollection, renameCollection, deleteCollection } =
    collectionsState
  const [modalMode, setModalMode] = useState<'create' | 'rename' | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<CollectionInfo | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const lockHintId = useId()
  const tabRefs = useRef<Map<number, HTMLButtonElement>>(new Map())
  const defaultTabRef = useRef<HTMLButtonElement | null>(null)

  const activeCollection =
    collections.find((c) => c.id === activeId) ?? collections.find((c) => c.is_default) ?? null
  const defaultCollection = collections.find((c) => c.is_default) ?? collections[0] ?? null

  function selectIndex(nextIndex: number) {
    if (streaming || collections.length === 0) return
    const wrapped = (nextIndex + collections.length) % collections.length
    const target = collections[wrapped]
    setActiveId(target.id)
    tabRefs.current.get(target.id)?.focus()
  }

  function onTabKeyDown(index: number, event: KeyboardEvent<HTMLButtonElement>) {
    if (streaming) return
    if (event.key === 'ArrowRight') {
      event.preventDefault()
      selectIndex(index + 1)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      selectIndex(index - 1)
    } else if (event.key === 'Home') {
      event.preventDefault()
      selectIndex(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      selectIndex(collections.length - 1)
    }
  }

  async function handleConfirmDelete() {
    if (!confirmDelete || streaming) return
    const target = confirmDelete
    setConfirmDelete(null)
    setActionError(null)
    try {
      await deleteCollection(target.id)
      defaultTabRef.current?.focus()
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : strings.genericError)
    }
  }

  return (
    <div className="collection-selector">
      <div className="collection-bar">
        <div
          className="collection-tabs"
          role="tablist"
          aria-label={strings.collectionsLabel}
          aria-describedby={streaming ? lockHintId : undefined}
        >
          {collections.map((col, idx) => {
            const isSelected = col.id === activeCollection?.id
            const readyCount = readyCountByCollection.get(col.id) ?? col.documents_ready
            return (
              <button
                key={col.id}
                id={tabIdPrefix ? `${tabIdPrefix}-${col.id}` : undefined}
                ref={(el) => {
                  if (el) {
                    tabRefs.current.set(col.id, el)
                    if (col.is_default) defaultTabRef.current = el
                  } else {
                    tabRefs.current.delete(col.id)
                    if (col.is_default) defaultTabRef.current = null
                  }
                }}
                type="button"
                role="tab"
                className="collection-tab"
                aria-selected={isSelected}
                aria-controls={panelId}
                aria-disabled={streaming ? 'true' : undefined}
                aria-label={strings.collectionTabAria(col.name, readyCount)}
                tabIndex={isSelected ? 0 : -1}
                disabled={streaming && !isSelected}
                onClick={() => !streaming && setActiveId(col.id)}
                onKeyDown={(e) => onTabKeyDown(idx, e)}
              >
                <span className="collection-tab-name">{col.name}</span>
                <span className="collection-tab-count" aria-hidden="true">
                  {readyCount}
                </span>
              </button>
            )
          })}
        </div>

        <div className="collection-controls">
          <button
            type="button"
            className="button collection-action-btn"
            disabled={streaming}
            aria-describedby={streaming ? lockHintId : undefined}
            onClick={() => setModalMode('create')}
          >
            {strings.newCollection}
          </button>

          {activeCollection && (
            <>
              <button
                type="button"
                className="button collection-action-btn"
                disabled={streaming}
                aria-describedby={streaming ? lockHintId : undefined}
                onClick={() => setModalMode('rename')}
              >
                {strings.renameCollection}
              </button>
              {!activeCollection.is_default && (
                <button
                  type="button"
                  className="button danger collection-action-btn"
                  disabled={streaming}
                  aria-describedby={streaming ? lockHintId : undefined}
                  onClick={() => setConfirmDelete(activeCollection)}
                >
                  {strings.deleteCollection}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {streaming && (
        <p id={lockHintId} className="hint small collection-lock-hint">
          {strings.streamingCollectionLocked}
        </p>
      )}

      {actionError && (
        <p className="error small collection-action-error" role="alert">
          {actionError}
        </p>
      )}

      {modalMode === 'create' && (
        <CollectionFormDialog
          key="create"
          title={strings.newCollectionTitle}
          initialName=""
          submitLabel={strings.create}
          onSubmit={async (name) => {
            await createCollection(name)
          }}
          onCancel={() => setModalMode(null)}
        />
      )}

      {modalMode === 'rename' && activeCollection !== null && (
        <CollectionFormDialog
          key={`rename-${activeCollection.id}`}
          title={strings.renameCollectionTitle}
          initialName={activeCollection.name}
          submitLabel={strings.save}
          onSubmit={async (name) => {
            await renameCollection(activeCollection.id, name)
          }}
          onCancel={() => setModalMode(null)}
        />
      )}

      <ConfirmDialog
        open={confirmDelete !== null}
        title={strings.deleteCollectionTitle}
        description={
          confirmDelete
            ? strings.confirmDeleteCollection(
                confirmDelete.name,
                defaultCollection?.name ?? 'Generale',
              )
            : ''
        }
        confirmLabel={strings.delete}
        fallbackFocusRef={defaultTabRef}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  )
}
