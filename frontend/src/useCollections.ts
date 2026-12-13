import { useCallback, useEffect, useState } from 'react'
import { api, ApiError, type CollectionInfo } from './api'
import { strings } from './strings.it'

export interface CollectionsState {
  collections: CollectionInfo[]
  activeId: number | null
  defaultId: number
  loading: boolean
  error: string | null
  setActiveId: (id: number) => void
  refresh: () => Promise<CollectionInfo[] | null>
  createCollection: (name: string) => Promise<CollectionInfo>
  renameCollection: (id: number, name: string) => Promise<CollectionInfo>
  deleteCollection: (id: number) => Promise<void>
}

function findDefaultId(list: CollectionInfo[]): number {
  return list.find((c) => c.is_default)?.id ?? list[0]?.id ?? 1
}

/** Shared collections state lifted to App so Chat and Documents share one active scope (FR-26). */
export function useCollections(onLibraryChanged?: () => Promise<void>): CollectionsState {
  const [collections, setCollections] = useState<CollectionInfo[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<CollectionInfo[] | null> => {
    setCollections((prev) => {
      if (prev.length === 0) setLoading(true)
      return prev
    })
    try {
      const list = await api.listCollections()
      if (!Array.isArray(list) || list.length === 0) {
        setError(strings.collectionsLoadError)
        return null
      }
      setCollections(list)
      setError(null)
      setActiveId((current) =>
        current !== null && list.some((c) => c.id === current) ? current : findDefaultId(list),
      )
      return list
    } catch (e) {
      setError(e instanceof ApiError ? e.message : strings.genericError)
      return null
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    api
      .listCollections()
      .then((list) => {
        if (!active) return
        if (!Array.isArray(list) || list.length === 0) {
          setError(strings.collectionsLoadError)
          return
        }
        setCollections(list)
        setError(null)
        setActiveId((current) =>
          current !== null && list.some((c) => c.id === current) ? current : findDefaultId(list),
        )
      })
      .catch((e) => {
        if (active) setError(e instanceof ApiError ? e.message : strings.genericError)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const createCollection = useCallback(
    async (name: string): Promise<CollectionInfo> => {
      const created = await api.createCollection(name)
      await refresh()
      setActiveId(created.id)
      return created
    },
    [refresh],
  )

  const renameCollection = useCallback(
    async (id: number, name: string): Promise<CollectionInfo> => {
      const updated = await api.renameCollection(id, name)
      await refresh()
      return updated
    },
    [refresh],
  )

  const deleteCollection = useCallback(
    async (id: number): Promise<void> => {
      await api.deleteCollection(id)
      const list = await refresh()
      if (onLibraryChanged) await onLibraryChanged()
      if (list) setActiveId((current) => (current === id ? findDefaultId(list) : current))
    },
    [refresh, onLibraryChanged],
  )

  const defaultId = findDefaultId(collections)

  return {
    collections,
    activeId,
    defaultId,
    loading,
    error,
    setActiveId,
    refresh,
    createCollection,
    renameCollection,
    deleteCollection,
  }
}
