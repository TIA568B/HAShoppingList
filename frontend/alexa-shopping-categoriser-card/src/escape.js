// Safe text helpers. The card NEVER injects raw user text as HTML; it uses
// textContent for DOM writes. escapeHtml is provided only for the rare case of building
// a string that will be assigned to a trusted template, and is defensive by default.

export function escapeHtml(value) {
  if (value == null) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Set text content safely on an element (preferred over innerHTML for user text).
export function setText(el, value) {
  el.textContent = value == null ? "" : String(value);
}

// Prevent keystrokes typed into a form field from bubbling out of the card and triggering
// Home Assistant's global keyboard shortcuts (e.g. "c" quick-bar, "e", "a"). HA registers a
// shortcut listener on `window` (tinykeys, via ShortcutManager); without this, typing a
// category/shop/item name fires those shortcuts and the field is unusable.
//
// We register in the CAPTURE phase (as well as bubble) and use stopImmediatePropagation so
// the event never reaches HA's window-level listener regardless of which phase HA listens in.
// A plain bubble-phase stopPropagation is not enough if HA ever listens in the capture phase
// (the event would reach window before our handler ran). We deliberately do NOT call
// preventDefault, so the keystroke still lands in the input as normal text.
//
// Any key handler the field itself needs (e.g. Enter to submit) must be registered BEFORE
// calling this, in the capture phase, or it is swallowed too.
export function stopKeyboardPropagation(el) {
  const swallow = (e) => e.stopImmediatePropagation();
  for (const type of ["keydown", "keyup", "keypress"]) {
    el.addEventListener(type, swallow, { capture: true });
    el.addEventListener(type, swallow);
  }
}
