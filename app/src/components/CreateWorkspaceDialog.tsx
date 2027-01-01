import type { ChildModelSettings, LoadoutEntry, LinearIssue, LinearMilestone, PermissionMode, TicketRef, WorkspaceSharePreview } from "@chauffeur/protocol";
import {
  AlertTriangle,
  ChevronDown,
  Diamond,
  Download,
  Folder,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Info,
  Layers,
  Link2,
  List,
  Loader2,
  PenTool,
  Plus,
  Search,
  Telescope,
  Ticket,
  Type,
  User,
  X,
} from "lucide-react";
import { type ComponentPropsWithRef, lazy, type ReactNode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { errorMessage } from "@/lib/rpc";
import { relativeTime, workspaceName, workspaceRepoNames } from "@/lib/format";
import type { DesignOption } from "@/lib/designs";
import {
  type CreateDraft,
  client,
  foldSection,
  leaveOfficeFor,
  loadModels,
  openCreate,
  openOfficeChat,
  rememberCreation,
  selectChat,
  selectWorkspace,
  setTab,
  shownChatOf,
  takeCreateRetry,
  toast,
  upsertChats,
  upsertWorkspace,
  useApp,
} from "@/state/app";
import { AGENT_SHORT_NAMES, designChoice, effectiveLoadout, initialChoice, modelName, type ModelChoice } from "@/lib/models";
import { placeIn } from "@/lib/caret";
import { childChoice, childWorkspaceRule, creationModelFields } from "@/lib/childWorkspaceModel";
import { toImageInputs } from "@/lib/images";
import {
  branchErrorOf,
  branchPrefix,
  branchPreview,
  checkoutBranch,
  type CreateKind,
  isDesignShareLink,
  isClaudeArtifactLink,
  isWorkspaceShareLink,
  KIND_HINTS,
  type LinkedTicket,
  startsTicket,
} from "@/lib/newWorkspace";
import { offeredSections } from "@/lib/newWorkspaceSection";
import { DictateButton } from "./chat/DictateButton";
import { AttachButton, DropOverlay, ImageStrip, useImageAttachments } from "./chat/ImageAttachments";
import { useSlashMenu } from "./chat/useSlashMenu";
import { ModelPicker } from "./ModelPicker";
import { DEFAULT_PERMISSION_MODE } from "@/lib/permissions";
import { PermissionPicker } from "./PermissionPicker";
import { StateDot, useTicketSearch } from "./TicketSearch";
import { StillNeeded } from "./first-run/StillNeeded";
import { forgeWords } from "@/lib/forge";
import { useForge } from "@/state/gitlab";
import { ClaudeArtifactImport } from "./ClaudeArtifactImport";
import { RepoPopover } from "./RepoPicker";
import { SectionIcon } from "./SectionIcon";
import { useSectionChoice } from "./useSectionChoice";
import { useWorkspaceRepoSelection } from "./useWorkspaceRepoSelection";
import { Button, cx, DesignOnlyMode, Kbd, Modal, Popover, proseFieldProps, ReadOnlyMode, searchFieldProps, SelectMenu, type SelectOption } from "./ui";
import { finishDictating, useDictating } from "@/state/dictation";
import { signIn, useIdentity, useSharingOffered } from "@/state/identity";
import { kbd } from "../lib/keys";
import { suggestSpotlightExclusion } from "@/state/spotlight";

// The Office's, loaded with it: offered only from the 3D view.
const DesignPicker = lazy(() => import("./DesignPicker").then((m) => ({ default: m.DesignPicker })));

/** What is said in its message (`dictate`). */
const FIELD = "new-workspace";

export function CreateWorkspaceDialog() {
  const open = useApp((s) => s.createOpen);
  const link = useApp((s) => s.createWorkspaceShare);
  // Remount on each opening: a fresh form every time.
  return open ? <CreateForm key={link} onClose={() => openCreate(false)} /> : null;
}

/** Why the last attempt failed: a creation refused (the draft is kept), or a check of the form. */
type FormError = { message: string; created: boolean; branch: { suggestion: string | null } | null };

/** The settings the form previews with: the branch prefix and the move to In Progress. */
type FormSettings = { prefix: string; startTickets: boolean; childModels?: ChildModelSettings; chatDefault?: LoadoutEntry; failed?: boolean };

function CreateForm({ onClose }: { onClose: () => void }) {
  // PRs on GitHub, MRs on GitLab (docs/adr/gitlab-as-the-forge.md).
  const changeRequests = forgeWords(useForge()).shorts;
  const signingIn = useIdentity((s) => s.signingIn);
  const signInError = useIdentity((s) => s.error);
  const signedInEmail = useApp((s) => s.identity?.email ?? null);
  const canShare = useSharingOffered();
  const noShareService = useApp((s) => s.identity?.can_share === false);
  const [settings, setSettings] = useState<FormSettings | null>(null);
  useEffect(() => {
    let live = true;
    client.call("settings.get", {}).then(
      (s) => { if (live) setSettings({ prefix: branchPrefix(s.workspaces), startTickets: s.linear.enabled && s.linear.start_tickets, childModels: s.child_models, chatDefault: s.chat_default }); },
      () => { if (live) setSettings({ prefix: branchPrefix(null), startTickets: false, failed: true }); },
    );
    return () => { live = false; };
  }, []);
  // An exploration: the repos at their base branch, read-only chats. Chosen when opening.
  // A creation that failed after the dialog closed comes back filled in, with its error.
  const [retry] = useState(takeCreateRetry);
  const [designChat, setDesignChat] = useState(retry?.draft.designChat ?? false);
  const [explore, setExplore] = useState(() => retry?.draft.explore ?? useApp.getState().createExplore);
  const kind: CreateKind = designChat ? "design" : explore ? "explore" : "workspace";
  // A child workspace of this one: a workspace, never an exploration, on the parent's repos at first.
  const [parentId] = useState(() => retry?.draft.parent ?? useApp.getState().createParent);
  const parent = useApp((s) => (parentId ? s.workspaces[parentId] : undefined));
  const [parentChatId, setParentChatId] = useState(() => {
    if (!parentId) return null;
    if (retry) return retry.draft.parentChatId ?? null;
    const state = useApp.getState();
    if (state.officeShown) return state.officeChat?.workspace === parentId ? state.officeChat.chat ?? null : null;
    // Undefined means the parent is selected but its tabs may still be loading.
    return state.selectedId === parentId ? shownChatOf(state, parentId)?.id : null;
  });
  const [chatLoadFailed, setChatLoadFailed] = useState(false);
  useEffect(() => {
    if (!parentId || parentChatId !== undefined) return;
    let live = true;
    client.call("chat.list", { workspace: parentId, all: true }).then(
      ({ chats }) => {
        if (!live) return;
        upsertChats(chats);
        setParentChatId(shownChatOf(useApp.getState(), parentId)?.id ?? null);
      },
      () => { if (live) setChatLoadFailed(true); },
    );
    return () => { live = false; };
  }, [parentId, parentChatId]);
  const parentChat = useApp((s) => parentChatId ? s.chats[parentChatId] : undefined);
  const initiator = parentChat && parentChat.workspace_id === parentId ? parentChat : null;
  const inherited = parent ? workspaceRepoNames(parent) : [];
  // Repos a caller chose (`prefillCreate`), read once: the next "New workspace" starts from the defaults.
  const [chosen] = useState(() => {
    const repos = useApp.getState().createRepos;
    if (repos) useApp.setState({ createRepos: null });
    return repos;
  });
  const repoChoice = useWorkspaceRepoSelection({
    ...retry?.draft.repoOrigins,
    selection: retry?.draft.repos ?? chosen ?? (inherited.length > 0 ? inherited : null),
  });
  const { repos, selection, pending: reposPending, empty: noRepo, toggle: toggleRepo } = repoChoice;
  // A child workspace follows its parent: it has no section of its own to choose.
  const sectionField = useSectionChoice(retry?.draft.section ?? null, repoChoice);
  const [tickets, setTickets] = useState<TicketRef[]>(retry?.draft.tickets ?? []);
  const [linked, setLinked] = useState<Record<string, LinkedTicket>>(retry?.draft.linked ?? {});
  const [workspaceShare, setWorkspaceShare] = useState(retry?.draft.workspaceShare ?? useApp.getState().createWorkspaceShare);
  const [importing, setImporting] = useState(() => !!workspaceShare.trim());
  const [designShare, setDesignShare] = useState(retry?.draft.designShare ?? "");
  const [importingDesign, setImportingDesign] = useState(() => !!designShare.trim());
  const [name, setName] = useState(retry?.draft.name ?? "");
  const [branch, setBranch] = useState(retry?.draft.branch ?? "");
  const [editNames, setEditNames] = useState(() => !!(retry?.draft.name || retry?.draft.branch));
  const [milestone, setMilestone] = useState(
    retry?.draft.milestone ? { id: retry.draft.milestone, name: retry.draft.milestoneName ?? retry.draft.milestone } : null,
  );
  const models = useApp((s) => s.models);
  const loadout = useApp((s) => s.loadout);
  const [picked, setPicked] = useState<ModelChoice | null>(retry?.draft.choice ?? null);
  const favorites = effectiveLoadout(loadout, models);
  const rule = childWorkspaceRule(settings?.childModels, initiator, models);
  const preferred = useApp((s) => s.chatDefault);
  const ruleChoice = parentId ? childChoice(settings?.childModels, rule) : undefined;
  const ruleSource = rule && (rule.parent_model
    ? modelName(models, { agent: rule.parent_agent, model: rule.parent_model })
    : "all models");
  const needsCatalog = !!initiator?.model && rule?.parent_model !== initiator.model && settings?.childModels?.enabled && settings.childModels.rules.some(
    (r) => r.parent_agent === initiator.agent && r.parent_model,
  );
  useEffect(() => {
    if (needsCatalog && !models) void loadModels();
  }, [needsCatalog, models]);
  const modelsLoading = useApp((s) => s.modelsLoading);
  const rulePending = !picked && (parentChatId === undefined || (!!parentId && (!settings || settings.failed || (needsCatalog && !models))));
  const choice = picked ?? ruleChoice ?? (designChat ? designChoice(favorites) : initialChoice(favorites, settings && !settings.failed ? settings.chatDefault : preferred));
  const [mode, setMode] = useState<PermissionMode>(retry?.draft.mode ?? DEFAULT_PERMISSION_MODE);
  const [prompt, setPrompt] = useState(retry?.draft.prompt ?? "");
  // From the 3D view, a design can come with the work (docs/office.md).
  const [office] = useState(() => useApp.getState().officeShown);
  const [design, setDesign] = useState<DesignOption | null>(retry?.draft.design ?? null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<FormError | null>(
    retry ? { message: retry.error, created: true, branch: null } : null,
  );
  const [popover, setPopover] = useState<"repos" | "tickets" | null>(null);
  const repoButton = useRef<HTMLButtonElement>(null);
  const ticketButton = useRef<HTMLButtonElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const attachments = useImageAttachments(() => promptRef.current?.focus());
  const prefill = useApp((s) => s.createPrefill);
  const preview = useSharePreview(importing && kind !== "design" ? workspaceShare : "", canShare && !!signedInEmail);

  useEffect(() => {
    // Read and consume together: StrictMode may run this effect twice before the next render.
    const incoming = useApp.getState().createPrefill;
    if (!incoming) return;
    useApp.setState({ createPrefill: "" });
    setPrompt((current) => current ? `${current}\n\n${incoming}` : incoming);
    promptRef.current?.focus();
  }, [prefill]);

  // `/` lists the skills of the chosen repos' clones, as the first chat will see them.
  const slash = useSlashMenu(prompt, { repos: selection, agent: choice.agent }, (command) => {
    setPrompt(`/${command.name} `);
    promptRef.current?.focus();
  });

  const addTicket = (ticket: TicketRef, ticketRepos: string[], issue: LinearIssue | null) => {
    setTickets((current) =>
      current.some((t) => t.identifier === ticket.identifier) ? current : [...current, ticket],
    );
    if (issue) {
      setLinked((current) => ({
        ...current,
        [issue.identifier]: {
          identifier: issue.identifier,
          branch_name: issue.branch_name,
          state: issue.state,
          state_type: issue.state_type,
          repos: issue.repos,
        },
      }));
    }
    if (ticketRepos.length > 0) repoChoice.addTicket(ticket.identifier, ticketRepos);
  };
  const removeTicket = (identifier: string) => {
    setTickets((current) => current.filter((t) => t.identifier !== identifier));
    repoChoice.removeTicket(identifier);
  };

  const shareLink = importing && kind !== "design" ? workspaceShare.trim() : "";
  // Imported or not at all: the creation never leaves it out without a word.
  const holdsLink = shareLink !== "" && !canShare;
  const designLink = importingDesign && kind === "design" ? designShare.trim() : "";
  const claudeImport = isClaudeArtifactLink(designLink);
  const sharedDesign = canShare && isDesignShareLink(designLink);
  const [claudeReadyLink, setClaudeReadyLink] = useState("");

  const dictating = useDictating(FIELD);
  const submit = async () => {
    if (dictating) return finishDictating(FIELD);
    if (creating || rulePending || holdsLink) return;
    if (attachments.reading > 0) {
      setError({ message: "The images are still loading.", created: false, branch: null });
      return;
    }
    if (reposPending || (noRepo && !designChat) || sectionField.problem) return;
    if (claudeImport && claudeReadyLink !== designLink) return;
    if (designLink && !sharedDesign && !claudeImport) {
      setError({ message: `Paste a ${canShare ? "Chauffeur design or " : ""}public Claude artifact link, or close the import.`, created: false, branch: null });
      return;
    }
    setCreating(true);
    setError(null);
    const draft: CreateDraft = {
      designChat,
      workspaceShare: shareLink,
      explore,
      section: sectionField.choice,
      repos: selection,
      tickets,
      name,
      branch,
      milestone: milestone?.id ?? "",
      choice: parentId ? picked : choice,
      parentChatId,
      mode,
      prompt,
      parent: parentId,
      design,
      linked,
      repoOrigins: { sources: repoChoice.sources, defaults: repoChoice.defaults, required: repoChoice.required, removed: repoChoice.removed },
      milestoneName: milestone?.name,
      designShare: designLink,
    };
    try {
      // Returns at once, in `creating` state, with the first chat: the dialog closes and the
      // conversation shows the setup going on; the agent starts once the workspace is ready.
      const result = await client.call("workspace.create", {
        repos: selection,
        no_repos: noRepo,
        workspace_share: shareLink || undefined,
        tickets: tickets.map((t) => t.identifier),
        milestone: milestone?.id,
        name: name.trim() || undefined,
        branch: explore || designChat ? undefined : branch.trim() || undefined,
        chat_kind: designChat ? "design" : undefined,
        prompt: prompt.trim() || undefined,
        images: toImageInputs(attachments.images),
        ...creationModelFields(choice, !!ruleChoice && !picked),
        // An exploration's chats are read-only whatever is asked.
        permission_mode: explore || designChat ? undefined : mode,
        background: true,
        explore: explore || designChat,
        parent: parentId ?? undefined,
        parent_chat_id: initiator?.id,
        section_choice: sectionField.choice ?? undefined,
        design: designChat ? (designLink ? { kind: claudeImport ? "claude" : "share", url: designLink } : undefined) : design?.design,
      });
      const id = result.workspace.id;
      upsertWorkspace(result.workspace);
      if (result.chat) {
        upsertChats([result.chat]);
        selectChat(id, result.chat.id);
      }
      // A creation that fails later reopens this form, filled in, with the error.
      rememberCreation(id, draft);
      // As from the section's own plus: the new workspace shows in the sidebar.
      if (sectionField.section?.folded) void foldSection(sectionField.section.id, false);
      void suggestSpotlightExclusion();
      if (useApp.getState().officeShown && !designChat) {
        // From the Office, the user stays there: the workspace's island appears with its first
        // robot, its chat beside the scene. Without a first prompt, that chat waits for one.
        // The workspace exists already: a failure here must not let the form create it again.
        const chat =
          result.chat ??
          (await client
            .call("chat.create", {
              workspace: id,
              agent: choice.agent,
              model: choice.model ?? undefined,
              effort: choice.effort ?? undefined,
              fast: choice.fast || undefined,
              ultracode: choice.ultracode || undefined,
            })
            .catch((error: unknown) => {
              toast(`Could not start a chat in ${result.workspace.slug}: ${errorMessage(error)}`, "error");
              return null;
            }));
        if (chat) {
          upsertChats([chat]);
          openOfficeChat({ workspace: id, chat: chat.id });
        }
      } else {
        if (designChat) leaveOfficeFor(id);
        else selectWorkspace(id);
        setTab(id, "chat");
      }
      onClose();
    } catch (err) {
      const branchError = branchErrorOf(err);
      if (branchError) setEditNames(true);
      setError({ message: errorMessage(err), created: true, branch: branchError });
      setCreating(false);
    }
  };

  const branchToBe = branchPreview({
    kind,
    prefix: settings?.prefix ?? "…",
    branch,
    name,
    child: !!parentId,
    tickets,
    linked,
    shareTitle: preview.state === "ready" ? preview.preview.title : null,
  });
  const checkout = checkoutBranch(repos, selection);
  const starting = settings
    ? tickets.filter((t) => startsTicket(linked[t.identifier], settings.startTickets, kind)).map((t) => t.identifier)
    : [];
  const what = designChat ? "design" : explore ? "exploration" : parentId ? "sub-workspace" : "workspace";
  const label = error?.created
    ? "Try again"
    : shareLink
      ? "Import and create"
      : designChat
        ? "Create design"
        : explore
          ? "Start exploring"
          : parentId
            ? "Create sub-workspace"
            : "Create workspace";

  return (
    <Modal
      open
      onClose={onClose}
      title={
        parent ? (
          `New sub-workspace of ${workspaceName(parent)}`
        ) : (
          <KindSwitch
            kind={kind}
            onChange={(next) => {
              setDesignChat(next === "design");
              setExplore(next === "explore");
            }}
          />
        )
      }
      width={680}
      footer={
        <>
          <div className="mr-auto flex min-w-0 items-center">
            {parentId ? null : shareLink ? (
              signedInEmail && (
                <span className="flex items-center gap-1.5 pl-1.5 text-[11.5px] text-faint">
                  <User size={12} /> Signed in as {signedInEmail}
                </span>
              )
            ) : designChat ? (
              !importingDesign && (
                <Button variant="ghost" size="sm" onClick={() => setImportingDesign(true)} data-testid="import-design-button">
                  <Download size={12} /> Import a design…
                </Button>
              )
            ) : (
              canShare && !importing && (
                <Button variant="ghost" size="sm" onClick={() => setImporting(true)} data-testid="import-workspace-button">
                  <Download size={12} /> Import a shared workspace…
                </Button>
              )
            )}
          </div>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={submit}
            busy={creating}
            disabled={dictating || rulePending || holdsLink || reposPending || (noRepo && !designChat) || !!sectionField.problem || (claudeImport && claudeReadyLink !== designLink)}
            title={holdsLink ? "Close the import to create a workspace without it" : reposPending ? "Listing the repos…" : noRepo && !designChat ? "Pick at least one repo" : sectionField.problem?.reason}
            data-testid="create-workspace"
          >
            {label} <Kbd>{kbd("⌘↵")}</Kbd>
          </Button>
        </>
      }
    >
      <div
        className="space-y-3"
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            // Held, it creates once: its repeats would create with what one just said, before it is read.
            if (!event.repeat) void submit();
          }
        }}
      >
        {!parentId && <div className="-mt-1.5 pl-0.5 text-[11.5px] text-faint" data-testid="kind-hint">{KIND_HINTS[kind].replace("open PRs", `open ${changeRequests}`)}</div>}

        {error && (
          <div className="flex items-start gap-[9px] rounded-[7px] border border-danger/30 bg-danger/10 px-[11px] py-[9px] text-[12.5px] text-danger selectable" data-testid="create-error">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            <div className="min-w-0">
              {error.created && <div className="font-medium text-fg">The {what} could not be created. Nothing was left behind.</div>}
              <span>{error.message}</span>
              {error.created && <span> Your draft is kept below.</span>}
            </div>
          </div>
        )}

        {!parentId && (
          <StillNeeded
            choice={choice}
            onAgent={(agent) => setPicked(designChoice(favorites, agent))}
            localReposSelected={selection.length > 0 && selection.every((key) => repos?.some((repo) => repo.key === key && !!repo.clone_path))}
          />
        )}

        <fieldset disabled={creating} className="min-w-0 space-y-3 disabled:opacity-60">
          {importing && kind !== "design" ? (
            <ImportCard
              link={workspaceShare}
              onLink={setWorkspaceShare}
              placeholder="https://share.example.com/w/…"
              onClose={() => {
                setImporting(false);
                setWorkspaceShare("");
              }}
              testId="import-workspace-link"
            >
              {!canShare ? (
                // Only a link opened from outside gets here, before the daemon said or without a service.
                noShareService && <span className="text-faint">This version of Chauffeur does not import shared workspaces. Open the link in your browser to read this one.</span>
              ) : !workspaceShare.trim() ? (
                <span className="text-faint">Paste the link a colleague shared: its conversations and notes are copied into new chats.</span>
              ) : !isWorkspaceShareLink(workspaceShare) ? (
                <span className="text-faint">Paste a workspace share link (…/w/&lt;id&gt;).</span>
              ) : !signedInEmail ? (
                <div className="flex items-center gap-2">
                  <Button size="sm" onClick={() => void signIn()} disabled={signingIn}>
                    {signingIn ? "Finish in your browser…" : "Sign in with Google to import"}
                  </Button>
                  {signInError && <span className="text-danger">{signInError}</span>}
                </div>
              ) : preview.state === "loading" ? (
                <span className="flex items-center gap-1.5 text-faint">
                  <Loader2 size={12} className="animate-spin" /> Reading the share…
                </span>
              ) : preview.state === "error" ? (
                <span className="text-danger">{preview.error}</span>
              ) : preview.state === "ready" ? (
                <SharePreviewCard preview={preview.preview} />
              ) : null}
            </ImportCard>
          ) : null}

          {designLink !== "" || (importingDesign && kind === "design") ? (
            <ImportCard
              link={designShare}
              onLink={setDesignShare}
              placeholder={canShare ? "Public Claude artifact or Chauffeur design link…" : "Public Claude artifact link…"}
              onClose={() => {
                setImportingDesign(false);
                setDesignShare("");
              }}
              testId="import-design-link"
            >
              {claudeImport ? (
                <ClaudeArtifactImport link={designLink} onReady={setClaudeReadyLink} />
              ) : !canShare ? (
                <span className="text-faint">Paste a public Claude artifact link (claude.ai/artifact/…): its screens are copied into the new design.</span>
              ) : designLink && !sharedDesign ? (
                <span className="text-faint">Paste a public Claude artifact (claude.ai/artifact/…) or Chauffeur design link (…/s/&lt;id&gt;).</span>
              ) : (
                <span className="text-faint">
                  Its screens and comments are copied into the new design, for your agent to carry on; the share stays as it is.
                </span>
              )}
            </ImportCard>
          ) : null}

          <div
            {...attachments.dropTarget}
            className="relative rounded-lg border border-line-strong bg-bg focus-within:border-accent/55 focus-within:ring-[3px] focus-within:ring-accent/10"
          >
            {attachments.dropping && <DropOverlay />}
            {slash.menu}
            <ImageStrip images={attachments.images} reading={attachments.reading} onRemove={attachments.remove} className="px-3 pt-2.5" />
            <textarea
              {...proseFieldProps}
              ref={promptRef}
              autoFocus
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => void slash.onKeyDown(e.nativeEvent)}
              onPaste={attachments.onPaste}
              rows={4}
              placeholder={
                shareLink
                  ? preview.state === "ready" && preview.preview.chats === 1
                    ? "What next? Your message continues the imported conversation."
                    : "Anything to add for the agent? It reads the imported conversations first."
                  : designChat
                    ? "What would you like to design?"
                    : explore
                      ? "What do you want to understand?"
                      : "What should the agent do?"
              }
              className="block min-h-[104px] w-full resize-none bg-transparent px-3 pt-[11px] pb-1.5 text-[13.5px] leading-normal text-fg placeholder:text-faint focus:outline-none"
              data-testid="first-prompt"
            />
            <div className="flex items-center gap-1 px-1.5 pb-1.5">
              <AttachButton onFiles={(files) => void attachments.addFiles(files)} />
              <ModelPicker value={choice} onChange={setPicked} offersUltracode shortcuts />
              {designChat ? (
                <DesignOnlyMode agent={choice.agent} />
              ) : explore ? (
                <ReadOnlyMode />
              ) : (
                <PermissionPicker value={mode} onChange={setMode} />
              )}
              <span className="ml-auto truncate pr-1 text-[11px] text-faint">
                <Kbd>/</Kbd> skills · paste or drop images
              </span>
              <DictateButton field={{ id: FIELD, focus: () => promptRef.current?.focus(), place: () => placeIn(promptRef.current!) }} />
            </div>
          </div>

          {rulePending ? (
            <p className="text-[11.5px] text-muted" role="status">
              {(!chatLoadFailed && parentChatId === undefined) || !settings || modelsLoading ? "Checking the parent chat’s model rule…" : "Could not check the parent chat’s model rule. Pick a model or reopen this form to retry."}
            </p>
          ) : ruleChoice && (
            <p className="text-[11.5px] text-muted">
              {picked && "Model overridden. "}
              {rule ? `Parent exception: ${AGENT_SHORT_NAMES[rule.parent_agent]} · ${ruleSource}` : "Sub-workspace default"}.
              {!picked && !!(rule ? rule.fallbacks : settings?.childModels?.fallbacks)?.length && " Fallbacks enabled."}
              {picked && <button type="button" className="ml-1 text-accent hover:underline" onClick={() => setPicked(null)}>
                Use {modelName(models, ruleChoice)}
              </button>}
            </p>
          )}

          <div className="grid grid-cols-[84px_minmax(0,1fr)] items-start gap-y-1">
            {!parentId && (
              <>
                <PropLabel icon={<Folder size={13} />}>Section</PropLabel>
                <PropValue>
                  <SectionField field={sectionField} />
                </PropValue>
              </>
            )}

            <PropLabel icon={<FolderGit2 size={13} />}>
              {designChat ? "Read from" : "Repos"}
            </PropLabel>
            <PropValue>
              {reposPending ? (
                <span className="inline-flex h-[22px] items-center gap-[5px] rounded-[5px] bg-accent/15 px-[7px] text-[12px] text-accent opacity-60">
                  <Loader2 size={11} className="animate-spin" /> defaults…
                </span>
              ) : (
                selection.map((key) => (
                  <RepoChip key={key} name={key} from={repoChoice.ticketOf(key)} onRemove={() => toggleRepo(key)} />
                ))
              )}
              <AddButton
                ref={repoButton}
                open={popover === "repos"}
                onClick={() => setPopover((p) => (p === "repos" ? null : "repos"))}
                testId="add-repo"
              >
                Add repo
              </AddButton>
              {designChat && selection.length > 0 && (
                <Button variant="ghost" size="sm" onClick={repoChoice.clear} data-testid="without-repos">
                  Without repo
                </Button>
              )}
              {noRepo ? (
                <span role="status" className="flex items-start gap-1.5 text-[11.5px] text-muted" data-testid="no-repo">
                  <AlertTriangle size={13} className="mt-0.5 shrink-0 text-attention" />
                  {designChat
                    ? "Without a repo, the agent has no code to read your design system from."
                    : "Pick at least one repo to continue."}
                </span>
              ) : sectionField.reposNote ? (
                <Hint testId="section-repos">{sectionField.reposNote}</Hint>
              ) : (
                designChat && <Hint>the agent reuses their tokens and components</Hint>
              )}
              {popover === "repos" && (
                <RepoPopover anchor={repoButton} onClose={() => setPopover(null)} selection={selection} onToggle={toggleRepo} />
              )}
            </PropValue>

            <PropLabel icon={<Ticket size={13} />}>Tickets</PropLabel>
            <PropValue>
              {tickets.map((ticket) => (
                <TicketChip key={ticket.identifier} ticket={ticket} state={linked[ticket.identifier]?.state ?? null} onRemove={() => removeTicket(ticket.identifier)} />
              ))}
              {milestone && (
                <span className="inline-flex h-[22px] max-w-[300px] items-center gap-[5px] rounded-[5px] border border-line bg-raised pl-[7px] pr-[3px] text-[12px] text-fg" data-testid="milestone-chip">
                  <Diamond size={11} className="shrink-0 text-faint" />
                  <span className="truncate">{milestone.name}</span>
                  <RemoveButton label={`Remove ${milestone.name}`} onClick={() => setMilestone(null)} />
                </span>
              )}
              <AddButton
                ref={ticketButton}
                open={popover === "tickets"}
                onClick={() => setPopover((p) => (p === "tickets" ? null : "tickets"))}
                testId="link-ticket"
              >
                {tickets.length > 0 || milestone ? null : "Link a Linear ticket"}
              </AddButton>
              {tickets.length === 0 && !milestone && kind !== "design" && (
                <Hint>{explore ? "for context only: its status does not change" : "its repos and branch come with it"}</Hint>
              )}
              {popover === "tickets" && (
                <TicketPopover
                  anchor={ticketButton}
                  onClose={() => setPopover(null)}
                  tickets={tickets}
                  milestone={milestone?.id ?? null}
                  onAdd={addTicket}
                  onRemoveLast={() => tickets.length > 0 && removeTicket(tickets[tickets.length - 1].identifier)}
                  onMilestone={(m) => setMilestone({ id: m.id, name: m.name })}
                />
              )}
            </PropValue>

            {kind === "explore" && (
              <>
                <PropLabel icon={<GitBranch size={13} />}>Checkout</PropLabel>
                <PropValue>
                  {checkout ? (
                    <span className="font-mono text-[11.5px] text-muted">{checkout}</span>
                  ) : (
                    <span className="text-muted">each repo's base branch</span>
                  )}
                  <span className="text-faint">· freshly fetched · no setup, no ports</span>
                </PropValue>
              </>
            )}

            {kind === "workspace" && editNames && (
              <>
                <PropLabel icon={<Type size={13} />}>Name</PropLabel>
                <PropValue>
                  <input
                    className="h-[26px] min-w-0 flex-1 rounded-md border border-line bg-bg px-2 text-[12.5px] text-fg placeholder:text-faint focus:border-accent/60 focus:outline-none"
                    placeholder="from the ticket or the first prompt"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    data-testid="workspace-name"
                  />
                </PropValue>
              </>
            )}
            {kind === "workspace" && (
              <>
                <PropLabel icon={<GitBranch size={13} />} danger={!!error?.branch}>Branch</PropLabel>
                <PropValue>
                  {editNames ? (
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <input
                        className={cx(
                          "h-[26px] w-full rounded-md border bg-bg px-2 font-mono text-[11.5px] text-fg placeholder:text-faint focus:outline-none",
                          error?.branch ? "border-danger/60" : "border-line focus:border-accent/60",
                        )}
                        placeholder={branchToBe.kind === "known" ? branchToBe.branch : branchToBe.kind === "later" ? `${branchToBe.prefix}…` : ""}
                        value={branch}
                        autoFocus={!!error?.branch}
                        onChange={(e) => setBranch(e.target.value)}
                        data-testid="workspace-branch"
                      />
                      {error?.branch?.suggestion && (
                        <span className="text-[11.5px] text-danger">
                          Pick another name, e.g.{" "}
                          <button type="button" className="font-mono text-accent hover:underline" onClick={() => setBranch(error.branch?.suggestion ?? "")}>
                            {error.branch.suggestion}
                          </button>
                        </span>
                      )}
                    </div>
                  ) : (
                    <>
                      {branchToBe.kind === "known" ? (
                        <span className="min-w-0 truncate font-mono text-[11.5px] text-fg" data-testid="branch-preview">{branchToBe.branch}</span>
                      ) : branchToBe.kind === "later" ? (
                        <>
                          <span className="font-mono text-[11.5px] text-muted" data-testid="branch-preview">{branchToBe.prefix}</span>
                          <span className="text-faint">{branchToBe.note}</span>
                        </>
                      ) : null}
                      {branchToBe.kind === "known" && branchToBe.from && <Hint>· {branchToBe.from}</Hint>}
                      <button type="button" className="ml-1 text-[11.5px] text-faint hover:text-fg" onClick={() => setEditNames(true)} data-testid="edit-names">
                        · {branchToBe.kind === "known" ? "Edit" : "Edit name and branch"}
                      </button>
                    </>
                  )}
                </PropValue>
              </>
            )}
          </div>

          {starting.length > 0 && (
            <div className="-mt-0.5 flex items-center gap-1.5 text-[11.5px] text-faint" data-testid="starts-ticket">
              <Info size={12} className="shrink-0" />
              {starting.join(" and ")} {starting.length === 1 ? "moves" : "move"} to In Progress when the workspace is created.
            </div>
          )}

          {!designChat && (office || design) && (
            <Suspense fallback={null}>
              <DesignPicker design={design} onPick={setDesign} />
            </Suspense>
          )}
        </fieldset>
      </div>
    </Modal>
  );
}

