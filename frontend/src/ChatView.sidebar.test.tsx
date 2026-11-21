import { cleanup, render, screen } from '@testing-library/react'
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
