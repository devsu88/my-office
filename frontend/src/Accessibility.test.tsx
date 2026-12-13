import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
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