/** What a shared workspace's link brings, read before importing it. */
function useSharePreview(link: string, signedIn: boolean):
  | { state: "idle" }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ready"; preview: WorkspaceSharePreview } {
  const [result, setResult] = useState<
    { link: string; preview: WorkspaceSharePreview } | { link: string; error: string } | null
  >(null);
  const url = link.trim();
  const wanted = signedIn && isWorkspaceShareLink(url);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const timer = setTimeout(() => {
      client.call("workspace.share_preview", { url }).then(
        (preview) => { if (live) setResult({ link: url, preview }); },
        (error) => { if (live) setResult({ link: url, error: errorMessage(error) }); },
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [url, wanted]);
  if (!wanted) return { state: "idle" };
  if (!result || result.link !== url) return { state: "loading" };
  return "preview" in result ? { state: "ready", preview: result.preview } : { state: "error", error: result.error };
}

/** What the new workspace is for: one choice in the header, explained on the line below. */
function KindSwitch({ kind: selectedKind, onChange }: { kind: CreateKind; onChange: (kind: CreateKind) => void }) {
  const kinds = [
    { kind: "workspace" as const, icon: <Layers size={13} />, label: "Workspace" },
    { kind: "explore" as const, icon: <Telescope size={13} />, label: "Explore" },
    { kind: "design" as const, icon: <PenTool size={13} />, label: "Design" },
  ];
  return (
    <div className="inline-flex gap-0.5 rounded-[7px] border border-line bg-bg p-0.5 font-normal" role="radiogroup" aria-label="Kind">
      {kinds.map((kind) => {
        const checked = kind.kind === selectedKind;
        return (
          <button
            type="button"
            role="radio"
            aria-checked={checked}
            key={kind.kind}
            onClick={() => onChange(kind.kind)}
            className={cx(
              "inline-flex h-[26px] items-center gap-1.5 rounded-[5px] border px-[11px] text-[12.5px]",
              checked ? "border-line-strong bg-raised font-medium text-fg" : "border-transparent text-muted hover:text-fg",
            )}
            data-testid={`kind-${kind.kind}`}
          >
            <span className={checked ? "text-accent" : undefined}>{kind.icon}</span> {kind.label}
          </button>
        );
      })}
    </div>
  );
}

function PropLabel({ icon, danger, children }: { icon: ReactNode; danger?: boolean; children: ReactNode }) {
  return (
    <div className={cx("flex h-[26px] items-center gap-1.5 whitespace-nowrap text-[12px]", danger ? "text-danger" : "text-faint")}>
      {icon}
      {children}
    </div>
  );
}

function PropValue({ children }: { children: ReactNode }) {
  return <div className="relative flex min-h-[26px] min-w-0 flex-wrap items-center gap-1 text-[12.5px]">{children}</div>;
}

function Hint({ testId, children }: { testId?: string; children: ReactNode }) {
  return <span className="ml-1 text-[11.5px] text-faint" data-testid={testId}>{children}</span>;
}

function RemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[3px] opacity-80 hover:bg-hover hover:opacity-100" onClick={onClick}>
      <X size={10} />
    </button>
  );
}

