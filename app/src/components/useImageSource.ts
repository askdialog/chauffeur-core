// Where the images named by a workspace's markdown are loaded from: the daemon serves them
// (`/images`), for a chat, the board's note and the Files tab's documents.

import { useMemo } from "react";
import { imagePath } from "@/lib/files";
import { client, useApp } from "@/state/app";

/**
 * The value of `ImageSourceContext` for a workspace's markdown. `document` is the file it comes
 * from, whose folder its images are named from; null for text that is no file (a chat, the board's
 * note), whose images are named from the workspace's folder.
 */
export function useImageSource(workspaceId: string, document: string | null): (src: string) => string | null {
  // Again on reconnection: the daemon's port may change.
  const connection = useApp((s) => s.connection.status);
  return useMemo(
    () => (src: string) => {
      const base = client.httpUrl(`/images/${encodeURIComponent(workspaceId)}`);
      return base && `${base}&path=${encodeURIComponent(document === null ? src : imagePath(src, document))}`;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [workspaceId, document, connection],
  );
}
