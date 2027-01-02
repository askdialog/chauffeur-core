// The settings window (⌘,): nine pages without tabs, what few people change folded under Advanced at
// their foot (docs/adr/settings-in-nine-pages.md). Which settings there are and where comes from one
// list (`lib/settings.ts`), each one's control from its page (`settings/`). The daemon writes each
// change to ~/.chauffeur/settings.toml (keeping its comments), the keys to the Keychain, and applies
// it at once.

import { Bell, ChevronLeft, ChevronRight, CircleCheck, Code, Info, Laptop, type LucideIcon, Palette, Plug, ScrollText, Search, Sparkles, X } from "lucide-react";
import { type ComponentType, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useDesktopNotifications } from "@/lib/desktopNotifications";
import { isModified, type Now, type PageId, PAGES, pageName, type Place, placeOf, searchSettings, type Setting, type SettingId, settingOf, settingsHere, whereText } from "@/lib/settings";
import { openSettings, useApp } from "@/state/app";
import { useDaemonSettings } from "@/state/settings";
import { ExtensionMarketplace } from "./ExtensionMarketplace";
import { aboutRows } from "./settings/AboutPage";
import { agentsPanels, agentsRows } from "./settings/AgentsPage";
import { appearancePanels, appearanceRows } from "./settings/AppearancePage";
import { codePanels, codeRows } from "./settings/CodePage";
import { connectionsPanels, connectionsRows } from "./settings/ConnectionsPage";
import { Essentials } from "./settings/Essentials";
import { instructionsPanels, instructionsRows } from "./settings/InstructionsPage";
import { machineRows } from "./settings/MachinePage";
import { notificationsPanels, notificationsRows } from "./settings/NotificationsPage";
import { focusLine, type Found, Lines, SettingsContext, useSettings } from "./settings/Row";
import { Button, cx, IconButton, Modal, Spinner } from "./ui";

const ICONS: Record<PageId, LucideIcon> = {
  essentials: CircleCheck, agents: Sparkles, code: Code, connections: Plug, instructions: ScrollText,
  notifications: Bell, appearance: Palette, machine: Laptop, about: Info,
};

/** Each setting's line; one missing does not type. */
const ROWS: Record<SettingId, ComponentType> = {
  ...agentsRows, ...codeRows, ...connectionsRows, ...instructionsRows, ...notificationsRows, ...appearanceRows, ...machineRows, ...aboutRows,
};

/** What is too long for a line: it opens in place of the page. */
const PANELS: Partial<Record<SettingId, ComponentType<{ close: () => void }>>> = {
  ...agentsPanels, ...codePanels, ...connectionsPanels, ...instructionsPanels, ...notificationsPanels, ...appearancePanels,
};

export function SettingsDialog() {
  const open = useApp((s) => s.settingsOpen);
  const asked = useApp((s) => s.settingsSection);
  if (!open) return null;
  return placeOf(asked)?.setting === "extensions" ? <ExtensionsWindow /> : <SettingsWindow />;
}

/** The marketplace has its own window, from the sidebar's button. */
function ExtensionsWindow() {
  return (
    <Modal open onClose={() => openSettings(false)} title="Extensions" width={720} height={600}>
      <ExtensionMarketplace />
    </Modal>
  );
}

/** What the window's right side shows: a page, or a setting's panel. */
type Shown = { page: PageId; advanced: boolean; panel?: SettingId; found?: Found };

const settingPlace = ({ page, advanced }: Setting) => ({ page, advanced: !!advanced });

/** Where a link leads: a setting's own panel when it has one, else its line. */
function leadTo(place: Place | null): Shown {
  if (!place?.setting) return { page: place?.page ?? "essentials", advanced: false };
  const id = place.setting;
  return { ...settingPlace(settingOf(id)), ...(PANELS[id] ? { panel: id } : { found: { id, focus: true, lit: true } }) };
}

/** Slack is for members (`settingsHere`): anyone else gets the account that makes one, in place of its panel. */
const ACCOUNT = leadTo({ page: "connections", setting: "account-settings" });

