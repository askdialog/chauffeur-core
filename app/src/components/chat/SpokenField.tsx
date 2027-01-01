// A plain text field one can speak in (docs/adr/dictation-where-one-writes.md). It holds nothing but
// text: what is understood so far of what one says, which is none yet, shows right over the
// microphone. The field gives it the room, two lines at most, and nothing around it moves.

import { type ComponentProps, useLayoutEffect, useRef } from "react";
import { fieldPress } from "@/lib/fieldPress";
import { useSoFar } from "@/state/dictation";
import { cx } from "../ui";

/** `className` sets its height, the size of its text and the room at its sides (`*:px-3`). */
export function SpokenField({ field, className, ...props }: ComponentProps<"textarea"> & { field: string }) {
  const soFar = useSoFar(field);
  const box = useRef<HTMLDivElement>(null);
  const area = () => box.current!.querySelector("textarea")!;
  const height = useRef(0);
  // The end of its text stays in sight if it was, when a line is taken from it.
  useLayoutEffect(() => {
    const { scrollTop, scrollHeight, clientHeight } = area();
    if (scrollTop + height.current >= scrollHeight) area().scrollTop = scrollHeight;
    height.current = clientHeight;
  }, [soFar]);
  return (
    <div ref={box} onMouseDown={fieldPress(() => area().focus())} className={cx("flex flex-col leading-normal", className)}>
      {/* Its example, in a grey of its own, would read as the start of the words. */}
      <textarea {...props} className={cx("block min-h-0 w-full flex-1 resize-none bg-transparent text-fg focus:outline-none", soFar ? "placeholder:text-transparent" : "pb-1.5 placeholder:text-faint")} />
      {soFar && (
        <div aria-hidden className="mb-1.5 flex max-h-[2lh] shrink-0 flex-col justify-end overflow-hidden text-muted" data-testid="dictate-so-far">
          <p className="shrink-0">{soFar}</p>
        </div>
      )}
    </div>
  );
}
