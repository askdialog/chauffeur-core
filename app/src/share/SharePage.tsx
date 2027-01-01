// The reviewer page of a design share (story 51): the share's canvas as the app shows it, read
// from the share service and kept live over its reviewer socket; Comment mode and the threads,
// who is looking, Live or when the design was last pushed. No chat, no export, nothing to the
// agent: a reviewer's comments reach the owner's daemon through the service.

import { copyText } from "@/lib/copyText";
import { DesignFollowControls, useDesignFollow } from "@/components/design/DesignFollow";
import { useCanvasFollowView } from "@/components/design/useCanvasFollowView";
import { followPeers, useViewportPublication } from "@/components/design/useViewportPublication";
import type { DesignParticipant, DesignViewport, CanvasResult, CommentAuthor, DesignComment, FromReviewer, Mention, ShareSnapshot, ToReviewer } from "@chauffeur/protocol";
import { ArrowLeft, AtSign, Copy, Download, EyeOff, Lock, LogOut, Mail, MessageSquarePlus, MessageSquareText, Play, Scan, UserRound, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { canvasTarget, layoutCanvas, noScreens, pageSections, percent, presentOrder, ZOOM_STEPS } from "@/lib/canvas";
import { CopyCanvasLink } from "@/components/design/CopyCanvasLink";
import { counts as commentCounts, type Draft, pinsToDraw, type Thread, threadsOf } from "@/lib/comments";
import { mentions as mentionsMe, threadParam, unreadThreads } from "@/lib/mentions";
import { errorMessage } from "@/lib/rpc";
import { flashFor, initials, liveLabel, noAccessText, refusalText, sharedWithYou, shareIdOf, signInTokenOf, socketUrl } from "@/lib/sharePage";
import { parseEmails } from "@/lib/share";
import { FullScreenSection, PresentScreens } from "@/components/design/CanvasOverlays";
import { CanvasViewport } from "@/components/design/CanvasViewport";
import { CommentComposer, CommentsPanel, type Filter, ThreadView } from "@/components/design/CommentsPanel";
import type { MentionSetup } from "@/components/design/Mentions";
import { useCanvasView } from "@/components/design/useCanvasView";
import type { ScreenCommenting } from "@/components/design/ScreenComments";
import { usePins } from "@/components/design/usePins";
import { type CommentActions, PassageComments } from "@/components/PassageComments";
import { FileLinkContext, type FileLinker } from "@/components/FileLinks";
import { Button, cx, Select, type SelectOption, Spinner } from "@/components/ui";
import type { DesignVoteParams } from "@chauffeur/protocol";
import { DesignQuestions, QuestionsButton } from "@/components/design/DesignQuestions";
import { useQuestionScreens } from "@/components/design/useQuestionScreens";
import { api, type ServiceConfig, ServiceError, type ShareKind } from "./api";
import { renderSignIn } from "./google";
import icon from "./icon.png";
import { ReturnToReview } from "./mobileAuth";
import { appReviewUrl } from "./mobileAuthContext";
import { SharedDocument } from "./SharedDocument";
import { commentsOn, displayName, type LinkManifest, linkedTarget, MANIFEST } from "./linkedFiles";
import { Policies, ShareFooter } from "./ShareFooter";
import { MobileReview } from "./MobileReview";
import "./mobileReview.css";

/** How long a screen that changed keeps its outline. */
const FLASH_MS = 1000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 15_000;
const NO_PUBLISHED: Record<string, string> = {};

type Phase<T> =
  | { kind: "loading" }
  | { kind: "offline" }
  | { kind: "sign-in"; config: ServiceConfig | null; owner: string | null; error: string | null }
  | { kind: "no-access"; email: string }
  | { kind: "refused"; text: string }
  | { kind: "open"; me: CommentAuthor; snapshot: T };

/** What a share's gate says of its kind of share: the brand's word, and which share it is. */
export type GateWords = { brand: string; kind: ShareKind };

const DESIGN_WORDS: GateWords = { brand: "Design", kind: "design" };

const statusOf = (error: unknown) => (error instanceof ServiceError ? error.status : 0);

/**
 * A share's page before it opens: who the reader is (the session cookie, a sign-in link of the
 * address, else Google or a sign-in link to ask for), the share read (`load`), or why it is
 * refused. `children` renders the open share.
 */
export function ShareGate<T>({
  id,
  load,
  words,
  children,
}: {
  id: string | null;
  load: (id: string) => Promise<T>;
  words: GateWords;
  children: (open: { id: string; me: CommentAuthor; first: T; onRefused: (text: string) => void; onSignedOut: () => void }) => React.ReactNode;
}) {
  const [phase, setPhase] = useState<Phase<T>>({ kind: "loading" });

  const open = useCallback(
    async (linkError: string | null = null) => {
      if (!id) {
        setPhase({ kind: "refused", text: "There is no such share." });
        return;
      }
      const signIn = async (error: string | null) => {
        let owner: string | null = null;
        try {
          owner = (await api.about(words.kind, id)).owner;
        } catch (e) {
          if ([404, 410].includes(statusOf(e))) {
            setPhase({ kind: "refused", text: refusalText(statusOf(e), errorMessage(e)) });
            return;
          }
        }
        setPhase({ kind: "sign-in", config: await api.config().catch(() => null), owner, error });
      };
      let error = linkError;
      const token = signInTokenOf(location.hash);
      if (token) {
        // The fragment goes at once: a reload or a copied address never carries the token.
        history.replaceState(null, "", location.pathname + location.search);
        await api.sessionFromLink(token).catch((e: unknown) => (error = errorMessage(e)));
      }
      let me: CommentAuthor;
      try {
        me = await api.me();
      } catch (e) {
        if (statusOf(e) === 401) await signIn(error);
        else if (statusOf(e) === 0) setPhase({ kind: "offline" });
        else setPhase({ kind: "refused", text: refusalText(statusOf(e), errorMessage(e)) });
        return;
      }
      try {
        setPhase({ kind: "open", me, snapshot: await load(id) });
      } catch (e) {
        const status = statusOf(e);
        if (status === 401) await signIn(null);
        else if (status === 403) setPhase({ kind: "no-access", email: me.email });
        else if (status === 0) setPhase({ kind: "offline" });
        else setPhase({ kind: "refused", text: refusalText(status, errorMessage(e)) });
      }
    },
    [id, load, words.kind],
  );
  useEffect(() => void open(), [open]);
  const onRefused = useCallback((text: string) => setPhase({ kind: "refused", text }), []);
  const onSignedOut = useCallback(() => void open(), [open]);
  const onToken = useCallback(
    async (token: string) => {
      try {
        await api.session(token);
        await open();
      } catch (error) {
        setPhase((p) => (p.kind === "sign-in" ? { ...p, error: errorMessage(error) } : p));
      }
    },
    [open],
  );

  if (phase.kind === "loading") {
    return (
      <Shell brand={words.brand}>
        <Backdrop>
          <Card icon={<Spinner size={18} />} title="Opening shared design" testId="share-opening"><p className="text-[13px] text-muted">Checking your access{new URLSearchParams(location.search).get("screen") ? ` to ${new URLSearchParams(location.search).get("screen")}` : " to the linked design"}. Your screen and comment destination will be kept.</p></Card>
        </Backdrop>
      </Shell>
    );
  }
  if (phase.kind === "offline") return <Shell brand={words.brand}><Backdrop><Card icon={<Lock size={18} />} title="You’re offline" testId="share-offline"><p className="text-[13px] text-muted">Connect to the internet to open this shared design. The link’s destination is kept for your return.</p><Button onClick={() => { setPhase({ kind: "loading" }); void open(); }}>Try again</Button></Card></Backdrop></Shell>;
  if (phase.kind === "sign-in") {
    return (
      <Shell brand={words.brand}>
        <Backdrop>
          <SignIn id={id!} kind={words.kind} config={phase.config} owner={phase.owner} error={phase.error} onToken={onToken} />
        </Backdrop>
        <footer className="flex justify-center gap-4 bg-bg text-xs text-muted"><Policies config={phase.config} /></footer>
      </Shell>
    );
  }
  if (phase.kind === "no-access") {
    return (
      <Shell brand={words.brand}>
        <Backdrop>
          <Card icon={<Lock size={18} />} title="This account doesn’t have access" testId="share-no-access"><p className="text-[13px] text-muted">{noAccessText(phase.email)} Ask the owner to invite this address, or use another account.</p>
            <Button size="sm" variant="secondary" className="self-center" onClick={() => void api.signOut().then(() => open(), () => open())} data-testid="share-switch-account">
              <UserRound size={12} /> Use another account
            </Button>
          </Card>
        </Backdrop>
      </Shell>
    );
  }
  if (phase.kind === "refused") {
    return (
      <Shell brand={words.brand}>
        <Backdrop>
          <Card icon={<Lock size={18} />} title={phase.text === "This share was stopped." ? "This link is no longer shared" : phase.text} testId="share-refused"><Button onClick={() => void open()}>Try again</Button></Card>
        </Backdrop>
      </Shell>
    );
  }
  return <div className="flex h-dvh flex-col">
    {children({ id: id!, me: phase.me, first: phase.snapshot, onRefused, onSignedOut })}
    <ShareFooter kind={words.kind} id={id!} />
  </div>;
}

export function SharePage() {
  const id = useMemo(() => shareIdOf(location.pathname), []);
  return (
    <ShareGate id={id} load={api.snapshot} words={DESIGN_WORDS}>
      {(open) => new URLSearchParams(location.search).get("mobile-auth") === "1" ? <ReturnToReview id={open.id} title={open.first.title} me={open.me} /> : <OpenShare {...open} />}
    </ShareGate>
  );
}

function Shell({ brand, children }: { brand: string; children: React.ReactNode }) {
  return (
    <div className="share-gate flex h-dvh w-screen flex-col bg-bg text-fg">
      <Brand word={brand} />
      {children}
    </div>
  );
}

/** The page's bar before a share shows: the app's icon and name, as its title bar. */
function Brand({ word }: { word: string }) {
  return (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
      <img src={icon} alt="" width={18} height={18} className="rounded-[4px]" />
      <span className="text-[13px] font-semibold">Chauffeur</span>
      <span className="text-[13px] text-faint">{word}</span>
    </div>
  );
}

/** The canvas's dot grid behind a card, so that the page looks like the app before the design shows. */
function Backdrop({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="share-gate-backdrop flex flex-1 items-center justify-center p-6"
      style={{ backgroundImage: "radial-gradient(circle, var(--color-line-strong) 1px, transparent 1.3px)", backgroundSize: "24px 24px" }}
    >
      {children}
    </div>
  );
}

/** A panel as the app's (the Office's presence, the Share dialog): an icon, a title, its body. */
function Card({ icon, title, children, testId }: { icon: React.ReactNode; title: string; children?: React.ReactNode; testId?: string }) {
  return (
    <div className="flex w-full max-w-[360px] flex-col items-center gap-3 rounded-lg border border-line bg-raised/95 p-5 text-center shadow-xl" data-testid={testId}>
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-panel text-accent ring-1 ring-line-strong">{icon}</div>
      <div className="text-[14px] font-semibold text-fg">{title}</div>
      {children}
    </div>
  );
}

/** Google's button's width, the card's inner width. */
const SIGN_IN_WIDTH = 280;

/**
 * The card a signed-out reader sees: who shared it, "Continue with Google", then "Email me a
 * sign-in link" for an address without a Google account; "Shared with Chauffeur" at its foot.
 */
function SignIn({
  id,
  kind,
  config,
  owner,
  error,
  onToken,
}: {
  id: string;
  kind: ShareKind;
  config: ServiceConfig | null;
  owner: string | null;
  error: string | null;
  onToken: (token: string) => void;
}) {
  const button = useRef<HTMLDivElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [browserContinue, setBrowserContinue] = useState(() => kind !== "design" || new URLSearchParams(location.search).get("mobile-auth") === "1" || !matchMedia("(max-width: 700px), (pointer: coarse)").matches);
  const [devEmail, setDevEmail] = useState("");
  const [link, setLink] = useState<{ step: "closed" | "asking" | "sending" } | { step: "sent"; message: string }>({ step: "closed" });
  const [email, setEmail] = useState("");
  const [linkError, setLinkError] = useState<string | null>(null);
  const webClientId = config?.web_client_id ?? null;
  useEffect(() => {
    if (!browserContinue || new URLSearchParams(location.search).get("native") === "1" || !webClientId || !button.current) return;
    renderSignIn(button.current, webClientId, SIGN_IN_WIDTH, onToken).catch((e: unknown) => setLoadError(errorMessage(e)));
  }, [webClientId, onToken, link.step, browserContinue]);

  const askLink = async () => {
    setLink({ step: "sending" });
    setLinkError(null);
    try {
      const { message } = await api.askSignInLink(kind, id, email.trim());
      setLink({ step: "sent", message });
    } catch (e) {
      setLinkError(errorMessage(e));
      setLink({ step: "asking" });
    }
  };

  const shownError = linkError || error || loadError;
  // Without its address, the app would open on its home: the browser alone is offered then.
  const openInApp = config && appReviewUrl(location.href, config.design_url);
  if (new URLSearchParams(location.search).get("native") === "1") return <Card icon={<Lock size={22} />} title="Sign in to review" testId="share-sign-in"><p className="text-[14px] text-muted">Use the address invited to this design. Pairing a computer is not required.</p><a className="review-primary" href={`/mobile-sign-in${location.search}`}>Continue to sign in</a></Card>;
  if (!browserContinue) return <Card icon={<img src={icon} alt="" width={22} height={22} className="rounded-[5px]" />} title={sharedWithYou(owner, kind)} testId="share-link"><p className="text-[14px] text-muted">Review the screens and leave comments where they belong. Use the address invited to this design.</p>{openInApp && <a className="review-primary" href={openInApp}>Open in Chauffeur</a>}<Button variant="secondary" onClick={() => setBrowserContinue(true)}>Continue in browser</Button></Card>;
  return (
    <Card icon={<img src={icon} alt="" width={22} height={22} className="rounded-[5px]" />} title={sharedWithYou(owner, kind)} testId="share-sign-in">
      {kind === "design" && matchMedia("(max-width: 700px), (pointer: coarse)").matches && new URLSearchParams(location.search).get("mobile-auth") !== "1" && openInApp && <a className="review-primary" href={openInApp}>Open in Chauffeur</a>}
      {link.step === "sent" ? (
        <div className="flex flex-col gap-1" data-testid="share-link-sent">
          <div className="text-[13px] font-semibold text-fg">Check your inbox</div>
          <p className="text-[12.5px] text-muted">{link.message}</p>
        </div>
      ) : (
        <div className="flex w-full max-w-[280px] flex-col items-stretch gap-2">
          {webClientId ? (
            // Google's button is an iframe of a light page: under the app's dark color-scheme the
            // browser paints it an opaque white backdrop, so its container stays light.
            <div ref={button} className="flex min-h-10 justify-center [color-scheme:light]" />
          ) : (
            // A development server (--insecure-dev) takes an e-mail in place of Google.
            <form
              className="flex w-full items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (devEmail.trim()) onToken(`dev:${devEmail.trim()}`);
              }}
            >
              <input
                className="h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-bg px-2 text-[12.5px] outline-none focus:border-accent"
                placeholder="you@example.com (development)"
                value={devEmail}
                onChange={(event) => setDevEmail(event.target.value)}
                data-testid="share-dev-email"
              />
              <Button size="sm" variant="primary" type="submit" data-testid="share-dev-sign-in">
                Sign in
              </Button>
            </form>
          )}
          {link.step === "closed" ? (
            <Button size="sm" variant="secondary" onClick={() => setLink({ step: "asking" })} data-testid="share-ask-link">
              <Mail size={12} /> Email me a sign-in link
            </Button>
          ) : (
            <form
              className="flex w-full items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (email.trim()) void askLink();
              }}
            >
              <input
                type="email"
                autoFocus
                className="h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-bg px-2 text-[12.5px] outline-none focus:border-accent"
                placeholder="Your e-mail address"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                data-testid="share-link-email"
              />
              <Button size="sm" variant="secondary" type="submit" disabled={link.step === "sending" || !email.trim()} data-testid="share-send-link">
                Send link
              </Button>
            </form>
          )}
        </div>
      )}
      {shownError && <div className="text-[12px] text-danger selectable">{shownError}</div>}
      <p className="text-[11.5px] text-faint">
        {config?.site_url ? (
          <a href={config.site_url} target="_blank" rel="noreferrer" className="hover:text-muted">
            Shared with Chauffeur
          </a>
        ) : (
          "Shared with Chauffeur"
        )}
      </p>
    </Card>
  );
}

