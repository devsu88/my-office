import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import ChatView from './ChatView'
import CollectionSelector from './CollectionSelector'
import DocumentsView from './DocumentsView'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'
import { countDocuments } from './useDocuments'
import type { CollectionInfo, DocumentInfo } from './api'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const DOCS: DocumentInfo[] = [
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

const COLLECTIONS: CollectionInfo[] = [
  { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
  { id: 2, name: 'Contratti', is_default: false, documents_total: 0, documents_ready: 0 },
]

describe('Modal background inert and predictable post-action focus (MO-14)', () => {
  it('marks background inert while drawer or nested ConfirmDialog is open in App and restores on close', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/health') return Response.json({ status: 'ok', chat: true, embeddings: true })
        if (url === '/api/collections') return Response.json(COLLECTIONS)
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
        if (url.startsWith('/api/conversations?')) {
          return Response.json([
            { id: 10, title: 'Prima conv', created_at: '', updated_at: '', collection_id: 1 },
          ])
        }
        if (url === '/api/conversations/10' && init?.method === 'DELETE') {
          return new Response(null, { status: 204 })
        }
        return Response.json([])
      }),
    )

    render(<App />)
    await screen.findByText(strings.collectionScopeCount('Generale', 1))

    const header = document.querySelector<HTMLElement>('.app-header')!
    const chatColumn = document.querySelector<HTMLElement>('.chat-column')!
    expect(header.hasAttribute('inert')).toBe(false)
    expect(chatColumn.hasAttribute('inert')).toBe(false)

    // Open ConversationDrawer -> header and chat-column become inert.
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    const drawer = screen.getByRole('dialog', { name: strings.conversationsLabel })
    expect(header.hasAttribute('inert')).toBe(true)
    expect(header.getAttribute('aria-hidden')).toBe('true')
    expect(chatColumn.hasAttribute('inert')).toBe(true)

    // Open nested ConfirmDialog -> drawer shell also becomes inert while ConfirmDialog is open.
    const delBtn = await within(drawer).findByRole('button', {
      name: strings.deleteConversation('Prima conv'),
    })
    fireEvent.click(delBtn)
    const alertDialog = screen.getByRole('alertdialog', { name: strings.deleteConversationTitle })
    expect(drawer.closest('.drawer-shell')?.hasAttribute('inert')).toBe(true)
    expect(header.hasAttribute('inert')).toBe(true)

    // Confirm delete -> dialog closes, drawer stays open & interactive, focus lands in drawer (not body).
    fireEvent.click(within(alertDialog).getByRole('button', { name: strings.delete }))
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(drawer.closest('.drawer-shell')?.hasAttribute('inert')).toBe(false)
    expect(header.hasAttribute('inert')).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
    expect(drawer.contains(document.activeElement)).toBe(true)

    // Close drawer -> background is fully restored.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(header.hasAttribute('inert')).toBe(false)
    expect(header.hasAttribute('aria-hidden')).toBe(false)
    expect(chatColumn.hasAttribute('inert')).toBe(false)
  })

  it('restores focus to search input on clear-search and to valid control on document delete', async () => {
    let docs = [...DOCS]
    const refresh = vi.fn(async () => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === 'DELETE') {
          docs = []
          return new Response(null, { status: 204 })
        }
        return Response.json(docs)
      }),
    )

    const { rerender } = render(
      <DocumentsView
        documentsState={{
          documents: docs,
          counts: countDocuments(docs),
          loading: false,
          error: null,
          refresh,
        }}
      />,
    )

    // Clear search returns focus to search input instead of document.body.
    const search = screen.getByLabelText<HTMLInputElement>(strings.documentsSearchLabel)
    fireEvent.change(search, { target: { value: 'contratto' } })
    const clearBtn = screen.getByRole('button', { name: strings.documentsSearchClear })
    clearBtn.focus()
    fireEvent.click(clearBtn)
    expect(search.value).toBe('')
    expect(document.activeElement).toBe(search)

    // Delete last document returns focus to a valid control in DocumentsView, never document.body.
    fireEvent.click(screen.getByRole('button', { name: strings.deleteDocument('contratto.pdf') }))
    const dialog = screen.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: strings.delete }))
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    rerender(
      <DocumentsView
        documentsState={{
          documents: docs,
          counts: countDocuments(docs),
          loading: false,
          error: null,
          refresh,
        }}
      />,
    )
    expect(document.activeElement).not.toBe(document.body)
  })

  it('moves focus to default collection tab after deleting a custom collection', async () => {
    let cols = [...COLLECTIONS]
    let activeId = 2
    const deleteCollection = vi.fn(async () => {
      cols = [COLLECTIONS[0]]
      activeId = 1
    })
    const state = (): CollectionsState => ({
      collections: cols,
      activeId,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId: vi.fn(),
      refresh: vi.fn(async () => cols),
      createCollection: vi.fn(async () => cols[0]),
      renameCollection: vi.fn(async () => cols[0]),
      deleteCollection,
    })

    const { rerender } = render(
      <CollectionSelector
        collectionsState={state()}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: strings.deleteCollection }))
    const dialog = screen.getByRole('alertdialog', { name: strings.deleteCollectionTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: strings.delete }))
    await vi.waitFor(() => expect(deleteCollection).toHaveBeenCalledWith(2))

    rerender(
      <CollectionSelector
        collectionsState={state()}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )
    const generaleTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Generale', 1),
    })
    expect(document.activeElement).toBe(generaleTab)
  })
})

