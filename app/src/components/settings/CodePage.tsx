// Settings › Code: where the repos come from, and what a workspace starts with and leaves behind.

import type { Forge, RepoSetting } from "@chauffeur/protocol";
import { Plus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type ForgeAccount, forgeText } from "@/lib/essentials";
import { forgeName } from "@/lib/forge";
import { plural } from "@/lib/reviews";
import { duration, listText, settingOf } from "@/lib/settings";
import { loadAllRepos } from "@/state/app";
import { useGithubSource, useGithubStatus } from "@/state/github";
import { refreshGitlab, useGitlabStatus } from "@/state/gitlab";
import { useRepoCatalog } from "@/state/repos";
import { GithubSetup } from "../GithubSetup";
import { GitlabSetup } from "../GitlabSetup";
import { AddButton, RepoChip } from "../CreateWorkspaceDialog";
import { RepoPopover } from "../RepoPicker";
import { RepoOrder } from "../RepoOrder";
import { Button, cx, Field, IconButton, inputClass } from "../ui";
import { Choice, NumberControl, OpenPanel, Row, Switch, TextControl, useSettings } from "./Row";

/** Who the installation's forge is signed in as; null until it is asked. */
export function useForgeAccount(forge: Forge): ForgeAccount | null {
  const github = useGithubStatus().status;
  const gitlab = useGitlabStatus().status;
  return forge === "gitlab" ? gitlab : github;
}

function ForgeRow() {
  const { forge } = useSettings().now.settings.workspaces;
  const state = useForgeAccount(forge);
  return (
    <Row id="forge-gitlab" hint={state && `${forgeText(forge, state)}${state.account ? `: ${state.account}` : ""}.`}>
      <OpenPanel id="forge-gitlab">{state && !state.account && !state.unanswered ? "Connect" : "Manage"}</OpenPanel>
    </Row>
  );
}

/** GitHub by default, or a self-hosted GitLab the whole installation goes through (docs/adr/gitlab-as-the-forge.md). */
function ForgePanel() {
  const { now, update, busy } = useSettings();
  const w = now.settings.workspaces;
  const [choosing, setChoosing] = useState<Forge>(w.forge);
  const [host, setHost] = useState(w.gitlab_host);
  useEffect(() => setChoosing(w.forge), [w.forge]);
  useEffect(() => setHost(w.gitlab_host), [w.gitlab_host]);
  const useGitlab = () => {
    if (host.trim()) void update({ workspaces: { forge: "gitlab", gitlab_host: host.trim() } }).then(() => refreshGitlab());
  };
  const useGithub = () => {
    setChoosing("github");
    if (w.forge !== "github") void update({ workspaces: { forge: "github" } }).then(() => refreshGitlab());
  };
  const gitlab = choosing === "gitlab";
  return (
    <div className="space-y-4">
      <p className="text-[12px] leading-relaxed text-muted">
        Chauffeur makes workspaces from your repos and opens their {gitlab ? "merge" : "pull"} requests with your account. Git pushes through it too: no SSH key needed.
      </p>
      <Field label="Where your code lives" hint="GitHub unless your team hosts its own GitLab">
        <div className="flex gap-1.5" role="radiogroup" aria-label="Where your code lives">
          <Button size="sm" variant={gitlab ? "secondary" : "primary"} disabled={busy} aria-checked={!gitlab} role="radio" onClick={useGithub} data-testid="choose-github">
            GitHub
          </Button>
          <Button size="sm" variant={gitlab ? "primary" : "secondary"} disabled={busy} aria-checked={gitlab} role="radio" onClick={() => setChoosing("gitlab")} data-testid="choose-gitlab">
            GitLab
          </Button>
        </div>
      </Field>
      {gitlab && (
        <Field label="GitLab host" hint="its address, such as gitlab.example.com">
          <div className="flex gap-2">
            <input value={host} onChange={(event) => setHost(event.target.value)} onKeyDown={(event) => event.key === "Enter" && useGitlab()}
              placeholder="gitlab.example.com" spellCheck={false} className={cx(inputClass, "flex-1 font-mono")} data-testid="gitlab-host" />
            {(w.forge !== "gitlab" || host.trim() !== w.gitlab_host) && (
              <Button variant="primary" disabled={busy || !host.trim()} onClick={useGitlab} data-testid="use-gitlab">
                Use this GitLab
              </Button>
            )}
          </div>
        </Field>
      )}
      {w.forge === "gitlab" ? <GitlabSetup manage /> : !gitlab && <GithubSetup manage />}
    </div>
  );
}

function DefaultRepos() {
  const { default_repos } = useSettings().now.settings.workspaces;
  return (
    <Row id="default-repos">
      <OpenPanel id="default-repos">{listText(default_repos)}</OpenPanel>
    </Row>
  );
}