/** How a reviewer takes the design over, in their own Chauffeur: the app's menu, or the command. */
function TakeOverPanel({ url, onClose }: { url: string; onClose: () => void }) {
  const command = `chauffeur import-design <workspace> ${url}`;
  const [copied, setCopied] = useState<"link" | "command" | null>(null);
  const [copyError, setCopyError] = useState("");
  const copy = (what: "link" | "command", text: string) => {
    setCopyError("");
    copyText(text).then(
      () => {
        setCopied(what);
        setTimeout(() => setCopied(null), 1500);
      },
      () => {
        setCopied(null);
        setCopyError(`Could not copy the ${what}. Select it and copy it manually.`);
      },
    );
  };
  return (
    <div
      role="dialog"
      aria-label="Take over"
      data-canvas-popover
      className="absolute right-0 top-full z-30 mt-1 flex w-[380px] max-w-[calc(100vw-24px)] flex-col gap-2 rounded-lg border border-line bg-raised/95 p-3 shadow-xl"
      data-testid="share-take-over"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center gap-2">
        <span className="font-semibold text-fg">Take over in Chauffeur</span>
        <IconButtonClose onClick={onClose} />
      </div>
      <p className="text-[12.5px] text-muted">Its screens and comments land in a design chat of your own, with your own agent; this share stays as it is.</p>
      <div className="text-[12px] text-fg">
        In Chauffeur: a workspace's <span className="rounded bg-bg px-1">+</span> menu → <span className="font-medium">Import a shared design…</span>, and paste this link.
      </div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-bg px-2 py-1 text-[11.5px] text-muted" title={url}>
          {url}
        </code>
        <Button size="sm" variant="secondary" onClick={() => copy("link", url)} title="Copy the link" data-testid="share-copy-link">
          <Copy size={12} /> {copied === "link" ? "Copied" : "Copy"}
        </Button>
      </div>
      <div className="text-[12px] text-fg">Or in a terminal:</div>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-md bg-bg px-2 py-1 text-[11.5px] text-muted" title={command}>
          {command}
        </code>
        <Button size="sm" variant="secondary" onClick={() => copy("command", command)} title="Copy the command" data-testid="share-copy-command">
          <Copy size={12} /> {copied === "command" ? "Copied" : "Copy"}
        </Button>
      </div>
      {copyError && <p role="alert" className="text-danger">{copyError}</p>}
    </div>
  );
}

