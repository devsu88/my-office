import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatView from './ChatView'
import { strings } from './strings.it'

function stubConversation(messages: unknown[]) {
  const responses: Record<string, unknown> = {
    '/api/conversations': [{ id: 1, title: 'Test kind', created_at: '', updated_at: '' }],
    '/api/conversations/1': { id: 1, title: 'Test kind', created_at: '', updated_at: '', messages },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => Response.json(responses[url] ?? { detail: 'not found' })),
  )
}

async function openConversation() {
  render(<ChatView />)
  fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
  fireEvent.click(await screen.findByRole('button', { name: 'Test kind' }))
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Message.kind rendering (ticket B4, FR-27, AC-19)', () => {
  it('renders dedicated calm no-answer card driven strictly by kind="no_answer", not by text', async () => {
    stubConversation([
      { id: 1, role: 'user', content: 'Domanda?', citations: [] },
      {
        id: 2,
        role: 'assistant',
        kind: 'no_answer',
        // Arbitrary text proves rendering uses `kind`, never string comparison.
        content: 'Testo di test arbitrario.',
        citations: [],
      },
    ])
    await openConversation()

    await screen.findByText('Testo di test arbitrario.')
    expect(screen.getByText(strings.noAnswerEyebrow)).toBeTruthy()
    expect(screen.getByText(strings.noAnswerHint)).toBeTruthy()
    expect(document.querySelector('.message.assistant.is-no-answer')).not.toBeNull()
    expect(document.querySelectorAll('.source-list-card')).toHaveLength(0)
  })

  it('does not trigger no-answer UI by string matching on legacy messages without kind', async () => {
    stubConversation([
      { id: 1, role: 'user', content: 'Domanda?', citations: [] },
      {
        id: 2,
        role: 'assistant',
        kind: null,
        content: 'Non ho trovato la risposta nei tuoi documenti.',
        citations: [],
      },
    ])
    await openConversation()

    await screen.findByText('Non ho trovato la risposta nei tuoi documenti.')
    expect(screen.queryByText(strings.noAnswerEyebrow)).toBeNull()
    expect(screen.queryByText(strings.noAnswerHint)).toBeNull()
    expect(document.querySelector('.message.assistant.is-no-answer')).toBeNull()
  })

  it('keeps legacy messages with citations working as normal cited answers', async () => {
    stubConversation([
      { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
      {
        id: 2,
        role: 'assistant',
        content: 'Dura 24 mesi [1].',
        citations: [
          {
            n: 1,
            document_id: 10,
            document_name: 'contratto.pdf',
            page: 2,
            excerpt: 'Durata 24 mesi.',
            document_exists: true,
          },
        ],
      },
    ])
    await openConversation()

    await screen.findByText(/Dura 24 mesi/)
    expect(document.querySelectorAll('.source-list-card')).toHaveLength(1)
    expect(screen.queryByText(strings.noAnswerHint)).toBeNull()
  })
})
