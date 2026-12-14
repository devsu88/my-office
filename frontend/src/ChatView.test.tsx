import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DocumentInfo } from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'
import { countDocuments, type DocumentsState } from './useDocuments'

const OLD_ANSWER = 'Risposta della conversazione vecchia [1].'

let releaseConversation: () => void = () => {}

function makeDoc(id: number, name: string, status: DocumentInfo['status'] = 'ready'): DocumentInfo {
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

function makeDocsState(documents: DocumentInfo[]): DocumentsState {
  return {
    documents,
    counts: countDocuments(documents),
    loading: false,
    error: null,
    refresh: vi.fn(async () => {}),
  }
}

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url === '/api/conversations') {
        return Response.json([{ id: 1, title: 'Vecchia', created_at: '', updated_at: '' }])
      }
      // /api/conversations/1 answers only when the test releases it
      await new Promise<void>((resolve) => (releaseConversation = resolve))
      return Response.json({
        id: 1,
        title: 'Vecchia',
        created_at: '',
        updated_at: '',
        messages: [{ id: 2, role: 'assistant', content: OLD_ANSWER, citations: [] }],
      })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('a late conversation response does not override a newer "new conversation" click', async () => {
  render(<ChatView />)
  const openDrawer = () =>
    fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))

  openDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Vecchia' }))
  openDrawer()
  fireEvent.click(screen.getByRole('button', { name: strings.newConversation }))

  await act(async () => releaseConversation())

  expect(screen.queryByText(OLD_ANSWER)).toBeNull()
  expect(screen.getByText(strings.emptyThread)).not.toBeNull()
  openDrawer()
  expect(screen.getByRole('button', { name: 'Vecchia' }).getAttribute('aria-current')).toBeNull()
})

it('shows scope count, active ready chips, "+ N altri" link, and non-ready warning', () => {
  const onOpenDocuments = vi.fn()
  const docs = [
    makeDoc(1, 'contratto.pdf'),
    makeDoc(2, 'fattura-01.pdf'),
    makeDoc(3, 'fattura-02.pdf'),
    makeDoc(4, 'regolamento.md'),
    makeDoc(5, 'verbale.pdf'),
    makeDoc(6, 'in-corso.pdf', 'processing'),
    makeDoc(7, 'scansione.pdf', 'failed'),
  ]
  render(<ChatView documentsState={makeDocsState(docs)} onOpenDocuments={onOpenDocuments} />)

  expect(screen.getByText(strings.scopeAllDocuments(5))).toBeTruthy()
  expect(screen.getByText('contratto.pdf')).toBeTruthy()
  expect(screen.getByText('regolamento.md')).toBeTruthy()
  expect(screen.queryByText('verbale.pdf')).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: strings.moreDocuments(1) }))
  expect(onOpenDocuments).toHaveBeenCalledTimes(1)
  expect(screen.getByText(strings.notReadyDocumentsNote(2))).toBeTruthy()
})

it('keeps the composer draft intact when submitting while an answer is already streaming', async () => {
  let releaseStream: () => void = () => {}
  const list: Array<{ id: number; title: string | null; created_at: string; updated_at: string }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        const created = { id: 2, title: null, created_at: '', updated_at: '' }
        list.unshift(created)
        return Response.json(created)
      }
      if (url === '/api/conversations') return Response.json(list)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: token\ndata: "Risposta"\n\n'))
          releaseStream = () => {
            const final = { id: 9, role: 'assistant', content: 'Risposta [1].', citations: [] }
            controller.enqueue(
              new TextEncoder().encode(`event: final\ndata: ${JSON.stringify(final)}\n\n`),
            )
            controller.close()
          }
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }),
  )

  render(<ChatView />)
  const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)
  const sendButton = screen.getByRole('button', { name: strings.send })

  fireEvent.change(input, { target: { value: 'Prima domanda?' } })
  fireEvent.click(sendButton)
  await screen.findByText(strings.streamingAnswering)

  // Typing a follow-up draft and pressing Enter while streaming keeps the draft and does not send.
  fireEvent.change(input, { target: { value: 'Bozza seconda domanda' } })
  expect(sendButton.hasAttribute('disabled')).toBe(true)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(input.value).toBe('Bozza seconda domanda')

  await act(async () => releaseStream())
  await screen.findByText('Risposta [1].')
  expect(input.value).toBe('Bozza seconda domanda')
  expect(sendButton.hasAttribute('disabled')).toBe(false)
})

