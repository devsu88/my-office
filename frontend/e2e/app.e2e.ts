import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { strings } from '../src/strings.it.ts'

// The tests run in order against one backend (playwright.config.ts): the first test starts from
// zero documents (onboarding) and uploads the invoice, the next asks about it and checks desktop,
// mobile and dark/reduced-motion layouts, and the last deletes it and verifies historical citations.
test.describe.configure({ mode: 'serial' })

const invoice = 'fattura_2026_047.pdf'
const invoicePath = `${import.meta.dirname}/../../samples/${invoice}`
const contract = 'contratto_fornitura.pdf'
const contractPath = `${import.meta.dirname}/../../samples/${contract}`

function tab(page: Page, name: string) {
  return page.getByRole('navigation').getByRole('button', { name, exact: true })
}

function invoiceRow(page: Page) {
  return page.getByRole('row').filter({ hasText: invoice })
}

/** NFR-1 / AC-16: fail if the SPA ever makes an outbound request off loopback at runtime. */
function trackExternalRequests(page: Page) {
  const external: string[] = []
  page.on('request', (req) => {
    const url = req.url()
    if (url.startsWith('data:') || url.startsWith('blob:')) return
    const parsed = new URL(url)
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      external.push(url)
    }
  })
  return external
}

test('starts with onboarding, uploads a PDF until ready, supports search and rejects unsupported files (FR-1, FR-7, FR-9, FR-25)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')

  // Zero-document onboarding guides the user to add their first document.
  await expect(page.getByText(strings.onboardingTitle)).toBeVisible()
  await page.getByRole('button', { name: strings.onboardingAddFirst }).click()
  await expect(page.getByText(strings.documentsEmpty)).toBeVisible()

  await page.getByLabel(strings.uploadLabel).setInputFiles([
    { name: invoice, mimeType: 'application/pdf', buffer: readFileSync(invoicePath) },
    { name: 'note.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('not a pdf') },
  ])

  // The status list polls every 2 s while a document is processing.
  await expect(invoiceRow(page)).toContainText(strings.status.ready, { timeout: 15_000 })
  await expect(invoiceRow(page).getByRole('cell').nth(2)).toHaveText('2') // Pagine
  await expect(page.getByText(/Tipo di file non supportato/)).toBeVisible()
  await expect(page.getByRole('row').filter({ hasText: 'note.docx' })).toHaveCount(0)

  // File-name search filters the table and announces results.
  const search = page.getByLabel(strings.documentsSearchLabel)
  await search.fill('fattura')
  await expect(page.getByText(strings.documentsSearchCount(1, 1))).toBeVisible()
  await search.fill('nessuno')
  await expect(invoiceRow(page)).toHaveCount(0)
  await page.getByRole('button', { name: strings.documentsSearchClear }).click()
  await expect(invoiceRow(page)).toHaveCount(1)

  expect(external).toEqual([])
})