/** The owner's list, as the app's Share dialog: chips with a cross, a box to add, who is looking. */
function ReviewersPanel({ reviewers, viewers, myTeamDomain, team, onChange, onTeam, onClose }: { reviewers: string[]; viewers: string[]; myTeamDomain: string | null; team: boolean; onChange: (reviewers: string[]) => void; onTeam: (team: boolean) => void; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState<string[]>([]);
  const add = () => {
    const parsed = parseEmails(typed);
    setInvalid(parsed.invalid);
    if (parsed.emails.length === 0) return;
    onChange([...reviewers, ...parsed.emails.filter((e) => !reviewers.includes(e))]);
    setTyped("");
  };
  return (
    <div
      role="dialog"
      aria-label="Shared with"
      data-canvas-popover
      className="absolute right-0 top-full z-30 mt-1 flex w-[340px] max-w-[calc(100vw-24px)] flex-col gap-2 rounded-lg border border-line bg-raised/95 p-3 shadow-xl"
      data-testid="share-reviewers"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center gap-2">
        <span className="font-semibold text-fg">Shared with</span>
        <span className="text-[11.5px] text-faint">work Google accounts</span>
        <IconButtonClose onClick={onClose} />
      </div>
      {myTeamDomain && (
        <label className="flex cursor-pointer items-start gap-2 rounded-md bg-bg px-2 py-1.5 text-[12.5px]">
          <input type="checkbox" className="mt-0.5 accent-accent" checked={team} onChange={(event) => onTeam(event.target.checked)} data-testid="share-team" />
          <span>
            Anyone at {myTeamDomain}
            <span className="block text-[11.5px] text-faint">Anyone signed in with a Google account at {myTeamDomain} can open it.</span>
          </span>
        </label>
      )}
      <div className="flex flex-col gap-1">
        {reviewers.length === 0 && !team && <div className="text-[12px] text-faint">Nobody yet: only you can open this link.</div>}
        {reviewers.map((email) => (
          <div key={email} className="flex items-center gap-2 rounded-md bg-bg px-2 py-1 text-[12.5px]" data-testid="share-reviewer">
            <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", viewers.includes(email) ? "bg-success" : "bg-faint")} title={viewers.includes(email) ? "Looking now" : "Not looking now"} />
            <span className="min-w-0 flex-1 truncate">{email}</span>
            <button type="button" className="text-faint hover:text-danger" onClick={() => onChange(reviewers.filter((e) => e !== email))} aria-label={`Remove ${email}`} title="Remove: they lose access at once">
              <X size={12} />
            </button>
          </div>
        ))}
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <input
          className="h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-bg px-2 text-[12.5px] outline-none focus:border-accent"
          placeholder="alice@example.com, bob@example.com"
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          autoFocus
          data-testid="share-reviewer-input"
        />
        <Button size="sm" variant="primary" type="submit" disabled={!typed.trim()} data-testid="share-reviewer-add">
          Add
        </Button>
      </form>
      {invalid.length > 0 && <div className="text-[12px] text-danger">Not an e-mail: {invalid.join(", ")}</div>}
      <div className="text-[11.5px] text-faint">Someone added opens the link at once; someone removed loses it at once. The app's Share dialog shows the same list.</div>
    </div>
  );
}

/** Who the share is open to, for a reviewer or a guest: the owner and the invitees, names and e-mails. */
export function PeoplePanel({ people, owner, viewers, onClose }: { people: CommentAuthor[]; owner: string; viewers: string[]; onClose: () => void }) {
  return (
    <div
      role="dialog"
      aria-label="Shared with"
      data-canvas-popover
      className="absolute right-0 top-full z-30 mt-1 flex w-[320px] max-w-[calc(100vw-24px)] flex-col gap-2 rounded-lg border border-line bg-raised/95 p-3 shadow-xl"
      data-testid="share-people"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="flex items-center gap-2">
        <span className="font-semibold text-fg">Shared with</span>
        <IconButtonClose onClick={onClose} />
      </div>
      <div className="flex flex-col gap-1">
        {people.map((person) => (
          <div key={person.email} className="flex items-center gap-2 rounded-md bg-bg px-2 py-1 text-[12.5px]" data-testid="share-person">
            <span className={cx("h-1.5 w-1.5 shrink-0 rounded-full", viewers.includes(person.email) ? "bg-success" : "bg-faint")} title={viewers.includes(person.email) ? "Looking now" : "Not looking now"} />
            <span className="font-medium text-fg">{person.name}</span>
            <span className="min-w-0 flex-1 truncate text-faint">{person.email}</span>
            {person.email === owner && <span className="shrink-0 text-[10.5px] text-faint">owner</span>}
          </div>
        ))}
      </div>
      <div className="text-[11.5px] text-faint">Type @ in a comment to mention one of them: they are told in Chauffeur.</div>
    </div>
  );
}

function IconButtonClose({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="ml-auto rounded p-0.5 text-faint hover:bg-hover hover:text-fg" onClick={onClick} title="Close (Esc)" aria-label="Close">
      <X size={14} />
    </button>
  );
}

type Live = { canvas: CanvasResult; comments: DesignComment[]; viewers: string[]; online: boolean; lastPushAt: number | undefined; reviewers: string[]; people: CommentAuthor[]; teamDomain: string | null; myTeamDomain: string | null; unread: string[] };

/** What a snapshot sets of the page's live state. */
function liveOf(snapshot: ShareSnapshot): Live {
  return {
    canvas: snapshot.canvas,
    comments: snapshot.comments,
    viewers: snapshot.viewers,
    online: snapshot.online,
    lastPushAt: snapshot.last_push_at,
    reviewers: snapshot.reviewers,
    people: snapshot.people,
    teamDomain: snapshot.team_domain ?? null,
    myTeamDomain: snapshot.my_team_domain ?? null,
    unread: snapshot.unread_mentions,
  };
}

function OpenShare({
  id,
  me,
  first,
  onRefused,
  onSignedOut,
}: {
  id: string;
  me: CommentAuthor;
  first: ShareSnapshot;
  onRefused: (text: string) => void;
  onSignedOut: () => void;
}) {
  const [live, setLive] = useState<Live>(() => liveOf(first));
  // A shared file opens in its document reader.
  const fileName = first.document ?? null;
  const renderedDocument = !!fileName && /\.(html?|pdf)$/i.test(fileName);
  const [documentRevision, setDocumentRevision] = useState(0);
  const [documentText, setDocumentText] = useState<string | null>(null);
  // The file shown: the one shared, or a linked file it carries (docs/adr/share-linked-files.md),
  // with the files opened before it, for the way back.
  const [shown, setShown] = useState<string | null>(fileName);
  const [trail, setTrail] = useState<string[]>([]);
  const [manifest, setManifest] = useState<LinkManifest>({});
  const [focusThread, setFocusThread] = useState<{ id: string; at: number } | null>(null);
  // Its Comments column shows until the reviewer closes it (a passage clicked opens it again);
  // closed at first on a phone, where it would leave the file no room.
  const [documentPanel, setDocumentPanel] = useState(() => !matchMedia("(max-width: 700px)").matches);
  const liveRef = useRef(live);
  liveRef.current = live;
  const owner = me.email === first.owner.email;
  const [reviewersOpen, setReviewersOpen] = useState(false);
  const [peopleOpen, setPeopleOpen] = useState(false);
  const [takeOverOpen, setTakeOverOpen] = useState(false);
  const [mobile, setMobile] = useState(() => matchMedia("(max-width: 700px), (max-height: 500px) and (pointer: coarse)").matches || new URLSearchParams(location.search).get("mobile") === "1");
  useEffect(() => {
    const query = matchMedia("(max-width: 700px), (max-height: 500px) and (pointer: coarse)");
    const change = () => setMobile(query.matches || new URLSearchParams(location.search).get("mobile") === "1");
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  const [roster, setRoster] = useState<{ session: string; participants: DesignParticipant[] } | null>(null);
  const [connected, setConnected] = useState(false);
  const [snapshotEpoch, setSnapshotEpoch] = useState(0);
  const [flash, setFlash] = useState<Record<string, number>>({});
  const [toast, setToast] = useState<string | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const [, tick] = useState(0);
  // "Last update 2h ago" moves with the clock.
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  // Renew the screens' 15-minute read leases through the authenticated page. Their URLs stay
  // stable while renewed; returning after sleep replaces an expired lease and reloads the frames.
  const readDocument = useCallback(() => {
    if (!fileName || !shown) return;
    if (renderedDocument) { setDocumentRevision((revision) => revision + 1); return; }
    api.document(id, shown).then((text) => { if (shownRef.current === shown) setDocumentText(text); }, (error: unknown) => {
      if (error instanceof ServiceError && error.status === 401) onSignedOut();
      else if (error instanceof ServiceError && error.status === 404 && shown !== fileName) {
        // A linked file the share no longer carries: back to the file shared.
        setShown(fileName);
        setTrail([]);
        setToast(`${displayName(shown)} is no longer shared.`);
      } else setToast("Could not read the file; check your connection or reload the page.");
    });
    // The linked files' manifest: none on a file shared alone.
    api.document(id, MANIFEST).then((text) => {
      try { setManifest(JSON.parse(text) as LinkManifest); } catch { setManifest({}); }
    }, () => setManifest({}));
  }, [id, fileName, shown, renderedDocument, onSignedOut]);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const openFile = useCallback((file: string) => {
    if (file === shownRef.current) return;
    const from = shownRef.current;
    setDocumentText(null);
    setShown(file);
    setTrail((t) => (from ? [...t, from] : t));
  }, []);
  const goBack = () => {
    const previous = trail[trail.length - 1] ?? fileName;
    setTrail((t) => t.slice(0, -1));
    setDocumentText(null);
    setShown(previous);
  };
  const shownComments = useMemo(() => (shown ? commentsOn(live.comments, shown) : live.comments), [live.comments, shown]);
  const linker = useMemo<FileLinker | null>(() => {
    if (!shown || Object.keys(manifest).length === 0) return null;
    const resolve = (text: string) => {
      const target = linkedTarget(manifest, shown, text);
      return target ? { path: target, line: null } : null;
    };
    return {
      resolve,
      resolveFresh: async (text: string) => resolve(text),
      resolveFolder: () => null,
      open: (ref) => openFile(ref.path),
      canReveal: false,
      reveal: () => {},
      revealPath: () => {},
    };
  }, [manifest, shown, openFile]);
  /** Shows a thread of the document: on its own file when it is on a linked one. */
  const focusDocumentThread = useCallback((threadId: string) => {
    const comment = liveRef.current.comments.find((c) => c.id === threadId);
    const root = comment?.reply_to ? liveRef.current.comments.find((c) => c.id === comment.reply_to) : comment;
    // A thread on a linked file opens that file (one no longer carried falls back to the file shared).
    if (root?.screen && root.screen !== shownRef.current) openFile(root.screen);
    setFocusThread({ id: threadId, at: Date.now() });
  }, [openFile]);
  useEffect(readDocument, [readDocument]);
  const readDocumentRef = useRef(readDocument);
  readDocumentRef.current = readDocument;
  useEffect(() => {
    if (fileName) return;
    let closed = false;
    const renew = () => {
      if (window.document.visibilityState === "hidden") return;
      api.canvas(id).then((canvas) => {
        if (!closed) setLive((current) => ({ ...current, canvas }));
      }).catch((error: unknown) => {
        if (closed) return;
        if (error instanceof ServiceError && error.status === 401) onSignedOut();
        else if (error instanceof ServiceError && [403, 404, 410].includes(error.status)) onRefused(error.message);
        else setToast("Could not refresh the screens; check your connection or reload the shared design.");
      });
    };
    const timer = setInterval(renew, 5 * 60_000);
    window.document.addEventListener("visibilitychange", renew);
    return () => {
      closed = true;
      clearInterval(timer);
      window.document.removeEventListener("visibilitychange", renew);
    };
  }, [id, fileName, onRefused, onSignedOut]);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(timer);
  }, [toast]);

  const flashScreens = useCallback((changed: string[]) => {
    const stamp = Date.now();
    const files = flashFor(changed, stamp);
    if (Object.keys(files).length === 0) return;
    setFlash((current) => ({ ...current, ...files }));
    setTimeout(() => setFlash((current) => Object.fromEntries(Object.entries(current).filter(([, at]) => at !== stamp))), FLASH_MS);
  }, []);

  const pendingComment = useRef<{ matches: (comment: DesignComment) => boolean; finish: (ok: boolean) => void } | null>(null);
  // The reviewer socket: the snapshot again at each (re)connection, then what changes; reconnects
  // with backoff until the share refuses the reviewer.
  useEffect(() => {
    let closed = false;
    let delay = RECONNECT_MIN_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let active: WebSocket | null = null;
    const connect = () => {
      const ws = new WebSocket(socketUrl(location, id));
      socket.current = ws;
      active = ws;
      ws.onopen = () => {
        if (closed || socket.current !== ws) return;
        setConnected(true);
        delay = RECONNECT_MIN_MS;
      };
      ws.onmessage = (event) => {
        if (closed || socket.current !== ws) return;
        let message: ToReviewer;
        try {
          message = JSON.parse(String(event.data)) as ToReviewer;
        } catch {
          return;
        }
        switch (message.type) {
          case "snapshot":
            setSnapshotEpoch(epoch => epoch + 1);
            setLive(liveOf(message.snapshot));
            // Again at each (re)connection: the file may have changed while the page was away.
            readDocumentRef.current();
            break;
          case "files":
            if (fileName) {
              readDocumentRef.current();
              break;
            }
            api
              .canvas(id)
              .then((canvas) => {
                setLive((l) => ({ ...l, canvas }));
                flashScreens(message.changed);
              })
              .catch(() => {});
            break;
          case "comment": {
            const comment = message.comment;
            if (comment.author.email === me.email && pendingComment.current?.matches(comment)) pendingComment.current.finish(true);
            // A comment that mentions the reader for the first time: told, and unread until opened.
            const known = liveRef.current.comments.some((c) => c.id === comment.id && mentionsMe(c, me.email));
            const fresh = !known && comment.author.email !== me.email && mentionsMe(comment, me.email);
            if (fresh) setToast(`${comment.author.name} mentioned you`);
            setLive((l) => ({
              ...l,
              comments: [...l.comments.filter((c) => c.id !== comment.id), comment],
              unread: fresh && !l.unread.includes(comment.id) ? [...l.unread, comment.id] : l.unread,
            }));
            break;
          }
          case "comment_removed":
            setLive((l) => ({ ...l, comments: l.comments.filter((c) => c.id !== message.id) }));
            break;
          case "participants":
            setRoster(message);
            break;
          case "viewers":
            setLive((l) => ({ ...l, viewers: message.viewers }));
            break;
          case "live":
            setLive((l) => ({ ...l, online: message.online, lastPushAt: message.last_push_at ?? l.lastPushAt }));
            break;
          case "reviewers":
            setLive((l) => ({ ...l, reviewers: message.reviewers }));
            break;
          case "people":
            setLive((l) => ({ ...l, people: message.people }));
            break;
          case "error":
            pendingComment.current?.finish(false);
            setToast(message.reason);
            break;
          case "refused":
            closed = true;
            onRefused(message.reason);
            break;
        }
      };
      ws.onclose = () => {
        if (socket.current !== ws) return;
        pendingComment.current?.finish(false);
        setRoster(null);
        setConnected(false);
        socket.current = null;
        if (closed) return;
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, RECONNECT_MAX_MS);
      };
    };
    connect();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      active?.close();
    };
  }, [id, me.email, onRefused, flashScreens, fileName]);

  /** `quiet`: no toast when not connected (a thread read is said again once the snapshot comes). */
  const say = (message: FromReviewer, quiet = false) => {
    const ws = socket.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (!quiet) setToast("Not connected to the share: your comment was not sent. It reconnects on its own.");
      return false;
    }
    ws.send(JSON.stringify(message));
    return true;
  };

  // Only the echo from the service confirms a write. Keep the editor on a refusal.
  const post = (message: Extract<FromReviewer, { type: "add" | "edit" }>) =>
    new Promise<boolean>((resolve) => {
      if (pendingComment.current || !say(message)) return resolve(false);
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        pendingComment.current = null;
        resolve(ok);
      };
      const timer = setTimeout(() => {
        setToast("Could not confirm your comment. Check the thread before retrying.");
        finish(false);
      }, 30000);
      const matches = (comment: DesignComment) => {
        if (comment.text !== message.text.trim()) return false;
        if (message.type === "edit") return comment.id === message.id;
        if (liveRef.current.comments.some((c) => c.id === comment.id)) return false;
        return message.reply_to ? comment.reply_to === message.reply_to : !comment.reply_to && comment.screen === message.screen;
      };
      pendingComment.current = { matches, finish };
    });

  // --- the canvas ---
  const [page, setPage] = useState(0);
  const pages = live.canvas.pages;
  const pageIndex = Math.min(page, Math.max(0, pages.length - 1));
  const sections = useMemo(() => pageSections(live.canvas, pageIndex), [live.canvas, pageIndex]);
  const layout = useMemo(() => layoutCanvas(sections), [sections]);
  const steps = useMemo(() => presentOrder(sections), [sections]);
  const [selection, setSelection] = useState<string[]>([]);
  const empty = noScreens(live.canvas);

  // --- comments ---
  const threads = useMemo(() => threadsOf(live.comments), [live.comments]);
  const counts = useMemo(() => commentCounts(live.comments), [live.comments]);
  const { onFrame, onOverlayFrame, pins: allPins, stale, elementUnder } = usePins(threads);
  const [commentMode, setCommentMode] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [openThread, setOpenThread] = useState<string | null>(null);
  const [pinsHidden, setPinsHidden] = useState(false);
  const pins = useMemo(() => pinsToDraw(allPins, pinsHidden, openThread), [allPins, pinsHidden, openThread]);
  const [panel, setPanel] = useState(false);
  const [questionsOpen, setQuestionsOpen] = useState(false);
  const questionsButton = useRef<HTMLButtonElement>(null);
  const peers = useMemo(() => roster && !mobile && !fileName ? followPeers(roster.participants, roster.session) : [], [roster, mobile, fileName]);
  const follow = useDesignFollow(peers, () => {
    setFullScreen(null);
    setPresenting(null);
    setOpenThread(null);
    setDraft(null);
    setPanel(false);
    setCommentMode(false);
    setQuestionsOpen(false);
    setPeopleOpen(false);
    setReviewersOpen(false);
    setTakeOverOpen(false);
  });
  const { localView, zoom, area, setArea, moveView, fit, zoomTo, reveal, revealComment, focus, commentsPanel } = useCanvasView(layout, pageIndex, live.canvas, setPage, follow);
  const { advertised, shownPresentation, shownFullscreen, setPresenting, setFullScreen } = useCanvasFollowView({
    localView, remote: follow.remote, page: pageIndex, steps, selection, select: setSelection,
  });
  const publish = useCallback((view: DesignViewport | null) => {
    const ws = socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "viewport", view } satisfies FromReviewer));
  }, []);
  useViewportPublication(advertised, connected && !mobile && !fileName, publish);
  const questionScreens = useQuestionScreens(live.canvas, pageIndex, setPage, setSelection, reveal);
  const loadQuestions = useCallback(() => api.questions(id), [id]);
  const vote = (question: string, answer: DesignVoteParams) => api.vote(id, question, answer);
  const closeQuestions = () => {
    setQuestionsOpen(false);
    questionsButton.current?.focus();
  };
  const toggleQuestions = () => {
    follow.navigate();
    if (questionsOpen) {
      closeQuestions();
      return;
    }
    setQuestionsOpen(true);
    setPanel(false);
    setCommentMode(false);
    setDraft(null);
    setOpenThread(null);
  };
  const [filter, setFilter] = useState<Filter>("open");
  const shownThread = openThread ? (threads.find((t) => t.comment.id === openThread) ?? null) : null;
  const labelOf = useCallback(
    (file: string) => {
      for (const section of sections) for (const screen of section.screens) if (screen.file === file) return screen.label || file;
      return file;
    },
    [sections],
  );
  const startComment = (file: string, x: number, y: number, whole: boolean, frame?: HTMLIFrameElement | null) => {
    follow.navigate();
    setOpenThread(null);
    setDraft({ file, x, y, whole, element: null });
    if (!whole) void elementUnder(file, x, y, frame).then((element) => setDraft((d) => (d && d.file === file && d.x === x && d.y === y ? { ...d, element } : d)));
  };
  // Mentions (docs/adr/mentions-in-share-comments.md): among the people the share is open to; the
  // owner may invite someone else in the same stroke.
  const mentionSetup = useMemo<MentionSetup>(() => ({ people: live.people, me: me.email, teamDomain: live.teamDomain, canInvite: owner }), [live.people, live.teamDomain, me.email, owner]);
  /** The owner's mentions of addresses the share is not open to: invited first. */
  const inviteMentioned = async (mentions: Mention[]): Promise<boolean> => {
    const newcomers = mentions
      .map((m) => m.email)
      .filter((email) => !live.people.some((p) => p.email === email) && !(live.teamDomain && email.endsWith(`@${live.teamDomain}`)));
    if (!owner || newcomers.length === 0) return true;
    try {
      const status = await api.setReviewers(id, [...live.reviewers, ...newcomers]);
      setLive((l) => ({ ...l, reviewers: status.reviewers, people: status.people.length > 0 ? status.people : l.people }));
      if (status.notice) setToast(status.notice);
      return true;
    } catch (error) {
      setToast(`Could not invite ${newcomers.join(", ")}: ${errorMessage(error)}`);
      return false;
    }
  };
  const withMentions = (mentions: Mention[]) => (mentions.length > 0 ? mentions : undefined);
  const addComment = (d: Draft, text: string, mentions: Mention[]) => {
    void inviteMentioned(mentions).then(async (ok) => {
      if (!ok) return;
      if (await post({ type: "add", screen: d.file, pin: d.whole ? undefined : { x: d.x, y: d.y, element: d.element ?? undefined }, text, mentions: withMentions(mentions) })) setDraft(null);
    });
  };
  // The threads mentioning the reader that they have not opened; opening one reads it.
  const unread = useMemo(() => unreadThreads(live.comments, live.unread), [live.comments, live.unread]);
  const unreadSet = useMemo(() => new Set(unread), [unread]);
  const markSeen = (threadId: string) => {
    if (!unreadSet.has(threadId) || !say({ type: "seen", thread: threadId }, true)) return;
    setLive((l) => ({ ...l, unread: l.unread.filter((commentId) => !l.comments.some((c) => c.id === commentId && (c.reply_to ?? c.id) === threadId)) }));
  };
  const markSeenRef = useRef(markSeen);
  markSeenRef.current = markSeen;
  useEffect(() => {
    if (openThread) markSeenRef.current(openThread);
  }, [openThread, unreadSet]);
  /** Shows a thread: its screen's page, the screen selected, the thread at its pin. */
  const showThread = useCallback((thread: Thread) => {
    follow.navigate();
    if (revealComment(thread)) setPanel(false);
    setSelection([thread.comment.screen]);
    setDraft(null);
    setOpenThread(thread.comment.id);
  }, [revealComment, follow.navigate]);
  // `?thread=<id>`: the link of a mention, or one copied from a thread, opens it.
  const linked = useRef(threadParam(location.search));
  useEffect(() => {
    const thread = threads.find((t) => t.comment.id === linked.current);
    if (!thread) return;
    if (fileName) focusDocumentThread(thread.comment.id);
    else showThread(thread);
    linked.current = null;
  }, [threads, showThread, fileName, focusDocumentThread]);
  // `?screen=<file>` or `?page=<name>`: a link to a screen or a page opens on it (a thread's wins).
  const aimed = useRef(threadParam(location.search) ? null : location.search);
  useEffect(() => {
    const search = aimed.current;
    if (search == null || fileName) return;
    aimed.current = null;
    const target = canvasTarget(search, live.canvas);
    if (target) focus(target);
    if (target?.file) setSelection([target.file]);
    const params = new URLSearchParams(search);
    if (params.has("screen") && !target?.file) setToast("The linked screen is no longer in this design.");
    else if (params.has("page") && !target) setToast("The linked page is no longer in this design.");
  }, [live.canvas, focus, fileName]);
  const escape = () => {
    follow.navigate();
    if (takeOverOpen) setTakeOverOpen(false);
    else if (reviewersOpen) setReviewersOpen(false);
    else if (peopleOpen) setPeopleOpen(false);
    else if (questionsOpen) closeQuestions();
    else if (draft) setDraft(null);
    else if (openThread) setOpenThread(null);
    else if (panel) setPanel(false);
    else if (commentMode) setCommentMode(false);
    else setSelection([]);
  };
  const escapeRef = useRef(escape);
  escapeRef.current = escape;
  const somethingOpen = takeOverOpen || reviewersOpen || peopleOpen || draft != null || openThread != null || panel || commentMode;
  useEffect(() => {
    if (!somethingOpen) return;
    const listener = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      escapeRef.current();
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, [somethingOpen]);

  const popover =
    draft ? (
      <div className="w-[min(280px,calc(100vw-32px))] rounded-lg border border-line-strong bg-bg p-2 shadow-2xl" data-testid="comment-bubble">
        <div className="mb-1 truncate text-[11px] text-muted">
          {draft.whole ? "Whole screen" : draft.element?.text ? `On “${draft.element.text}”` : `At ${Math.round(draft.x)}%, ${Math.round(draft.y)}%`}
        </div>
        <CommentComposer placeholder="Your comment" submitLabel="Comment" mentionSetup={mentionSetup} onSubmit={(text, mentions) => addComment(draft, text, mentions)} onCancel={() => setDraft(null)} />
      </div>
    ) : shownThread ? (
      <div className="w-[min(320px,calc(100vw-32px))] rounded-lg border border-line-strong bg-bg p-2.5 shadow-2xl" data-testid="comment-popover">
        <ThreadView
          thread={shownThread}
          me={me}
          busy={false}
          stale={stale.has(shownThread.comment.id)}
          mentionSetup={mentionSetup}
          onReply={(threadId, text, mentions) =>
            inviteMentioned(mentions).then((ok) => ok && post({ type: "add", screen: "", text, reply_to: threadId, mentions: withMentions(mentions) }))
          }
          onResolve={(threadId, resolved) => say({ type: "resolve", id: threadId, resolved })}
          onEdit={(commentId, text, mentions) => inviteMentioned(mentions).then((ok) => ok && post({ type: "edit", id: commentId, text, mentions }))}
          onDelete={(commentId) => {
            say({ type: "delete", id: commentId });
            setOpenThread((current) => (current === commentId ? null : current));
          }}
          onClose={() => setOpenThread(null)}
        />
      </div>
    ) : null;
  // Full screen and Present comment as the canvas does; the bubble shows only in front.
  const overlay = shownFullscreen != null || shownPresentation != null;
  const commenting: ScreenCommenting = {
    commentMode,
    onToggleCommentMode: () => {
      follow.navigate();
      if (questionsOpen) closeQuestions();
      setCommentMode((on) => !on);
      setDraft(null);
    },
    pins,
    draft,
    openThread: shownThread,
    onFrame: onOverlayFrame,
    onCommentAt: startComment,
    onOpenThread: (threadId) => {
      follow.navigate();
      setDraft(null);
      setOpenThread(threadId);
    },
    onEscape: () => {
      if (draft) setDraft(null);
      else if (openThread) setOpenThread(null);
      else setCommentMode(false);
    },
    popover,
  };

  const zoomOptions: Array<SelectOption<string>> = [
    { value: "fit", label: "Fit", name: "Fit the page", description: "⇧1" },
    ...ZOOM_STEPS.map((step) => ({ value: String(step), label: percent(step), description: step === 1 ? "⇧0" : undefined })),
  ];
  const zoomValue = ZOOM_STEPS.find((step) => Math.abs(step - zoom.scale) < 1e-6);
  const status = liveLabel(live.online, live.lastPushAt);
  const documentActions: CommentActions = {
    // A comment not sent (no socket, an invitation refused) rejects: its draft stays.
    add: async (quote, text, mentions) => {
      if (!fileName || !(await inviteMentioned(mentions)) || !await post({ type: "add", screen: shown ?? fileName, quote, text, mentions: withMentions(mentions) })) {
        throw new Error("not sent");
      }
    },
    reply: async (threadId, text, mentions) => {
      if (!(await inviteMentioned(mentions)) || !await post({ type: "add", screen: "", text, reply_to: threadId, mentions: withMentions(mentions) })) {
        throw new Error("not sent");
      }
    },
    edit: (commentId, text, mentions) => inviteMentioned(mentions).then((ok) => ok && post({ type: "edit", id: commentId, text, mentions })),
    remove: (commentId) => say({ type: "delete", id: commentId }),
    resolve: (threadId, resolved) => say({ type: "resolve", id: threadId, resolved }),
    opened: markSeen,
  };
  const documentReview = {
    comments: shownComments,
    me,
    panel: documentPanel,
    onPanel: setDocumentPanel,
    actions: documentActions,
    mentionSetup,
    unread: unreadSet,
    focus: focusThread,
  };
  if (mobile && !fileName) return <MobileReview key={`${id}:${me.email}`} snapshotEpoch={snapshotEpoch} onReconnect={() => socket.current?.close()} id={id} title={first.title} owner={first.owner.name} me={me} canvas={live.canvas} comments={live.comments} online={live.online} lastPushAt={live.lastPushAt} connected={connected} say={say} serviceError={toast} pins={allPins} stale={stale} onFrame={onFrame} elementUnder={elementUnder} mentionSetup={{ ...mentionSetup, canInvite: false }} unreadThreads={unread} onSeen={markSeen} />;


  return (
    <div className="flex min-h-0 flex-1 w-screen flex-col bg-bg text-fg" data-testid="share-page">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-3">
        <img src={icon} alt="Chauffeur" width={18} height={18} className="shrink-0 rounded-[4px]" />
        <span className="min-w-0 truncate text-[13px] font-semibold" title={first.title} data-testid="share-title">
          {first.title}
        </span>
        <span className="hidden text-[11.5px] text-faint sm:inline">by {first.owner.name}</span>
        <span className="flex items-center gap-1.5 text-[11.5px]" title={connected ? status.text : "The page lost the share service: it reconnects on its own"} data-testid="share-live">
          <span className={cx("h-1.5 w-1.5 rounded-full", !connected ? "bg-danger" : status.live ? "bg-success" : "bg-faint")} />
          <span className={status.live ? "text-success" : "text-muted"}>{connected ? status.text : "Reconnecting…"}</span>
        </span>
        {unread.length > 0 && (
          <Button
            size="sm"
            variant="secondary"
            className="shrink-0 text-accent"
            onClick={() => {
              const next = unread.find((t) => t !== openThread) ?? unread[0];
              if (fileName) focusDocumentThread(next);
              else {
                const thread = threads.find((t) => t.comment.id === next);
                if (thread) showThread(thread);
              }
            }}
            title="Open the next thread that mentions you"
            data-testid="share-mentions"
          >
            <AtSign size={12} /> {unread.length === 1 ? "1 mention for you" : `${unread.length} mentions for you`}
          </Button>
        )}
        {!owner && (
          <div className="relative ml-auto">
            <Button size="sm" variant={peopleOpen ? "secondary" : "ghost"} onClick={() => { follow.navigate(); setPeopleOpen((on) => !on); }} title="Who this design is shared with" aria-pressed={peopleOpen} data-testid="share-people-button">
              <Users size={12} /> <span className="hidden sm:inline">Shared with</span>
              <span className="rounded-full bg-accent/15 px-1 text-[10.5px] text-accent">{live.people.length}</span>
            </Button>
            {peopleOpen && <PeoplePanel people={live.people} owner={first.owner.email} viewers={live.viewers} onClose={() => setPeopleOpen(false)} />}
          </div>
        )}
        {!owner && !fileName && (
          <div className="relative">
            <Button size="sm" variant={takeOverOpen ? "secondary" : "ghost"} onClick={() => { follow.navigate(); setTakeOverOpen((on) => !on); }} title="Take this design over in your own Chauffeur: its screens and comments, for your own agent" aria-pressed={takeOverOpen} data-testid="share-take-over-button">
              <Download size={12} /> <span className="hidden sm:inline">Take over</span>
            </Button>
            {takeOverOpen && <TakeOverPanel url={location.href.split(/[?#]/)[0]} onClose={() => setTakeOverOpen(false)} />}
          </div>
        )}
        {owner && (
          <div className="relative ml-auto">
            <Button size="sm" variant={reviewersOpen ? "secondary" : "ghost"} onClick={() => { follow.navigate(); setReviewersOpen((on) => !on); }} title="Who this design is shared with" aria-pressed={reviewersOpen} data-testid="share-reviewers-button">
              <Users size={12} /> <span className="hidden sm:inline">Shared with</span>
              <span className="rounded-full bg-accent/15 px-1 text-[10.5px] text-accent">{live.reviewers.length}</span>
            </Button>
            {reviewersOpen && (
              <ReviewersPanel
                reviewers={live.reviewers}
                viewers={live.viewers}
                myTeamDomain={live.myTeamDomain}
                team={live.teamDomain != null}
                onTeam={(team) =>
                  api
                    .setTeam(id, team)
                    .then((status) => {
                      setLive((l) => ({ ...l, teamDomain: status.team ? l.myTeamDomain : null, people: status.people.length > 0 ? status.people : l.people }));
                      if (status.notice) setToast(status.notice);
                    })
                    .catch((error: unknown) => setToast(`Could not change the sharing: ${errorMessage(error)}`))
                }
                onChange={(reviewers) =>
                  api
                    .setReviewers(id, reviewers)
                    .then((status) => {
                      setLive((l) => ({ ...l, reviewers: status.reviewers, people: status.people.length > 0 ? status.people : l.people }));
                      // Saved, but some invitations were held back: the owner hears why.
                      if (status.notice) setToast(status.notice);
                    })
                    .catch((error: unknown) => setToast(`Could not change the reviewers: ${errorMessage(error)}`))
                }
                onClose={() => setReviewersOpen(false)}
              />
            )}
          </div>
        )}
        {!fileName && <DesignFollowControls follow={follow} />}
        <div className={cx("flex items-center gap-1", !owner && "ml-auto")} data-testid="share-viewers" title={live.viewers.length === 0 ? "Nobody else is looking" : live.viewers.join(", ")}>
          {live.viewers
            .filter((email) => email !== me.email)
            .slice(0, 6)
            .map((email) => (
              <span key={email} className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-accent/20 text-[10px] font-semibold text-accent" title={email}>
                {initials(email.split("@")[0])}
              </span>
            ))}
          <span className="ml-1 inline-flex h-6 w-6 items-center justify-center rounded-full bg-raised text-[10px] font-semibold text-fg ring-1 ring-line-strong" title={`${me.name} (you)`}>
            {initials(me.name)}
          </span>
          <Button
            size="sm"
            variant="ghost"
            title={`Sign out (${me.email})`}
            onClick={() => void api.signOut().then(onSignedOut, () => setToast("Could not sign out; try again"))}
            data-testid="share-sign-out"
          >
            <LogOut size={12} />
          </Button>
        </div>
      </div>
      {fileName ? (
        <div className="relative flex min-h-0 flex-1 flex-col" data-testid="share-document">
          {!renderedDocument && shown && shown !== fileName && (
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-2 text-[12px]" data-testid="share-linked-bar">
              <Button size="sm" variant="ghost" onClick={goBack} title={`Back to ${displayName(trail[trail.length - 1] ?? fileName)}`} data-testid="share-linked-back">
                <ArrowLeft size={12} /> {displayName(trail[trail.length - 1] ?? fileName)}
              </Button>
              <span className="text-faint">/</span>
              <span className="min-w-0 truncate font-medium text-fg" title={shown}>{displayName(shown)}</span>
              <span className="ml-auto hidden text-[11.5px] text-faint sm:inline">Shared along with {displayName(fileName)}</span>
            </div>
          )}
          <div className="relative min-h-0 flex-1">
          {renderedDocument ? (
            <SharedDocument id={id} name={fileName} title={first.title} revision={documentRevision} onSignedOut={onSignedOut} onRefused={onRefused} review={documentReview} />
          ) : documentText == null ? (
            <div className="flex h-full items-center justify-center text-faint">
              <Spinner />
            </div>
          ) : (
            <FileLinkContext.Provider value={linker}>
            <PassageComments
              key={shown ?? undefined}
              text={documentText}
              {...documentReview}
              busy={false}
              canSend={false}
            />
            </FileLinkContext.Provider>
          )}
          </div>
          {toast && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center" data-testid="share-toast">
              <div className="rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[12px] text-fg shadow-xl selectable">{toast}</div>
            </div>
          )}
        </div>
      ) : (
      <>
      <div className="@container flex h-8 shrink-0 items-center gap-1 border-b border-line px-2">
        {pages.length > 1 && (
          <Select
            value={String(pageIndex)}
            options={pages.map((p, i) => ({ value: String(i), label: p.name || `Page ${i + 1}` }))}
            onChange={(value) => {
              follow.navigate();
              setPage(Number(value));
              setSelection([]);
            }}
            title="Canvas page"
            testId="canvas-page"
            width={220}
          />
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <Select
            value={zoomValue != null ? String(zoomValue) : "custom"}
            options={zoomOptions}
            shown={{ label: percent(zoom.scale) }}
            onChange={(value) => (value === "fit" ? fit() : zoomTo(Number(value)))}
            title="Zoom"
            testId="canvas-zoom"
            width={170}
            disabled={layout.sections.length === 0}
          />
          {!empty && <CopyCanvasLink url={location.href} page={pages[pageIndex]?.name || null} selection={selection} onCopied={setToast} />}
          <Button size="sm" variant="ghost" onClick={fit} disabled={layout.sections.length === 0} title="Fit the page (⇧1)" data-testid="canvas-fit">
            <Scan size={12} /> <span className="hidden @[640px]:inline">Fit</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              follow.navigate();
              setPresenting(Math.max(0, steps.findIndex((step) => selection.includes(step.screen.file))));
            }}
            disabled={steps.length === 0}
            title="Present: one screen at a time, interactive (← → between screens, Esc leaves)"
            data-testid="canvas-present"
          >
            <Play size={12} /> <span className="hidden @[640px]:inline">Present</span>
          </Button>
          <Button
            size="sm"
            variant={commentMode ? "secondary" : "ghost"}
            onClick={() => {
              commenting.onToggleCommentMode();
            }}
            disabled={layout.sections.length === 0}
            title={commentMode ? "Leave Comment mode (C or Esc)" : "Comment mode (C): click a screen to comment on it, its label for the whole screen"}
            aria-pressed={commentMode}
            data-testid="canvas-comment-mode"
          >
            <MessageSquarePlus size={12} /> <span className="hidden @[640px]:inline">Comment</span>
          </Button>
          <Button size="sm" variant={panel ? "secondary" : "ghost"} onClick={() => {
            follow.navigate();
            if (questionsOpen) closeQuestions();
            setPanel((on) => !on);
          }} title={`The comments, by screen${pinsHidden ? " (hidden on the screens)" : ""}`} aria-pressed={panel} data-testid="canvas-comments">
            {pinsHidden ? <EyeOff size={12} /> : <MessageSquareText size={12} />} <span className="hidden @[640px]:inline">Comments</span>
            {counts.open > 0 && <span className="rounded-full bg-accent/15 px-1 text-[10.5px] text-accent">{counts.open}</span>}
          </Button>
          <QuestionsButton open={questionsOpen} onClick={toggleQuestions} buttonRef={questionsButton} />
        </div>
      </div>
      {live.canvas.error && (
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-attention/10 px-3 py-1.5 text-[12px] text-attention">
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-attention" />
          <span className="min-w-0 selectable">canvas.json is invalid: {live.canvas.error}. The screens are sorted automatically.</span>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <div className="relative min-w-0 flex-1">
          {empty ? (
            <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-faint" data-testid="canvas-empty">
              No screens yet.
            </div>
          ) : (
            <CanvasViewport
              layout={layout}
              zoom={zoom}
              area={area}
              setZoom={moveView}
              onArea={setArea}
              selection={selection}
              onSelect={(files) => { follow.navigate(); setSelection(files); }}
              flash={flash}
              commentMode={commentMode}
              pins={pins}
              draft={draft}
              openThread={shownThread}
              onFrame={onFrame}
              onCommentAt={startComment}
              onOpenThread={commenting.onOpenThread}
              onEscape={escape}
              onToggleCommentMode={commenting.onToggleCommentMode}
              popover={overlay ? null : popover}
              onFullScreen={(index) => { follow.navigate(); setFullScreen(index); }}
              onFit={fit}
              onActualSize={() => zoomTo(1)}
              published={NO_PUBLISHED}
            />
          )}
          {panel && (
            <CommentsPanel
              ref={commentsPanel}
              me={me.email}
              unread={unreadSet}
              threads={threads}
              counts={counts}
              stale={stale}
              busy={false}
              error={null}
              filter={filter}
              hidden={pinsHidden}
              labelOf={labelOf}
              onFilter={setFilter}
              onHide={setPinsHidden}
              onOpen={showThread}
              onResolve={(threadId, resolved) => say({ type: "resolve", id: threadId, resolved })}
              onClose={() => setPanel(false)}
            />
          )}
          {toast && (
            <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center" data-testid="share-toast">
              <div className="rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[12px] text-fg shadow-xl selectable">{toast}</div>
            </div>
          )}
        </div>
      <DesignQuestions open={questionsOpen} load={loadQuestions} vote={owner ? undefined : vote} available={questionScreens.available}
        locate={(file) => { follow.navigate(); questionScreens.locate(file); }} onClose={closeQuestions} />
      </div>
      </>
      )}
      {shownFullscreen != null && sections[shownFullscreen] && <FullScreenSection section={sections[shownFullscreen]} follow={follow} onClose={() => { follow.navigate(); setFullScreen(null); }} commenting={commenting} />}
      {shownPresentation != null && steps[shownPresentation] && <PresentScreens steps={steps} start={shownPresentation} follow={follow} onStep={(index) => { follow.navigate(); setPresenting(index); }} published={NO_PUBLISHED} onClose={() => { follow.navigate(); setPresenting(null); }} commenting={commenting} />}
    </div>
  );
}
