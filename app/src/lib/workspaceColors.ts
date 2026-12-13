export const palette = {
  Rose: "#ef8089",
  Orange: "#efa76a",
  Yellow: "#e8ca62",
  Green: "#60cb9d",
  Blue: "#65aaff",
  Violet: "#b18afa",
};

export type WorkspaceColor = keyof typeof palette;
export type WorkspaceColors = Partial<Record<string, WorkspaceColor>>;

function isWorkspaceColor(value: unknown): value is WorkspaceColor {
  return typeof value === "string" && Object.hasOwn(palette, value);
}

export const colorChoices = [null, ...Object.keys(palette).filter(isWorkspaceColor)];

export function storedWorkspaceColors(raw: string | null): WorkspaceColors {
  if (!raw) return {};
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    return Object.fromEntries(Object.entries(data).filter(([, color]) => isWorkspaceColor(color)));
  } catch {
    return {};
  }
}

export function withWorkspaceColor(colors: WorkspaceColors, ids: string[], color: WorkspaceColor | null): WorkspaceColors {
  const next = { ...colors };
  for (const id of ids) {
    if (color) next[id] = color;
    else delete next[id];
  }
  return next;
}
