import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChatView from './ChatView'
import { strings } from './strings.it'

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn() // not implemented by jsdom
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('an untitled conversation is not named like the "new conversation" button', async () => {
  // A conversation has no title until its first answer is saved.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json([{ id: 1, title: null, created_at: '', updated_at: '' }])),
  )
  render(<ChatView />)
  await screen.findByRole('button', { name: strings.untitled })

  expect(screen.getAllByRole('button', { name: strings.newConversation })).toHaveLength(1)
})

it('locks the sidebar while the first question creates its conversation', async () => {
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
  const old = await screen.findByRole('button', { name: 'Vecchia' })
  fireEvent.change(screen.getByLabelText(strings.questionLabel), { target: { value: 'Domanda?' } })
  fireEvent.click(screen.getByRole('button', { name: strings.send }))

  // While the new conversation is being created, opening another one would send the question
  // to the new conversation with the old one's messages on screen.
  await screen.findByText(strings.thinking)
  expect(old.hasAttribute('disabled')).toBe(true)
  expect(screen.getByRole('button', { name: strings.newConversation }).hasAttribute('disabled')).toBe(
    true,
  )

  await act(async () => releaseCreate())
  await screen.findByText('Modello di chat non raggiungibile.')
  expect(old.hasAttribute('disabled')).toBe(false)
})
