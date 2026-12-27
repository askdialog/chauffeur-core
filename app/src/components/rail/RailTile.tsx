import type { WorkspaceInfo } from "@chauffeur/protocol";
import { LoaderCircle } from "lucide-react";
import { memo } from "react";
import { workspaceName } from "@/lib/format";
import { kbd } from "@/lib/keys";
import { initials, type TileMark, tileState } from "@/lib/rail";
import { palette } from "@/lib/workspaceColors";
import { selectWorkspace, useApp } from "@/state/app";
import { cx } from "../ui";
import { RailButton, type Says } from "./RailButton";
import type { OpenMenu } from "./TileMenu";

/** The tokens of the row's dots. */
const DOT: Record<Exclude<TileMark, "works">, string> = { waits: "bg-attention", failed: "bg-danger", unseen: "bg-accent" };
const TONE: Record<TileMark, Says["tone"]> = { waits: "attention", works: "working", failed: "danger", unseen: "accent" };

/** A workspace on the rail: its two letters, its colour, and at its corner what it is at. */
export const RailTile = memo(function RailTile({
  workspace,
  shortcut,
  shown,
  onMenu,
}: {
  workspace: WorkspaceInfo;
  /** Its number with ⌘, when it has one. */
  shortcut: number | null;
  /** The main area shows it. */
  shown: boolean;
  onMenu: (menu: OpenMenu) => void;
}) {
  const color = useApp((s) => s.workspaceColors[workspace.id]);
  const state = tileState(workspace);
  return (
    <div className="relative shrink-0">
      {color && <span aria-hidden className="absolute inset-y-[5px] -left-2 w-[3px] rounded-full" style={{ backgroundColor: palette[color] }} />}
      <RailButton
        name={workspaceName(workspace)}
        says={state && { text: state.text, tone: TONE[state.mark] }}
        keys={shortcut === null ? undefined : kbd(`⌘${shortcut}`)}
        aria-current={shown ? "page" : undefined}
        onClick={() => selectWorkspace(workspace.id)}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu({ workspace: workspace.id, asks: "action", tile: event.currentTarget, at: { x: event.clientX, y: event.clientY } });
        }}
        className={cx(
          "size-8 scroll-my-6 text-[11.5px] font-semibold",
          shown ? "bg-line-strong text-fg" : cx("bg-hover hover:bg-line hover:text-fg", workspace.unread ? "text-fg" : "text-muted"),
        )}
        data-tile={workspace.slug}
      >
        {initials(workspace)}
        {state && (
          <span className="absolute -top-[3px] -right-[3px] rounded-full bg-sidebar p-0.5" data-mark={state.mark}>
            {state.mark === "works" ? (
              <LoaderCircle size={11} strokeWidth={3} className="animate-spin text-working motion-reduce:animate-none" />
            ) : (
              <span className={cx("block size-[9px] rounded-full", DOT[state.mark])} />
            )}
          </span>
        )}
      </RailButton>
    </div>
  );
});