export function RepoChip({ name, from, onRemove }: { name: string; from?: string; onRemove: () => void }) {
  return (
    <span className="inline-flex h-[22px] items-center gap-[5px] whitespace-nowrap rounded-[5px] bg-accent/15 pl-[7px] pr-[3px] text-[12px] text-accent" data-repo-chip={name}>
      {name}
      {from && <span className="text-[10.5px] text-accent/70" title={`Named in ${from}'s ## Repo section`}>· {from}</span>}
      <button type="button" aria-label={`Remove ${name}`} className="flex h-4 w-4 items-center justify-center rounded-[3px] opacity-80 hover:bg-accent/25 hover:opacity-100" onClick={onRemove}>
        <X size={10} />
      </button>
    </span>
  );
}

function TicketChip({ ticket, state, onRemove }: { ticket: TicketRef; state: string | null; onRemove: () => void }) {
  return (
    <span
      title={ticket.title ?? undefined}
      className="inline-flex h-[22px] min-w-0 max-w-[380px] items-center gap-[5px] rounded-[5px] border border-line bg-raised pl-[7px] pr-[3px] text-[12px] text-fg"
      data-ticket-chip={ticket.identifier}
    >
      <StateDot state={state} />
      <b className="shrink-0 font-medium">{ticket.identifier}</b>
      {ticket.title && <span className="min-w-0 truncate text-muted">{ticket.title}</span>}
      <RemoveButton label={`Remove ${ticket.identifier}`} onClick={onRemove} />
    </span>
  );
}