function DefaultReposPanel() {
  const { now, update, busy } = useSettings();
  const [picking, setPicking] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const kept = now.settings.workspaces.default_repos;
  // A pick shows at once: the next one starts from it, before the daemon has answered.
  const [repos, setRepos] = useState(kept);
  useEffect(() => {
    if (!busy) setRepos(kept);
  }, [kept, busy]);
  const toggle = (repo: string) => {
    const picked = repos.includes(repo);
    const changed = (list: string[]) => [...list.filter((other) => other !== repo), ...(picked ? [] : [repo])];
    setRepos(changed);
    // From what the daemon holds then: another window may have changed it.
    void update(({ workspaces }) => ({ workspaces: { default_repos: changed(workspaces.default_repos) } }));
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {repos.map((repo) => <RepoChip key={repo} name={repo} onRemove={() => toggle(repo)} />)}
      <AddButton ref={button} open={picking} onClick={() => setPicking(!picking)} testId="add-default-repo">Add repo</AddButton>
      {picking && (
        <RepoPopover anchor={button} selection={repos} allowCreate={false} onToggle={toggle} onClose={() => {
          setPicking(false);
          button.current?.focus();
        }} />
      )}
    </div>
  );
}

function CloneRoots() {
  const { clone_roots } = useSettings().now.settings.workspaces;
  return (
    <Row id="clone-roots">
      <OpenPanel id="clone-roots">{clone_roots.length ? listText(clone_roots) : "Add"}</OpenPanel>
    </Row>
  );
}

function CloneRootsPanel() {
  const { now, update, busy } = useSettings();
  return (
    <div className="space-y-3">
      <p className="text-[12px] text-muted">A repo found in one of these folders is reused rather than downloaded.</p>
      <ListEditor values={now.settings.workspaces.clone_roots} label="Add a folder" placeholder="Add a folder, such as ~/code" disabled={busy} mono
        onChange={(clone_roots) => void update({ workspaces: { clone_roots } })} />
    </div>
  );
}

function MainOrganization() {
  const { now, update } = useSettings();
  const github = useGithubSource();
  return (
    <Row id="github-org">
      <TextControl id="github-org" value={now.settings.workspaces.github_org} suggestions={github?.organizations} placeholder="None"
        onSave={(github_org) => void update({ workspaces: { github_org } })} />
    </Row>
  );
}

function MainGroup() {
  const { now, update } = useSettings();
  return (
    <Row id="gitlab-group">
      <TextControl id="gitlab-group" value={now.settings.workspaces.gitlab_group} placeholder="team or team/sub"
        onSave={(gitlab_group) => void update({ workspaces: { gitlab_group } })} />
    </Row>
  );
}

function AllAccounts() {
  const { now, update } = useSettings();
  return (
    <Row id="github-sources">
      <Switch id="github-sources" on={now.settings.workspaces.github_sources}
        onChange={(github_sources) => void update({ workspaces: { github_sources } }).then(() => loadAllRepos(true))} />
    </Row>
  );
}

function Order() {
  const { repo_order } = useSettings().now.settings.workspaces;
  return (
    <Row id="repo-order">
      <OpenPanel id="repo-order">{repo_order.length ? "Yours" : "Automatic"}</OpenPanel>
    </Row>
  );
}

function OrderPanel() {
  const { now, update, busy } = useSettings();
  const { repos, error, refresh } = useRepoCatalog("all");
  return (
    <RepoOrder repos={repos} order={now.settings.workspaces.repo_order} busy={busy} error={error} onRefresh={refresh}
      onSave={(repo_order) => void update({ workspaces: { repo_order } })} />
  );
}

function Elsewhere() {
  const { repos } = useSettings().now.settings.workspaces;
  return (
    <Row id="repo-table">
      <OpenPanel id="repo-table">{repos.length ? plural(repos.length, "repo") : "Add"}</OpenPanel>
    </Row>
  );
}

function BranchPrefix() {
  const { now, update } = useSettings();
  const { branch_prefix, github_login, forge } = now.settings.workspaces;
  const login = github_login ?? `your ${forgeName(forge)} login`;
  return (
    <Row id="branch-prefix" hint={`For example ${branch_prefix || login}/fix-price-filter.`}>
      <TextControl id="branch-prefix" value={branch_prefix} placeholder={login} onSave={(prefix) => void update({ workspaces: { branch_prefix: prefix } })} />
    </Row>
  );
}

function Ports() {
  const { now, update } = useSettings();
  const { port_range_start, port_block_size } = now.settings.workspaces;
  return (
    <Row id="port-range-start">
      <NumberControl id="port-range-start" label="First port" value={port_range_start} min={1024} max={64000} onSave={(port) => void update({ workspaces: { port_range_start: port } })} />
      <span className="text-[12px] text-muted">by</span>
      <NumberControl id="port-block-size" label="Ports per workspace" value={port_block_size} min={1} max={100} onSave={(size) => void update({ workspaces: { port_block_size: size } })} />
    </Row>
  );
}

function ArchiveTime() {
  const { now, update } = useSettings();
  return (
    <Row id="archive-timeout">
      <Choice id="archive-timeout" title={settingOf("archive-timeout").title} value={now.settings.workspaces.archive_script_timeout_secs} choices={[60, 300, 600, 1800, 3600]}
        text={duration} width={140} onChange={(archive_script_timeout_secs) => void update({ workspaces: { archive_script_timeout_secs } })} />
    </Row>
  );
}

