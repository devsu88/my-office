import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type CollectionInfo } from './api'
import CollectionSelector from './CollectionSelector'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'

afterEach(() => {
  cleanup()
})

const COLLECTIONS: CollectionInfo[] = [
  { id: 1, name: 'Generale', is_default: true, documents_total: 2, documents_ready: 2 },
  { id: 2, name: 'Contratti', is_default: false, documents_total: 3, documents_ready: 1 },
  { id: 3, name: 'Fatture', is_default: false, documents_total: 0, documents_ready: 0 },
]

function makeCollectionsState(
  overrides: Partial<CollectionsState> = {},
): CollectionsState {
  return {
    collections: COLLECTIONS,
    activeId: 1,
    defaultId: 1,
    loading: false,
    error: null,
    setActiveId: vi.fn(),
    refresh: vi.fn(async () => COLLECTIONS),
    createCollection: vi.fn(async (name: string) => ({
      id: 4,
      name,
      is_default: false,
      documents_total: 0,
      documents_ready: 0,
    })),
    renameCollection: vi.fn(async (id: number, name: string) => ({
      id,
      name,
      is_default: id === 1,
      documents_total: 0,
      documents_ready: 0,
    })),
    deleteCollection: vi.fn(async () => {}),
    ...overrides,
  }
}

describe('CollectionSelector (ticket B6, FR-26)', () => {
  it('supports keyboard arrow-key navigation across collection tabs', () => {
    const setActiveId = vi.fn()
    const counts = new Map([
      [1, 2],
      [2, 1],
      [3, 0],
    ])
    render(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 1, setActiveId })}
        readyCountByCollection={counts}
        streaming={false}
      />,
    )

    const generaleTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Generale', 2),
    })
    const contrattiTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Contratti', 1),
    })
    const fattureTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Fatture', 0),
    })

    expect(generaleTab.getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(generaleTab, { key: 'ArrowRight' })
    expect(setActiveId).toHaveBeenLastCalledWith(2)
    expect(document.activeElement).toBe(contrattiTab)

    fireEvent.keyDown(contrattiTab, { key: 'End' })
    expect(setActiveId).toHaveBeenLastCalledWith(3)
    expect(document.activeElement).toBe(fattureTab)

    fireEvent.keyDown(fattureTab, { key: 'ArrowLeft' })
    expect(setActiveId).toHaveBeenLastCalledWith(2)
    expect(document.activeElement).toBe(contrattiTab)

    fireEvent.keyDown(contrattiTab, { key: 'Home' })
    expect(setActiveId).toHaveBeenLastCalledWith(1)
    expect(document.activeElement).toBe(generaleTab)
  })

  it('creates a collection and surfaces backend 409 duplicate errors in Italian', async () => {
    const createCollection = vi
      .fn()
      .mockRejectedValueOnce(new ApiError('Esiste già una raccolta con questo nome.'))
      .mockResolvedValueOnce({
        id: 4,
        name: 'Verbali',
        is_default: false,
        documents_total: 0,
        documents_ready: 0,
      })

    render(
      <CollectionSelector
        collectionsState={makeCollectionsState({ createCollection })}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: strings.newCollection }))
    const dialog = screen.getByRole('dialog', { name: strings.newCollectionTitle })
    const input = within(dialog).getByLabelText(strings.collectionNameLabel)

    fireEvent.change(input, { target: { value: 'Contratti' } })
    fireEvent.click(within(dialog).getByRole('button', { name: strings.create }))
    expect(await within(dialog).findByText('Esiste già una raccolta con questo nome.')).toBeTruthy()

    fireEvent.change(input, { target: { value: 'Verbali' } })
    fireEvent.click(within(dialog).getByRole('button', { name: strings.create }))
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(createCollection).toHaveBeenLastCalledWith('Verbali')
  })

  it('hides delete on default collection and confirms deletion on non-default collections in UI', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const deleteCollection = vi.fn(async () => {})
    const { rerender } = render(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 1, deleteCollection })}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )
    expect(screen.queryByRole('button', { name: strings.deleteCollection })).toBeNull()

    rerender(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 2, deleteCollection })}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: strings.deleteCollection }))
    const dialog = screen.getByRole('alertdialog', { name: strings.deleteCollectionTitle })
    expect(dialog.textContent).toContain('Generale')
    fireEvent.click(within(dialog).getByRole('button', { name: strings.delete }))

    await vi.waitFor(() => expect(deleteCollection).toHaveBeenCalledWith(2))
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it('locks collection switching and CRUD while streaming with a visible reason', () => {
    const setActiveId = vi.fn()
    render(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 1, setActiveId })}
        readyCountByCollection={new Map()}
        streaming={true}
      />,
    )

    expect(screen.getByText(strings.streamingCollectionLocked)).toBeTruthy()
    const contrattiTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Contratti', 1),
    })
    expect(contrattiTab.hasAttribute('disabled')).toBe(true)
    fireEvent.click(contrattiTab)
    expect(setActiveId).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: strings.newCollection }).hasAttribute('disabled')).toBe(
      true,
    )
  })

  it('keeps focus on selected collection tab when streaming starts while blocking switches (MO-17)', () => {
    const setActiveId = vi.fn()
    const { rerender } = render(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 1, setActiveId })}
        readyCountByCollection={new Map()}
        streaming={false}
      />,
    )

    const generaleTab = screen.getByRole('tab', {
      name: strings.collectionTabAria('Generale', 2),
    })
    generaleTab.focus()
    expect(document.activeElement).toBe(generaleTab)

    rerender(
      <CollectionSelector
        collectionsState={makeCollectionsState({ activeId: 1, setActiveId })}
        readyCountByCollection={new Map()}
        streaming={true}
      />,
    )

    expect(document.activeElement).toBe(generaleTab)
    expect(generaleTab.hasAttribute('disabled')).toBe(false)
    expect(generaleTab.getAttribute('aria-disabled')).toBe('true')
  })
})