type SectionChoiceField = ReturnType<typeof useSectionChoice>;

/**
 * Where the workspace goes in the sidebar: the button that opens the sections, the one chosen, or
 * the name of a new one, typed in place. Says where it goes otherwise, and why a choice cannot hold.
 */
function SectionField({ field }: { field: SectionChoiceField }) {
  const { choice, section, naming, note, problem } = field;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // The focus comes back from the menu and the name to the row's button, whichever shows by then.
  const refocus = useRef(false);
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  });
  const back = (act: () => void) => {
    refocus.current = true;
    act();
  };
  const menuButton: ComponentPropsWithRef<"button"> = {
    ref: button,
    "aria-haspopup": "listbox",
    onClick: () => setOpen(!open),
    onKeyDown: (event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      setOpen(true);
    },
  };
  const chosen = section?.name ?? (choice?.kind === "new" ? choice.name : null);
  return (
    <>
      {naming ? (
        <SectionNameField naming={naming} refused={!!problem} onAdd={() => back(naming.add)} onCancel={() => back(naming.cancel)} />
      ) : chosen ? (
        <span className="inline-flex h-[22px] min-w-0 max-w-[300px] items-center rounded-[5px] border border-line-strong bg-raised pr-[3px] text-[12px] text-fg">
          <button
            {...menuButton}
            type="button"
            aria-label={`Section: ${chosen}`}
            aria-expanded={open}
            title={chosen}
            className="flex h-full min-w-0 items-center gap-[5px] rounded-l-[4px] pl-[7px] pr-1 hover:bg-hover"
            data-testid="section-button"
          >
            {section ? <SectionIcon section={section} size={11} className="shrink-0 text-faint" /> : <FolderPlus size={11} className="shrink-0 text-faint" />}
            <span className="truncate">{chosen}</span>
            <ChevronDown size={11} className="shrink-0 text-faint" />
          </button>
          <RemoveButton label="Clear the section" onClick={() => back(() => field.choose(null))} />
        </span>
      ) : (
        <AddButton {...menuButton} open={open} testId="section-button">
          Choose a section
        </AddButton>
      )}
      {note && <Hint testId="section-note">{note}</Hint>}
      {problem && (
        <span id="section-problem" role="status" className="flex basis-full items-start gap-1.5 text-[11.5px] text-muted" data-testid="section-problem">
          <AlertTriangle size={13} className="mt-0.5 shrink-0 text-attention" />
          {problem.fix ? (
            <span>
              {problem.reason}:{" "}
              <button type="button" className="text-accent hover:underline" onClick={() => back(field.fit)} data-testid="section-fix">
                {problem.fix}
              </button>
              , or choose another section.
            </span>
          ) : (
            problem.reason
          )}
        </span>
      )}
      {open && (
        <SectionMenu
          anchor={button}
          value={field.place}
          onClose={(focusBack = true) => {
            refocus.current = focusBack;
            setOpen(false);
          }}
          onPick={(value) => {
            setOpen(false);
            if (value === "new") return field.startNaming();
            back(() => (value === "none" ? field.choose({ kind: "none" }) : field.pick(value)));
          }}
        />
      )}
    </>
  );
}

