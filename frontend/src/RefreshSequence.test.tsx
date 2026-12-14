import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { strings } from './strings.it'
import { useCollections } from './useCollections'
import { useDocuments } from './useDocuments'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Out-of-order concurrent refresh sequencing (MO-15)', () => {
  it('discards stale useDocuments responses that resolve after a newer refresh', async () => {
    let call = 0
    let resolveFirst!: (res: Response) => void
    let resolveSecond!: (res: Response) => void

    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        call++
        if (call === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve
          })
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve
        })
      }),
    )

    const { result } = renderHook(() => useDocuments())

    let p2!: Promise<void>
    act(() => {
      p2 = result.current.refresh()
    })

    await act(async () => {
      resolveSecond(
        Response.json([
          {
            id: 2,
            name: 'nuovo.pdf',
            mime: 'application/pdf',
            status: 'ready',
            error: null,
            pages: 1,
            created_at: '',
          },
        ]),
      )
      await p2
    })
    expect(result.current.documents.map((d) => d.name)).toEqual(['nuovo.pdf'])

    // Stale initial response arrives last and must NOT overwrite newer data.
    await act(async () => {
      resolveFirst(
        Response.json([
          {
            id: 1,
            name: 'vecchio.pdf',
            mime: 'application/pdf',
            status: 'ready',
            error: null,
            pages: 1,
            created_at: '',
          },
        ]),
      )
      await Promise.resolve()
    })
    expect(result.current.documents.map((d) => d.name)).toEqual(['nuovo.pdf'])
  })

  it('discards stale useCollections responses that resolve after a newer refresh', async () => {
    let call = 0
    let resolveFirst!: (res: Response) => void
    let resolveSecond!: (res: Response) => void

    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        call++
        if (call === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve
          })
        }
        return new Promise<Response>((resolve) => {
          resolveSecond = resolve
        })
      }),
    )

    const { result } = renderHook(() => useCollections())

    let p2!: Promise<unknown>
    act(() => {
      p2 = result.current.refresh()
    })

    await act(async () => {
      resolveSecond(
        Response.json([
          { id: 1, name: 'Generale', is_default: true, documents_total: 2, documents_ready: 2 },
          { id: 2, name: 'Nuova', is_default: false, documents_total: 0, documents_ready: 0 },
        ]),
      )
      await p2
    })
    expect(result.current.collections.map((c) => c.name)).toEqual(['Generale', 'Nuova'])

    await act(async () => {
      resolveFirst(
        Response.json([
          { id: 1, name: 'Generale', is_default: true, documents_total: 0, documents_ready: 0 },
        ]),
      )
      await Promise.resolve()
    })
    expect(result.current.collections.map((c) => c.name)).toEqual(['Generale', 'Nuova'])
  })

  it('discards out-of-order App health and status responses across polling intervals', async () => {
    vi.useFakeTimers()
    let healthCall = 0
    let statusCall = 0
    let resolveSlowHealth!: (res: Response) => void
    let resolveSlowStatus!: (res: Response) => void

    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/health') {
          healthCall++
          if (healthCall === 1) {
            return new Promise<Response>((resolve) => {
              resolveSlowHealth = resolve
            })
          }
          return Promise.resolve(Response.json({ status: 'ok', chat: true, embeddings: true }))
        }
        if (url === '/api/status') {
          statusCall++
          if (statusCall === 1) {
            return new Promise<Response>((resolve) => {
              resolveSlowStatus = resolve
            })
          }
          return Promise.resolve(
            Response.json({
              chat_model: 'Modello-Nuovo.gguf',
              embedding_model: 'Embed.gguf',
              documents: { ready: 1, processing: 0, failed: 0 },
              last_indexed_at: null,
              version: '0.2.0',
            }),
          )
        }
        if (url === '/api/collections') {
          return Promise.resolve(
            Response.json([
              { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
            ]),
          )
        }
        if (url === '/api/documents') {
          return Promise.resolve(
            Response.json([
              {
                id: 1,
                name: 'doc.pdf',
                mime: 'application/pdf',
                status: 'ready',
                error: null,
                pages: 1,
                created_at: '',
                collection_id: 1,
              },
            ]),
          )
        }
        return Promise.resolve(Response.json([]))
      }),
    )

    render(<App />)

    // Trigger second health/status poll at 10s which resolves immediately as healthy + v0.2.0.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500)
    })

    expect(screen.getByRole('button', { name: strings.statusBadgeHealthy })).toBeTruthy()

    // Stale first poll resolves late with degraded chat=false and old v0.1.0 -> must be ignored.
    await act(async () => {
      resolveSlowHealth(Response.json({ status: 'ok', chat: false, embeddings: true }))
      resolveSlowStatus(
        Response.json({
          chat_model: 'Modello-Vecchio.gguf',
          embedding_model: 'Embed.gguf',
          documents: { ready: 0, processing: 0, failed: 0 },
          last_indexed_at: null,
          version: '0.1.0',
        }),
      )
      await Promise.resolve()
    })

    expect(screen.getByRole('button', { name: strings.statusBadgeHealthy })).toBeTruthy()
    expect(screen.queryByRole('button', { name: strings.statusBadgeNotReady })).toBeNull()
  })
})
