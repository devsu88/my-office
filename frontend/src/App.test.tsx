import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import App from './App'

const ANSWER = 'Devi pagare 1.830 euro [1].'

const responses: Record<string, unknown> = {
  '/api/health': { status: 'ok', chat: true, embeddings: true },
  '/api/documents': [],
  '/api/conversations': [
    { id: 1, title: 'Quanto devo pagare?', created_at: '', updated_at: '' },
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

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => Response.json(responses[url] ?? { detail: 'not found' })),
  )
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
  fireEvent.click(await screen.findByRole('button', { name: 'Quanto devo pagare?' }))
  expect(isShown(await screen.findByText(ANSWER))).toBe(true)
  fireEvent.change(screen.getByLabelText('La tua domanda'), {
    target: { value: 'E entro quando?' },
  })

  fireEvent.click(screen.getByRole('button', { name: 'Documenti' }))
  expect(isShown(await screen.findByRole('heading', { name: 'Documenti' }))).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }))

  const answer = screen.queryByText(ANSWER)
  expect(answer).not.toBeNull()
  expect(isShown(answer!)).toBe(true)
  expect((screen.getByLabelText('La tua domanda') as HTMLTextAreaElement).value).toBe(
    'E entro quando?',
  )
})