/** A new section's name: Enter or Add keeps it for the creation, which makes the section; Escape or Cancel gives it up. */
function SectionNameField({
  naming,
  refused,
  onAdd,
  onCancel,
}: {
  naming: NonNullable<SectionChoiceField["naming"]>;
  /** The daemon would refuse the name; the row says why, in `section-problem`. */
  refused: boolean;
  onAdd: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      className="flex min-w-0 items-center gap-1"
      data-keeps-escape
      onKeyDown={(event) => {
        // The keys of an input method composing the name are its own (WebKit gives them keyCode 229).
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        } else if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && naming.ready && event.target instanceof window.HTMLInputElement) {
          // Else the same key would click the button that takes the focus back.
          event.preventDefault();
          onAdd();
        }
      }}
    >
      <input
        autoFocus
        aria-label="New section's name"
        aria-invalid={refused}
        aria-describedby={refused ? "section-problem" : undefined}
        className={cx(
          "h-[26px] w-[210px] min-w-0 rounded-md border bg-bg px-2 text-[12.5px] text-fg placeholder:text-faint focus:outline-none",
          refused ? "border-danger/60" : "border-line focus:border-accent/60",
        )}
        placeholder="Section name"
        maxLength={60}
        value={naming.name}
        onChange={(event) => naming.type(event.target.value)}
        data-testid="section-name"
      />
      <Button size="sm" disabled={!naming.ready} onClick={onAdd} data-testid="section-add">
        Add
      </Button>
      <Button size="sm" variant="ghost" onClick={onCancel} data-testid="section-cancel">
        Cancel
      </Button>
    </div>
  );
}