describe('Live-region announcements (MO-21)', () => {
  it('announces final answer completion and stop in a polite live region without announcing streaming tokens', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({
            id: 51,
            title: null,
            created_at: '',
            updated_at: '',
            collection_id: 1,
          })
        }
        if (url === '/api/conversations/51/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              streamController = c
              c.enqueue(new TextEncoder().encode('event: token\ndata: "Parola "\n\n'))
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        if (url === '/api/conversations/51/stop') {
          return new Response(null, { status: 204 })
        }
        return Response.json([])
      }),
    )

    render(
      <ChatView
        documentsState={{
          documents: DOCS,
          counts: countDocuments(DOCS),
          loading: false,
          error: null,
          refresh: vi.fn(async () => {}),
        }}
      />,
    )

    fireEvent.change(screen.getByLabelText(strings.questionLabel), {
      target: { value: 'Cosa dice il contratto?' },
    })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText('Parola')

    // Intermediate streaming tokens must NOT be announced in any polite live region.
    const politeNodes = Array.from(document.querySelectorAll('[aria-live="polite"]'))
    expect(politeNodes.some((el) => (el.textContent ?? '').includes('Parola'))).toBe(false)

    // Final completion must produce a polite status announcement.
    await act(async () => {
      streamController.enqueue(
        new TextEncoder().encode(
          `event: final\ndata: ${JSON.stringify({
            id: 99,
            role: 'assistant',
            kind: 'answer',
            content: 'Risposta completa [1].',
            citations: [
              {
                n: 1,
                document_id: 1,
                document_name: 'contratto.pdf',
                page: 1,
                excerpt: 'Estratto.',
              },
            ],
          })}\n\n`,
        ),
      )
      streamController.close()
    })

    await screen.findByText('contratto.pdf')
    const statusRegions = screen.queryAllByRole('status')
    const announcement = statusRegions.find(
      (el) =>
        el.getAttribute('aria-live') === 'polite' &&
        /risposta/i.test(el.textContent ?? '') &&
        /1/.test(el.textContent ?? ''),
    )
    expect(announcement).toBeTruthy()
  })

  it('announces document stage transitions in a polite live region without firing on initial render', () => {
    const processingDoc: DocumentInfo = {
      ...DOCS[0],
      status: 'processing',
      stage: 'reading',
    }
    const readyDoc: DocumentInfo = {
      ...DOCS[0],
      status: 'ready',
      stage: 'done',
    }
    const failedDoc: DocumentInfo = {
      ...DOCS[0],
      status: 'failed',
      stage: 'error',
      error: 'PDF danneggiato',
    }

    const refresh = vi.fn(async () => {})
    const { rerender } = render(
      <DocumentsView
        documentsState={{
          documents: [processingDoc],
          counts: countDocuments([processingDoc]),
          loading: false,
          error: null,
          refresh,
        }}
      />,
    )

    // No transition announcement on initial snapshot.
    const initialPolite = Array.from(document.querySelectorAll('[role="status"][aria-live="polite"]'))
    expect(initialPolite.some((el) => (el.textContent ?? '').includes('contratto.pdf'))).toBe(false)

    rerender(
      <DocumentsView
        documentsState={{
          documents: [readyDoc],
          counts: countDocuments([readyDoc]),
          loading: false,
          error: null,
          refresh,
        }}
      />,
    )

    const readyAnnouncement = screen
      .getAllByRole('status')
      .find(
        (el) =>
          el.getAttribute('aria-live') === 'polite' &&
          (el.textContent ?? '').includes('contratto.pdf') &&
          (el.textContent ?? '').includes(strings.status.ready),
      )
    expect(readyAnnouncement).toBeTruthy()

    rerender(
      <DocumentsView
        documentsState={{
          documents: [failedDoc],
          counts: countDocuments([failedDoc]),
          loading: false,
          error: null,
          refresh,
        }}
      />,
    )

    const failedAnnouncement = screen
      .getAllByRole('status')
      .find(
        (el) =>
          el.getAttribute('aria-live') === 'polite' &&
          (el.textContent ?? '').includes('contratto.pdf') &&
          (el.textContent ?? '').includes(strings.status.failed),
      )
    expect(failedAnnouncement).toBeTruthy()
  })
})
