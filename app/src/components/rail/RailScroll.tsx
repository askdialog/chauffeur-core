import { type ComponentProps, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../ui";

/**
 * A part of the rail that scrolls where it does not fit: it fades out on the side where there is
 * more. `more` says it too, over its foot, for what may leave nothing there to fade.
 */
export function RailScroll({ children, more, className, style, ...rest }: Omit<ComponentProps<"div">, "ref"> & { more?: ReactNode }) {
  const view = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [above, setAbove] = useState(false);
  const [below, setBelow] = useState(false);
  useLayoutEffect(() => {
    const element = view.current!;
    const measure = () => {
      setAbove(element.scrollTop > 1);
      setBelow(element.scrollTop + element.clientHeight < element.scrollHeight - 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(content.current!);
    element.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      element.removeEventListener("scroll", measure);
    };
  }, []);
  return (
    <>
      <div
        {...rest}
        ref={view}
        className={cx("-my-1 min-h-0 w-full overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden", className)}
        style={{ ...style, maskImage: `linear-gradient(${above ? "transparent" : "black"}, black 24px, black calc(100% - 24px), ${below ? "transparent" : "black"})` }}
      >
        <div ref={content} className="flex flex-col items-center gap-[5px] py-1">
          {children}
        </div>
      </div>
      {below && more}
    </>
  );
}