/** The sections to choose from. It reads the workspaces for their number, only while it is open. */
function SectionMenu({
  anchor,
  value,
  onPick,
  onClose,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  value: string;
  onPick: (value: string) => void;
  onClose: (refocus?: boolean) => void;
}) {
  const sections = useApp((s) => s.sections);
  const workspaces = useApp((s) => s.workspaces);
  const routines = useApp((s) => s.routines);
  const options: Array<SelectOption<string>> = [
    { value: "none", label: "None", detail: "in Workspaces", icon: <List size={13} /> },
    ...offeredSections(workspaces, sections, routines).map(({ section, workspaces: count }) => ({
      value: section.id,
      label: section.name,
      detail: `${count} ${count === 1 ? "workspace" : "workspaces"}`,
      icon: <SectionIcon section={section} size={13} />,
    })),
    { value: "new", label: "New section…", icon: <FolderPlus size={13} />, separated: true },
  ];
  return <SelectMenu anchor={anchor} label="Section" options={options} value={value} width={330} onPick={onPick} onClose={onClose} />;
}

/** A dashed "+" that opens a picker; solid while its picker is open. */
function AddButton({
  open,
  danger,
  testId,
  children,
  ...rest
}: ComponentPropsWithRef<"button"> & {
  open: boolean;
  danger?: boolean;
  testId: string;
}) {
  return (
    <button
      {...rest}
      type="button"
      aria-expanded={open}
      aria-label={children ? undefined : "Add"}
      className={cx(
        "inline-flex h-[22px] items-center gap-1 rounded-[5px] border px-[7px] text-[12px]",
        open ? "border-line-strong bg-hover text-fg" : "border-dashed text-faint hover:text-fg",
        danger ? "border-danger/55" : !open && "border-line-strong",
      )}
      data-testid={testId}
    >
      <Plus size={11} />
      {children}
    </button>
  );
}

