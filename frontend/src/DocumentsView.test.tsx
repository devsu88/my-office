import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CollectionInfo, DocumentInfo } from './api'
import DocumentsView from './DocumentsView'
import { strings } from './strings.it'
import type { CollectionsState } from './useCollections'
import { countDocuments, type DocumentsState } from './useDocuments'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const DOCS: DocumentInfo[] = [
  {
    id: 1,
    name: 'contratto-fornitura.pdf',
    mime: 'application/pdf',
    status: 'ready',
    error: null,
    pages: 12,
    created_at: '2026-12-13 09:00:00',
  },
  {
    id: 2,
    name: 'note-riunione.md',
    mime: 'text/markdown',
    status: 'processing',
    error: null,
    pages: null,
    created_at: '2026-12-13 09:05:00',
  },
  {
    id: 3,
    name: 'scansione.pdf',
    mime: 'application/pdf',
    status: 'failed',
    error: 'Nessun testo trovato (le scansioni non sono ancora supportate)',
    pages: null,
    created_at: '2026-12-13 09:10:00',
  },
]

function makeState(
  documents: DocumentInfo[],
  opts?: { loading?: boolean; error?: string | null; refresh?: () => Promise<void> },
): DocumentsState {
  return {
    documents,
    counts: countDocuments(documents),
    loading: opts?.loading ?? false,
    error: opts?.error ?? null,
    refresh: opts?.refresh ?? vi.fn(async () => {}),
  }
}

