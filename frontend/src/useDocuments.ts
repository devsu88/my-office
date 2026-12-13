import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, ApiError, type DocumentInfo } from './api'
import { strings } from './strings.it'

const POLL_MS = 2_000

export interface DocumentCounts {
  total: number
  ready: number
  processing: number
  failed: number
}

export interface DocumentsState {
  documents: DocumentInfo[]
  counts: DocumentCounts
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
}

export function countDocuments(documents: DocumentInfo[]): DocumentCounts {
  let ready = 0
  let processing = 0
  let failed = 0
  for (const doc of documents) {
    if (doc.status === 'ready') ready++
    else if (doc.status === 'processing') processing++
    else if (doc.status === 'failed') failed++
  }
  return { total: documents.length, ready, processing, failed }
}

/** Shared document library state lifted to App so header badge, Chat and Documents stay in sync. */
export function useDocuments(): DocumentsState {
  const [documents, setDocuments] = useState<DocumentInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const list = await api.listDocuments()
      setDocuments(list)
      setError(null)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : strings.genericError)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    api
      .listDocuments()
      .then((list) => {
        if (!active) return
        setDocuments(list)
        setError(null)
      })
      .catch((e) => {
        if (!active) return
        setError(e instanceof ApiError ? e.message : strings.genericError)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  // FR-7: while something is being processed, poll so status updates without a manual reload.
  const hasProcessing = documents.some((d) => d.status === 'processing')
  useEffect(() => {
    if (!hasProcessing) return
    const timer = setInterval(() => void refresh(), POLL_MS)
    return () => clearInterval(timer)
  }, [hasProcessing, refresh])

  const counts = useMemo(() => countDocuments(documents), [documents])

  return { documents, counts, loading, error, refresh }
}