test('answers with citations, opens source drawer without overlap, and persists across reload (FR-12, FR-14, FR-15, AC-12)', async ({
  page,
  request,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')
  await tab(page, strings.tabChat).click()

  // Healthy local status badge, extended status panel, collection scope bar and suggested questions.
  const badge = page.getByRole('button', { name: strings.statusBadgeHealthy })
  await expect(badge).toBeVisible()
  await badge.click()
  const statusDialog = page.getByRole('dialog', { name: strings.statusPanelTitle })
  await expect(statusDialog).toContainText(strings.statusDocumentsSummary(1, 0, 0))
  await expect(statusDialog).toContainText('Qwen3.5 4B')
  await expect(statusDialog).not.toContainText('.gguf')
  await expect(statusDialog).not.toContainText('Q4_K_M')
  await expect(statusDialog).toContainText('0.1.0')
  await expect(statusDialog).not.toContainText(strings.statusLastIndexedNone)
  await page.keyboard.press('Escape')
  await expect(statusDialog).not.toBeVisible()

  await expect(page.getByText(strings.collectionScopeCount('Generale', 1))).toBeVisible()
  await expect(page.getByRole('button', { name: strings.suggestedQuestions[0] })).toBeVisible()

  await page.getByLabel(strings.questionLabel).fill('Qual è il totale della fattura n. 47?')
  await page.getByRole('button', { name: strings.send }).click()

  const thread = page.getByRole('region', { name: strings.tabChat })
  await expect(thread.getByText('1.830,00 euro')).toBeVisible()
  await expect(
    page.getByRole('button', { name: new RegExp(`${invoice}, pagina 1$`) }),
  ).toBeVisible()

  const page2Chip = page.getByRole('button', { name: new RegExp(`${invoice}, pagina 2$`) })
  await expect(page2Chip).toBeVisible()

  // Appendix A: scrolling to the bottom must leave the last source card completely above the sticky composer.
  await page.evaluate('window.scrollTo(0, document.body.scrollHeight)')
  const lastCardBox = await page.locator('.source-list-card').last().boundingBox()
  const composerBox = await page.locator('.composer-dock').boundingBox()
  expect(lastCardBox).not.toBeNull()
  expect(composerBox).not.toBeNull()
  expect(lastCardBox!.y + lastCardBox!.height).toBeLessThanOrEqual(composerBox!.y + 1)

  // Clicking the citation opens the source drawer without opening a new tab (FR-14, AC-12).
  const pagesBefore = page.context().pages().length
  await page2Chip.click()
  const drawer = page.getByRole('dialog', { name: strings.citedSource })
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText(invoice)
  await expect(drawer).toContainText(strings.pageFull(2))
  const openOriginal = drawer.getByRole('link', { name: strings.openOriginalAtPage(2) })
  await expect(openOriginal).toHaveAttribute('target', '_blank')
  const href = await openOriginal.getAttribute('href')
  expect(href).toMatch(/^\/api\/documents\/\d+\/file#page=2$/)
  expect(page.context().pages()).toHaveLength(pagesBefore)
  await page.keyboard.press('Escape')
  await expect(drawer).not.toBeVisible()

  // Headless Chrome downloads PDFs instead of showing them, so check what the link serves: the
  // PDF itself, inline, which the browser's viewer opens at #page=2 (checked by hand on
  // 2026-11-20, see plan.md).
  const file = await request.get(href!)
  expect(file.status()).toBe(200)
  expect(file.headers()['content-type']).toBe('application/pdf')
  expect(file.headers()['content-disposition']).toMatch(/^inline/)

  // The conversation is saved: it is still there, with its citations, after a reload.
  await page.reload()
  await page.getByRole('button', { name: strings.conversationsButton }).click()
  const convDrawer = page.getByRole('dialog', { name: strings.conversationsLabel })
  await convDrawer.getByRole('button', { name: /fattura/i }).first().click()
  await expect(page2Chip).toBeVisible()

  expect(external).toEqual([])
})

test('keeps the latest generated message visible above the composer without jumping up on send', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/')

  for (let i = 1; i <= 3; i++) {
    await page.getByLabel(strings.questionLabel).fill(`Domanda di verifica ${i}?`)
    await page.getByRole('button', { name: strings.send }).click()
    const completed = page.locator('.message.assistant:not([aria-busy="true"])')
    await expect(completed).toHaveCount(i)

    const lastBox = await completed.last().boundingBox()
    const composerBox = await page.locator('.composer-dock').boundingBox()
    expect(lastBox).not.toBeNull()
    expect(composerBox).not.toBeNull()
    expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(composerBox!.y + 1)
  }

  await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
  const scrollBefore = await page.evaluate<number>('window.scrollY')

  await page.getByLabel(strings.questionLabel).fill('Domanda di verifica 4?')
  await page.getByRole('button', { name: strings.send }).click()
  const completed4 = page.locator('.message.assistant:not([aria-busy="true"])')
  await expect(completed4).toHaveCount(4)

  const scrollAfter = await page.evaluate<number>('window.scrollY')
  const lastBox4 = await completed4.last().boundingBox()
  const composerBox4 = await page.locator('.composer-dock').boundingBox()
  expect(scrollAfter).toBeGreaterThanOrEqual(scrollBefore)
  expect(lastBox4).not.toBeNull()
  expect(composerBox4).not.toBeNull()
  expect(lastBox4!.y + lastBox4!.height).toBeLessThanOrEqual(composerBox4!.y + 1)

  // Clean up test conversation so subsequent tests see the exact initial library state.
  await page.getByRole('button', { name: strings.conversationsButton }).click()
  const delConvBtn = page.getByRole('button', {
    name: strings.deleteConversation('Domanda di verifica 1?'),
  })
  await delConvBtn.click()
  const delDialog = page.getByRole('alertdialog', { name: strings.deleteConversationTitle })
  await delDialog.getByRole('button', { name: strings.delete }).click()
  await expect(delConvBtn).toHaveCount(0)
})

test('mobile 390 px layout, dark mode and reduced motion have no horizontal overflow or composer overlap (NFR-7, AC-16)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.goto('/')

  // Compact header stays within ~25% of mobile viewport height and causes no horizontal overflow.
  const headerBox = await page.locator('.app-header').boundingBox()
  expect(headerBox).not.toBeNull()
  expect(headerBox!.height).toBeLessThanOrEqual(844 * 0.25)

  const checkNoHorizontalScroll = async () => {
    const overflow = await page.evaluate<number>(
      'document.documentElement.scrollWidth - window.innerWidth',
    )
    expect(overflow).toBeLessThanOrEqual(0)
  }

  await checkNoHorizontalScroll()

  // Reopen saved conversation on mobile, check last source card is above composer, and open fullscreen drawer.
  await page.getByRole('button', { name: strings.conversationsButton }).click()
  const convDrawer = page.getByRole('dialog', { name: strings.conversationsLabel })
  await convDrawer.getByRole('button', { name: /fattura/i }).first().click()
  await expect(page.locator('.source-list-card').first()).toBeVisible()
  await checkNoHorizontalScroll()

  await page.evaluate('window.scrollTo(0, document.body.scrollHeight)')
  const lastCardBox = await page.locator('.source-list-card').last().boundingBox()
  const composerBox = await page.locator('.composer-dock').boundingBox()
  expect(lastCardBox).not.toBeNull()
  expect(composerBox).not.toBeNull()
  expect(lastCardBox!.y + lastCardBox!.height).toBeLessThanOrEqual(composerBox!.y + 1)

  await page.locator('.source-list-card').first().click()
  const sourceDrawer = page.getByRole('dialog', { name: strings.citedSource })
  await expect(sourceDrawer).toBeVisible()
  const drawerBox = await sourceDrawer.boundingBox()
  expect(drawerBox!.width).toBeGreaterThanOrEqual(388)
  await page.keyboard.press('Escape')

  // Check mobile Documents cards view and in-app text preview have no horizontal overflow (MO-22).
  await tab(page, strings.tabDocuments).click()
  await expect(page.getByRole('link', { name: invoice, exact: true })).toBeVisible()
  await checkNoHorizontalScroll()

  const previewBtn = page.getByRole('button', { name: strings.previewDocument(invoice) })
  await previewBtn.click()
  const previewDrawer = page.getByRole('dialog', { name: strings.previewTitle })
  await expect(previewDrawer).toBeVisible()
  await expect(previewDrawer).toContainText(strings.previewPdfNotice)
  await expect(previewDrawer).toContainText('1.830,00')
  await expect(previewDrawer.getByRole('link', { name: strings.openOriginal })).toHaveAttribute(
    'target',
    '_blank',
  )
  await checkNoHorizontalScroll()
  await page.keyboard.press('Escape')
  await expect(previewDrawer).not.toBeVisible()
  await expect(previewBtn).toBeFocused()

  // Check 200% desktop zoom equivalent (640x360 CSS viewport, WCAG 1.4.10 Reflow).
  await page.setViewportSize({ width: 640, height: 360 })
  await tab(page, strings.tabChat).click()
  await expect(page.getByLabel(strings.questionLabel)).toBeVisible()
  await checkNoHorizontalScroll()

  expect(external).toEqual([])
})