it('confirms conversation deletion in UI without calling window.confirm', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm')
  const list = [{ id: 1, title: 'Contratto 2026', created_at: '', updated_at: '' }]
  const deleteCalls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations/1' && init?.method === 'DELETE') {
        deleteCalls.push(url)
        list.length = 0
        return new Response(null, { status: 204 })
      }
      if (url === '/api/conversations') return Response.json([...list])
      return Response.json({})
    }),
  )

  render(<ChatView />)
  fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
  const delButton = await screen.findByRole('button', {
    name: strings.deleteConversation('Contratto 2026'),
  })

  // Cancel keeps the conversation intact.
  fireEvent.click(delButton)
  const dialog = screen.getByRole('alertdialog', { name: strings.deleteConversationTitle })
  expect(dialog.textContent).toContain(strings.confirmDeleteConversation)
  fireEvent.click(screen.getByRole('button', { name: strings.cancel }))
  expect(deleteCalls).toHaveLength(0)
  expect(screen.getByRole('button', { name: 'Contratto 2026' })).toBeTruthy()

  // Confirm deletes it without window.confirm.
  fireEvent.click(delButton)
  fireEvent.click(screen.getByRole('button', { name: strings.delete }))
  await vi.waitFor(() => expect(deleteCalls).toEqual(['/api/conversations/1']))
  await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Contratto 2026' })).toBeNull())
  expect(confirmSpy).not.toHaveBeenCalled()
  confirmSpy.mockRestore()
})

it('marks ConversationDrawer inert when closed and closes it with Escape restoring focus', () => {
  render(<ChatView />)
  const trigger = screen.getByRole('button', { name: strings.conversationsButton })
  const drawerEl = document.querySelector<HTMLElement>('.conversation-drawer')!
  expect(drawerEl.hasAttribute('inert')).toBe(true)

  fireEvent.click(trigger)
  expect(drawerEl.hasAttribute('inert')).toBe(false)
  expect(screen.getByRole('dialog', { name: strings.conversationsLabel })).toBeTruthy()

  fireEvent.keyDown(document, { key: 'Escape' })
  expect(drawerEl.hasAttribute('inert')).toBe(true)
  expect(document.activeElement).toBe(trigger)
})

it('scrolls down via window.scrollBy when a new answer extends behind the sticky composer without calling scrollIntoView', async () => {
  const scrollSpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
  const scrollIntoViewMock = vi.fn()
  Element.prototype.scrollIntoView = scrollIntoViewMock

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        return Response.json({ id: 1, title: null, created_at: '', updated_at: '' })
      }
      if (url === '/api/conversations') {
        return Response.json([{ id: 1, title: 'Domanda che scorre?', created_at: '', updated_at: '' }])
      }
      const final = { id: 9, role: 'assistant', content: 'Risposta lunga [1].', citations: [] }
      const sse = `event: token\ndata: "Risposta lunga"\n\nevent: final\ndata: ${JSON.stringify(final)}\n\n`
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }),
  )

  render(<ChatView />)
  const composer = document.querySelector<HTMLElement>('.composer-dock')!
  const endMarker = document.querySelector<HTMLElement>('.messages > div:last-child')!
  vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue({
    top: 580,
    bottom: 720,
    left: 0,
    right: 760,
    width: 760,
    height: 140,
    x: 0,
    y: 580,
    toJSON: () => ({}),
  } as DOMRect)
  vi.spyOn(endMarker, 'getBoundingClientRect').mockReturnValue({
    top: 689,
    bottom: 690,
    left: 0,
    right: 760,
    width: 760,
    height: 1,
    x: 0,
    y: 689,
    toJSON: () => ({}),
  } as DOMRect)

  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'Domanda che scorre?' },
  })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText('Risposta lunga [1].')

  expect(scrollIntoViewMock).not.toHaveBeenCalled()
  expect(scrollSpy).toHaveBeenCalledWith({ top: 118 })
  scrollSpy.mockRestore()
})

it('does not force-scroll while user scrolled up during streaming and offers a jump-to-bottom control (MO-13)', async () => {
  const scrollSpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
  let streamController!: ReadableStreamDefaultController<Uint8Array>

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        return Response.json({ id: 1, title: null, created_at: '', updated_at: '' })
      }
      if (url === '/api/conversations') {
        return Response.json([])
      }
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          streamController = c
          c.enqueue(new TextEncoder().encode('event: token\ndata: "Primo blocco"\n\n'))
        },
      })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    }),
  )

  render(<ChatView />)
  const composer = document.querySelector<HTMLElement>('.composer-dock')!
  const endMarker = document.querySelector<HTMLElement>('.messages > div:last-child')!
  vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue({
    top: 580,
    bottom: 720,
    left: 0,
    right: 760,
    width: 760,
    height: 140,
    x: 0,
    y: 580,
    toJSON: () => ({}),
  } as DOMRect)
  let endBottom = 690
  vi.spyOn(endMarker, 'getBoundingClientRect').mockImplementation(
    () =>
      ({
        top: endBottom - 1,
        bottom: endBottom,
        left: 0,
        right: 760,
        width: 760,
        height: 1,
        x: 0,
        y: endBottom - 1,
        toJSON: () => ({}),
      }) as DOMRect,
  )

  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'Risposta lunga?' },
  })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText('Primo blocco')

  // Simulate user scrolling up so threadEnd is well below the composer viewport.
  endBottom = 900
  fireEvent.scroll(window)
  scrollSpy.mockClear()

  await act(async () => {
    streamController.enqueue(new TextEncoder().encode('event: token\ndata: " secondo blocco"\n\n'))
  })
  await screen.findByText(/secondo blocco/)
  expect(scrollSpy).not.toHaveBeenCalled()

  const jumpBtn = screen.getByRole('button', { name: 'Torna alla risposta' })
  fireEvent.click(jumpBtn)
  expect(scrollSpy).toHaveBeenCalledWith({ top: 328 })

  await act(async () => {
    streamController.close()
  })
  scrollSpy.mockRestore()
})

