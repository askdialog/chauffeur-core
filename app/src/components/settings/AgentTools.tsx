// Settings › Connections › Tools for your agents: what is connected once for Claude, Codex and Mistral
// (docs/adr/one-connection-per-tool.md). Nothing shows while the daemon offers no tool.

import type { ConnectionStatus, Tool } from "@chauffeur/protocol";
import { useEffect, useRef } from "react";
import { lastUse, LEVELS, toolNeedsUser, toolState } from "@/lib/agentTools";
import { settingOf } from "@/lib/settings";
import { cancelTool, connectTool, disconnectTool, setToolLevel } from "@/state/agentTools";
import { useApp } from "@/state/app";
import { Button, cx } from "../ui";
import { useNow } from "../useNow";
import { Choice, focusLine, Line, Lines, useSettings } from "./Row";

const ID = "agent-tools";

const ACTS: Record<ConnectionStatus, [says: string, act: (tool: Tool) => Promise<void>]> = {
  off: ["Connect", connectTool],
  connecting: ["Cancel", cancelTool],
  on: ["Disconnect", disconnectTool],
  expired: ["Reconnect", connectTool],
  failed: ["Reconnect", connectTool],
};

export function AgentTools() {
  const tools = useApp((s) => s.agentTools);
  const { found } = useSettings();
  const section = useRef<HTMLElement>(null);
  const here = found?.id === ID ? found : null;
  useEffect(() => {
    if (!here) return;
    section.current?.scrollIntoView({ block: "center" });
    if (here.focus) focusLine(section.current);
  }, [here]);
  const { title, hint } = settingOf(ID);
  return (
    <section ref={section} tabIndex={-1} aria-labelledby={ID} aria-describedby={`${ID}-hint`} data-setting={ID} data-found={here?.lit ? "" : undefined} className="mt-5 focus:outline-none">
      <h3 id={ID} className="font-medium text-fg">{title}</h3>
      <p id={`${ID}-hint`} className="mt-0.5 mb-2 text-[12px] leading-snug text-muted">{hint}</p>
      <Lines className={cx(here?.lit && "!outline outline-accent")}>
        {tools.map((tool) => <ToolLine key={tool.id} tool={tool} />)}
      </Lines>
    </section>
  );
}

function ToolLine({ tool }: { tool: Tool }) {
  const { name, status, level } = tool;
  const workspaces = useApp((s) => s.workspaces);
  const now = useNow(tool.last_used ? 30_000 : null);
  const used = lastUse(tool, Object.values(workspaces), now);
  const line = `tool-${tool.id}`;
  // The same button from one state to the next: the keyboard stays on it.
  const [says, act] = ACTS[status];
  return (
    <Line
      id={line}
      title={name}
      hint={
        <>
          <span role="status" className={cx(toolNeedsUser(tool) && "text-attention")}>{toolState(tool)}</span>
          {used && <span className="block">{used}</span>}
        </>
      }
    >
      {status === "on" && (
        <Choice id={`${line}-level`} title={`What agents can do in ${name}`} value={level} choices={["write", "read"]} width={280}
          text={(value) => LEVELS[value].name} detail={(value) => LEVELS[value].detail} onChange={(value) => void setToolLevel(tool, value)} />
      )}
      {/* The second press of a double click would undo the first. */}
      <Button variant={status === "on" ? "ghost" : "secondary"} aria-label={`${name}: ${says}`} data-testid={line} onClick={({ detail }) => { if (detail < 2) void act(tool); }}>
        {says}
      </Button>
    </Line>
  );
}
