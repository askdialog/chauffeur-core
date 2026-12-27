// Whether something is over what the window shows for now: a dialog, the search, a picture or a presentation
// full screen, or what stands in the place of a view that crashed or is not there yet. Each says so itself
// while it shows; a new one must too, or what comes behind it is read unseen. The pages people share show
// some of these without the app: hence a count apart, that the app follows.

let covers = 0;
let tell: (covered: boolean) => void = () => {};

function count(by: 1 | -1) {
  covers += by;
  tell(covers > 0);
}

/** Says that something is over the window, until the function returned is called: a layout effect as it is. */
export function coverWindow(): () => void {
  count(1);
  return () => count(-1);
}

/** Tells whether the window is covered, now and at each change. */
export function followWindowCover(listener: (covered: boolean) => void) {
  tell = listener;
  tell(covers > 0);
}
