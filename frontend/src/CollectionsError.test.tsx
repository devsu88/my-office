import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { strings } from './strings.it'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const DOCS = [
  {
    id: 1,
    name: 'contratto.pdf',
    mime: 'application/pdf',
    status: 'ready',
    error: null,
    pages: 2,
    created_at: '2026-12-13 09:00:00',
    collection_id: 1,
  },
]

const COLLECTIONS = [
  { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
]

describe('Collections loading & error handling (MO-05)', () => {
  it('shows explicit loading state and blocks ask & upload while /api/collections is pending', async () => {
    let resolveCollections!: (res: Response) => void
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/collections') {
        return new Promise<Response>((resolve) => {
          resolveCollections = resolve
        })
      }
      if (url === '/api/health') return Response.json({ status: 'ok', chat: true, embeddings: true })
      if (url === '/api/documents') return Response.json(DOCS)
      if (url === '/api/status') {
        return Response.json({
          chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
          embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
          documents: { ready: 1, processing: 0, failed: 0 },
          last_indexed_at: null,
          version: '0.1.0',
        })
      }
      return Response.json([])
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<App />)
    await act(async () => {
      await Promise.resolve()
    })

    // Must never pretend scope is "Tutti i documenti" while collections are still loading.
    expect(screen.queryByText(/Tutti i documenti/)).toBeNull()
    expect(screen.getByLabelText(strings.questionLabel).hasAttribute('disabled')).toBe(true)
    expect(screen.getByRole('button', { name: strings.send }).hasAttribute('disabled')).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: strings.tabDocuments }))
    const docsSection = screen.getByRole('region', { name: strings.tabDocuments })
    expect(within(docsSection).getByLabelText(strings.uploadLabel).hasAttribute('disabled')).toBe(
      true,
    )

    await act(async () => {
      resolveCollections(Response.json(COLLECTIONS))
    })

    fireEvent.click(screen.getByRole('button', { name: strings.tabChat }))
    await screen.findByText(strings.collectionScopeCount('Generale', 1))
    expect(screen.getByLabelText(strings.questionLabel).hasAttribute('disabled')).toBe(false)
  })

  it.each([
    ['HTTP 500', () => Promise.resolve(Response.json({ detail: 'Errore interno' }, { status: 500 }))],
    ['aborted request', () => Promise.reject(new DOMException('Aborted', 'AbortError'))],
  ])(
    'surfaces error, blocks ask & upload, and recovers on retry when /api/collections fails (%s)',
    async (_label, makeFailure) => {
      let shouldFail = true
      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/collections') {
          if (shouldFail) return makeFailure()
          return Response.json(COLLECTIONS)
        }
        if (url === '/api/health') {
          return Response.json({ status: 'ok', chat: true, embeddings: true })
        }
        if (url === '/api/documents' && (!init?.method || init.method === 'GET')) {
          return Response.json(DOCS)
        }
        if (url === '/api/status') {
          return Response.json({
            chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
            embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
            documents: { ready: 1, processing: 0, failed: 0 },
            last_indexed_at: null,
            version: '0.1.0',
          })
        }
        return Response.json([])
      })
      vi.stubGlobal('fetch', fetchMock)

      render(<App />)

      // Chat must show a visible alert and must not show "Tutti i documenti".
      const chatSection = screen.getByRole('region', { name: strings.tabChat }).closest('.chat-layout')!
      await within(chatSection as HTMLElement).findByRole('alert')
      expect(screen.queryByText(/Tutti i documenti/)).toBeNull()
      expect(screen.getByLabelText(strings.questionLabel).hasAttribute('disabled')).toBe(true)
      expect(screen.getByRole('button', { name: strings.send }).hasAttribute('disabled')).toBe(true)

      // Documents view must also show an alert/retry and block upload + drop.
      fireEvent.click(screen.getByRole('button', { name: strings.tabDocuments }))
      const docsSection = screen.getByRole('region', { name: strings.tabDocuments })
      expect(within(docsSection).getByRole('alert').textContent).toMatch(
        /Errore interno|raccolt|contattare/i,
      )
      const fileInput = within(docsSection).getByLabelText(strings.uploadLabel)
      expect(fileInput.hasAttribute('disabled')).toBe(true)

      const dropzone = docsSection.querySelector('.upload') as HTMLElement
      const file = new File(['abc'], 'nuovo.txt', { type: 'text/plain' })
      fireEvent.drop(dropzone, { dataTransfer: { files: [file] } })

      const postCalls = fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST',
      )
      expect(postCalls).toHaveLength(0)

      // Retry succeeds and unlocks both views.
      shouldFail = false
      const retryBtn = within(docsSection).getByRole('button', { name: strings.retry })
      fireEvent.click(retryBtn)

      await within(docsSection).findByRole('button', {
        name: strings.collectionFilterOption('Generale', 1),
      })
      expect(within(docsSection).getByLabelText(strings.uploadLabel).hasAttribute('disabled')).toBe(
        false,
      )

      fireEvent.click(screen.getByRole('button', { name: strings.tabChat }))
      await screen.findByText(strings.collectionScopeCount('Generale', 1))
      expect(screen.getByLabelText(strings.questionLabel).hasAttribute('disabled')).toBe(false)
    },
  )
})