function Snapshots() {
  const { now, update } = useSettings();
  return (
    <Row id="snapshot-days">
      <Choice id="snapshot-days" title={settingOf("snapshot-days").title} value={now.settings.workspaces.snapshot_retention_days} choices={[7, 14, 30, 90, 180, 365]}
        text={(days) => plural(days, "day")} width={140} onChange={(snapshot_retention_days) => void update({ workspaces: { snapshot_retention_days } })} />
    </Row>
  );
}

/** Chips with a remove button, and a field to add one. */
function ListEditor({ values, label, placeholder, disabled, mono = false, onChange }: {
  values: string[];
  label: string;
  placeholder: string;
  disabled: boolean;
  mono?: boolean;
  onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const value = draft.trim();
    if (!value) return;
    setDraft("");
    if (!values.includes(value)) onChange([...values, value]);
  };
  return (
    <div className="space-y-2" data-testid="list-editor">
      <div className="flex flex-wrap gap-1.5">
        {values.length === 0 && <span className="text-[12px] text-muted">None</span>}
        {values.map((value) => (
          <span key={value} className={cx("inline-flex items-center gap-1 rounded-md border border-line bg-raised pl-2 text-[12px] text-fg", mono && "font-mono")}>
            {value}
            <IconButton title={`Remove ${value}`} disabled={disabled} onClick={() => onChange(values.filter((other) => other !== value))}>
              <X size={11} />
            </IconButton>
          </span>
        ))}
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <input value={draft} onChange={(event) => setDraft(event.target.value)} aria-label={label}
          placeholder={placeholder} spellCheck={false} className={cx(inputClass, mono && "font-mono")} data-testid="list-editor-input" />
        <Button type="submit" disabled={disabled || !draft.trim()}>
          <Plus size={12} /> Add
        </Button>
      </form>
    </div>
  );
}

const COLUMNS = [
  ["name", "Repo", "w-36 shrink-0"],
  ["path", "Its folder, such as ~/code/repo", "flex-1"],
  ["default_branch", "Its branch", "w-32 shrink-0"],
] as const;

/** `[repos.<name>]`: a row per repo, saved as a whole when a row changes or goes. */
function ElsewherePanel() {
  const { now, update, busy } = useSettings();
  const { repos } = now.settings.workspaces;
  const [rows, setRows] = useState(repos);
  useEffect(() => setRows(repos), [repos]);
  const save = (next: RepoSetting[]) => {
    const cleaned = next.filter((repo) => repo.name.trim());
    if (JSON.stringify(cleaned) !== JSON.stringify(repos)) void update({ workspaces: { repos: cleaned } });
  };
  const edit = (index: number, change: Partial<RepoSetting>) => setRows((current) => current.map((row, i) => (i === index ? { ...row, ...change } : row)));
  return (
    <div className="space-y-2" data-testid="repos-elsewhere">
      <p className="text-[12px] text-muted">For a repo outside your code folders, or whose work starts from another branch than its own default.</p>
      {rows.map((repo, index) => (
        <div key={index} className="flex items-center gap-1.5">
          {COLUMNS.map(([key, label, width]) => (
            <span key={key} className={cx("min-w-0", width)}>
              <input value={repo[key] ?? ""} placeholder={label} aria-label={`${label}, row ${index + 1}`}
                onChange={(event) => edit(index, { [key]: key === "name" ? event.target.value : event.target.value || null })}
                onBlur={() => save(rows)} onKeyDown={(event) => event.key === "Enter" && save(rows)}
                disabled={busy} spellCheck={false} className={cx(inputClass, "font-mono text-[12px]")} />
            </span>
          ))}
          <IconButton title={`Remove ${repo.name || "this row"}`} disabled={busy} onClick={() => {
            const next = rows.filter((_, i) => i !== index);
            setRows(next);
            save(next);
          }}>
            <X size={12} />
          </IconButton>
        </div>
      ))}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setRows((current) => [...current, { name: "", path: null, default_branch: null }])}>
        <Plus size={12} /> Add a repo
      </Button>
    </div>
  );
}

export const codeRows = {
  "forge-gitlab": ForgeRow,
  "default-repos": DefaultRepos,
  "clone-roots": CloneRoots,
  "github-org": MainOrganization,
  "gitlab-group": MainGroup,
  "github-sources": AllAccounts,
  "repo-order": Order,
  "repo-table": Elsewhere,
  "branch-prefix": BranchPrefix,
  "port-range-start": Ports,
  "archive-timeout": ArchiveTime,
  "snapshot-days": Snapshots,
};

export const codePanels = {
  "forge-gitlab": ForgePanel,
  "default-repos": DefaultReposPanel,
  "clone-roots": CloneRootsPanel,
  "repo-order": OrderPanel,
  "repo-table": ElsewherePanel,
};
