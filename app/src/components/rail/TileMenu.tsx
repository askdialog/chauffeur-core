import { useRef } from "react";
import type { SidebarRow } from "@/lib/workspaceOrder";
import { NewSectionField, RenameField, type WorkspaceActions, WorkspaceMenu } from "../Sidebar";
import { Popover } from "../ui";

/** The menu open on a tile, `at` the mouse, then the name it asks for: the workspace's, or a new section's. */
export type OpenMenu = { workspace: string; asks: "action" | "name" | "section"; tile: HTMLElement; at: { x: number; y: number } };

/** A tile's menu, its row's own. The names it asks for have no row to be typed in: they are typed beside the tile. */
export function TileMenu({
  row: { workspace, depth },
  menu,
  onMenu,
  actions,
}: {
  row: SidebarRow;
  menu: OpenMenu;
  onMenu: (menu: OpenMenu | null) => void;
  actions: WorkspaceActions;
}) {
  const tile = useRef(menu.tile);
  const close = () => onMenu(null);
  if (menu.asks === "action") {
    return (
      <WorkspaceMenu
        workspace={workspace}
        depth={depth}
        at={menu.at}
        actions={actions}
        onRename={() => onMenu({ ...menu, asks: "name" })}
        onNewSection={() => onMenu({ ...menu, asks: "section" })}
        onClose={close}
      />
    );
  }
  return (
    <Popover anchor={tile} width={260} height={44} className="p-2" onClose={close}>
      {menu.asks === "name" ? (
        <div className="flex">
          <RenameField workspace={workspace} onDone={close} />
        </div>
      ) : (
        <div className="-mt-1">
          <NewSectionField workspace={workspace.id} onDone={close} />
        </div>
      )}
    </Popover>
  );
}
