/**
 * Sends an event of the runtime's own: `isTrusted` is true, as it is of what a browser sends. With `dispatchEvent()` and
 * `click()` it is false: those are for the page. (The bundles of a page share its event classes, so this goes by a method.)
 */
export const fire = (to: object, event: object): boolean => (to as { _fire(event: object): boolean })._fire(event);