function SettingsWindow() {
  const { settings, error, refused, forget, busy, read, update } = useDaemonSettings();
  const asked = useApp((s) => s.settingsSection);
  const member = useApp((s) => s.identity?.member ?? false);
  const tools = useApp((s) => s.agentTools.length > 0);
  const desktop = useDesktopNotifications();
  const [led, setShown] = useState<Shown>(() => leadTo(placeOf(asked)));
  const [query, setQuery] = useState("");
  const [modified, setModified] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const show = (next: Shown) => {
    setShown(next);
    setModified(false);
    forget();
  };
  useEffect(() => {
    if (!asked) return;
    show(leadTo(placeOf(asked)));
    setQuery("");
    // Done: the same link leads there again later.
    useApp.setState({ settingsSection: null });
  }, [asked]);

  const now: Now | null = settings && { settings, desktop, member, tools };
  const here = now ? settingsHere(now) : [];
  const shown = now && led.panel && !here.some(({ id }) => id === led.panel) ? ACCOUNT : led;
  const changed = now ? here.filter((setting) => isModified(setting, now)) : [];
  const searching = query.trim() !== "";
  const hits = now && searching ? searchSettings(query, now) : [];
  const showHit = (hit: Setting, focus: boolean) => show({ ...settingPlace(hit), found: { id: hit.id, focus, lit: true } });
  const search = (text: string) => {
    setQuery(text);
    const first = now && searchSettings(text, now)[0];
    if (first) showHit(first, false);
    else setShown({ page: shown.page, advanced: false });
  };
  const onSearchKey = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && query) {
      event.preventDefault();
      return search("");
    }
    const at = hits.findIndex(({ id }) => id === shown.found?.id);
    const step = { ArrowDown: 1, ArrowUp: -1, Enter: 0 }[event.key];
    const hit = step === undefined ? undefined : hits[(Math.max(at, 0) + step + hits.length) % hits.length];
    if (!hit) return;
    event.preventDefault();
    showHit(hit, event.key === "Enter");
  };

  const go = (page: PageId) => show({ page, advanced: false });
  const { panel } = shown;
  const Panel = panel && PANELS[panel];
  const closePanel = () => {
    if (!panel) return;
    show({ ...settingPlace(settingOf(panel)), found: { id: panel, focus: true, lit: false } });
    // A panel may change the settings by another call than this window's (GitHub's organization).
    read();
  };
  const nothing = searching && now && !hits.length;

  return (
    <Modal open flush onClose={() => openSettings(false)} title="Settings" width={940} height={720}>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-4 py-3">
          <div className="relative min-w-0 flex-1">
            <Search size={14} aria-hidden className="pointer-events-none absolute top-2.25 left-3 text-muted" />
            {/* With something in it, Escape empties the field before it closes the window. */}
            <input ref={field} type="search" autoFocus={!panel && !shown.found} aria-label="Search settings" placeholder="Search settings…" value={query}
              onChange={(event) => search(event.target.value)} onKeyDown={onSearchKey} data-keeps-escape={query ? "" : undefined}
              className="h-8 w-full rounded-md border border-line bg-bg pr-9 pl-9 text-[12.5px] text-fg placeholder:text-muted focus:border-accent/60 focus:outline-none [&::-webkit-search-cancel-button]:hidden" />
            {query && (
              <IconButton title="Clear the search" className="absolute top-1 right-1.5" onClick={() => {
                search("");
                field.current?.focus();
              }}>
                <X size={14} />
              </IconButton>
            )}
          </div>
          <Button aria-pressed={modified} disabled={!now} onClick={() => {
            setModified(!modified);
            setQuery("");
          }} className={cx("!h-8", modified && "!border-accent bg-accent/10")} data-testid="settings-modified">
            Modified · {changed.length}
          </Button>
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-[212px_minmax(0,1fr)]">
          <div className="min-h-0 overflow-y-auto border-r border-line px-2.5 py-3">
            {searching ? <Results hits={hits} current={shown.found?.id} onPick={(hit) => showHit(hit, true)} /> : (
              <nav className="flex flex-col gap-0.5" aria-label="Settings pages">
                {PAGES.map(({ id, name }) => {
                  const Icon = ICONS[id];
                  const current = !modified && shown.page === id;
                  return (
                    <button key={id} type="button" aria-current={current ? "page" : undefined} onClick={() => go(id)} data-testid={`settings-${id}`}
                      className={cx("flex h-[30px] shrink-0 items-center gap-2.5 rounded-md px-2 text-left text-[12.5px]", current ? "bg-hover text-fg" : "text-muted hover:bg-hover/60 hover:text-fg")}>
                      <Icon size={15} className="shrink-0" /> <span className="truncate">{name}</span>
                    </button>
                  );
                })}
              </nav>
            )}
          </div>
          <div className="flex min-h-0 min-w-0 flex-col">
            {refused && (
              <p role="alert" className="shrink-0 border-b border-danger/30 bg-danger/10 px-5 py-2 text-[12px] text-danger selectable">Could not change it: {refused}</p>
            )}
            <div key={panel ?? (modified ? "modified" : shown.page)} className="min-h-0 flex-1 overflow-y-scroll px-5 py-4" data-testid="settings-content">
              {!now ? (
                error ? <LoadFailed error={error} retry={read} /> : <Spinner />
              ) : nothing ? (
                <>
                  <h2 className="text-[15px] font-semibold text-fg">Nothing for “{query.trim()}”</h2>
                  <p className="mt-1 text-muted">Try another word, or look through the pages.</p>
                </>
              ) : (
                <SettingsContext value={{
                  now, busy, update, read, apart: modified, found: shown.found ?? null,
                  open: (id) => show({ ...settingPlace(settingOf(id)), panel: id }),
                  show: (id) => show({ ...settingPlace(settingOf(id)), found: { id, focus: true, lit: true } }),
                }}>
                  {settings?.file_error && (
                    <p className="mb-3 rounded-md border border-attention/30 bg-attention/10 px-3 py-2 text-[12px] text-attention selectable">
                      settings.toml has an error, so what it said before is in force: {settings.file_error}
                    </p>
                  )}
                  {modified ? <Modified settings={changed} /> : Panel && panel ? (
                    <>
                      <Button autoFocus variant="ghost" size="sm" onClick={closePanel} className="-ml-2" data-testid="settings-back"><ChevronLeft size={13} /> {pageName(shown.page)}</Button>
                      <h2 className="mt-1 mb-3 text-[15px] font-semibold text-fg">{settingOf(panel).title}</h2>
                      <Panel close={closePanel} />
                    </>
                  ) : (
                    <>
                      <h2 className="mb-2.5 text-[15px] font-semibold text-fg">{pageName(shown.page)}</h2>
                      {shown.page === "essentials" ? <Essentials go={go} /> : (
                        <Page id={shown.page} advanced={shown.advanced} onFold={(advanced) => setShown({ ...shown, advanced, found: undefined })} />
                      )}
                    </>
                  )}
                </SettingsContext>
              )}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function LoadFailed({ error, retry }: { error: string; retry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-3 text-[12.5px] text-danger">
      <span className="min-w-0 selectable">Could not read the settings: {error}</span>
      <Button size="sm" onClick={retry}>Retry</Button>
    </div>
  );
}

const settingLines = (settings: readonly Setting[]) => settings.map(({ id }) => {
  const Setting = ROWS[id];
  return <Setting key={id} />;
});

/** A page: the few settings most people change, then the others under Advanced. */
function Page({ id, advanced, onFold }: { id: PageId; advanced: boolean; onFold: (open: boolean) => void }) {
  const { now } = useSettings();
  const settings = settingsHere(now).filter((setting) => setting.page === id);
  const shown = settings.filter((setting) => !setting.advanced);
  const more = settings.filter((setting) => setting.advanced);
  const modified = more.filter((setting) => isModified(setting, now)).length;
  return (
    <>
      <Lines>{settingLines(shown.filter((setting) => !setting.list))}</Lines>
      {settingLines(shown.filter((setting) => setting.list))}
      {more.length > 0 && (
        <button type="button" aria-expanded={advanced} onClick={() => onFold(!advanced)} data-testid="settings-advanced"
          className="mt-2 mb-1.5 flex h-8 items-center gap-1.5 rounded-md pr-2 font-medium text-fg">
          <ChevronRight size={14} className={cx("text-muted transition-transform", advanced && "rotate-90")} />
          Advanced <span className="font-normal text-muted">· {more.length}{modified > 0 && `, ${modified} modified`}</span>
        </button>
      )}
      {advanced && <Lines>{settingLines(more)}</Lines>}
    </>
  );
}

/** What is no longer as it was at first, from every page. */
function Modified({ settings }: { settings: Setting[] }) {
  const list = useRef<HTMLDivElement>(null);
  const before = useRef(settings);
  // A line given back leaves with the keyboard: the one that takes its place has it.
  useLayoutEffect(() => {
    const gone = before.current.findIndex((setting) => !settings.includes(setting));
    before.current = settings;
    if (gone >= 0 && document.activeElement === document.body) focusLine(list.current?.querySelectorAll("[data-setting]")[Math.min(gone, settings.length - 1)]);
  }, [settings]);
  return (
    <div ref={list}>
      <h2 className="text-[15px] font-semibold text-fg">
        Modified <span className="font-normal text-muted">· {settings.length}</span>
      </h2>
      <p className="mt-0.5 mb-2.5 text-[12.5px] text-muted">{settings.length ? "What is no longer as on the first day." : "Everything is as on the first day."}</p>
      {settings.length > 0 && <Lines>{settingLines(settings)}</Lines>}
    </div>
  );
}

function Results({ hits, current, onPick }: { hits: Setting[]; current: SettingId | undefined; onPick: (hit: Setting) => void }) {
  return (
    <>
      <p role="status" className="px-2 pb-1.5 text-[12px] text-muted">{hits.length === 1 ? "1 setting" : `${hits.length} settings`}</p>
      <nav aria-label="Settings found" className="flex flex-col gap-0.5">
        {hits.map((hit) => (
          <button key={hit.id} type="button" aria-current={hit.id === current ? "true" : undefined} onClick={() => onPick(hit)} data-testid={`settings-result-${hit.id}`}
            className={cx("rounded-md px-2 py-1.5 text-left", hit.id === current ? "bg-hover" : "hover:bg-hover/60")}>
            <span className="block text-[12.5px] font-medium text-fg">{hit.title}</span>
            <span className="block text-[11.5px] text-muted">{whereText(hit)}</span>
          </button>
        ))}
      </nav>
    </>
  );
}
