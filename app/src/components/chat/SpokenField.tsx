// A plain text field one can speak in (docs/adr/dictation-where-one-writes.md). It holds nothing but
// text: what is understood so far of what one says, which is none yet, shows where it will be while
// the field is empty, else right over the microphone. The field gives it the room: nothing around it
// moves.

import { type ComponentProps, useLayoutEffect, useRef } from "react";
import { fieldPress } from "@/lib/fieldPress";
import { useSoFar } from "@/state/dictation";
import { cx } from "../ui";

/**
 * `className` sets its height, the size of its text, and the room at its sides (`*:px-3`) and above it
 * (`[--above:11px]`). `example`: what it holds is one, which gives way to what one says.
 */
export function SpokenField({ field, example = false, className, ...props }: ComponentProps<"textarea"> & { field: string; example?: boolean }) {
  const soFar = useSoFar(field);
  const empty = example || !props.value;
  const box = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const area = () => box.current!.querySelector("textarea")!;
  const height = useRef(0);
  useLayoutEffect(() => {
    // The latest words are the ones to see. The caret of an empty field, before them, goes out of sight with their start.
    if (words.current) words.current.scrollTop = words.current.scrollHeight;
    area().style.caretColor = empty && words.current?.scrollTop ? "transparent" : "";
    // The end of its text stays in sight if it was, when a line is taken from it.
    const { scrollTop, scrollHeight, clientHeight } = area();
    if (scrollTop + height.current >= scrollHeight) area().scrollTop = scrollHeight;
    height.current = clientHeight;
  }, [soFar, empty]);
  return (
    <div ref={box} onMouseDown={fieldPress(() => area().focus())} className={cx("relative flex flex-col leading-normal", className)}>
      {/* Its example, in a grey of its own, would read as the start of the words. */}
      <textarea
        {...props}
        className={cx(
          "block min-h-0 w-full flex-1 resize-none bg-transparent pt-(--above) focus:outline-none",
          soFar && example ? "text-transparent" : "text-fg",
          soFar ? "placeholder:text-transparent" : "placeholder:text-faint",
          (!soFar || empty) && "pb-1.5",
        )}
      />
      {soFar && (
        // Over the field it is laid out as its text, its scrollbar included: the lines break where they will.
        <div
          ref={words}
          aria-hidden
          className={cx("break-words whitespace-pre-wrap text-muted", empty ? "pointer-events-none absolute inset-0 overflow-y-auto pt-(--above) pb-1.5" : "mb-1.5 max-h-[2lh] shrink-0 overflow-hidden")}
          data-testid="dictate-so-far"
        >
          {soFar}
        </div>
      )}
    </div>
  );
}
