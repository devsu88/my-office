import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ConversationSummary } from './api'
import ChatView from './ChatView'
import { strings } from './strings.it'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function openDrawer() {
  const trigger = screen.getByRole('button', { name: strings.conversationsButton })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.click(trigger)
}

it('an untitled conversation is not named like the "new conversation" button', async () => {
  // A conversation has no title until its first answer is saved.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([{ id: 1, title: null, created_at: '', updated_at: '' }])),
  )
  render(<ChatView />)
  openDrawer()
  await screen.findByRole('button', { name: strings.untitled })

  expect(screen.getAllByRole('button', { name: strings.newConversation })).toHaveLength(1)
})

it('locks the conversation drawer while the first question creates its conversation', async () => {
  let releaseCreate: () => void = () => {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        await new Promise<void>((resolve) => (releaseCreate = resolve))
        return Response.json({ id: 2, title: null, created_at: '', updated_at: '' })
      }
      if (url === '/api/conversations') {
        return Response.json([{ id: 1, title: 'Vecchia', created_at: '', updated_at: '' }])
      }
      const sse = `event: error\ndata: ${JSON.stringify('Modello di chat non raggiungibile.')}\n\n`
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }),
  )
  render(<ChatView />)
  openDrawer()
  await screen.findByRole('button', { name: 'Vecchia' })
  fireEvent.keyDown(document, { key: 'Escape' })

  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  // While the new conversation is being created, opening another one would send the question
  // to the new conversation with the old one's messages on screen.
  await screen.findByText(strings.thinking)
  openDrawer()
  const old = screen.getByRole('button', { name: 'Vecchia' })
  expect(old.hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: strings.newConversation }).hasAttribute('disabled')).toBe(
    true,
  )

  await act(async () => releaseCreate())
  await screen.findByText('Modello di chat non raggiungibile.')
  expect(old.hasAttribute('disabled')).toBe(false)
})

it('a conversation still loading when a question is sent does not take over the thread', async () => {
  let releaseOld: () => void = () => {}
  const list: ConversationSummary[] = [{ id: 1, title: 'Vecchia', created_at: '', updated_at: '' }]
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        const created = { id: 2, title: null, created_at: '', updated_at: '' }
        list.unshift(created)
        return Response.json(created)
      }
      if (url === '/api/conversations') return Response.json(list)
      if (url === '/api/conversations/1') {
        await new Promise<void>((resolve) => (releaseOld = resolve))
        return Response.json({
          id: 1,
          title: 'Vecchia',
          created_at: '',
          updated_at: '',
          messages: [{ id: 5, role: 'assistant', content: 'Risposta vecchia.', citations: [] }],
        })
      }
      const sse = `event: error\ndata: ${JSON.stringify('Modello di chat non raggiungibile.')}\n\n`
      return new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } })
    }),
  )
  render(<ChatView />)
  openDrawer()
  fireEvent.click(await screen.findByRole('button', { name: 'Vecchia' })) // slow to load
  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText('Modello di chat non raggiungibile.')

  await act(async () => releaseOld())

  expect(screen.queryByText('Risposta vecchia.')).toBeNull()
  openDrawer()
  expect(screen.getByRole('button', { name: 'Vecchia' }).getAttribute('aria-current')).toBeNull()
  expect(screen.getByRole('button', { name: strings.untitled }).getAttribute('aria-current')).toBe(
    'true',
  )
})

it('a failed conversation creation restores the question but keeps a newer draft', async () => {
  let failCreate: () => void = () => {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/conversations' && init?.method === 'POST') {
        await new Promise<void>((resolve) => (failCreate = resolve))
        return new Response(null, { status: 500 })
      }
      return Response.json([])
    }),
  )
  render(<ChatView />)
  const input = screen.getByLabelText<HTMLTextAreaElement>(strings.questionLabel)

  fireEvent.change(input, { target: { value: 'Prima domanda?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText(strings.thinking)
  await act(async () => failCreate())
  await screen.findByText(strings.genericError)
  expect(input.value).toBe('Prima domanda?') // nothing typed meanwhile: the question comes back

  fireEvent.click(screen.getByRole('button', { name: strings.send }))
  await screen.findByText(strings.thinking)
  fireEvent.change(input, { target: { value: 'Seconda domanda?' } }) // typed while waiting
  await act(async () => failCreate())
  await screen.findByText(strings.genericError)
  expect(input.value).toBe('Seconda domanda?')
})
