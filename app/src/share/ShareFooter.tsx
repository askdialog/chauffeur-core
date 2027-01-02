import { useEffect, useRef, useState } from "react";
import { api, type ServiceConfig, type ShareKind } from "./api";
import { Button, cx } from "@/components/ui";

const REASONS = [["spam", "Spam or scam"], ["abuse", "Harmful content"], ["privacy", "Private information"], ["other", "Other"]];

const inPhoneApp = () => new URLSearchParams(location.search).get("native") === "1";

export function Policies({ config }: { config: ServiceConfig | null }) {
  if (inPhoneApp()) return null;
  return <>
    {config?.terms_url && <a href={config.terms_url} target="_blank" rel="noreferrer">Terms</a>}
    {config?.privacy_url && <a href={config.privacy_url} target="_blank" rel="noreferrer">Privacy</a>}
  </>;
}

export function ShareFooter({ kind, id }: { kind: ShareKind; id: string }) {
  const [config, setConfig] = useState<ServiceConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { void api.config().then(setConfig, () => setConfig(null)); }, []);
  if (!config?.reporting && (inPhoneApp() || (!config?.terms_url && !config?.privacy_url))) return null;
  return <footer className="flex shrink-0 items-center justify-center gap-4 bg-bg py-1 text-[12px] text-muted">
    <Policies config={config} />
    {config.reporting && <>
      <button className={inPhoneApp() ? "min-h-[44px]" : undefined} onClick={() => dialog.current?.showModal()}>Report</button>
      <dialog ref={dialog} aria-label="Report this share" className="m-auto w-80 max-w-full rounded-lg border border-line bg-raised p-5 text-sm text-fg backdrop:bg-black/50">
        {sent ? <p role="status">Thanks. Your report was sent to the share service.</p> :
          <form className="flex flex-col gap-3" onSubmit={async event => {
            event.preventDefault();
            if (busy) return;
            const data = new window.FormData(event.currentTarget);
            setBusy(true);
            setError("");
            try {
              await api.report(kind, id, String(data.get("reason")), String(data.get("note")));
              setSent(true);
            } catch (e) {
              setError(e instanceof Error ? e.message : "Could not send your report. Try again.");
            } finally { setBusy(false); }
          }}>
            <h2 className="font-semibold">Report this share</h2>
            <p>Only the service operator receives your report and email address.</p>
            <fieldset>
              <legend>Reason</legend>
              {REASONS.map(([value, label]) => (
                <label key={value} className={cx("flex items-center gap-2", inPhoneApp() ? "min-h-[44px]" : "py-1")}>
                  <input type="radio" name="reason" value={value} required className="accent-accent" />{label}
                </label>
              ))}
            </fieldset>
            <label>Details (optional)<textarea name="note" maxLength={1000} className="block w-full bg-bg p-2" /></label>
            {error && <p role="alert">{error}</p>}
            <Button type="submit" disabled={busy} busy={busy}>Send report</Button>
          </form>}
        <button className="mt-3" onClick={() => dialog.current?.close()}>Close</button>
      </dialog>
    </>}
  </footer>;
}
