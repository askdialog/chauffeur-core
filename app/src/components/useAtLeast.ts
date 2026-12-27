import { type RefObject, useLayoutEffect, useState } from "react";

/** Whether an element is at least this wide, in pixels, as it is resized. */
export function useAtLeast(ref: RefObject<HTMLElement | null>, px: number): boolean {
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current!;
    const measure = () => setWide(element.clientWidth >= px);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, px]);
  return wide;
}
