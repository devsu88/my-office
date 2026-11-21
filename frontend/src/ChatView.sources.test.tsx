import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChatView from './ChatView'
import { strings } from './strings.it'

const cite = (n: number, name: string, page: number, excerpt: string, exists = true) => ({
  n,
  document_id: n * 10,
  document_name: name,
  page,
  excerpt,
  document_exists: exists,
})

function stubConversation(messages: unknown[]) {
  const responses: Record<string, unknown> = {
    '/api/conversations': [{ id: 1, title: 'Contratto', created_at: '', updated_at: '' }],
    '/api/conversations/1': { id: 1, title: 'Contratto', created_at: '', updated_at: '', messages },
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => Response.json(responses[url] ?? { detail: 'not found' })),
  )
}

const TWO_ANSWERS = [
  { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
  {
    id: 2,
    role: 'assistant',
    content: 'Dura 24 mesi [1].',
    citations: [cite(1, 'contratto.pdf', 2, 'Art. 3 - Durata. 24 mesi.')],
  },
  { id: 3, role: 'user', content: 'E il recesso?', citations: [] },
  {
    id: 4,
    role: 'assistant',
    content: 'Preavviso di 90 giorni [1].',
    citations: [cite(1, 'contratto.pdf', 3, 'Art. 4 - Recesso. 90 giorni.')],
  },
]

async function openConversation() {
  render(<ChatView />)
  fireEvent.click(await screen.findByRole('button', { name: 'Contratto' }))
  await screen.findByText('Dura 24 mesi [1].')
  return screen.getByRole('complementary', { name: strings.sourcePanel })
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows the first source of the latest answer in the source panel', async () => {
  stubConversation(TWO_ANSWERS)
  const panel = await openConversation()

  expect(within(panel).getByText('Art. 4 - Recesso. 90 giorni.')).toBeTruthy()
  expect(within(panel).getByText('contratto.pdf')).toBeTruthy()
  expect(within(panel).getByText(strings.page(3))).toBeTruthy()
  const open = within(panel).getByRole('link', { name: strings.openFileAtPage(3) })
  expect(open.getAttribute('href')).toBe('/api/documents/10/file#page=3')
})

it('a plain click on another chip selects its source instead of leaving the page', async () => {
  stubConversation(TWO_ANSWERS)
  const panel = await openConversation()
  const chips = screen.getAllByRole('link', { name: /^\[1\] contratto\.pdf/ })
  expect(chips).toHaveLength(2)

  const notPrevented = fireEvent.click(chips[0])

  expect(notPrevented).toBe(false) // preventDefault: no new tab
  expect(within(panel).getByText('Art. 3 - Durata. 24 mesi.')).toBeTruthy()
  expect(within(panel).queryByText('Art. 4 - Recesso. 90 giorni.')).toBeNull()
  expect(chips[0].getAttribute('aria-current')).toBe('true')
  expect(chips[1].getAttribute('aria-current')).toBeNull()
})

it('a modified click still opens the file the way a link does', async () => {
  stubConversation(TWO_ANSWERS)
  const panel = await openConversation()
  const chips = screen.getAllByRole('link', { name: /^\[1\] contratto\.pdf/ })

  const notPrevented = fireEvent.click(chips[0], { ctrlKey: true })

  expect(notPrevented).toBe(true)
  expect(within(panel).getByText('Art. 4 - Recesso. 90 giorni.')).toBeTruthy()
})

it('says where sources will appear while no answer has any', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
    { id: 2, role: 'assistant', content: strings.thinking, citations: [] },
  ])
  render(<ChatView />)
  fireEvent.click(await screen.findByRole('button', { name: 'Contratto' }))
  const panel = await screen.findByRole('complementary', { name: strings.sourcePanel })

  expect(within(panel).getByText(strings.sourcePanelEmpty)).toBeTruthy()
})

it('shows a deleted document with its excerpt and without a link to the file', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [cite(1, 'vecchio.pdf', 1, 'Durata: 24 mesi.', false)],
    },
  ])
  const panel = await openConversation()

  expect(within(panel).getByText('Durata: 24 mesi.')).toBeTruthy()
  expect(within(panel).getByText(strings.documentDeleted)).toBeTruthy()
  expect(within(panel).queryByRole('link')).toBeNull()
})
