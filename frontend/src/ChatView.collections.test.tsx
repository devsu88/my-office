import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CollectionInfo, DocumentInfo } from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'
import { countDocuments, type DocumentsState } from './useDocuments'

const COLLECTIONS: CollectionInfo[] = [
  { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
  { id: 2, name: 'Contratti', is_default: false, documents_total: 1, documents_ready: 1 },
  { id: 3, name: 'Archivio personale', is_default: false, documents_total: 1, documents_ready: 1 },
]

const DOCS: DocumentInfo[] = [
  {
    id: 10,
    name: 'nota-generale.txt',
    mime: 'text/plain',
    status: 'ready',
    error: null,
    pages: 1,
    created_at: '2026-12-13 09:00:00',
    collection_id: 1,
  },
  {
    id: 20,
    name: 'contratto-alpha.pdf',
    mime: 'application/pdf',
    status: 'ready',
    error: null,
    pages: 4,
    created_at: '2026-12-13 09:05:00',
    collection_id: 2,
  },
  {
    id: 30,
    name: 'appunti-privati.md',
    mime: 'text/markdown',
    status: 'ready',
    error: null,
    pages: 1,
    created_at: '2026-12-13 09:10:00',
    collection_id: 3,
  },
]

function Harness({ initialCollectionId = 1 }: { initialCollectionId?: number }) {
  const [activeId, setActiveId] = useState<number | null>(initialCollectionId)
  const documentsState: DocumentsState = {
    documents: DOCS,
    counts: countDocuments(DOCS),
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
  }
  const collectionsState: CollectionsState = {
    collections: COLLECTIONS,
    activeId,
    defaultId: 1,
    loading: false,
    error: null,
    setActiveId,
    refresh: vi.fn(async () => COLLECTIONS),
    createCollection: vi.fn(async () => COLLECTIONS[0]),
    renameCollection: vi.fn(async () => COLLECTIONS[0]),
    deleteCollection: vi.fn(async () => {}),
  }
  return <ChatView documentsState={documentsState} collectionsState={collectionsState} />
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ChatView collection isolation (ticket B6, FR-26, §4.3)', () => {
  it('isolates conversations, active document chips, scope counts and suggestions per collection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/conversations?collection_id=1') {
          return Response.json([
            { id: 101, title: 'Domanda generale', created_at: '', updated_at: '', collection_id: 1 },
          ])
        }
        if (url === '/api/conversations?collection_id=2') {
          return Response.json([
            { id: 202, title: 'Domanda contratto', created_at: '', updated_at: '', collection_id: 2 },
          ])
        }
        if (url === '/api/conversations?collection_id=3') {
          return Response.json([])
        }
        if (url === '/api/conversations/101') {
          return Response.json({
            id: 101,
            title: 'Domanda generale',
            created_at: '',
            updated_at: '',
            collection_id: 1,
            messages: [
              {
                id: 1,
                role: 'assistant',
                kind: 'answer',
                content: 'Risposta dalla raccolta Generale [1].',
                citations: [],
              },
            ],
          })
        }
        return Response.json([])
      }),
    )

    render(<Harness initialCollectionId={1} />)

    // Collection 1 (Generale): chip, general suggestions, and Generale conversation.
    expect(screen.getByText('nota-generale.txt')).toBeTruthy()
    expect(screen.queryByText('contratto-alpha.pdf')).toBeNull()
    expect(screen.getByRole('button', { name: strings.suggestedQuestions[0] })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    fireEvent.click(await screen.findByRole('button', { name: 'Domanda generale' }))
    await screen.findByText('Risposta dalla raccolta Generale [1].')

    // Switch to Collection 2 (Contratti): previous thread clears, chips & suggestions switch.
    fireEvent.click(screen.getByRole('tab', { name: strings.collectionTabAria('Contratti', 1) }))
    expect(screen.queryByText('Risposta dalla raccolta Generale [1].')).toBeNull()
    expect(screen.getByText('contratto-alpha.pdf')).toBeTruthy()
    expect(screen.queryByText('nota-generale.txt')).toBeNull()
    expect(screen.getByRole('button', { name: strings.suggestedQuestionsContracts[0] })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    expect(await screen.findByRole('button', { name: 'Domanda contratto' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Domanda generale' })).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })

    // Switch to Collection 3 (custom name without domain suggestions): suggestions disappear cleanly.
    fireEvent.click(
      screen.getByRole('tab', { name: strings.collectionTabAria('Archivio personale', 1) }),
    )
    expect(screen.getByText('appunti-privati.md')).toBeTruthy()
    expect(screen.queryByText(strings.suggestedQuestionsLabel)).toBeNull()
  })

  it('creates new conversations inside the active collection and blocks switching while streaming', async () => {
    let releaseStream: () => void = () => {}
    const createBodies: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          createBodies.push(String(init.body ?? ''))
          return Response.json({
            id: 55,
            title: null,
            created_at: '',
            updated_at: '',
            collection_id: 2,
          })
        }
        if (url.startsWith('/api/conversations?collection_id=2')) {
          return Response.json([
            { id: 55, title: 'Recesso?', created_at: '', updated_at: '', collection_id: 2 },
          ])
        }
        if (url === '/api/conversations/55/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('event: token\ndata: "Preavviso"\n\n'))
              releaseStream = () => {
                const final = {
                  id: 99,
                  role: 'assistant',
                  kind: 'answer',
                  content: 'Preavviso di 90 giorni.',
                  citations: [],
                }
                controller.enqueue(
                  new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(final)}\n\n`),
                )
                controller.close()
              }
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    render(<Harness initialCollectionId={2} />)
    fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Recesso?' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))

    await screen.findByText(strings.streamingAnswering)
    expect(createBodies).toEqual([JSON.stringify({ collection_id: 2 })])

    // Trying to switch to Generale while streaming is blocked.
    const generaleTab = screen.getByRole('tab', { name: strings.collectionTabAria('Generale', 1) })
    expect(generaleTab.hasAttribute('disabled')).toBe(true)
    fireEvent.click(generaleTab)
    expect(screen.getByText('contratto-alpha.pdf')).toBeTruthy()

    await act(async () => releaseStream())
    await screen.findByText('Preavviso di 90 giorni.')
    expect(generaleTab.hasAttribute('disabled')).toBe(false)
  })

  it('drops late tokens, final answer, and stale conversation list when active collection changes mid-stream (MO-03)', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    let releaseStaleList: () => void = () => {}
    let listCallsA = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          return Response.json({
            id: 77,
            title: null,
            created_at: '',
            updated_at: '',
            collection_id: 2,
          })
        }
        if (url === '/api/conversations?collection_id=2') {
          listCallsA++
          if (listCallsA > 1) {
            await new Promise<void>((resolve) => {
              releaseStaleList = resolve
            })
          }
          return Response.json([
            { id: 77, title: 'Domanda in Contratti', created_at: '', updated_at: '', collection_id: 2 },
          ])
        }
        if (url === '/api/conversations?collection_id=1') {
          return Response.json([
            { id: 101, title: 'Conversazione Generale', created_at: '', updated_at: '', collection_id: 1 },
          ])
        }
        if (url === '/api/conversations/77/messages') {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              streamController = c
              c.enqueue(new TextEncoder().encode('event: token\ndata: "Token da Contratti"\n\n'))
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json([])
      }),
    )

    let externalSetActive!: (id: number) => void
    function ExternalSwitchHarness() {
      const [activeId, setActiveId] = useState<number | null>(2)
      useEffect(() => {
        externalSetActive = setActiveId
      }, [])
      const documentsState: DocumentsState = {
        documents: DOCS,
        counts: countDocuments(DOCS),
        loading: false,
        error: null,
        refresh: vi.fn(async () => {}),
      }
      const collectionsState: CollectionsState = {
        collections: COLLECTIONS,
        activeId,
        defaultId: 1,
        loading: false,
        error: null,
        setActiveId,
        refresh: vi.fn(async () => COLLECTIONS),
        createCollection: vi.fn(async () => COLLECTIONS[0]),
        renameCollection: vi.fn(async () => COLLECTIONS[0]),
        deleteCollection: vi.fn(async () => {}),
      }
      return <ChatView documentsState={documentsState} collectionsState={collectionsState} />
    }

    render(<ExternalSwitchHarness />)
    fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda A?' } })
    fireEvent.click(screen.getByRole('button', { name: strings.send }))
    await screen.findByText('Token da Contratti')

    // Simulate external collection switch (e.g., from another view) while stream is active.
    await act(async () => externalSetActive(1))
    expect(screen.getByText(strings.collectionScopeCount('Generale', 1))).toBeTruthy()
    expect(screen.queryByText(strings.streamingAnswering)).toBeNull()

    // Late tokens, final answer, and stale list from collection 2 must never contaminate collection 1.
    await act(async () => {
      try {
        streamController.enqueue(new TextEncoder().encode('event: token\ndata: " tardivo"\n\n'))
        streamController.enqueue(
          new TextEncoder().encode(
            `event: final\ndata: ${JSON.stringify({
              id: 88,
              role: 'assistant',
              kind: 'answer',
              content: 'Risposta contaminata da Contratti.',
              citations: [],
            })}\n\n`,
          ),
        )
        streamController.close()
      } catch {
        // stream already cancelled by abort
      }
      releaseStaleList()
    })

    expect(screen.queryByText('Risposta contaminata da Contratti.')).toBeNull()
    expect(screen.queryByText('Token da Contratti')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    const drawer = screen.getByRole('dialog', { name: strings.conversationsLabel })
    expect(await within(drawer).findByRole('button', { name: 'Conversazione Generale' })).toBeTruthy()
    expect(within(drawer).queryByRole('button', { name: 'Domanda in Contratti' })).toBeNull()
  })

  it('associates collection tabs with a labelled tabpanel via aria-controls (MO-17)', () => {
    render(<Harness initialCollectionId={1} />)

    const generaleTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Generale', 1),
    })
    const panelId = generaleTab.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    const tabpanel = screen.getByRole('tabpanel')
    expect(tabpanel.id).toBe(panelId)
    expect(tabpanel.getAttribute('aria-labelledby')).toBe(generaleTab.id)
  })

  it('preserves separate composer drafts per collection (MO-20)', () => {
    render(<Harness initialCollectionId={1} />)

    const textarea = screen.getByLabelText(strings.questionLabel) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Bozza in Generale' } })
    expect(textarea.value).toBe('Bozza in Generale')

    fireEvent.click(screen.getByRole('tab', { name: strings.collectionTabAria('Contratti', 1) }))
    expect(textarea.value).toBe('')

    fireEvent.change(textarea, { target: { value: 'Bozza in Contratti' } })
    expect(textarea.value).toBe('Bozza in Contratti')

    fireEvent.click(screen.getByRole('tab', { name: strings.collectionTabAria('Generale', 1) }))
    expect(textarea.value).toBe('Bozza in Generale')

    fireEvent.click(screen.getByRole('tab', { name: strings.collectionTabAria('Contratti', 1) }))
    expect(textarea.value).toBe('Bozza in Contratti')
  })

  it('preserves separate composer drafts per conversation within a collection (MO-20)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/conversations?collection_id=1') {
          return Response.json([
            { id: 10, title: 'Prima chat', created_at: '', updated_at: '', collection_id: 1 },
            { id: 20, title: 'Seconda chat', created_at: '', updated_at: '', collection_id: 1 },
          ])
        }
        if (url === '/api/conversations/10') {
          return Response.json({
            id: 10,
            title: 'Prima chat',
            created_at: '',
            updated_at: '',
            collection_id: 1,
            messages: [
              { id: 1, role: 'user', kind: 'answer', content: 'Domanda 1', citations: [] },
            ],
          })
        }
        if (url === '/api/conversations/20') {
          return Response.json({
            id: 20,
            title: 'Seconda chat',
            created_at: '',
            updated_at: '',
            collection_id: 1,
            messages: [
              { id: 2, role: 'user', kind: 'answer', content: 'Domanda 2', citations: [] },
            ],
          })
        }
        return Response.json([])
      }),
    )

    render(<Harness initialCollectionId={1} />)
    const textarea = screen.getByLabelText(strings.questionLabel) as HTMLTextAreaElement

    // Open conversation 10 and type a draft
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    const drawer1 = screen.getByRole('dialog', { name: strings.conversationsLabel })
    fireEvent.click(await within(drawer1).findByRole('button', { name: 'Prima chat' }))
    await screen.findByText('Domanda 1')
    fireEvent.change(textarea, { target: { value: 'Bozza chat 10' } })

    // Open conversation 20 and type a different draft
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    const drawer2 = screen.getByRole('dialog', { name: strings.conversationsLabel })
    fireEvent.click(await within(drawer2).findByRole('button', { name: 'Seconda chat' }))
    await screen.findByText('Domanda 2')
    expect(textarea.value).toBe('')
    fireEvent.change(textarea, { target: { value: 'Bozza chat 20' } })

    // Switch back to conversation 10: its draft is restored
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
    const drawer3 = screen.getByRole('dialog', { name: strings.conversationsLabel })
    fireEvent.click(await within(drawer3).findByRole('button', { name: 'Prima chat' }))
    await screen.findByText('Domanda 1')
    expect(textarea.value).toBe('Bozza chat 10')
  })
})