test('isolates documents, citations and conversations across collections and preserves documents on collection delete (FR-26, AC-17, AC-18)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')
  await tab(page, strings.tabChat).click()

  // Create a second collection "Contratti" from CollectionSelector.
  await page.getByRole('button', { name: strings.newCollection }).click()
  const createDialog = page.getByRole('dialog', { name: strings.newCollectionTitle })
  await createDialog.getByLabel(strings.collectionNameLabel).fill('Contratti')
  await createDialog.getByRole('button', { name: strings.create }).click()

  // Empty new collection shows onboarding and routes upload straight into "Contratti".
  await expect(page.getByText(strings.onboardingTitle)).toBeVisible()
  await page.getByRole('button', { name: strings.onboardingAddFirst }).click()
  await expect(page.getByText(strings.uploadTargetCollection('Contratti'))).toBeVisible()

  await page
    .getByLabel(strings.uploadLabel)
    .setInputFiles([
      { name: contract, mimeType: 'application/pdf', buffer: readFileSync(contractPath) },
    ])
  const contractRow = page.getByRole('row').filter({ hasText: contract })
  await expect(contractRow).toContainText(strings.status.ready, { timeout: 15_000 })
  await expect(invoiceRow(page)).toHaveCount(0) // Generale's invoice is isolated from Contratti filter

  // Ask inside Contratti: citations must come strictly from contratto_fornitura.pdf.
  await tab(page, strings.tabChat).click()
  await expect(page.getByText(strings.collectionScopeCount('Contratti', 1))).toBeVisible()
  await expect(
    page.getByRole('button', { name: strings.suggestedQuestionsContracts[0] }),
  ).toBeVisible()
  await page.getByLabel(strings.questionLabel).fill('Qual è la durata del contratto?')
  await page.getByRole('button', { name: strings.send }).click()

  const firstCard = page.locator('.source-list-card').first()
  await expect(firstCard).toBeVisible()
  await expect(firstCard).toContainText(contract)
  await expect(firstCard).not.toContainText(invoice)

  // Switch back to Generale: Contratti thread clears and conversations stay separated.
  await page.getByRole('tab', { name: strings.collectionTabAria('Generale', 1) }).click()
  await expect(page.locator('.source-list-card')).toHaveCount(0)
  await page.getByRole('button', { name: strings.conversationsButton }).click()
  const convDrawer = page.getByRole('dialog', { name: strings.conversationsLabel })
  await expect(convDrawer.getByRole('button', { name: /fattura/i }).first()).toBeVisible()
  await expect(convDrawer.getByRole('button', { name: /durata del contratto/i })).toHaveCount(0)
  await page.keyboard.press('Escape')

  // Delete "Contratti": its document moves safely to Generale with zero data loss.
  await page.getByRole('tab', { name: strings.collectionTabAria('Contratti', 1) }).click()
  await page.getByRole('button', { name: strings.deleteCollection }).click()
  const delColDialog = page.getByRole('alertdialog', { name: strings.deleteCollectionTitle })
  await expect(delColDialog).toContainText('Generale')
  await delColDialog.getByRole('button', { name: strings.delete }).click()

  await expect(page.getByText(strings.collectionScopeCount('Generale', 2))).toBeVisible()
  await tab(page, strings.tabDocuments).click()
  await expect(invoiceRow(page)).toHaveCount(1)
  await expect(contractRow).toHaveCount(1)

  // Clean up contract so the subsequent invoice deletion test ends on an empty library.
  await page.getByRole('button', { name: strings.deleteDocument(contract) }).click()
  const delDocDialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await delDocDialog.getByRole('button', { name: strings.delete }).click()
  await expect(contractRow).toHaveCount(0)

  expect(external).toEqual([])
})

