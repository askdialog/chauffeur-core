// "Copy link" of a shared design's canvas: the link of the one selected screen, else of the page
// shown, so that a reviewer opening it lands on what was meant (`?screen=` or `?page=`).

import { copyText } from "@/lib/copyText";
import { Link } from "lucide-react";
import { canvasLink } from "@/lib/canvas";
import { Button } from "@/components/ui";

export function CopyCanvasLink({ url, page, selection, onCopied, label = "hidden @[640px]:inline" }: {
  /** The share's address. */
  url: string;
  /** The page shown, by its name; none when the canvas has one unnamed page. */
  page: string | null;
  selection: readonly string[];
  onCopied: (message: string) => void;
  /** When its label shows, as the toolbar's other buttons'. */
  label?: string;
}) {
  const screen = selection.length === 1 ? selection[0] : null;
  const link = canvasLink(url, screen ? { screen } : { page: page ?? undefined });
  const what = screen ? "this screen" : page ? "this page" : "this design";
  return (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => copyText(link).then(
        () => onCopied(`Link to ${what} copied.`),
        () => onCopied("Could not copy the link."),
      )}
      title={`Copy a link to ${what}: it opens the shared design on it (select one screen to link to it)`}
      data-testid="canvas-copy-link"
    >
      <Link size={12} /> <span className={label}>Copy link</span>
    </Button>
  );
}
