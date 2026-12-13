import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import CollectionSelector from './CollectionSelector'
import ConfirmDialog from './ConfirmDialog'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'
import type { CollectionInfo } from './api'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const COLLECTIONS: CollectionInfo[] = [
  { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
  { id: 2, name: 'Contratti', is_default: false, documents_total: 0, documents_ready: 0 },
]

function makeCollectionsState(overrides: Partial<CollectionsState> = {}): CollectionsState {
  return {
    collections: COLLECTIONS,
    activeId: 2,
    defaultId: 1,
    loading: false,
    error: null,
    setActiveId: vi.fn(),
    refresh: vi.fn(async () => COLLECTIONS),
    createCollection: vi.fn(async (name: string) => ({
      id: 3,
      name,
      is_default: false,
      documents_total: 0,
      documents_ready: 0,
    })),
    renameCollection: vi.fn(async (id: number, name: string) => ({
      id,
      name,
      is_default: false,
      documents_total: 0,
      documents_ready: 0,
    })),
    deleteCollection: vi.fn(async () => {}),
    ...overrides,
  }
}

describe('Dialog focus stability across rerenders and polling (MO-04)', () => {
  it('keeps focus on ConfirmDialog Delete button when parent rerenders with inline onCancel', () => {
    function Wrapper() {
      const [tick, setTick] = useState(0)
      return (
        <div>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Rerender {tick}
          </button>
          <ConfirmDialog
            open={true}
            title={strings.deleteDocumentTitle}
            description="Conferma"
            confirmLabel={strings.delete}
            onConfirm={() => {}}
            onCancel={() => {
              void tick
            }}
          />
        </div>
      )
    }

    render(<Wrapper />)
    const dialog = screen.getByRole('alertdialog')
    const deleteBtn = within(dialog).getByRole('button', { name: strings.delete })
    deleteBtn.focus()
    expect(document.activeElement).toBe(deleteBtn)

    fireEvent.click(screen.getByRole('button', { name: /Rerender 0/ }))
    fireEvent.click(screen.getByRole('button', { name: /Rerender 1/ }))
    expect(document.activeElement).toBe(deleteBtn)
  })

  it('does not re-select input text in create/rename collection dialog on parent rerenders', () => {
    function Wrapper() {
      const [tick, setTick] = useState(0)
      return (
        <div>
          <button type="button" onClick={() => setTick((n) => n + 1)}>
            Poll {tick}
          </button>
          <CollectionSelector
            collectionsState={makeCollectionsState()}
            readyCountByCollection={new Map()}
            streaming={false}
          />
        </div>
      )
    }

    render(<Wrapper />)
    fireEvent.click(screen.getByRole('button', { name: strings.newCollection }))
    const dialog = screen.getByRole('dialog', { name: strings.newCollectionTitle })
    const input = within(dialog).getByLabelText<HTMLInputElement>(strings.collectionNameLabel)

    fireEvent.change(input, { target: { value: 'Clienti' } })
    input.setSelectionRange(7, 7)
    expect(input.selectionStart).toBe(7)
    expect(input.selectionEnd).toBe(7)

    fireEvent.click(screen.getByRole('button', { name: /Poll 0/ }))
    fireEvent.click(screen.getByRole('button', { name: /Poll 1/ }))

    expect(document.activeElement).toBe(input)
    expect(input.value).toBe('Clienti')
    expect(input.selectionStart).toBe(7)
    expect(input.selectionEnd).toBe(7)
  })

  it('preserves collection name caret and ConfirmDialog focus across App 10 s health polling', async () => {
    vi.useFakeTimers()
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/health') {
          return Response.json({ status: 'ok', chat: true, embeddings: true })
        }
        if (url === '/api/collections') return Response.json(COLLECTIONS)
        if (url === '/api/status') {
          return Response.json({
            chat_model: 'Qwen3.5-4B-Q4_K_M.gguf',
            embedding_model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
            documents: { ready: 1, processing: 0, failed: 0 },
            last_indexed_at: null,
            version: '0.1.0',
          })
        }
        return Response.json([])
      }),
    )

    render(<App />)
    await act(async () => {
      await Promise.resolve()
    })

    // Open "Nuova raccolta", type "Clienti", place caret at end, advance past 10 s poll.
    fireEvent.click(screen.getByRole('button', { name: strings.newCollection }))
    const dialog = screen.getByRole('dialog', { name: strings.newCollectionTitle })
    const input = within(dialog).getByLabelText<HTMLInputElement>(strings.collectionNameLabel)
    fireEvent.change(input, { target: { value: 'Clienti' } })
    input.setSelectionRange(7, 7)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000)
    })

    expect(document.activeElement).toBe(input)
    expect(input.selectionStart).toBe(7)
    expect(input.selectionEnd).toBe(7)
  })
})