test('deletes a document via in-UI confirmation and keeps historical citation readable (FR-8, FR-14, FR-25)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')
  await tab(page, strings.tabDocuments).click()
  await page.getByRole('button', { name: strings.deleteDocument(invoice) }).click()
  const dialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: strings.delete }).click()

  await expect(invoiceRow(page)).toHaveCount(0)
  await expect(page.getByText(strings.documentsEmpty)).toBeVisible()

  // Historical citation in the saved conversation stays readable in SourceDrawer without a ghost link.
  await tab(page, strings.tabChat).click()
  await page.getByRole('button', { name: strings.conversationsButton }).click()
  const convDrawer = page.getByRole('dialog', { name: strings.conversationsLabel })
  await convDrawer.getByRole('button', { name: /fattura/i }).first().click()
  const deletedCard = page.locator('.source-list-card').first()
  await expect(deletedCard).toContainText(strings.documentDeleted)
  await deletedCard.click()

  const sourceDrawer = page.getByRole('dialog', { name: strings.citedSource })
  await expect(sourceDrawer).toContainText(strings.documentDeletedHistoryNote)
  await expect(sourceDrawer.getByRole('link')).toHaveCount(0)

  expect(external).toEqual([])
})

test('supports drag-and-drop validation, failed stage, and atomic retry without duplicates (FR-28, AC-20)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')
  await tab(page, strings.tabDocuments).click()

  // Drag-and-drop of an unsupported file surfaces the exact 415 Italian error.
  await page.evaluate(
    '(() => { const dt = new DataTransfer(); dt.items.add(new File(["x"], "drop.docx", { type: "application/octet-stream" })); document.querySelector(".upload").dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt })); })()',
  )
  await expect(page.getByText(/drop\.docx:.*non supportato/)).toBeVisible()

  // Upload an empty .txt file -> stage becomes Errore with "Nessun testo trovato" and Riprova.
  const emptyDoc = 'vuoto.txt'
  await page
    .getByLabel(strings.uploadLabel)
    .setInputFiles([{ name: emptyDoc, mimeType: 'text/plain', buffer: Buffer.from('   ') }])

  const emptyRow = page.getByRole('row').filter({ hasText: emptyDoc })
  await expect(emptyRow).toContainText(strings.stages.error, { timeout: 15_000 })
  await expect(emptyRow).toContainText('Nessun testo trovato')

  const retryButton = page.getByRole('button', { name: strings.retryDocument(emptyDoc) })
  await expect(retryButton).toBeVisible()
  const [retryResponse] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes('/retry') && res.request().method() === 'POST',
    ),
    retryButton.click(),
  ])
  expect(retryResponse.status()).toBe(202)

  // After retry settles, only one row exists for vuoto.txt (no duplicates).
  await expect(emptyRow).toHaveCount(1)
  await expect(emptyRow).toContainText(strings.stages.error, { timeout: 15_000 })

  // Previewing a failed document shows an honest message without crashing (MO-22).
  await page.getByRole('button', { name: strings.previewDocument(emptyDoc) }).click()
  const failedPreview = page.getByRole('dialog', { name: strings.previewTitle })
  await expect(failedPreview).toContainText(strings.previewFailedNote)
  await expect(failedPreview).toContainText('Nessun testo trovato')
  await page.keyboard.press('Escape')
  await expect(failedPreview).not.toBeVisible()

  await page.getByRole('button', { name: strings.deleteDocument(emptyDoc) }).click()
  const delDialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await delDialog.getByRole('button', { name: strings.delete }).click()
  await expect(emptyRow).toHaveCount(0)

  // Previewing a Markdown file renders extracted text without the PDF-only notice (MO-22).
  const mdDoc = 'nota_preview.md'
  await page
    .getByLabel(strings.uploadLabel)
    .setInputFiles([{ name: mdDoc, mimeType: 'text/markdown', buffer: Buffer.from('# Titolo\n\nContenuto markdown.') }])
  const mdRow = page.getByRole('row').filter({ hasText: mdDoc })
  await expect(mdRow).toContainText(strings.status.ready, { timeout: 15_000 })
  await page.getByRole('button', { name: strings.previewDocument(mdDoc) }).click()
  const mdPreview = page.getByRole('dialog', { name: strings.previewTitle })
  await expect(mdPreview).toContainText('Contenuto markdown.')
  await expect(mdPreview).not.toContainText(strings.previewPdfNotice)
  await page.keyboard.press('Escape')
  await expect(mdPreview).not.toBeVisible()
  await page.getByRole('button', { name: strings.deleteDocument(mdDoc) }).click()
  const delMdDialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await delMdDialog.getByRole('button', { name: strings.delete }).click()
  await expect(mdRow).toHaveCount(0)

  expect(external).toEqual([])
})

