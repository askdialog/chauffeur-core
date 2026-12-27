// A layout for the test's DOM, which has none (inside a `domTest`): each element without children is a line of
// 20 px, one under the other, higher by what the elements around it are scrolled (`scrollTop`).

export function stackLines() {
  window.Element.prototype.getBoundingClientRect = function (this: Element) {
    const lines = [...document.querySelectorAll("*")].filter((element) => element.childElementCount === 0);
    let top = 20 * lines.findIndex((line) => this.contains(line as never));
    for (let around = this.parentElement; around; around = around.parentElement) top -= around.scrollTop;
    return { left: 0, top, right: 100, bottom: top + 20, width: 100, height: 20, x: 0, y: top } as never;
  };
}