/** The link of a colleague's share being imported, with what it brings below. */
function ImportCard({
  link,
  onLink,
  placeholder,
  onClose,
  testId,
  children,
}: {
  link: string;
  onLink: (link: string) => void;
  placeholder: string;
  onClose: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-line-strong bg-raised">
      <div className="flex items-center gap-2 border-b border-line px-[11px] py-[7px]">
        <Link2 size={13} className="shrink-0 text-faint" />
        <input
          autoFocus={!link}
          className="h-6 min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-fg placeholder:text-faint focus:outline-none"
          placeholder={placeholder}
          value={link}
          onChange={(e) => onLink(e.target.value)}
          data-testid={testId}
        />
        <RemoveButton label="Do not import" onClick={onClose} />
      </div>
      <div className="px-[11px] py-[9px] text-[12px]">{children}</div>
    </div>
  );
}

function SharePreviewCard({ preview }: { preview: WorkspaceSharePreview }) {
  const owner = preview.owner.name || preview.owner.email;
  const mine = useApp((s) => s.identity?.email?.toLowerCase() === preview.owner.email.toLowerCase());
  const pushed = preview.last_push_at ? relativeTime(new Date(preview.last_push_at).toISOString()) : "";
  return (
    <div className="flex items-start gap-2.5" data-testid="share-preview">
      <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent">
        {owner.slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 text-[12.5px]">
        <div>
          <b className="font-medium text-fg">{preview.title}</b>{" "}
          <span className="text-faint">· shared by {owner}{pushed && ` · ${pushed}`}</span>
        </div>
        <div className="text-[12px] text-muted">
          {preview.chats} conversation{preview.chats === 1 ? "" : "s"}
          {preview.notes > 0 && ` and ${preview.notes} note${preview.notes === 1 ? "" : "s"}`} {preview.chats + preview.notes === 1 ? "is" : "are"} copied
          once into new chats. Code changes stay behind: pick the repos below.{" "}
          {preview.chats === 1 ? "Your first message continues that conversation." : "Your first message opens a chat of its own."}
        </div>
        {preview.designs > 0 && (
          <div className="mt-1 text-[12px] text-attention" data-testid="share-preview-designs">
            {preview.chats === 1 ? "It is a design" : preview.designs === 1 ? "1 of them is a design" : `${preview.designs} of them are designs`}: only what was said
            comes, not the canvas, its pages or its screens. {mine ? "Share the design itself" : `Ask ${owner} to share the design itself`} for them.
          </div>
        )}
      </div>
    </div>
  );
}

/** Linear's tickets and milestones to link, opened from the Tickets row. */
function TicketPopover({
  anchor,
  onClose,
  tickets,
  milestone,
  onAdd,
  onRemoveLast,
  onMilestone,
}: {
  anchor: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  tickets: TicketRef[];
  milestone: string | null;
  onAdd: (ticket: TicketRef, repos: string[], issue: LinearIssue | null) => void;
  onRemoveLast: () => void;
  onMilestone: (milestone: LinearMilestone) => void;
}) {
  const search = useTicketSearch(new Set(tickets.map((t) => t.identifier)), onAdd, { attached: milestone, onPick: onMilestone });
  const { setOpen, q, list, milestones, loading, linearError, highlight } = search;
  useEffect(() => setOpen(true), [setOpen]);
  const row = (index: number) =>
    cx("flex h-[30px] w-full min-w-0 items-center gap-2 px-2.5 text-left text-[12.5px]", index === highlight && "bg-hover");

  return (
    <Popover anchor={anchor} width={520} height={360} onClose={onClose} testId="ticket-popover">
      <div className="flex h-[34px] shrink-0 items-center gap-[7px] border-b border-line px-2.5">
        <Search size={13} className="shrink-0 text-faint" />
        <input
          data-autofocus
          {...searchFieldProps}
          className="h-full min-w-0 flex-1 bg-transparent text-[12.5px] text-fg placeholder:text-faint focus:outline-none"
          placeholder="Search Linear, or paste a ticket, parent issue or milestone link…"
          value={search.query}
          onChange={(e) => search.setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Backspace" && !search.query && !e.metaKey && !e.ctrlKey) {
              onRemoveLast();
              return;
            }
            search.onKeyDown(e);
          }}
          data-testid="ticket-input"
        />
        {loading && <Loader2 size={12} className="shrink-0 animate-spin text-faint" />}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-1" data-testid="ticket-results">
        {list.length > 0 && (
          <div className="px-2.5 pt-2 pb-[3px] text-[10.5px] font-medium uppercase tracking-[.05em] text-faint">
            {q ? "All tickets" : "Assigned to you"}
          </div>
        )}
        {list.map((issue, index) => (
          <button
            type="button"
            key={issue.identifier}
            onMouseDown={(e) => {
              e.preventDefault();
              search.pick(issue);
            }}
            onMouseEnter={() => search.setHighlight(index)}
            className={row(index)}
            data-ticket={issue.identifier}
          >
            <StateDot state={issue.state} />
            <b className="w-[70px] shrink-0 font-medium text-fg">{issue.identifier}</b>
            <span className="min-w-0 max-w-[230px] truncate text-fg">{issue.title}</span>
            <span className="ml-auto min-w-0 truncate pl-2 text-[11.5px] text-faint">{issue.repos.join(" · ")}</span>
          </button>
        ))}
        {milestones.length > 0 && (
          <div className="px-2.5 pt-2 pb-[3px] text-[10.5px] font-medium uppercase tracking-[.05em] text-faint">Milestones</div>
        )}
        {milestones.map((m, i) => {
          const index = list.length + i;
          return (
            <button
              type="button"
              key={m.id}
              onMouseDown={(e) => {
                e.preventDefault();
                search.pickOption({ kind: "milestone", milestone: m });
              }}
              onMouseEnter={() => search.setHighlight(index)}
              className={row(index)}
              data-milestone={m.id}
            >
              <Diamond size={12} className="shrink-0 text-faint" />
              <b className="shrink-0 font-medium text-fg">{m.name}</b>
              <span className="min-w-0 truncate text-faint">{m.project}</span>
              <span className="ml-auto shrink-0 pl-2 text-[11.5px] text-faint">
                {m.open_issues} ticket{m.open_issues === 1 ? "" : "s"} · attached together
              </span>
            </button>
          );
        })}
        {list.length === 0 && milestones.length === 0 && (
          <div className="px-2.5 py-2 text-[12px] text-faint">
            {loading
              ? "Searching Linear…"
              : linearError
                ? `Linear is unavailable: ${linearError}. Type a ticket id (TEAM-123) and press ↵ to link it.`
                : q
                  ? `No ticket or milestone matches “${q}”.`
                  : "No open ticket is assigned to you."}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3 border-t border-line px-2.5 py-1.5 text-[11px] text-faint">
        <span className="flex items-center gap-1"><Kbd>↵</Kbd> link</span>
        <span>
          Repos named in a ticket's <span className="font-mono text-[10.5px]">## Repo</span> section are added
        </span>
      </div>
    </Popover>
  );
}