test('blocks cross-origin mutation requests with 403 at runtime (MO-01)', async ({ request }) => {
  const blocked = await request.post('/api/collections', {
    headers: { Origin: 'https://evil.example' },
    data: { name: 'Blocked' },
  })
  expect(blocked.status()).toBe(403)

  const ok = await request.get('/api/health')
  expect(ok.status()).toBe(200)
})

test('keeps collection dialog focus and typed input across real 10s health polling (MO-04)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.goto('/')

  await page.getByRole('button', { name: strings.newCollection }).click()
  const dialog = page.getByRole('dialog', { name: strings.newCollectionTitle })
  const input = dialog.getByLabel(strings.collectionNameLabel)
  await expect(input).toBeFocused()
  await input.fill('Bozza polling')

  // Wait for a real /api/health poll tick (~10s).
  await page.waitForResponse(
    (res) => res.url().endsWith('/api/health') && res.status() === 200,
    { timeout: 15_000 },
  )

  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Bozza polling')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(external).toEqual([])
})

test('surfaces collections fetch error, blocks composer, and recovers on retry (MO-05)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.route('**/api/collections', (route) => route.abort())
  await page.goto('/')

  await expect(page.getByRole('alert').first()).toBeVisible()
  await expect(page.getByLabel(strings.questionLabel)).toBeDisabled()

  await page.unroute('**/api/collections')
  await page.getByRole('button', { name: strings.retry }).click()
  await expect(page.getByRole('tab', { name: /Generale/ })).toBeVisible()
  expect(external).toEqual([])
})

