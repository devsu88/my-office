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

function openDrawer() {
  const trigger = screen.getByRole('button', { name: strings.conversationsButton })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
}

async function openConversation() {
  render(<ChatView />)
  openDrawer()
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
  openDrawer()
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

it('follows a new answer: a source picked earlier is dropped', async () => {
  const finalAnswer = {
    id: 9,
    role: 'assistant',
    content: 'Risposta nuova [1].',
    citations: [cite(1, 'nuovo.pdf', 1, 'Testo del documento nuovo.')],
  }
  const base = {
    '/api/conversations': [{ id: 1, title: 'Contratto', created_at: '', updated_at: '' }],
    '/api/conversations/1': { id: 1, title: 'Contratto', created_at: '', updated_at: '', messages: TWO_ANSWERS },
  } as Record<string, unknown>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/conversations/1/messages') {
        const sse = `event: final\ndata: ${JSON.stringify(finalAnswer)}\n\n`
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json(base[url] ?? { detail: 'not found' })
    }),
  )
  const panel = await openConversation()
  fireEvent.click(screen.getAllByRole('link', { name: /^\[1\] contratto\.pdf/ })[0])
  expect(within(panel).getByText('Art. 3 - Durata. 24 mesi.')).toBeTruthy()

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  expect(await within(panel).findByText('Testo del documento nuovo.')).toBeTruthy()
})

it('opening another conversation drops the picked source, even if its ids match', async () => {
  const other = [
    { id: 2, role: 'assistant', content: 'Altra risposta A [1].', citations: [cite(1, 'a.pdf', 1, 'Testo A.')] },
    { id: 4, role: 'assistant', content: 'Altra risposta B [1].', citations: [cite(1, 'b.pdf', 1, 'Testo B.')] },
  ]
  const responses: Record<string, unknown> = {
    '/api/conversations': [
      { id: 1, title: 'Contratto', created_at: '', updated_at: '' },
      { id: 2, title: 'Altra', created_at: '', updated_at: '' },
    ],
    '/api/conversations/1': { id: 1, title: 'Contratto', created_at: '', updated_at: '', messages: TWO_ANSWERS },
    '/api/conversations/2': { id: 2, title: 'Altra', created_at: '', updated_at: '', messages: other },
  }
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(responses[url] ?? {})))
  const panel = await openConversation()
  fireEvent.click(screen.getAllByRole('link', { name: /^\[1\] contratto\.pdf/ })[0]) // message 2

  openDrawer()
  fireEvent.click(screen.getByRole('button', { name: 'Altra' }))
  await screen.findByText('Altra risposta A [1].')

  // Message 2, citation 1 is "Testo A." in this conversation too: the pick must not survive.
  expect(within(panel).getByText('Testo B.')).toBeTruthy()
})

it('announces a change of source to screen readers', async () => {
  stubConversation(TWO_ANSWERS)
  const panel = await openConversation()

  expect(panel.querySelector('[aria-live="polite"]')).not.toBeNull()
  expect(panel.getAttribute('aria-label')).toBeNull() // named by its heading, not twice
  expect(panel.getAttribute('aria-labelledby')).toBeTruthy()
})

// --- supporting sentences marked inside the passage (FR-22) ------------------------------------

const PASSAGE = 'Art. 3 - Durata. 24 mesi. Art. 4 - Recesso. Preavviso di 90 giorni.'
const RECESSO: [number, number] = [PASSAGE.indexOf('Art. 4'), PASSAGE.length]

it('marks the supporting sentence inside the passage', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quale preavviso?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [{ ...cite(1, 'contratto.pdf', 2, PASSAGE), spans: [RECESSO] }],
    },
  ])
  const panel = await openConversation()

  const marks = panel.querySelectorAll('mark')
  expect([...marks].map((m) => m.textContent)).toEqual(['Art. 4 - Recesso. Preavviso di 90 giorni.'])
  expect(panel.textContent).toContain(PASSAGE) // the whole passage stays readable around the mark
})

it('marks nothing when the passage has no supporting sentence', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quale preavviso?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [cite(1, 'contratto.pdf', 2, PASSAGE)], // no spans: older message
    },
  ])
  const panel = await openConversation()

  expect(panel.querySelectorAll('mark')).toHaveLength(0)
  expect(within(panel).getByText(PASSAGE)).toBeTruthy()
})

