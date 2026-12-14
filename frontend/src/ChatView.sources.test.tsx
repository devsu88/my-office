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

function openConversationDrawer() {
  const trigger = screen.getByRole('button', { name: strings.conversationsButton })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
}

async function openConversation() {
  render(<ChatView />)
  openConversationDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Contratto' }))
  await screen.findByText(/Dura 24 mesi/)
}

function getSourceDrawer() {
  return screen.getByRole('dialog', { name: strings.citedSource })
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps the source drawer closed and inert by default until a citation or source card is clicked', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()

  const drawerEl = document.querySelector<HTMLElement>('.source-drawer')!
  expect(drawerEl.hasAttribute('inert')).toBe(true)
  expect(screen.queryByRole('dialog', { name: strings.citedSource })).toBeNull()

  const cards = screen.getAllByRole('button', { name: /contratto\.pdf/ })
  // Inline chip + source card for each of the two answers.
  const latestCard = cards[cards.length - 1]
  fireEvent.click(latestCard)

  expect(drawerEl.hasAttribute('inert')).toBe(false)
  const drawer = getSourceDrawer()
  expect(within(drawer).getByText('Art. 4 - Recesso. 90 giorni.')).toBeTruthy()
  expect(within(drawer).getByText('contratto.pdf')).toBeTruthy()
  expect(within(drawer).getByText(strings.pageFull(3))).toBeTruthy()
  const openLink = within(drawer).getByRole('link', { name: strings.openOriginalAtPage(3) })
  expect(openLink.getAttribute('href')).toBe('/api/documents/10/file#page=3')
  expect(openLink.getAttribute('target')).toBe('_blank')
})

it('clicking an inline citation chip opens its exact source in the drawer and marks it current', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()

  const inlineFirst = screen.getByRole('button', {
    name: strings.openCitationLabel(1, 'contratto.pdf', 2),
  })
  const inlineSecond = screen.getByRole('button', {
    name: strings.openCitationLabel(1, 'contratto.pdf', 3),
  })

  fireEvent.click(inlineFirst)
  const drawer = getSourceDrawer()
  expect(within(drawer).getByText('Art. 3 - Durata. 24 mesi.')).toBeTruthy()
  expect(within(drawer).queryByText('Art. 4 - Recesso. 90 giorni.')).toBeNull()
  expect(inlineFirst.getAttribute('aria-current')).toBe('true')
  expect(inlineSecond.getAttribute('aria-current')).toBeNull()
})

it('clicking a numbered source card under an answer opens the drawer with that source', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()

  const cardButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.source-list-card'))
  expect(cardButtons).toHaveLength(2)

  fireEvent.click(cardButtons[0])
  const drawer = getSourceDrawer()
  expect(within(drawer).getByText('Art. 3 - Durata. 24 mesi.')).toBeTruthy()
  expect(cardButtons[0].getAttribute('aria-current')).toBe('true')
  expect(cardButtons[1].getAttribute('aria-current')).toBeNull()
})

it('renders no source cards and keeps the drawer closed while no answer has citations', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
    { id: 2, role: 'assistant', content: 'Non ho trovato la risposta nei tuoi documenti.', citations: [] },
  ])
  render(<ChatView />)
  openConversationDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Contratto' }))
  await screen.findByText('Non ho trovato la risposta nei tuoi documenti.')

  expect(document.querySelectorAll('.source-list-card')).toHaveLength(0)
  expect(document.querySelector('.source-drawer')?.hasAttribute('inert')).toBe(true)
})

it('opens a deleted document citation in the drawer with its excerpt and without a broken file link', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quanto dura?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [cite(1, 'vecchio.pdf', 1, 'Durata: 24 mesi.', false)],
    },
  ])
  await openConversation()

  const card = document.querySelector<HTMLButtonElement>('.source-list-card')!
  expect(card.textContent).toContain(strings.documentDeleted)
  fireEvent.click(card)

  const drawer = getSourceDrawer()
  expect(within(drawer).getByText('Durata: 24 mesi.')).toBeTruthy()
  expect(within(drawer).getByText(strings.documentDeleted)).toBeTruthy()
  expect(within(drawer).getByText(strings.documentDeletedHistoryNote)).toBeTruthy()
  expect(within(drawer).queryByRole('link')).toBeNull()
})

it('closes the previous source when a new answer arrives and opens the new answer source on click', async () => {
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
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 2) }))
  expect(within(getSourceDrawer()).getByText('Art. 3 - Durata. 24 mesi.')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  const newCite = await screen.findByRole('button', {
    name: strings.openCitationLabel(1, 'nuovo.pdf', 1),
  })
  expect(screen.queryByRole('dialog', { name: strings.citedSource })).toBeNull()
  fireEvent.click(newCite)
  expect(within(getSourceDrawer()).getByText('Testo del documento nuovo.')).toBeTruthy()
})

