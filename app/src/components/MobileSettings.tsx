import { useEffect, useState } from "react";
import type { MobileHostStatus } from "@chauffeur/protocol";
import { ExternalLink, Smartphone } from "lucide-react";
import { client, toast, useApp } from "@/state/app";
import { signIn, useIdentity } from "@/state/identity";
import { connectPhone } from "@/state/phone";
import { mobileSetupHint, relaySetupMissing } from "@/lib/mobileSetup";
import { openExternal } from "@/lib/native";
import { errorMessage, RpcCallError } from "@/lib/rpc";
import { secretStore } from "@/lib/secretStore";
import { Line, Lines, Switch } from "./settings/Row";
import { learn } from "./settings/useAsked";
import { Button, Field, inputClass } from "./ui";
import guide from "../../../relay/README.md?raw";
import { Markdown } from "./Markdown";

/** Where a phone gets the app: a page, so that it stays right between two versions. */
const PHONE_APP = "https://chauffeur.askdialog.com/phone";

/** What Settings asks of the phones: an answer from before one was approved or revoked is no longer right. */
export const usePhoneQuestion = () => useApp((s) => `mobile.status ${s.identity?.email ?? ""} ${s.phoneTrust}`);

export function MobileSettings() {
  const identity = useApp((s) => s.identity);
  const question = usePhoneQuestion();
  const signingIn = useIdentity((s) => s.signingIn);
  const [status, setStatus] = useState<MobileHostStatus | null>(null);
  const [draft, setRelay] = useState<string>();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [showGuide, setShowGuide] = useState(false);
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    if (busy) return;
    let disposed = false;
    const refresh = async () => {
      try {
        const value = await client.call("mobile.status", {});
        if (disposed) return;
        setOffline(false);
        setStatus(value);
        learn(question, value);
      } catch { if (!disposed) setOffline(true); }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => { disposed = true; clearInterval(timer); };
  }, [busy, question]);

  async function save(enabled: boolean, address: string, credential: string | null = null) {
    setBusy(true);
    setError(null);
    try {
      const value = await client.call("mobile.configure", { enabled, relay: address, operator_token: credential });
      setToken("");
      setStatus(value);
      learn(question, value);
      setRelay(undefined);
    } catch (err) { setError(err); }
    finally { setBusy(false); }
  }

  if (!status) return <p role="status" className="text-xs text-muted">{offline ? "Cannot read phone settings. Retrying…" : "Checking phone access…"}</p>;
  const { offered, managed, enabled, phase } = status;
  const relay = draft ?? (managed ? "" : status.relay);
  const signedOut = managed && !identity?.email;
  const refusal = error instanceof RpcCallError && error.data && typeof error.data === "object" && "refusal" in error.data
    ? error.data.refusal : status.refusal;
  const denied = refusal === "account_not_admitted" || refusal === "account_blocked";
  const personal = !managed && status.key_saved;
  const ready = phase === "ready";
  const message = error ? errorMessage(error) : status.error;
  const signInButton = (label: string) => (
    <Button variant="primary" data-testid="phone-sign-in" disabled={signingIn || busy} onClick={() => { setError(null); void signIn(); }}>
      {signingIn ? "Finish in your browser…" : label}
    </Button>
  );
  // A phone already here has the app.
  const getApp = !status.paired_devices && (
    <Line id="phone-app" title="Chauffeur on your phone" hint="Install the app first, for iPhone or Android.">
      <Button data-testid="phone-app" onClick={() => void openExternal(PHONE_APP).catch((err: unknown) => toast(`Could not open the browser: ${errorMessage(err)}`, "error"))}>
        <ExternalLink size={14} /> Get the app
      </Button>
    </Line>
  );
  return <div className="space-y-4 text-[12.5px]" data-testid="mobile-settings">
    {offline && <p role="status" className="text-muted">Cannot read phone settings. Retrying…</p>}
    {signedOut && identity && !identity.can_sign_in && <p>Google sign-in is unavailable. Use your own relay below.</p>}
    {signedOut && identity?.can_sign_in && <>
      <p className="text-muted">Follow and answer your agents from your phone. Sign in with Google to connect it.</p>
      {signInButton("Sign in with Google")}
      {getApp && <Lines>{getApp}</Lines>}
    </>}
    {!signedOut && (enabled || !relaySetupMissing(status)) && <Lines>
      {getApp}
      <Line id="phone-access" title="Mobile access" hint="Keep agents reachable when you close the Chauffeur window.">
        <Switch id="phone-access" on={enabled} disabled={busy} onChange={(on) => void save(on, status.relay)} />
      </Line>
      <Line id="phone-connection" title={mobileSetupHint(status)}
        hint={enabled ? "Scan the QR code or revoke a paired phone." : "Turn on mobile access to get a QR code."}>
        <Button data-testid="connect-phone" disabled={busy || !ready} onClick={() => { setError(null); void connectPhone().catch(setError); }}><Smartphone size={14} /> Connect phone</Button>
      </Line>
    </Lines>}
    {message && (!signedOut || error != null) && <p role="alert" className="text-attention">{message}</p>}
    {!signedOut && refusal === "account_not_admitted" && signInButton("Use another Google account")}
    {personal && offered && <Button data-testid="phone-default" disabled={busy || signingIn}
      onClick={async () => {
        if (!identity?.email && !(await signIn())) return;
        await save(enabled, offered);
      }}>Use Chauffeur's relay</Button>}
    <details open={!offered || denied || (signedOut && identity?.can_sign_in === false)} className="text-xs text-muted">
      <summary className="cursor-pointer text-fg">Use your own relay</summary>
      <div className="mt-3 space-y-3" data-keep-clear>
        <a href="#relay-guide" aria-expanded={showGuide} className="text-accent hover:underline"
          onClick={event => { event.preventDefault(); setShowGuide(!showGuide); }}>How to run a relay</a>
        {showGuide && <div id="relay-guide" tabIndex={0} className="max-h-60 overflow-auto rounded-lg border border-line p-3 text-fg">
          <Markdown text={guide} />
        </div>}
        <Field label="Relay address"><input aria-label="Relay address" className={inputClass} value={relay} onChange={e => setRelay(e.target.value)} spellCheck={false} disabled={busy} /></Field>
        <Field label={personal ? "Replace relay credential" : "Relay credential"}><input aria-label={personal ? "Replace relay credential" : "Relay credential"} type="password" autoComplete="off" className={inputClass} value={token} onChange={e => setToken(e.target.value)} disabled={busy} placeholder={personal ? `Saved in ${secretStore(false)}` : "Enter the relay operator credential"} /></Field>
        <p>Chauffeur keeps this key in {secretStore(false)}. Your phone never receives it.</p>
        <Button data-testid="phone-save" disabled={busy || !relay.trim() || !token.trim() || relay.trim() === offered} onClick={() => void save(true, relay.trim(), token.trim())}>Save and enable</Button>
      </div>
    </details>
  </div>;
}
