import type { SectionInfo } from "@chauffeur/protocol";
import { Folder, GitBranch, Layers } from "lucide-react";

/** What a sidebar section holds: a repository's workspaces, a group of repositories', or those filed by hand. */
export function SectionIcon({ section, size, className }: { section: SectionInfo; size: number; className?: string }) {
  const count = section.repos?.length ?? 0;
  const Icon = count > 1 ? Layers : count === 1 ? GitBranch : Folder;
  return <Icon size={size} className={className} />;
}
