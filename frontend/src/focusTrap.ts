import { useEffect, type RefObject } from 'react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true',
  )
}

/** Keep keyboard Tab / Shift+Tab focus cycling inside an open modal dialog or drawer. */
export function trapTabKey(container: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== 'Tab') return
  const focusable = getFocusableElements(container)
  if (focusable.length === 0) {
    event.preventDefault()
    return
  }
  const first = focusable[0]
  const last = focusable[focusable.length - 1]
  const active = document.activeElement as HTMLElement | null
  if (event.shiftKey) {
    if (!active || active === first || !container.contains(active)) {
      event.preventDefault()
      last.focus()
    }
  } else if (!active || active === last || !container.contains(active)) {
    event.preventDefault()
    first.focus()
  }
}

/** Toggle the standard `inert` attribute so closed drawers are unreachable by keyboard or SR. */
export function setInert(element: HTMLElement | null, inert: boolean): void {
  if (!element) return
  if (inert) {
    element.setAttribute('inert', '')
  } else {
    element.removeAttribute('inert')
  }
}

interface InertBackup {
  count: number
  hadInert: boolean
  prevAriaHidden: string | null
}

const inertLocks = new WeakMap<HTMLElement, InertBackup>()

/**
 * Mark all sibling subtrees outside `modalRoot` up to `document.body` as `inert` + `aria-hidden`,
 * ref-counted so nested modals compose cleanly and restore exact original attributes on close.
 */
export function lockBackgroundInert(modalRoot: HTMLElement): () => void {
  const locked: HTMLElement[] = []
  let current: HTMLElement | null = modalRoot
  while (current && current !== document.body) {
    const parent: HTMLElement | null = current.parentElement
    if (!parent) break
    for (const child of Array.from(parent.children)) {
      if (!(child instanceof HTMLElement) || child === current) continue
      if (child.tagName === 'SCRIPT' || child.tagName === 'STYLE') continue
      const existing = inertLocks.get(child)
      if (existing) {
        existing.count += 1
      } else {
        inertLocks.set(child, {
          count: 1,
          hadInert: child.hasAttribute('inert'),
          prevAriaHidden: child.getAttribute('aria-hidden'),
        })
        child.setAttribute('inert', '')
        child.setAttribute('aria-hidden', 'true')
      }
      locked.push(child)
    }
    current = parent
  }
  return () => {
    for (const el of locked) {
      const entry = inertLocks.get(el)
      if (!entry) continue
      entry.count -= 1
      if (entry.count <= 0) {
        inertLocks.delete(el)
        if (!entry.hadInert) el.removeAttribute('inert')
        if (entry.prevAriaHidden === null) el.removeAttribute('aria-hidden')
        else el.setAttribute('aria-hidden', entry.prevAriaHidden)
      }
    }
  }
}

export function useBackgroundInert(active: boolean, ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!active || !ref.current) return
    return lockBackgroundInert(ref.current)
  }, [active, ref])
}