it('marks the sentence when the highlights arrive after the answer', async () => {
  const finalAnswer = {
    id: 9,
    role: 'assistant',
    content: 'Risposta nuova [1].',
    citations: [cite(1, 'nuovo.pdf', 1, PASSAGE)],
  }
  const highlights = { message_id: 9, spans: { '1': [RECESSO] } }
  const base = {
    '/api/conversations': [{ id: 1, title: 'Contratto', created_at: '', updated_at: '' }],
    '/api/conversations/1': { id: 1, title: 'Contratto', created_at: '', updated_at: '', messages: TWO_ANSWERS },
  } as Record<string, unknown>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/conversations/1/messages') {
        const sse =
          `event: final\ndata: ${JSON.stringify(finalAnswer)}\n\n` +
          `event: highlights\ndata: ${JSON.stringify(highlights)}\n\n`
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json(base[url] ?? { detail: 'not found' })
    }),
  )
  const panel = await openConversation()

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  await vi.waitFor(() => expect(panel.querySelectorAll('mark')).toHaveLength(1))
  expect(panel.querySelector('mark')?.textContent).toBe('Art. 4 - Recesso. Preavviso di 90 giorni.')
})

it('ignores highlights for a message that is no longer in the thread', async () => {
  const finalAnswer = {
    id: 9,
    role: 'assistant',
    content: 'Risposta nuova [1].',
    citations: [cite(1, 'nuovo.pdf', 1, PASSAGE)],
  }
  const stale = { message_id: 77, spans: { '1': [RECESSO] } }
  const base = {
    '/api/conversations': [{ id: 1, title: 'Contratto', created_at: '', updated_at: '' }],
    '/api/conversations/1': { id: 1, title: 'Contratto', created_at: '', updated_at: '', messages: TWO_ANSWERS },
  } as Record<string, unknown>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/conversations/1/messages') {
        const sse =
          `event: final\ndata: ${JSON.stringify(finalAnswer)}\n\n` +
          `event: highlights\ndata: ${JSON.stringify(stale)}\n\n`
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json(base[url] ?? { detail: 'not found' })
    }),
  )
  const panel = await openConversation()

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  expect(await within(panel).findByText(PASSAGE)).toBeTruthy() // the new answer's passage, unmarked
  expect(panel.querySelectorAll('mark')).toHaveLength(0)
})

// --- review fixes -----------------------------------------------------------------------------

it('labels the passage as the cited source', async () => {
  stubConversation(TWO_ANSWERS)
  const panel = await openConversation()

  expect(within(panel).getByText(strings.citedSource)).toBeTruthy()
})

it('keeps the passage out of the live region so highlights do not re-announce it', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quale preavviso?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [{ ...cite(1, 'contratto.pdf', 2, PASSAGE), spans: [RECESSO] }],
    },
  ])
  const panel = await openConversation()

  const live = panel.querySelector('[aria-live="polite"]')!
  expect(live.textContent).toContain('contratto.pdf') // a new source is still announced
  expect(live.textContent).not.toContain('Preavviso di 90 giorni') // the passage is not
})

it('refreshes the conversation list when the answer arrives, not when the stream ends', async () => {
  const finalAnswer = {
    id: 9,
    role: 'assistant',
    content: 'Risposta nuova [1].',
    citations: [cite(1, 'nuovo.pdf', 1, PASSAGE)],
  }
  let saved = false
  let controller!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        return Response.json({ id: 3, title: null, created_at: '', updated_at: '' })
      }
      if (url === '/api/conversations') {
        const title = saved ? 'Titolo salvato' : null
        return Response.json([{ id: 3, title, created_at: '', updated_at: '' }])
      }
      if (url === '/api/conversations/3/messages') {
        saved = true
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c // `final` now, the stream stays open: the server is picking sentences
            c.enqueue(new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(finalAnswer)}\n\n`))
          },
        })
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json({ detail: 'not found' })
    }),
  )
  render(<ChatView />)
  fireEvent.change(await screen.findByLabelText(strings.questionLabel), { target: { value: 'Quale?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  await screen.findByText('Risposta nuova [1].')
  openDrawer()
  expect(await screen.findByRole('button', { name: 'Titolo salvato' })).toBeTruthy()
  controller.close()
})