describe('DocumentsView (ticket A5, §4.6)', () => {
  it('shows loading state and error state with retry instead of a fake empty state', () => {
    const refresh = vi.fn(async () => {})
    const { rerender } = render(
      <DocumentsView documentsState={makeState([], { loading: true, refresh })} />,
    )
    expect(screen.getByText(strings.documentsLoading)).toBeTruthy()
    expect(screen.queryByText(strings.documentsEmpty)).toBeNull()

    rerender(
      <DocumentsView
        documentsState={makeState([], { loading: false, error: strings.networkError, refresh })}
      />,
    )
    expect(screen.getByRole('alert').textContent).toContain(strings.networkError)
    expect(screen.queryByText(strings.documentsEmpty)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: strings.retry }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('filters documents by name and announces the count via aria-live', () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)

    const search = screen.getByLabelText(strings.documentsSearchLabel)
    fireEvent.change(search, { target: { value: 'contratto' } })

    expect(screen.getByText('contratto-fornitura.pdf')).toBeTruthy()
    expect(screen.queryByText('note-riunione.md')).toBeNull()
    expect(screen.getByText(strings.documentsSearchCount(1, 3))).toBeTruthy()

    fireEvent.change(search, { target: { value: 'inesistente' } })
    expect(screen.getAllByText(strings.documentsSearchCount(0, 3)).length).toBeGreaterThanOrEqual(1)

    fireEvent.click(screen.getByRole('button', { name: strings.documentsSearchClear }))
    expect(screen.getByText('note-riunione.md')).toBeTruthy()
  })

  it('confirms deletion in UI with historical-citation notice and never calls window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const refresh = vi.fn(async () => {})
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    render(<DocumentsView documentsState={makeState(DOCS, { refresh })} />)

    const delButton = screen.getByRole('button', {
      name: strings.deleteDocument('contratto-fornitura.pdf'),
    })
    fireEvent.click(delButton)

    const dialog = screen.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
    expect(dialog.textContent).toContain('riferimento storico')

    // Cancel aborts deletion.
    fireEvent.click(within(dialog).getByRole('button', { name: strings.cancel }))
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()

    // Confirm triggers DELETE and refreshes list.
    fireEvent.click(delButton)
    const dialog2 = screen.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
    fireEvent.click(within(dialog2).getByRole('button', { name: strings.delete }))

    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/documents/1', { method: 'DELETE' }),
    )
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(confirmSpy).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  it.each<[number, string, string]>([
    [
      409,
      'duplicato.pdf',
      'Questo file è già presente tra i tuoi documenti. Se la sua elaborazione è fallita, eliminalo e caricalo di nuovo.',
    ],
    [413, 'enorme.pdf', 'File troppo grande: il limite è 50 MB.'],
    [415, 'foglio.docx', 'Tipo di file non supportato: puoi caricare PDF, .txt e .md.'],
  ])('displays specific backend error for HTTP %s upload rejection', async (status, fileName, detail) => {
    const refresh = vi.fn(async () => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ detail }, { status })),
    )

    render(<DocumentsView documentsState={makeState([], { refresh })} />)
    const input = screen.getByLabelText(strings.uploadLabel) as HTMLInputElement
    const file = new File(['abc'], fileName, { type: 'application/octet-stream' })
    fireEvent.change(input, { target: { files: [file] } })

    expect(await screen.findByText(`${fileName}: ${detail}`)).toBeTruthy()
  })

  it('filters by collection, uploads into active collection, and moves documents across collections (B6)', async () => {
    const refreshDocs = vi.fn(async () => {})
    const refreshCols = vi.fn(async () => cols)
    const setActiveId = vi.fn()
    const cols: CollectionInfo[] = [
      { id: 1, name: 'Generale', is_default: true, documents_total: 2, documents_ready: 1 },
      { id: 2, name: 'Contratti', is_default: false, documents_total: 1, documents_ready: 1 },
    ]
    const docsWithCol: DocumentInfo[] = [
      { ...DOCS[0], collection_id: 2 },
      { ...DOCS[1], collection_id: 1 },
      { ...DOCS[2], collection_id: 1 },
    ]
    const collectionsState: CollectionsState = {
      collections: cols,
      activeId: 2,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId,
      refresh: refreshCols,
      createCollection: vi.fn(async () => cols[0]),
      renameCollection: vi.fn(async () => cols[0]),
      deleteCollection: vi.fn(async () => {}),
    }

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json(docsWithCol[0]))
    vi.stubGlobal('fetch', fetchMock)

    render(
      <DocumentsView
        documentsState={makeState(docsWithCol, { refresh: refreshDocs })}
        collectionsState={collectionsState}
      />,
    )

    // Active collection is Contratti (1 doc).
    expect(screen.getByText('contratto-fornitura.pdf')).toBeTruthy()
    expect(screen.queryByText('note-riunione.md')).toBeNull()
    expect(screen.getByText(strings.uploadTargetCollection('Contratti'))).toBeTruthy()

    // Move contratto-fornitura.pdf to Generale.
    const select = screen.getByLabelText(strings.moveDocumentLabel('contratto-fornitura.pdf'))
    fireEvent.change(select, { target: { value: '1' } })
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/documents/1',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ collection_id: 1 }),
        }),
      ),
    )

    // Switch filter to "Tutte le raccolte" shows all 3 documents.
    fireEvent.click(screen.getByRole('button', { name: strings.allCollectionsFilter(3) }))
    expect(screen.getByText('note-riunione.md')).toBeTruthy()
    expect(screen.getByText('scansione.pdf')).toBeTruthy()
  })

  it('shows scanned-PDF failure details directly in the document row', () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)
    const row = screen.getByRole('row', { name: /scansione\.pdf/ })
    expect(within(row).getByText(strings.status.failed)).toBeTruthy()
    expect(
      within(row).getByText('Nessun testo trovato (le scansioni non sono ancora supportate)'),
    ).toBeTruthy()
    expect(
      within(row).getByRole('link', { name: strings.openDocument('scansione.pdf') }),
    ).toBeTruthy()
  })

  it('renders real document indexing stage labels without percentages (C1, FR-28)', () => {
    const stagedDocs: DocumentInfo[] = [
      { ...DOCS[1], id: 10, name: 'coda.pdf', status: 'processing', stage: 'queued' },
      { ...DOCS[1], id: 11, name: 'lettura.pdf', status: 'processing', stage: 'reading' },
      { ...DOCS[1], id: 12, name: 'indice.pdf', status: 'processing', stage: 'indexing' },
      { ...DOCS[0], id: 13, name: 'pronto.pdf', status: 'ready', stage: 'done' },
      {
        ...DOCS[2],
        id: 14,
        name: 'errore.pdf',
        status: 'failed',
        stage: 'error',
        error: 'Modello di embedding non raggiungibile.',
      },
    ]

    render(<DocumentsView documentsState={makeState(stagedDocs)} />)

    const expected: [string, string][] = [
      ['coda.pdf', strings.stages.queued],
      ['lettura.pdf', strings.stages.reading],
      ['indice.pdf', strings.stages.indexing],
      ['pronto.pdf', strings.stages.done],
      ['errore.pdf', strings.stages.error],
    ]
    for (const [name, label] of expected) {
      const row = screen.getByRole('row', { name: new RegExp(name) })
      const statusCell = row.querySelectorAll('td')[3]
      expect(within(statusCell).getByText(label)).toBeTruthy()
      expect(statusCell.textContent).not.toContain('%')
    }
    expect(screen.getByText('Modello di embedding non raggiungibile.')).toBeTruthy()
  })

  it('shows Riprova only on failed rows, calls retry API, and guards against double clicks (C2, FR-28)', async () => {
    const refresh = vi.fn(async () => {})
    let releaseRetry: () => void = () => {}
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          releaseRetry = () => resolve(Response.json({ ...DOCS[2], status: 'processing', stage: 'queued', error: null }))
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<DocumentsView documentsState={makeState(DOCS, { refresh })} />)

    const readyRow = screen.getByRole('row', { name: /contratto-fornitura\.pdf/ })
    const processingRow = screen.getByRole('row', { name: /note-riunione\.md/ })
    const failedRow = screen.getByRole('row', { name: /scansione\.pdf/ })

    expect(within(readyRow).queryByRole('button', { name: strings.retry })).toBeNull()
    expect(within(processingRow).queryByRole('button', { name: strings.retry })).toBeNull()

    const retryBtn = within(failedRow).getByRole('button', { name: strings.retryDocument('scansione.pdf') })
    fireEvent.click(retryBtn)
    expect(retryBtn.hasAttribute('disabled')).toBe(true)
    fireEvent.click(retryBtn)

    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/documents/3/retry', { method: 'POST' }),
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)

    releaseRetry()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(retryBtn.hasAttribute('disabled')).toBe(false)
  })

  it('supports drag-and-drop upload using identical validation, errors, and collection targeting (C4, FR-28)', async () => {
    const refreshDocs = vi.fn(async () => {})
    const refreshCols = vi.fn(async () => [
      { id: 1, name: 'Generale', is_default: true, documents_total: 0, documents_ready: 0 },
      { id: 2, name: 'Contratti', is_default: false, documents_total: 0, documents_ready: 0 },
    ])
    const collectionsState: CollectionsState = {
      collections: [
        { id: 1, name: 'Generale', is_default: true, documents_total: 0, documents_ready: 0 },
        { id: 2, name: 'Contratti', is_default: false, documents_total: 0, documents_ready: 0 },
      ],
      activeId: 2,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId: vi.fn(),
      refresh: refreshCols,
      createCollection: vi.fn(),
      renameCollection: vi.fn(),
      deleteCollection: vi.fn(),
    }

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ...DOCS[0], id: 20, collection_id: 2 }))
      .mockResolvedValueOnce(
        Response.json(
          { detail: 'Tipo di file non supportato: puoi caricare PDF, .txt e .md.' },
          { status: 415 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(
      <DocumentsView
        documentsState={makeState([], { refresh: refreshDocs })}
        collectionsState={collectionsState}
      />,
    )

    const dropzone = container.querySelector('.upload') as HTMLElement
    const hint = screen.getByText(strings.uploadDropHint)

    // Nested dragEnter/dragLeave should keep dragging active until depth reaches 0.
    fireEvent.dragEnter(dropzone)
    expect(dropzone.getAttribute('data-dragging')).toBe('true')
    expect(screen.getByText(strings.uploadDropActive)).toBeTruthy()
    fireEvent.dragEnter(hint)
    fireEvent.dragLeave(hint)
    expect(dropzone.getAttribute('data-dragging')).toBe('true')

    const validFile = new File(['contratto'], 'nuovo.txt', { type: 'text/plain' })
    fireEvent.drop(dropzone, { dataTransfer: { files: [validFile] } })
    expect(dropzone.getAttribute('data-dragging')).toBeNull()

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const form = fetchMock.mock.calls[0][1]?.body as FormData
    expect(form.get('collection_id')).toBe('2')
    expect((form.get('file') as File).name).toBe('nuovo.txt')
    await vi.waitFor(() => expect(refreshDocs).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(refreshCols).toHaveBeenCalledTimes(1))

    // Unsupported file dropped surfaces the exact backend 415 detail.
    const badFile = new File(['bad'], 'foglio.docx', { type: 'application/octet-stream' })
    fireEvent.drop(dropzone, { dataTransfer: { files: [badFile] } })
    expect(
      await screen.findByText(
        'foglio.docx: Tipo di file non supportato: puoi caricare PDF, .txt e .md.',
      ),
    ).toBeTruthy()
  })

  it('pins upload collection target across collection switches and locks conflicting doc actions with unique error keys (MO-16)', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let releaseFirstUpload: () => void = () => {}
    let releaseRetry: () => void = () => {}
    const uploadTargets: Array<string | null> = []

    const cols: CollectionInfo[] = [
      { id: 1, name: 'Generale', is_default: true, documents_total: 2, documents_ready: 1 },
      { id: 2, name: 'Contratti', is_default: false, documents_total: 0, documents_ready: 0 },
    ]
    const docsInCols: DocumentInfo[] = [
      { ...DOCS[0], id: 1, collection_id: 1 },
      { ...DOCS[2], id: 3, collection_id: 1 },
    ]

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/documents' && init?.method === 'POST') {
          const form = init.body as FormData
          uploadTargets.push(form.get('collection_id') as string | null)
          if (uploadTargets.length === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstUpload = resolve
            })
            return Response.json({ detail: 'Errore duplicato' }, { status: 409 })
          }
          return Response.json({ detail: 'Errore duplicato' }, { status: 409 })
        }
        if (url === '/api/documents/3/retry' && init?.method === 'POST') {
          await new Promise<void>((resolve) => {
            releaseRetry = resolve
          })
          return Response.json({ ...DOCS[2], status: 'processing', stage: 'queued' })
        }
        return Response.json([])
      }),
    )

    const makeColsState = (activeId: number): CollectionsState => ({
      collections: cols,
      activeId,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId: vi.fn(),
      refresh: vi.fn(async () => cols),
      createCollection: vi.fn(async () => cols[0]),
      renameCollection: vi.fn(async () => cols[0]),
      deleteCollection: vi.fn(async () => {}),
    })

    const { rerender } = render(
      <DocumentsView
        documentsState={makeState(docsInCols)}
        collectionsState={makeColsState(1)}
      />,
    )

    // Start two-file upload targeted to Generale (id 1).
    const input = screen.getByLabelText(strings.uploadLabel) as HTMLInputElement
    const file1 = new File(['a'], 'a.txt', { type: 'text/plain' })
    const file2 = new File(['a'], 'a.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file1, file2] } })

    await vi.waitFor(() => expect(uploadTargets).toEqual(['1']))

    // Switch active collection to Contratti (id 2) while file 1 is still uploading.
    rerender(
      <DocumentsView
        documentsState={makeState(docsInCols)}
        collectionsState={makeColsState(2)}
      />,
    )
    expect(screen.getByText(strings.uploadTargetCollection('Generale'))).toBeTruthy()

    await act(async () => {
      releaseFirstUpload()
    })
    await vi.waitFor(() => expect(uploadTargets).toEqual(['1', '1']))

    // Both identical error messages render without React duplicate-key warnings.
    await screen.findAllByText('a.txt: Errore duplicato')
    const keyWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.join(' ').includes('same key'),
    )
    expect(keyWarnings).toHaveLength(0)

    // Switch back to Generale and start retry on doc 3: move & delete for doc 3 must lock while retrying.
    rerender(
      <DocumentsView
        documentsState={makeState(docsInCols)}
        collectionsState={makeColsState(1)}
      />,
    )
    const retryBtn = screen.getByRole('button', { name: strings.retryDocument('scansione.pdf') })
    fireEvent.click(retryBtn)

    expect(
      screen.getByLabelText(strings.moveDocumentLabel('scansione.pdf')).hasAttribute('disabled'),
    ).toBe(true)
    expect(
      screen.getByRole('button', { name: strings.deleteDocument('scansione.pdf') }).hasAttribute('disabled'),
    ).toBe(true)
    // Other document's actions stay unlocked.
    expect(
      screen
        .getByRole('button', { name: strings.deleteDocument('contratto-fornitura.pdf') })
        .hasAttribute('disabled'),
    ).toBe(false)

    await act(async () => {
      releaseRetry()
    })
    consoleErrorSpy.mockRestore()
  })

  it('creates and renames collections directly from DocumentsView and locks actions while streaming (MO-22)', async () => {
    const createCollection = vi.fn(async (name: string) => ({
      id: 3,
      name,
      is_default: false,
      documents_total: 0,
      documents_ready: 0,
    }))
    const renameCollection = vi.fn(async (id: number, name: string) => ({
      id,
      name,
      is_default: false,
      documents_total: 1,
      documents_ready: 1,
    }))

    const defaultCols: CollectionInfo[] = [
      { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
      { id: 2, name: 'Contratti', is_default: false, documents_total: 1, documents_ready: 1 },
    ]
    const colsState = (activeId: number, cols = defaultCols): CollectionsState => ({
      collections: cols,
      activeId,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId: vi.fn(),
      refresh: vi.fn(async () => cols),
      createCollection,
      renameCollection,
      deleteCollection: vi.fn(async () => {}),
    })

    const { rerender } = render(
      <DocumentsView documentsState={makeState(DOCS)} collectionsState={colsState(2)} />,
    )

    // Create collection
    fireEvent.click(screen.getByRole('button', { name: strings.newCollection }))
    const createDialog = screen.getByRole('dialog', { name: strings.newCollectionTitle })
    fireEvent.change(within(createDialog).getByLabelText(strings.collectionNameLabel), {
      target: { value: 'Fatture' },
    })
    fireEvent.click(within(createDialog).getByRole('button', { name: strings.createCollectionSubmit }))
    await vi.waitFor(() => expect(createCollection).toHaveBeenCalledWith('Fatture'))
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // Rename active collection (Contratti)
    fireEvent.click(screen.getByRole('button', { name: strings.renameCollection }))
    const renameDialog = screen.getByRole('dialog', { name: strings.renameCollectionTitle })
    fireEvent.change(within(renameDialog).getByLabelText(strings.collectionNameLabel), {
      target: { value: 'Contratti 2026' },
    })
    fireEvent.click(within(renameDialog).getByRole('button', { name: strings.renameCollectionSubmit }))
    await vi.waitFor(() => expect(renameCollection).toHaveBeenCalledWith(2, 'Contratti 2026'))
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // Locked while streaming
    rerender(
      <DocumentsView
        documentsState={makeState(DOCS)}
        collectionsState={colsState(2)}
        streaming={true}
      />,
    )
    expect(screen.getByRole('button', { name: strings.newCollection }).hasAttribute('disabled')).toBe(
      true,
    )
    expect(
      screen.getByRole('button', { name: strings.renameCollection }).hasAttribute('disabled'),
    ).toBe(true)
  })

  it('clears hidden search query on collection switch and matches accent-insensitively (MO-23)', () => {
    const docsWithAccents: DocumentInfo[] = [
      { ...DOCS[0], id: 10, name: 'Relazione città.pdf', collection_id: 1 },
      { ...DOCS[0], id: 11, name: 'Verbale.pdf', collection_id: 2 },
    ]
    const cols: CollectionInfo[] = [
      { id: 1, name: 'Generale', is_default: true, documents_total: 1, documents_ready: 1 },
      { id: 2, name: 'Contratti', is_default: false, documents_total: 1, documents_ready: 1 },
    ]
    const makeColsState = (activeId: number): CollectionsState => ({
      collections: cols,
      activeId,
      defaultId: 1,
      loading: false,
      error: null,
      setActiveId: vi.fn(),
      refresh: vi.fn(async () => cols),
      createCollection: vi.fn(async () => cols[0]),
      renameCollection: vi.fn(async () => cols[0]),
      deleteCollection: vi.fn(async () => {}),
    })

    const { rerender } = render(
      <DocumentsView
        documentsState={makeState(docsWithAccents)}
        collectionsState={makeColsState(1)}
      />,
    )

    const searchInput = screen.getByLabelText<HTMLInputElement>(strings.documentsSearchLabel)
    fireEvent.change(searchInput, { target: { value: 'citta' } })
    expect(screen.getByText('Relazione città.pdf')).toBeTruthy()

    // Switch to collection 2: search query resets and does not hide Verbale.pdf.
    rerender(
      <DocumentsView
        documentsState={makeState(docsWithAccents)}
        collectionsState={makeColsState(2)}
      />,
    )
    expect(screen.getByLabelText<HTMLInputElement>(strings.documentsSearchLabel).value).toBe('')
    expect(screen.getByText('Verbale.pdf')).toBeTruthy()

    // Switch back to collection 1: query remains cleared.
    rerender(
      <DocumentsView
        documentsState={makeState(docsWithAccents)}
        collectionsState={makeColsState(1)}
      />,
    )
    expect(screen.getByLabelText<HTMLInputElement>(strings.documentsSearchLabel).value).toBe('')
  })

  it('ignores non-file drags and clears active drag state on window dragend (MO-23)', () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)

    const dropzone = document.querySelector<HTMLElement>('.upload')!
    fireEvent.dragEnter(dropzone, { dataTransfer: { types: ['text/plain'] } })
    expect(dropzone.dataset.dragging).toBeUndefined()

    fireEvent.dragEnter(dropzone, { dataTransfer: { types: ['Files'] } })
    expect(dropzone.dataset.dragging).toBe('true')

    fireEvent(window, new Event('dragend'))
    expect(dropzone.dataset.dragging).toBeUndefined()
  })

  it('opens extracted-text preview for ready PDF/TXT/MD with PDF disclaimer, Esc and focus return (MO-22)', async () => {
    const txtDoc: DocumentInfo = {
      id: 10,
      name: 'appunti.txt',
      mime: 'text/plain',
      status: 'ready',
      stage: 'done',
      error: null,
      pages: 1,
      created_at: '2026-12-13 09:01:00',
      collection_id: 1,
    }
    const mdDoc: DocumentInfo = {
      id: 11,
      name: 'verbale.md',
      mime: 'text/markdown',
      status: 'ready',
      stage: 'done',
      error: null,
      pages: 1,
      created_at: '2026-12-13 09:02:00',
      collection_id: 1,
    }

    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/documents/1/preview') {
        return Response.json({
          id: 1,
          name: 'contratto-fornitura.pdf',
          mime: 'application/pdf',
          status: 'ready',
          stage: 'done',
          error: null,
          pages: 12,
          collection_id: 1,
          collection_name: 'Generale',
          preview_pages: [{ page: 1, text: 'Oggetto del contratto: fornitura annuale.' }],
          truncated: false,
        })
      }
      if (url === '/api/documents/10/preview') {
        return Response.json({
          id: 10,
          name: 'appunti.txt',
          mime: 'text/plain',
          status: 'ready',
          stage: 'done',
          error: null,
          pages: 1,
          collection_id: 1,
          collection_name: 'Generale',
          preview_pages: [{ page: 1, text: 'Contenuto TXT di test.' }],
          truncated: false,
        })
      }
      if (url === '/api/documents/11/preview') {
        return Response.json({
          id: 11,
          name: 'verbale.md',
          mime: 'text/markdown',
          status: 'ready',
          stage: 'done',
          error: null,
          pages: 1,
          collection_id: 1,
          collection_name: 'Generale',
          preview_pages: [{ page: 1, text: '# Verbale\n\nPunto uno approvato.' }],
          truncated: false,
        })
      }
      return Response.json({ detail: 'Not found' }, { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = render(
      <DocumentsView documentsState={makeState([DOCS[0], txtDoc, mdDoc])} />,
    )

    // PDF preview shows disclaimer, collection, page text and Apri originale link.
    const pdfBtn = screen.getByRole('button', {
      name: strings.previewDocument('contratto-fornitura.pdf'),
    })
    fireEvent.click(pdfBtn)

    const dialog = screen.getByRole('dialog', { name: strings.previewTitle })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(await within(dialog).findByText('Oggetto del contratto: fornitura annuale.')).toBeTruthy()
    expect(within(dialog).getByText(strings.previewPdfNotice)).toBeTruthy()
    expect(
      within(dialog).getByRole('link', { name: strings.openOriginal }).getAttribute('target'),
    ).toBe('_blank')

    // Background outside the drawer is marked inert while open, and Tab stays trapped inside.
    const docsHeading = screen.getByRole('heading', { name: strings.tabDocuments, hidden: true })
    expect(docsHeading.closest('[inert]')).not.toBeNull()
    const closeBtn = within(dialog).getAllByRole('button', { name: strings.close })[0]
    expect(document.activeElement).toBe(closeBtn)
    const tabNotCancelled = fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(tabNotCancelled).toBe(false)
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Re-render (e.g. polling) preserves open state and focus; Escape closes and restores focus.
    rerender(<DocumentsView documentsState={makeState([DOCS[0], txtDoc, mdDoc])} />)
    expect(screen.getByRole('dialog', { name: strings.previewTitle })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: strings.previewTitle })).toBeNull()
    expect(document.activeElement).toBe(pdfBtn)
    expect(docsHeading.closest('[inert]')).toBeNull()

    // TXT & MD previews render extracted text without the PDF-only disclaimer.
    fireEvent.click(screen.getByRole('button', { name: strings.previewDocument('appunti.txt') }))
    const txtDialog = screen.getByRole('dialog', { name: strings.previewTitle })
    expect(await within(txtDialog).findByText('Contenuto TXT di test.')).toBeTruthy()
    expect(within(txtDialog).queryByText(strings.previewPdfNotice)).toBeNull()
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: strings.previewDocument('verbale.md') }))
    const mdDialog = screen.getByRole('dialog', { name: strings.previewTitle })
    expect(await within(mdDialog).findByText(/Punto uno approvato\./)).toBeTruthy()
    expect(within(mdDialog).queryByText(strings.previewPdfNotice)).toBeNull()
  })

  it('shows honest non-crashing messages when previewing processing or failed documents (MO-22)', async () => {
    render(<DocumentsView documentsState={makeState(DOCS)} />)

    fireEvent.click(
      screen.getByRole('button', { name: strings.previewDocument('note-riunione.md') }),
    )
    const procDialog = screen.getByRole('dialog', { name: strings.previewTitle })
    expect(within(procDialog).getByText(strings.previewProcessingNote)).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })

    fireEvent.click(screen.getByRole('button', { name: strings.previewDocument('scansione.pdf') }))
    const failedDialog = screen.getByRole('dialog', { name: strings.previewTitle })
    expect(within(failedDialog).getByText(strings.previewFailedNote)).toBeTruthy()
    expect(
      within(failedDialog).getByText('Nessun testo trovato (le scansioni non sono ancora supportate)'),
    ).toBeTruthy()
  })
})
