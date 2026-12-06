/**
 * Modern Web Guidance native <dialog> helpers:
 * - Always opens modals via showModal() (no manual role="dialog" / aria-modal / body overflow locks)
 * - Light-dismiss fallback via pointerdown + pointerup bounds when closedBy is unsupported
 * - Clears dialog.returnValue on close so stale button values never leak
 */

const attachedLightDismiss = new WeakSet();
const attachedCloseReset = new WeakSet();

function isOutsideDialogBounds(ev, dialog) {
  const rect = dialog.getBoundingClientRect();
  return (
    ev.clientX < rect.left ||
    ev.clientX > rect.right ||
    ev.clientY < rect.top ||
    ev.clientY > rect.bottom
  );
}

export function attachLightDismissFallback(dialog) {
  if (!dialog || attachedLightDismiss.has(dialog)) return;
  attachedLightDismiss.add(dialog);

  if (!('closedBy' in window.HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (ev) => {
      pressedOutside = isOutsideDialogBounds(ev, dialog);
    });
    dialog.addEventListener('pointerup', (ev) => {
      if (pressedOutside && isOutsideDialogBounds(ev, dialog)) {
        dialog.close('');
      }
      pressedOutside = false;
    });
  }
}

export function attachCloseReset(dialog, onClose) {
  if (!dialog || attachedCloseReset.has(dialog)) return;
  attachedCloseReset.add(dialog);

  dialog.addEventListener('close', () => {
    const value = dialog.returnValue || '';
    dialog.returnValue = '';
    if (typeof onClose === 'function') {
      onClose(value);
    }
  });
}

export function openModalDialog(dialog, { onClose } = {}) {
  if (!dialog) return;
  attachLightDismissFallback(dialog);
  attachCloseReset(dialog, onClose);
  if (!dialog.open && typeof dialog.showModal === 'function') {
    dialog.showModal();
  }
}

export function closeModalDialog(dialog, returnValue = '') {
  if (!dialog || !dialog.open) return;
  dialog.close(returnValue);
}
