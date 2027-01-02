import type { AgentKind } from "@chauffeur/protocol";
import { Blocks, ChevronRight, Paperclip, Plug, Plus, Sparkles, Table2 } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useExtensionPages } from "@/extensions";
import { moveFocus } from "@/lib/arrowKeys";
import { mcpSetupCommand, SLACK_MCP_URL } from "@/lib/connectors";
import { relativeTime } from "@/lib/format";
import { AGENT_NAMES } from "@/lib/models";
import type { ResultCard } from "@/lib/resultCard";
import { openSettings, requestTerminal, showPage, useApp } from "@/state/app";
import { useResults } from "@/state/results";
import { Badge, Button, IconButton, inputClass, Modal, Popover } from "../ui";
import { AttachButton, AttachmentPicker } from "./ImageAttachments";

const itemClass = "flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-left text-fg hover:bg-hover focus-visible:bg-hover";

type Page = ReturnType<typeof useExtensionPages>[number];

export function ComposerAddMenu({ workspaceId, agent, connectors, slackSuggested, sessionStarted, disabled, onFiles, onResult }: {
  workspaceId: string;
  agent: AgentKind;
  /** This chat can be given a connector. */
  connectors: boolean;
  slackSuggested: boolean;
  sessionStarted: boolean;
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  onResult: (card: ResultCard) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  /** The menu, or the last results of a page of it. */
  const [menu, setMenu] = useState<"open" | Page | null>(null);
  const [setup, setSetup] = useState(false);
  const pages = useExtensionPages();
  const tools = useApp((s) => connectors && s.agentTools.length > 0);
  const closeMenu = () => {
    setMenu(null);
    anchor.current?.focus();
  };
  if (!connectors && pages.length === 0) return <AttachButton onFiles={onFiles} disabled={disabled} />;

  return (
    <AttachmentPicker onFiles={onFiles}>
      {(openPicker) => (
        <>
          <IconButton
            ref={anchor}
            type="button"
            title="Add to chat"
            aria-expanded={menu !== null}
            disabled={disabled}
            onClick={() => setMenu(menu ? null : "open")}
          >
            <Plus size={14} />
          </IconButton>
          {menu === "open" && (
            <Popover anchor={anchor} width={tools ? 196 : 182} height={12 + 28 * (1 + Number(tools) + Number(connectors) + pages.length)} onClose={closeMenu} className="p-1">
              <div className="flex flex-col" onKeyDown={(event) => moveFocus(event, "button")}>
                <button type="button" data-autofocus className={itemClass} onClick={() => { closeMenu(); openPicker(); }}>
                  <Paperclip size={14} /> Attach files…
                </button>
                {tools && (
                  <button type="button" className={itemClass} onClick={() => { closeMenu(); openSettings(true, "agent-tools"); }}>
                    <Blocks size={14} /> Tools for your agents…
                  </button>
                )}
                {connectors && (
                  <button type="button" className={itemClass} onClick={() => { closeMenu(); setSetup(true); }}>
                    <Plug size={14} /> Add connector…
                  </button>
                )}
                {pages.map((page) => (
                  <button key={page.id} type="button" className={itemClass} onClick={() => setMenu(page)}>
                    <page.icon size={14} /> <span className="flex-1">{page.result}</span> <ChevronRight size={12} className="text-faint" />
                  </button>
                ))}
              </div>
            </Popover>
          )}
          {menu && menu !== "open" && <RecentResults anchor={anchor} page={menu} onClose={closeMenu} onPick={onResult} />}
          {setup && (
            <ConnectorSetup
              key={agent}
              agent={agent}
              slackSuggested={slackSuggested}
              sessionStarted={sessionStarted}
              onClose={() => setSetup(false)}
              onSetup={(command) => {
                setSetup(false);
                requestTerminal(workspaceId, command);
              }}
            />
          )}
        </>
      )}
    </AttachmentPicker>
  );
}

/** The last results of an extension's page, to attach one; and the page itself, to get one. */
function RecentResults({ anchor, page, onClose, onPick }: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  page: Page;
  onClose: () => void;
  onPick: (card: ResultCard) => void;
}) {
  const all = useResults((s) => s.recent);
  const recent = all.filter((card) => card.page === page.id);
  return (
    <Popover anchor={anchor} width={400} height={76 + 28 * Math.max(1, recent.length)} onClose={onClose} className="p-1">
      <div className="flex flex-col" onKeyDown={(event) => moveFocus(event, "button")}>
        <h3 className="px-2 py-1.5 text-[11.5px] text-muted">Your latest results</h3>
        {recent.length === 0 && <p className="px-2 pb-1.5 text-faint">None yet since Chauffeur started.</p>}
        {recent.map((card, index) => (
          <button key={`${card.source}:${card.query}`} type="button" data-autofocus={index === 0 || undefined} className={itemClass} title={card.query} onClick={() => { onClose(); onPick(card); }}>
            <Table2 size={14} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate">{card.title}</span>
            <Badge tone={card.tone}>{card.environment}</Badge>
            <span className="shrink-0 text-[11.5px] text-faint">{relativeTime(card.read_at)}</span>
          </button>
        ))}
        <hr className="my-1 border-line" />
        <button type="button" data-autofocus={recent.length === 0 || undefined} className={itemClass} onClick={() => { onClose(); showPage(page.id); }}>
          <Sparkles size={14} className="text-accent" /> {page.ask}
        </button>
      </div>
    </Popover>
  );
}

