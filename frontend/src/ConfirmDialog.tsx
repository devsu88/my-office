import { useEffect, useId, useRef, type RefObject } from 'react'
import { trapTabKey, useBackgroundInert } from './focusTrap'
import { strings } from './strings.it'

export interface ConfirmDialogProps {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  cancelLabel?: string
  destructive?: boolean
  fallbackFocusRef?: RefObject<HTMLElement | null>
  onConfirm: () => void
  onCancel: () => void
}

/** Accessible in-UI confirmation dialog replacing native browser dialogs (FR-16, FR-25). */
export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = strings.cancel,
  destructive = true,
  fallbackFocusRef,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const titleId = useId()
  const descId = useId()
  const layerRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCancelRef = useRef(onCancel)
  const fallbackRef = useRef(fallbackFocusRef)

  useBackgroundInert(open, layerRef)

  useEffect(() => {
    onCancelRef.current = onCancel
    fallbackRef.current = fallbackFocusRef
  }, [onCancel, fallbackFocusRef])

  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement as HTMLElement | null
    const getFallback = () => fallbackRef.current?.current ?? null
    cancelRef.current?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onCancelRef.current()
        return
      }
      if (dialogRef.current) trapTabKey(dialogRef.current, event)
    }

    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown, true)
      const prev = previousFocusRef.current
      if (prev && prev.isConnected && prev !== document.body && !prev.hasAttribute('disabled')) {
        prev.focus()
      } else {
        getFallback()?.focus()
      }
    }
  }, [open])

  if (!open) return null

  return (
    <div ref={layerRef} className="dialog-layer">
      <div className="scrim" onClick={onCancel} aria-hidden="true" />
      <div
        ref={dialogRef}
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
      >
        <h2 id={titleId} className="confirm-dialog-title">
          {title}
        </h2>
        <p id={descId} className="confirm-dialog-desc">
          {description}
        </p>
        <div className="confirm-dialog-actions">
          <button ref={cancelRef} type="button" className="button" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`button ${destructive ? 'danger' : 'primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
