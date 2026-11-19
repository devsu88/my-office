import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChatView from './ChatView'
import { strings } from './strings.it'

const OLD_ANSWER = 'Risposta della conversazione vecchia [1].'

let releaseConversation: () => void = () => {}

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
  fireEvent.click(await screen.findByRole('button', { name: 'Vecchia' }))
  fireEvent.click(screen.getByRole('button', { name: strings.newConversation }))

  await act(async () => releaseConversation())

  expect(screen.queryByText(OLD_ANSWER)).toBeNull()
  expect(screen.getByText(strings.emptyThread)).not.toBeNull()
  expect(screen.getByRole('button', { name: 'Vecchia' }).getAttribute('aria-current')).toBeNull()
})
