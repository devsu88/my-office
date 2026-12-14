import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as api from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'

// The real streamAnswer, except where a test makes it reject.
vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>()
  return { ...actual, streamAnswer: vi.fn(actual.streamAnswer) }
})

const OLD_ANSWER = 'Risposta della conversazione vecchia [1].'
const DELETED = 'Questa conversazione è stata eliminata: la risposta non è stata salvata.'
const QUESTION = 'Quanto è la penale?'

let conversationExists = true
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  conversationExists = true
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const summary = { id: 1, title: 'Vecchia', created_at: '', updated_at: '' }
    if (url === '/api/conversations' && init?.method === 'POST') {
      return Response.json({ ...summary, id: 2, title: null })
    }
    if (url === '/api/conversations') return Response.json(conversationExists ? [summary] : [])
    if (url === '/api/conversations/1/messages') {
      conversationExists = false // deleted from another tab while the answer streamed
      const sse = `event: error\ndata: ${JSON.stringify(DELETED)}\n\n`
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({
      ...summary,
      messages: [{ id: 2, role: 'assistant', content: OLD_ANSWER, citations: [] }],
    })
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.mocked(api.streamAnswer).mockClear()
})

function openDrawer() {
  const trigger = screen.getByRole('button', { name: strings.conversationsButton })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
}

async function askQuestion() {
  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: QUESTION } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
}

it('after "conversation deleted" the next question starts a new conversation', async () => {
  render(<ChatView />)
  openDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Vecchia' }))
  await screen.findByText(OLD_ANSWER)

  await askQuestion()

  await screen.findByText(DELETED)
  expect(screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel).value).toBe(QUESTION)
  expect(screen.queryByText(OLD_ANSWER)).toBeNull()
  expect(screen.getByText(strings.emptyThread)).not.toBeNull()

  // Retrying creates a new conversation instead of posting to the deleted one (a 404).
  vi.mocked(api.streamAnswer).mockResolvedValueOnce(undefined)
  await askQuestion()
  await vi.waitFor(() => expect(api.streamAnswer).toHaveBeenCalledTimes(2))
  expect(vi.mocked(api.streamAnswer).mock.calls[1][0]).toBe(2)
})

it('a failing answer handler unlocks the chat and shows a generic error', async () => {
  const bug = new Error('bug in a handler')
  vi.mocked(api.streamAnswer).mockRejectedValueOnce(bug)
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
  render(<ChatView />)
  openDrawer()
  await screen.findByRole('button', { name: 'Vecchia' })
  fireEvent.keyDown(document, { key: 'Escape' })

  await askQuestion()

  await screen.findByText(strings.genericError)
  expect(screen.queryByText(strings.thinking)).toBeNull()
  openDrawer()
  expect(screen.getByRole('button', { name: strings.newConversation }).hasAttribute('disabled')).toBe(
    false,
  )
  expect(consoleError).toHaveBeenCalledWith(bug)
  consoleError.mockRestore()
})

it('does not close a conversation the user opened while the list was refreshing', async () => {
  const other = { id: 3, title: 'Altra', created_at: '', updated_at: '' }
  const OTHER_ANSWER = "Risposta dell'altra conversazione."
  let releaseList: () => void = () => {}
  let listCalls = 0
  fetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/conversations') {
      listCalls++
      if (listCalls === 1) {
        return Response.json([{ id: 1, title: 'Vecchia', created_at: '', updated_at: '' }, other])
      }
      await new Promise<void>((resolve) => (releaseList = resolve)) // the refresh after the answer
      return Response.json([other])
    }
    if (url === '/api/conversations/1/messages') {
      const sse = `event: error\ndata: ${JSON.stringify(DELETED)}\n\n`
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (url === '/api/conversations/3') {
      return Response.json({
        ...other,
        messages: [{ id: 4, role: 'assistant', content: OTHER_ANSWER, citations: [] }],
      })
    }
    return Response.json({
      id: 1,
      title: 'Vecchia',
      created_at: '',
      updated_at: '',
      messages: [{ id: 2, role: 'assistant', content: OLD_ANSWER, citations: [] }],
    })
  })
  render(<ChatView />)
  openDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Vecchia' }))
  await screen.findByText(OLD_ANSWER)
  await askQuestion()
  await screen.findByText(DELETED)

  // The answer is over (the composer is unlocked) but the list has not come back yet.
  openDrawer()
  fireEvent.click(screen.getByRole('button', { name: 'Altra' }))
  await screen.findByText(OTHER_ANSWER)
  await act(async () => releaseList())

  expect(screen.getByText(OTHER_ANSWER)).not.toBeNull()
  openDrawer()
  expect(screen.getByRole('button', { name: 'Altra' }).getAttribute('aria-current')).toBe('true')
})