it('scrolls thread error alert into view above the sticky composer (MO-13)', async () => {
  const scrollSpy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {})
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        return Response.json({ id: 1, title: null, created_at: '', updated_at: '' })
      }
      if (url === '/api/conversations') {
        return Response.json([])
      }
      return new Response('event: error\ndata: "Errore modello"\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }),
  )

  render(<ChatView />)
  const composer = document.querySelector<HTMLElement>('.composer-dock')!
  vi.spyOn(composer, 'getBoundingClientRect').mockReturnValue({
    top: 580,
    bottom: 720,
    left: 0,
    right: 760,
    width: 760,
    height: 140,
    x: 0,
    y: 580,
    toJSON: () => ({}),
  } as DOMRect)
  const originalRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('thread-error')) {
      return {
        top: 600,
        bottom: 650,
        left: 0,
        right: 760,
        width: 760,
        height: 50,
        x: 0,
        y: 600,
        toJSON: () => ({}),
      } as DOMRect
    }
    if (this === composer) {
      return {
        top: 580,
        bottom: 720,
        left: 0,
        right: 760,
        width: 760,
        height: 140,
        x: 0,
        y: 580,
        toJSON: () => ({}),
      } as DOMRect
    }
    return originalRect.call(this)
  })

  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'Domanda con errore?' },
  })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByRole('alert')

  await vi.waitFor(() => expect(scrollSpy).toHaveBeenCalledWith({ top: 78 }))
  vi.restoreAllMocks()
})

it('disables Send while switching away from an open conversation until the next one finishes loading (MO-23)', async () => {
  let releaseSecond!: (res: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) => {
      if (url === '/api/conversations') {
        return Promise.resolve(
          Response.json([
            { id: 1, title: 'Prima', created_at: '', updated_at: '' },
            { id: 2, title: 'Seconda', created_at: '', updated_at: '' },
          ]),
        )
      }
      if (url === '/api/conversations/1') {
        return Promise.resolve(
          Response.json({
            id: 1,
            title: 'Prima',
            created_at: '',
            updated_at: '',
            messages: [{ id: 10, role: 'user', content: 'Messaggio prima', citations: [] }],
          }),
        )
      }
      if (url === '/api/conversations/2') {
        return new Promise<Response>((resolve) => {
          releaseSecond = resolve
        })
      }
      return Promise.resolve(Response.json([]))
    }),
  )

  render(<ChatView />)
  // Open conversation 1.
  fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
  const drawer1 = screen.getByRole('dialog', { name: strings.conversationsLabel })
  fireEvent.click(await within(drawer1).findByRole('button', { name: 'Prima' }))
  await screen.findByText('Messaggio prima')

  // Prepare a question and start switching to conversation 2 (slow).
  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'Domanda per seconda' },
  })
  const sendBtn = screen.getByRole('button', { name: strings.send }) as HTMLButtonElement
  expect(sendBtn.disabled).toBe(false)

  fireEvent.click(screen.getByRole('button', { name: strings.conversationsButton }))
  const drawer2 = screen.getByRole('dialog', { name: strings.conversationsLabel })
  fireEvent.click(await within(drawer2).findByRole('button', { name: 'Seconda' }))

  expect(sendBtn.disabled).toBe(true)

  await act(async () => {
    releaseSecond(
      Response.json({
        id: 2,
        title: 'Seconda',
        created_at: '',
        updated_at: '',
        messages: [{ id: 20, role: 'user', content: 'Messaggio seconda', citations: [] }],
      }),
    )
  })

  await screen.findByText('Messaggio seconda')
  expect(screen.queryByText(strings.switchingConversation)).toBeNull()
  fireEvent.change(screen.getByLabelText(strings.questionLabel), {
    target: { value: 'Domanda in seconda' },
  })
  expect(sendBtn.disabled).toBe(false)
})
