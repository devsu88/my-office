import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'
import { strings } from './strings.it'

const ANSWER = 'Devi pagare 1.830 euro [1].'

const DOCS = [
  {
    id: 7,
    name: 'fattura.pdf',
    mime: 'application/pdf',
    status: 'ready',
    error: null,
    pages: 2,
    created_at: '2026-12-13 09:00:00',
  },
  {
    id: 8,
    name: 'scansione.pdf',
    mime: 'application/pdf',
    status: 'failed',
    error: 'Nessun testo trovato (le scansioni non sono ancora supportate)',
    pages: null,
    created_at: '2026-12-13 09:05:00',
  },
]

const baseResponses: Record<string, unknown> = {
  '/api/health': { status: 'ok', chat: true, embeddings: true },
  '/api/collections': [
    { id: 1, name: 'Generale', is_default: true, documents_total: 2, documents_ready: 1 },
  ],
  '/api/status': {
    chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
    embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
    documents: { ready: 1, processing: 0, failed: 1 },
    last_indexed_at: '2026-12-13T09:00:00.000Z',
    version: '0.1.0',
  },
  '/api/documents': DOCS,
  '/api/conversations': [
    { id: 1, title: 'Quanto devo pagare?', created_at: '', updated_at: '', collection_id: 1 },
  ],
  '/api/conversations?collection_id=1': [
    { id: 1, title: 'Quanto devo pagare?', created_at: '', updated_at: '', collection_id: 1 },
  ],
  '/api/conversations/1': {
    id: 1,
    title: 'Quanto devo pagare?',
    created_at: '',
    updated_at: '',
    messages: [
      { id: 1, role: 'user', content: 'Quanto devo pagare?', citations: [] },
      {
        id: 2,
        role: 'assistant',
        content: ANSWER,
        citations: [
          {
            n: 1,
            document_id: 7,
            document_name: 'fattura.pdf',
            page: 2,
            excerpt: 'Totale: 1.830 euro',
            document_exists: true,
          },
        ],
      },
    ],
  },
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
  fetchMock = vi.fn(async (url: string) =>
    Response.json(baseResponses[url] ?? { detail: 'not found' }),
  )
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function isShown(element: HTMLElement) {
  return element.closest('[hidden]') === null
}

it('keeps the open conversation and the draft question when switching tabs', async () => {
  render(<App />)
  fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
  fireEvent.click(await screen.findByRole('button', { name: 'Quanto devo pagare?' }))
  expect(isShown(await screen.findByText(/Devi pagare 1\.830 euro/))).toBe(true)
  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'E entro quando?' },
  })

  fireEvent.click(screen.getByRole('button', { name: strings.tabDocuments }))
  expect(isShown(await screen.findByRole('heading', { name: strings.tabDocuments }))).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: strings.tabChat }))

  const answer = screen.queryByText(/Devi pagare 1\.830 euro/)
  expect(answer).not.toBeNull()
  expect(isShown(answer!)).toBe(true)
  expect((screen.getByLabelText(strings.questionLabel) as HTMLTextAreaElement).value).toBe(
    'E entro quando?',
  )
})

it('shares one documents fetch and keeps counts consistent between badge panel and Documents view', async () => {
  render(<App />)

  const badge = await screen.findByRole('button', { name: strings.statusBadgeFailed(1) })
  fireEvent.click(badge)
  const panel = screen.getByRole('dialog', { name: strings.statusPanelTitle })
  expect(panel.textContent).toContain(strings.statusDocumentsSummary(1, 0, 1))

  fireEvent.click(screen.getByRole('button', { name: strings.tabDocuments }))
  const docsSection = screen.getByRole('region', { name: strings.tabDocuments })
  expect(await within(docsSection).findByText('fattura.pdf')).toBeTruthy()
  expect(within(docsSection).getByText('scansione.pdf')).toBeTruthy()

  const docCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/documents')
  expect(docCalls).toHaveLength(1)
})

it('shows a degraded alert banner and non-green badge when a local model is down', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/health') {
      return Response.json({ status: 'ok', chat: false, embeddings: true })
    }
    return Response.json(baseResponses[url] ?? { detail: 'not found' })
  })

  render(<App />)

  const badge = await screen.findByRole('button', { name: strings.statusBadgeNotReady })
  expect(badge.className).toContain('status-tone-error')
  expect(screen.getByRole('alert').textContent).toContain(strings.chatDown)
})

it('locks switching active collection from Documents view while Chat is streaming (MO-03)', async () => {
  let releaseStream: () => void = () => {}
  let createdConv = false
  const cols = [
    { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
    { id: 2, name: 'Contratti', is_default: false, documents_total: 1, documents_ready: 1 },
  ]
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/collections') return Response.json(cols)
    if (url === '/api/conversations' && init?.method === 'POST') {
      createdConv = true
      return Response.json({ id: 55, title: null, created_at: '', updated_at: '', collection_id: 1 })
    }
    if (url.startsWith('/api/conversations?collection_id=')) {
      return Response.json(
        createdConv
          ? [{ id: 55, title: 'Domanda?', created_at: '', updated_at: '', collection_id: 1 }]
          : [],
      )
    }
    if (url === '/api/conversations/55/messages') {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: token\ndata: "Testo parziale"\n\n'))
          releaseStream = () => {
            const final = {
              id: 99,
              role: 'assistant',
              kind: 'answer',
              content: 'Risposta completa [1].',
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
    return Response.json(baseResponses[url] ?? { detail: 'not found' })
  })

  render(<App />)
  await screen.findByText(strings.collectionScopeCount('Generale', 1))

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText(strings.streamingAnswering)

  // Switch to Documents tab and try switching collection to Contratti while streaming.
  fireEvent.click(screen.getByRole('button', { name: strings.tabDocuments }))
  const docsSection = screen.getByRole('region', { name: strings.tabDocuments })
  const contrattiFilter = within(docsSection).getByRole('button', {
    name: strings.collectionFilterOption('Contratti', 0),
  })
  expect(contrattiFilter.hasAttribute('disabled')).toBe(true)
  expect(within(docsSection).getByText(strings.streamingCollectionLocked)).toBeTruthy()
  fireEvent.click(contrattiFilter)

  // Returning to Chat still shows Generale active.
  fireEvent.click(screen.getByRole('button', { name: strings.tabChat }))
  expect(screen.getByText(strings.collectionScopeCount('Generale', 1))).toBeTruthy()

  await act(async () => releaseStream())
  await screen.findByText('Risposta completa [1].')
})