it('opening another conversation closes the drawer and drops the picked source even if ids match', async () => {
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
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 2) }))
  expect(getSourceDrawer()).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })

  openConversationDrawer()
  fireEvent.click(screen.getByRole('button', { name: 'Altra' }))
  await screen.findByText(/Altra risposta A/)

  expect(screen.queryByRole('dialog', { name: strings.citedSource })).toBeNull()
  expect(
    screen.getByRole('button', { name: strings.openCitationLabel(1, 'a.pdf', 1) }).getAttribute('aria-current'),
  ).toBeNull()
})

it('announces file and page changes via aria-live and names the drawer by heading only', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 3) }))
  const drawer = getSourceDrawer()

  expect(drawer.querySelector('[aria-live="polite"]')).not.toBeNull()
  expect(drawer.getAttribute('aria-label')).toBeNull()
  expect(drawer.getAttribute('aria-labelledby')).toBeTruthy()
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
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 2) }))
  const drawer = getSourceDrawer()

  const marks = drawer.querySelectorAll('mark')
  expect([...marks].map((m) => m.textContent)).toEqual(['Art. 4 - Recesso. Preavviso di 90 giorni.'])
  expect(drawer.textContent).toContain(PASSAGE)
})

it('marks nothing when the passage has no supporting sentence', async () => {
  stubConversation([
    { id: 1, role: 'user', content: 'Quale preavviso?', citations: [] },
    {
      id: 2,
      role: 'assistant',
      content: 'Dura 24 mesi [1].',
      citations: [cite(1, 'contratto.pdf', 2, PASSAGE)],
    },
  ])
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 2) }))
  const drawer = getSourceDrawer()

  expect(drawer.querySelectorAll('mark')).toHaveLength(0)
  expect(within(drawer).getByText(PASSAGE)).toBeTruthy()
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
  await openConversation()

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  const citeBtn = await screen.findByRole('button', {
    name: strings.openCitationLabel(1, 'nuovo.pdf', 1),
  })
  fireEvent.click(citeBtn)
  const drawer = getSourceDrawer()

  await vi.waitFor(() => expect(drawer.querySelectorAll('mark')).toHaveLength(1))
  expect(drawer.querySelector('mark')?.textContent).toBe('Art. 4 - Recesso. Preavviso di 90 giorni.')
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
  await openConversation()

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'E altro?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  const citeBtn = await screen.findByRole('button', {
    name: strings.openCitationLabel(1, 'nuovo.pdf', 1),
  })
  fireEvent.click(citeBtn)
  const drawer = getSourceDrawer()

  expect(within(drawer).getByText(PASSAGE)).toBeTruthy()
  expect(drawer.querySelectorAll('mark')).toHaveLength(0)
})

// --- review fixes & drawer keyboard/focus guarantees -------------------------------------------

