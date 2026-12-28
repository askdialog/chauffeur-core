// 2. The code to work on: GitHub's repos and the folders of this computer, in one choice. What
// stands in the way of a list takes its place (`Stuck`); the other one stays usable.

import { type BlockedOrganization, ErrorCode, type RepoInfo } from "@chauffeur/protocol";
import { Check, CloudOff, Folder, Lock, Search } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type CodeRow, checkedAtFirst, codeRows, codeSearch, dayInWords, rowId, shortPath } from "@/lib/firstRun";
import { forgeName } from "@/lib/forge";
import { isConnecting, organizationChoices } from "@/lib/github";
import { isMac } from "@/lib/keys";
import { openExternal } from "@/lib/native";
import { GITHUB_ACCESS_URL, mergeRepos } from "@/lib/repoPicker";
import { errorMessage, hasCode } from "@/lib/rpc";
import { client, openSettings } from "@/state/app";
import { chooseRepos, lookAround, setFirstRun, useDraft, useFirstRun } from "@/state/firstRun";
import { refreshGithub, useGithubStatus } from "@/state/github";
import { useGitlabStatus } from "@/state/gitlab";
import { useRepoCatalog } from "@/state/repos";
import { GitlabSetup } from "../GitlabSetup";
import { Button, cx, inputClass, searchFieldProps, Spinner } from "../ui";
import { useRepoPages } from "../useRepoPages";
import { GithubCard } from "./GithubCard";
import { StepFoot, StepPage } from "./StepPage";
import { Stuck } from "./Stuck";

const COMPUTER = isMac ? "this Mac" : "this computer";

