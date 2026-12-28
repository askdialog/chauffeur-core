import type { MouseEvent } from "react";

/** What takes its own press in a message field's box: its controls, its menus, a text to select. */
const OWN_PRESS = "button, a, input, select, textarea, [contenteditable=true], [data-popover], .selectable";

/** `onMouseDown` of the box around a message field and its buttons: the text is one short line of
 * it, so a press beside the buttons goes to the text too, its caret left where it was. */
export function fieldPress(focus: () => void) {
  return (event: MouseEvent<HTMLElement>) => {
    const box = event.currentTarget;
    const pressed = event.target as Element;
    // React also reports here the presses on a menu this box opened elsewhere on the page.
    if (event.button !== 0 || !box.contains(pressed)) return;
    const own = pressed.closest(OWN_PRESS);
    if (own && box.contains(own)) return;
    // The press itself would take the focus back out of the text.
    event.preventDefault();
    focus();
  };
}