it('labels the drawer as the cited source', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 3) }))

  expect(within(getSourceDrawer()).getByRole('heading', { name: strings.citedSource })).toBeTruthy()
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
  await openConversation()
  fireEvent.click(screen.getByRole('button', { name: strings.openCitationLabel(1, 'contratto.pdf', 2) }))
  const drawer = getSourceDrawer()

  const live = drawer.querySelector('[aria-live="polite"]')!
  expect(live.textContent).toContain('contratto.pdf')
  expect(live.textContent).toContain(strings.pageFull(2))
  expect(live.textContent).not.toContain('Preavviso di 90 giorni')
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
            c.enqueue(
              new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(finalAnswer)}\n\n`),
            )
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

  await screen.findByText(/Risposta nuova/)
  openConversationDrawer()
  expect(await screen.findByRole('button', { name: 'Titolo salvato' })).toBeTruthy()
  controller.close()
})

it('traps Tab focus while open and returns focus to the triggering citation on Esc, button or scrim close', async () => {
  stubConversation(TWO_ANSWERS)
  await openConversation()

  const trigger = screen.getByRole('button', {
    name: strings.openCitationLabel(1, 'contratto.pdf', 3),
  })
  fireEvent.click(trigger)
  const drawer = getSourceDrawer()
  const closeBtn = within(drawer).getByRole('button', { name: strings.close })
  const backBtn = within(drawer).getByRole('button', { name: strings.backToConversation })

  // Focus starts inside the drawer on the close button; Shift+Tab wraps to the last focusable item.
  expect(document.activeElement).toBe(closeBtn)
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
  expect(document.activeElement).toBe(backBtn)
  // Tab from the last item wraps back to the first item.
  fireEvent.keyDown(document, { key: 'Tab' })
  expect(document.activeElement).toBe(closeBtn)

  // Close with Escape → inert again and focus returns to trigger.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: strings.citedSource })).toBeNull()
  expect(document.querySelector('.source-drawer')?.hasAttribute('inert')).toBe(true)
  expect(document.activeElement).toBe(trigger)

  // Reopen from a source card and close with "Torna alla conversazione" → focus returns to card.
  const card = document.querySelector<HTMLButtonElement>('.source-list-card')!
  fireEvent.click(card)
  fireEvent.click(within(getSourceDrawer()).getByRole('button', { name: strings.backToConversation }))
  expect(document.activeElement).toBe(card)

  // Reopen and close via scrim click → focus returns to card.
  fireEvent.click(card)
  fireEvent.click(document.querySelector('.drawer-right .scrim')!)
  expect(screen.queryByRole('dialog', { name: strings.citedSource })).toBeNull()
  expect(document.activeElement).toBe(card)
})

it('isolates post-final highlights and out-of-order list refreshes across rapid consecutive questions (MO-09)', async () => {
  const { act } = await import('@testing-library/react')
  const q1Final = {
    id: 101,
    role: 'assistant',
    kind: 'answer',
    content: 'Prima risposta [1].',
    citations: [cite(1, 'nuovo.pdf', 1, PASSAGE)],
  }
  const q2Final = {
    id: 102,
    role: 'assistant',
    kind: 'answer',
    content: 'Seconda risposta [1].',
    citations: [cite(1, 'altro.pdf', 1, 'Altro estratto.')],
  }
  let q1Controller!: ReadableStreamDefaultController<Uint8Array>
  let releaseQ1List: () => void = () => {}
  let postCount = 0
  let listCount = 0

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && !init?.method) {
        listCount++
        if (listCount === 1) {
          return Response.json([{ id: 1, title: 'Contratto', created_at: '', updated_at: '' }])
        }
        if (listCount === 2) {
          // Slow stale refresh triggered by Q1's final
          await new Promise<void>((resolve) => {
            releaseQ1List = resolve
          })
          return Response.json([{ id: 1, title: 'Titolo Q1 stale', created_at: '', updated_at: '' }])
        }
        return Response.json([{ id: 1, title: 'Titolo Q2 fresco', created_at: '', updated_at: '' }])
      }
      if (url === '/api/conversations/1') {
        return Response.json({
          id: 1,
          title: 'Contratto',
          created_at: '',
          updated_at: '',
          messages: TWO_ANSWERS,
        })
      }
      if (url === '/api/conversations/1/messages') {
        postCount++
        if (postCount === 1) {
          const body = new ReadableStream<Uint8Array>({
            start(c) {
              q1Controller = c
              c.enqueue(new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(q1Final)}\n\n`))
            },
          })
          return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
        }
        const sse = `event: final\ndata: ${JSON.stringify(q2Final)}\n\n`
        return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      return Response.json({})
    }),
  )

  await openConversation()

  // Send Q1 (final arrives, highlights stream stays open)
  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda 1?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText(/Prima risposta/)

  // Send Q2 immediately while Q1's highlights and refreshList are still in flight.
  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda 2?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText(/Seconda risposta/)

  // Late Q1 highlights arrive for message 101, then Q1's slow list refresh resolves AFTER Q2's.
  await act(async () => {
    q1Controller.enqueue(
      new TextEncoder().encode(
        `event: highlights\ndata: ${JSON.stringify({ message_id: 101, spans: { '1': [RECESSO] } })}\n\n`,
      ),
    )
    q1Controller.close()
  })
  await act(async () => {
    releaseQ1List()
  })

  // Q1's citation has Q1's highlights, Q2's citation is untouched, and Q2's fresher list title wins.
  const q1Cite = screen.getByRole('button', { name: strings.openCitationLabel(1, 'nuovo.pdf', 1) })
  fireEvent.click(q1Cite)
  expect(getSourceDrawer().querySelector('mark')?.textContent).toBe(
    'Art. 4 - Recesso. Preavviso di 90 giorni.',
  )
  fireEvent.keyDown(document, { key: 'Escape' })

  const q2Cite = screen.getByRole('button', { name: strings.openCitationLabel(1, 'altro.pdf', 1) })
  fireEvent.click(q2Cite)
  expect(getSourceDrawer().querySelectorAll('mark')).toHaveLength(0)
  fireEvent.keyDown(document, { key: 'Escape' })

  openConversationDrawer()
  const drawer = screen.getByRole('dialog', { name: strings.conversationsLabel })
  expect(await within(drawer).findByRole('button', { name: 'Titolo Q2 fresco' })).toBeTruthy()
  expect(within(drawer).queryByRole('button', { name: 'Titolo Q1 stale' })).toBeNull()
})
