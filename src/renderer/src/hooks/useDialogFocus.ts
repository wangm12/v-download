import { type RefObject, useEffect, useRef } from 'react'

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'summary',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

export function visibleDialogControls(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((element) => {
      if (element.tabIndex < 0 || element.getClientRects().length === 0) return false
      // Chromium can retain layout boxes for controls inside closed disclosures.
      for (let parent = element.parentElement; parent && parent !== dialog; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement && !parent.open && element.parentElement !== parent) return false
        if (parent instanceof HTMLDetailsElement && !parent.open && element.tagName !== 'SUMMARY') return false
      }
      return true
    })
}

const dialogStack: symbol[] = []

/** Gives small custom dialogs the same Escape, focus-trap and focus-restore behavior. */
export function useDialogFocus<T extends HTMLElement>(
  onClose: () => void,
  initialFocusRef?: RefObject<HTMLElement | null>
) {
  const dialogRef = useRef<T>(null)
  const closeRef = useRef(onClose)
  const initialFocusTargetRef = useRef(initialFocusRef)

  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])

  useEffect(() => {
    initialFocusTargetRef.current = initialFocusRef
  }, [initialFocusRef])

  useEffect(() => {
    const dialogId = Symbol('dialog')
    dialogStack.push(dialogId)
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const dialog = dialogRef.current
    const focusInitial = () => {
      const focusable = dialog ? visibleDialogControls(dialog) : []
      const preferred = initialFocusTargetRef.current?.current ?? null
      const target =
        preferred && focusable.includes(preferred) ? preferred : (focusable[0] ?? dialog)
      target?.focus()
    }
    const frame = window.requestAnimationFrame(focusInitial)
    const onKeyDown = (event: KeyboardEvent) => {
      if (dialogStack[dialogStack.length - 1] !== dialogId) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        event.stopImmediatePropagation()
        closeRef.current()
        return
      }
      if (event.key !== 'Tab' || !dialog) return
      const focusable = visibleDialogControls(dialog)
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || !dialog.contains(active) || active === dialog) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      const stackIdx = dialogStack.lastIndexOf(dialogId)
      if (stackIdx !== -1) dialogStack.splice(stackIdx, 1)
      window.cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKeyDown, true)
      if (opener && opener.isConnected) opener.focus()
    }
  }, [])

  return dialogRef
}
