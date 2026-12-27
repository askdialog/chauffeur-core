type Press = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "preventDefault"> & { currentTarget: Element };

/**
 * Up, Down, Home and End go through the controls `selector` finds in the list that hears the key,
 * and stop at its ends. Such a list carries `data-arrow-keys`: a page that has a use for these keys
 * wherever the keyboard is (the Inbox) leaves them to it.
 */
export function moveFocus(event: Press, selector: string) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const controls = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)];
  const at = controls.findIndex((control) => control === document.activeElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: controls.length - 1 }[event.key];
  if (at < 0 || to === undefined) return;
  event.preventDefault();
  controls[Math.max(0, Math.min(to, controls.length - 1))]?.focus();
}