test('keeps status dialog within 640x400 viewport and traps Tab focus (MO-17)', async ({ page }) => {
  const external = trackExternalRequests(page)
  await page.setViewportSize({ width: 640, height: 400 })
  await page.goto('/')

  const trigger = page.locator('button.status-badge')
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: strings.statusPanelTitle })
  await expect(dialog).toBeVisible()

  const box = await dialog.boundingBox()
  expect(box).not.toBeNull()
  expect(box!.height).toBeLessThanOrEqual(400)

  await page.keyboard.press('Tab')
  await expect(dialog.locator(':focus')).toHaveCount(1)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(external).toEqual([])
})

test('renders Documents table without page horizontal overflow at 820px width (MO-23)', async ({
  page,
}) => {
  const external = trackExternalRequests(page)
  await page.setViewportSize({ width: 820, height: 800 })
  await page.goto('/')
  await tab(page, strings.tabDocuments).click()

  const tempDoc = 'layout_check.txt'
  await page.getByLabel(strings.uploadLabel).setInputFiles([
    {
      name: tempDoc,
      mimeType: 'text/plain',
      buffer: Buffer.from('Testo verifica layout tabella.'),
    },
  ])

  const row = page.getByRole('row').filter({ hasText: tempDoc })
  await expect(row).toContainText(strings.status.ready, { timeout: 15_000 })

  const fitsViewport = await page.evaluate(
    'document.documentElement.scrollWidth <= window.innerWidth',
  )
  expect(fitsViewport).toBe(true)

  // Previewing a .txt file renders extracted text without the PDF notice (MO-22).
  await page.getByRole('button', { name: strings.previewDocument(tempDoc) }).click()
  const txtPreview = page.getByRole('dialog', { name: strings.previewTitle })
  await expect(txtPreview).toContainText('Testo verifica layout tabella.')
  await expect(txtPreview).not.toContainText(strings.previewPdfNotice)
  await page.keyboard.press('Escape')
  await expect(txtPreview).not.toBeVisible()

  await page.getByRole('button', { name: strings.deleteDocument(tempDoc) }).click()
  const delDialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await delDialog.getByRole('button', { name: strings.delete }).click()
  await expect(row).toHaveCount(0)
  expect(external).toEqual([])
})