export function CodeStep() {
  const { status: github } = useGithubStatus();
  const { status: gitlab } = useGitlabStatus();
  const onGitlab = !!gitlab?.enabled;
  const forge = forgeName(onGitlab ? "gitlab" : "github");
  const account = (onGitlab ? gitlab.account : github?.account) ?? null;
  const found = useFirstRun((s) => s.found);
  const defaults = useRepoCatalog().repos;
  useEffect(() => void lookAround(), []);

  const [search, setSearch] = useState("");
  const asked = codeSearch(search);
  const name = "name" in asked ? asked.name : "";
  const pages = useRepoPages({ owner: "", query: "", source: `${forge}/${account}`, enabled: !!account, revision: 0, asksBlocked: true });
  const owners = !onGitlab && github && pages.nextCursor ? organizationChoices(github).join(" ") : "";
  const elsewhere = useSearchOwners(owners, name);
  const { checked: touched, folders: added, links } = useDraft();

  const now = useMemo(() => Date.now(), [found, pages.repos]);
  const rows = useMemo(() => {
    const folders = [...added, ...(found?.folders ?? []).filter((folder) => !added.some((one) => rowId(one) === rowId(folder)))];
    const { forge: listed, here } = codeRows(account ? mergeRepos(pages.repos, elsewhere) : null, folders, { forge, computer: COMPUTER }, now);
    const pasted = links.filter((repo) => !listed.some((row) => row.id === rowId({ repo }))).map((repo): CodeRow => {
      const [owner = "", short = repo] = repo.split("/");
      return { id: rowId({ repo }), name: short, detail: owner, worked: null, pushed: null, chosen: { repo } };
    });
    return { listed: [...pasted, ...listed], here };
  }, [account, pages.repos, elsewhere, found, added, links, forge, now]);
  const all = [...rows.listed, ...rows.here];
  // Checked for the user until they check one themselves.
  const checked = (touched ?? checkedAtFirst(all, (defaults ?? []).filter((repo) => repo.is_default), now)).filter((id) => all.some((row) => row.id === id));
  const toggle = (id: string) => useDraft.setState({ checked: checked.includes(id) ? checked.filter((one) => one !== id) : [...checked, id] });
  const check = (id: string) => {
    useDraft.setState({ checked: [...checked.filter((one) => one !== id), id] });
    setSearch("");
  };

  const [asking, setAsking] = useState(false);
  // The system's window did not open: the path is asked for here.
  const [byPath, setByPath] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addFolder = async (path?: string) => {
    setAsking(true);
    setError(null);
    try {
      const { folder } = await client.call("first_run.folder", { path });
      if (!folder) return;
      useDraft.setState({ folders: [folder, ...added.filter((one) => rowId(one) !== rowId(folder))] });
      check(rowId(folder));
    } catch (e) {
      setError(errorMessage(e));
      if (!path && hasCode(e, ErrorCode.UNAVAILABLE)) setByPath(true);
    } finally {
      setAsking(false);
    }
  };

  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await chooseRepos(checked.flatMap((id) => all.find((row) => row.id === id)?.chosen ?? []));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  };

  const paste = (repo: string) => {
    useDraft.setState({ links: [...links, repo] });
    check(rowId({ repo }));
  };
  /** ↵ in the search: what it names, or the one row left. */
  const take = () => {
    if ("folder" in asked) return void addFolder(asked.folder);
    if ("repo" in asked) return account ? paste(asked.repo) : undefined;
    const [only, ...others] = matching(all);
    if (name && only && others.length === 0) check(only.id);
  };

  const matching = (list: CodeRow[]) => (name ? list.filter((row) => `${row.id} ${row.name}`.toLowerCase().includes(name)) : list);
  const list = (rows: CodeRow[], label: string, more?: ReactNode) => (
    <div role="group" aria-label={label} className="max-h-[max(212px,calc(100dvh-420px))] divide-y divide-line overflow-y-auto rounded-[10px] border border-line bg-panel" data-testid={`rows-${label}`}>
      {matching(rows).map((row) => <Choice key={row.id} row={row} now={now} checked={checked.includes(row.id)} onToggle={() => toggle(row.id)} />)}
      {more}
    </div>
  );
  const field = (placeholder: string) => (
    <label className="relative mb-2 block">
      <Search size={14} className="pointer-events-none absolute top-2 left-2.5 text-muted" />
      <input {...searchFieldProps} ref={searchField} aria-label="Search your code" placeholder={placeholder} value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => event.key === "Enter" && take()} className={cx(inputClass, "h-8 pl-8")} data-testid="code-search" />
    </label>
  );
  const folderAsked = "folder" in asked && (
    <Offer onUse={() => void addFolder(asked.folder)}>Use the folder <span className="font-mono text-fg">{asked.folder}</span></Offer>
  );
  const repoAsked = "repo" in asked && !all.some((row) => row.id === rowId(asked)) && (
    <Offer onUse={() => paste(asked.repo)}>Use <span className="font-mono text-fg">{asked.repo}</span>, copied here on first use</Offer>
  );
  const chooseFolder = (
    <Button variant="ghost" className="mt-1.5 -ml-2 px-2" busy={asking} onClick={() => void addFolder()} data-testid="choose-folder">
      {!asking && <Folder size={14} />} Choose another folder
    </Button>
  );

  const gitMissing = !onGitlab && github?.git === false;
  const connecting = !onGitlab && !!github && isConnecting(github);
  const loaded = !!pages.refreshedAt;
  const nothing = loaded && pages.repos.length === 0 && pages.blocked.length === 0 && rows.listed.length === 0;
  const searchable = !!account && !gitMissing && !connecting && !nothing && !pages.error;
  const long = rows.here.length > 6;
  const searchField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (byPath) searchField.current?.focus();
  }, [byPath]);
  const unread = "address" in asked && <Unread>{onGitlab ? "Search for a project by its name, not by its link." : "Not the link of a GitHub repo, which looks like github.com/owner/name."}</Unread>;
  const counted = !pages.nextCursor && rows.listed.length > 1 ? `${rows.listed.length} repos` : "your repos";

  return (
    <StepPage title="Which code do we work on?" intro="Chauffeur works on a copy, never in your folders." width={900}>
      <div className={cx("grid gap-5", account && !gitMissing ? "grid-cols-[minmax(0,1fr)_minmax(0,340px)]" : "grid-cols-2")}>
        <Column title={forge} side={account && !connecting && <span className="flex items-center gap-1.5 text-success"><Check size={14} /> {account}</span>}>
          {gitMissing || connecting || (!account && !onGitlab) ? (
            github ? (
              <>
                <GithubCard status={github} onLater={() => void setFirstRun({ later: true })} />
                {!gitMissing && !connecting && <Button variant="ghost" className="mt-1.5 -ml-2 px-2" onClick={() => openSettings(true, "github")}>My code is on GitLab</Button>}
              </>
            ) : <Waiting>Looking for GitHub…</Waiting>
          ) : !account ? (
            <GitlabSetup />
          ) : nothing ? (
            <Stuck
              icon={Folder}
              title={`No repo on the account ${account}`}
              testId="no-repos"
              detail={`0 repos, ${github?.organizations.length ?? 0} organizations`}
              actions={
                <>
                  <Button variant="primary" onClick={() => void client.call("github.connect", {}).then(refreshGithub, (e: unknown) => setError(errorMessage(e)))}>Change account</Button>
                  <Button busy={asking} onClick={() => void addFolder()}>Choose a folder</Button>
                </>
              }
            >
              Your code may be on another account, or only on {COMPUTER}.
            </Stuck>
          ) : (
            <>
              {pages.blocked.map((one) => <Blocked key={one.organization ?? ""} blocked={one} onBack={pages.refresh} />)}
              {pages.error ? (
                <div className="mb-2.5">
                  <Stuck icon={CloudOff} title={`${forge} did not answer`} testId="forge-silent" detail={pages.error} actions={<Button variant="primary" busy={pages.loading} onClick={pages.retry}>Try again</Button>}>
                    Your repos there are missing for now. The ones on {COMPUTER} work.
                  </Stuck>
                </div>
              ) : field(`Search ${counted}${onGitlab ? "" : ", or paste a link"}`)}
              {searchable && <>{folderAsked}{repoAsked}{unread}</>}
              {(matching(rows.listed).length > 0 || pages.loading || pages.nextCursor) && list(rows.listed, forge, pages.loading
                ? <Waiting>Listing your repos…</Waiting>
                : pages.nextCursor && <Button variant="ghost" className="h-9 w-full rounded-none" onClick={pages.loadMore}>Show more repos</Button>)}
              {name && !pages.loading && matching(all).length === 0 && <p role="status" className="py-2 text-[12.5px] text-muted">No repo matches “{search.trim()}”.</p>}
            </>
          )}
        </Column>
        <Column title={account ? `Only on ${COMPUTER}` : `Already on ${COMPUTER}`}>
          {!searchable && (byPath || long) && (
            <>
              {field(long ? "Search, or paste a folder's path" : "Paste a folder's path")}
              {folderAsked}
              {("repo" in asked || "address" in asked) && <Unread>Not the path of a folder, which looks like ~/code/my-app.</Unread>}
            </>
          )}
          {matching(rows.here).length > 0 && list(rows.here, COMPUTER)}
          {!found && <Waiting>Looking for code…</Waiting>}
          {found && rows.here.length === 0 && <p className="py-1 text-[12.5px] text-muted">Nothing else found here.</p>}
          {chooseFolder}
        </Column>
      </div>
      <StepFoot
        note={
          !account && !onGitlab && !gitMissing
            ? "Without GitHub, everything works but pull requests."
            : touched === null && checked.length > 0 && !defaults?.some((repo) => repo.is_default)
              ? "Already checked: what you worked in this week."
              : "New workspaces start with the repos you choose here. You can change them later."
        }
        error={error}
        action={gitMissing ? "Install git first" : checked.length === 0 ? "Choose at least one repo" : `Continue with ${checked.length} repo${checked.length === 1 ? "" : "s"}`}
        disabled={gitMissing || checked.length === 0}
        busy={busy}
        onAction={() => void go()}
      />
    </StepPage>
  );
}