function ConnectorSetup({ agent, slackSuggested, sessionStarted, onClose, onSetup }: {
  agent: AgentKind;
  slackSuggested: boolean;
  sessionStarted: boolean;
  onClose: () => void;
  onSetup: (command: string) => void;
}) {
  const form = useId();
  const [name, setName] = useState(slackSuggested ? "slack" : "");
  const [url, setUrl] = useState(slackSuggested ? SLACK_MCP_URL : "");
  const [error, setError] = useState<string | null>(null);

  return (
    <Modal
      open
      width={420}
      title="Add connector"
      onClose={onClose}
      footer={(
        <>
          <Button type="button" onClick={onClose}>Cancel</Button>
          <Button type="submit" form={form} variant="primary" disabled={!name.trim() || !url.trim()}>Set up in terminal</Button>
        </>
      )}
    >
      <form id={form} className="space-y-3 text-[12px] text-muted" onSubmit={(event) => {
        event.preventDefault();
        const result = mcpSetupCommand(agent, name, url);
        if ("error" in result) setError(result.error);
        else onSetup(result.command);
      }}>
        <p>{AGENT_NAMES[agent]} adds the MCP server to your user settings. Finish any sign-in in the terminal or browser.</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={() => { setName("slack"); setUrl(SLACK_MCP_URL); setError(null); }}>Slack</Button>
          {slackSuggested && <span>Suggested for the link in your draft.</span>}
        </div>
        {agent === "vibe" && url.trim() === SLACK_MCP_URL && (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={() => onSetup("vibe")}>Open Vibe</Button>
            <span>For Mistral’s Slack integration, run <code>/connectors</code> in Vibe.</span>
          </div>
        )}
        <label className="block space-y-1">
          <span className="block font-medium text-fg">Name</span>
          <input className={inputClass} autoFocus value={name} onChange={(event) => { setName(event.target.value); setError(null); }} placeholder="slack" spellCheck={false} />
        </label>
        <label className="block space-y-1">
          <span className="block font-medium text-fg">Server URL</span>
          <input className={inputClass} value={url} onChange={(event) => { setUrl(event.target.value); setError(null); }} placeholder="https://example.com/mcp" spellCheck={false} />
        </label>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {sessionStarted && <p>After setup, close and reopen this chat to load the connector with your next message.</p>}
      </form>
    </Modal>
  );
}
