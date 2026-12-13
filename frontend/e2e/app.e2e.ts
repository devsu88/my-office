import { readFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { strings } from '../src/strings.it.ts'

// The tests run in order against one backend (playwright.config.ts): the chat test asks about
// the invoice the documents test uploads, and the last test deletes it.
test.describe.configure({ mode: 'serial' })

const invoice = 'fattura_2026_047.pdf'
const invoicePath = `${import.meta.dirname}/../../samples/${invoice}`

function tab(page: Page, name: string) {
  return page.getByRole('navigation').getByRole('button', { name, exact: true })
}

function invoiceRow(page: Page) {
  return page.getByRole('row').filter({ hasText: invoice })
}

test('uploads a PDF until it is ready and rejects an unsupported file (FR-1, FR-7, FR-9)', async ({
  page,
}) => {
  await page.goto('/')
  await tab(page, strings.tabDocuments).click()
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
})

test('answers with citations whose page-2 chip opens the PDF at page 2 (FR-12, FR-14, FR-15, AC-12)', async ({
  page,
  request,
}) => {
  await page.goto('/')
  await tab(page, strings.tabChat).click()
  await page.getByLabel(strings.questionLabel).fill('Qual è il totale della fattura n. 47?')
  await page.getByRole('button', { name: strings.send }).click()

  const thread = page.getByRole('region', { name: strings.tabChat })
  await expect(thread.getByText('1.830,00 euro')).toBeVisible()
  await expect(
    page.getByRole('button', { name: new RegExp(`${invoice}, pagina 1$`) }),
  ).toBeVisible()

  const page2Chip = page.getByRole('button', { name: new RegExp(`${invoice}, pagina 2$`) })
  await expect(page2Chip).toBeVisible()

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
})

test('deletes a document after in-UI confirmation (FR-8, FR-25)', async ({ page }) => {
  await page.goto('/')
  await tab(page, strings.tabDocuments).click()
  await page.getByRole('button', { name: strings.deleteDocument(invoice) }).click()
  const dialog = page.getByRole('alertdialog', { name: strings.deleteDocumentTitle })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: strings.delete }).click()

  await expect(invoiceRow(page)).toHaveCount(0)
  await expect(page.getByText(strings.documentsEmpty)).toBeVisible()
})