/** The repos of a name that the pages listed so far may lack, asked of each owner. */
function useSearchOwners(owners: string, name: string): RepoInfo[] {
  const [hits, setHits] = useState<RepoInfo[]>([]);
  useEffect(() => {
    if (!owners || name.length < 2) return;
    let live = true;
    const timer = setTimeout(() => {
      for (const owner of owners.split(" ")) {
        // An owner that does not answer only lacks from the search.
        client.call("repos.page", { owner, query: name, refresh: false }).then(({ repos }) => { if (live) setHits((before) => mergeRepos(before, repos)); }, () => {});
      }
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [owners, name]);
  return hits;
}

function Column({ title, side, children }: { title: string; side?: ReactNode; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <h2 className="mb-1.5 flex min-h-6 items-center justify-between gap-2 text-[12.5px] font-semibold text-muted">{title} {side}</h2>
      {children}
    </div>
  );
}

const Waiting = ({ children }: { children: ReactNode }) => <p role="status" className="flex items-center gap-2 px-3.5 py-2.5 text-[12.5px] text-muted"><Spinner /> {children}</p>;

const Unread = ({ children }: { children: ReactNode }) => <p role="status" className="mb-2 text-[12.5px] text-muted">{children}</p>;

function Offer({ onUse, children }: { onUse: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onUse} className="mb-2 flex min-h-9 w-full items-center rounded-lg border border-accent/50 bg-accent/10 px-3 py-1.5 text-left text-[12.5px] text-muted hover:text-fg" data-testid="code-offer">
      <span className="min-w-0 break-words">{children}</span>
    </button>
  );
}

function Choice({ row, now, checked, onToggle }: { row: CodeRow; now: number; checked: boolean; onToggle: () => void }) {
  return (
    <button type="button" role="checkbox" aria-checked={checked} onClick={onToggle} className="flex min-h-[52px] w-full items-center gap-3 px-3.5 py-2 text-left hover:bg-hover focus-visible:-outline-offset-2" data-code={row.id}>
      <span className={cx("flex size-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px]", checked ? "border-accent-strong bg-accent-strong text-white" : "border-faint")}>
        {checked && <Check size={12} strokeWidth={3} />}
      </span>
      <span className="min-w-0 flex-1" title={row.chosen.path && shortPath(row.chosen.path)}>
        <span className="block truncate font-mono text-[12.5px] font-medium text-fg">{row.name}</span>
        <span className="block truncate text-[12px] text-muted">{row.detail}</span>
      </span>
      <span className="shrink-0 text-[12.5px] text-muted">{dayInWords(row.worked ?? row.pushed, now)}</span>
    </button>
  );
}

/** An organization keeps its repos from Chauffeur: who lets it in, and the way there. Asked again once the user is back from GitHub. */
function Blocked({ blocked: { organization, sso, detail }, onBack }: { blocked: BlockedOrganization; onBack: () => void }) {
  const [aside, setAside] = useState(false);
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!asked) return;
    window.addEventListener("focus", onBack);
    return () => window.removeEventListener("focus", onBack);
  }, [asked, onBack]);
  if (aside) return null;
  const who = organization ?? "One of your organizations";
  return (
    <div className="mb-2.5">
      <Stuck
        icon={Lock}
        title={sso ? `${who} uses single sign-on` : `${who} has to let Chauffeur in first`}
        testId="organization-blocked"
        detail={detail}
        actions={
          <>
            <Button variant="primary" onClick={() => { setAsked(true); void openExternal(GITHUB_ACCESS_URL); }}>{sso ? "Open GitHub" : "Ask on GitHub"}</Button>
            <Button onClick={() => setAside(true)}>Continue without {organization ?? "it"}</Button>
          </>
        }
      >
        {sso
          ? "On GitHub, authorize GitHub CLI for it: Chauffeur goes through it."
          : `An administrator${organization ? ` of ${organization}` : ""} has to accept, on GitHub, where Chauffeur shows as GitHub CLI.`}{" "}
        Your other repos already work.
      </Stuck>
    </div>
  );
}
