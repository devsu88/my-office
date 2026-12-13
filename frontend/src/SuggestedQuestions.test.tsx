import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DocumentInfo } from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'
import { countDocuments, type DocumentsState } from './useDocuments'

function makeDoc(id: number, name: string, status: DocumentInfo['status']): DocumentInfo {
  return {
    id,
    name,
    mime: 'application/pdf',
    status,
    error: status === 'failed' ? 'Nessun testo trovato' : null,
    pages: status === 'ready' ? 2 : null,
    created_at: '2026-12-13 09:00:00',
  }
}

function makeState(documents: DocumentInfo[], loading = false): DocumentsState {
  return {
    documents,
    counts: countDocuments(documents),
    loading,
    error: null,
    refresh: vi.fn(async () => {}),
  }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('SuggestedQuestions (ticket A3, §4.4)', () => {
  it.each<[string, DocumentInfo[], boolean]>([
    ['no documents', [], false],
    ['only processing documents', [makeDoc(1, 'a.pdf', 'processing')], false],
    ['only failed documents', [makeDoc(2, 'b.pdf', 'failed')], false],
    ['processing and failed documents', [makeDoc(1, 'a.pdf', 'processing'), makeDoc(2, 'b.pdf', 'failed')], false],
    ['documents still loading', [makeDoc(1, 'a.pdf', 'ready')], true],
  ])('stays hidden when %s', (_label, docs, loading) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json([])))
    render(<ChatView documentsState={makeState(docs, loading)} />)
    for (const q of strings.suggestedQuestions) {
      expect(screen.queryByRole('button', { name: q })).toBeNull()
    }
  })

  it('shows suggestions with >= 1 ready document and sends the exact clicked question', async () => {
    const sentBodies: string[] = []
    const list: Array<{ id: number; title: string | null; created_at: string; updated_at: string }> =
      []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/conversations' && init?.method === 'POST') {
          const created = { id: 10, title: null, created_at: '', updated_at: '' }
          list.unshift(created)
          return Response.json(created)
        }
        if (url === '/api/conversations') return Response.json(list)
        if (url === '/api/conversations/10/messages') {
          sentBodies.push(String(init?.body ?? ''))
          const final = {
            id: 20,
            role: 'assistant',
            content: 'Pagamento a 60 giorni [1].',
            citations: [],
          }
          const sse = `event: final\ndata: ${JSON.stringify(final)}\n\n`
          return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        return Response.json({})
      }),
    )

    render(<ChatView documentsState={makeState([makeDoc(1, 'contratto.pdf', 'ready')])} />)
    const target = strings.suggestedQuestions[0]
    const button = screen.getByRole('button', { name: target })
    fireEvent.click(button)

    await screen.findByText('Pagamento a 60 giorni [1].')
    expect(sentBodies).toEqual([JSON.stringify({ question: target })])
    expect(screen.queryByRole('button', { name: target })).toBeNull()
  })
})
