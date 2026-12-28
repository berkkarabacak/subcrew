// Movement shared by the pages. "Reduce motion" on the device is respected.
import { reducedMotion } from './colours.js';

/** A page that was just opened fades in and settles. */
export function enterPage(el) {
  if (reducedMotion() || !el.animate) return;
  el.animate(
    [{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }],
    { duration: 260, easing: 'cubic-bezier(.2, .7, .2, 1)' },
  );
}
