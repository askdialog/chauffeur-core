// Settings › Connections: the user's accounts and machines beside their agents and their code.

import { ErrorCode, type LinearUser, type MobileHostStatus } from "@chauffeur/protocol";
import { useState } from "react";
import { signInPurpose } from "@/lib/members";
import { mobileSetupHint } from "@/lib/mobileSetup";
import { hasCode } from "@/lib/rpc";
import { plural } from "@/lib/reviews";
import { client, openSettings, useApp } from "@/state/app";
import { signIn, signOut, useIdentity } from "@/state/identity";
import { MobileSettings, usePhoneQuestion } from "../MobileSettings";
import { SLACK, SlackSettings } from "../SlackSettings";
import { CloudConfiguration, TransferSettings } from "../TransferSettings";
import { Button, cx, Field, inputClass } from "../ui";
import { WorkerSettings } from "../WorkerSettings";
import { AgentTools } from "./AgentTools";
import { Line, Lines, OpenPanel, Row, Switch, useSettings } from "./Row";
import { type Asked, useAsked } from "./useAsked";

/** Not yet known, a line says so: what it is for would read as if nothing were connected. */
const WAITS = { asking: () => "Checking…", silent: (name: string) => `${name} does not answer.` };

/** Whose the Linear key is, or that Linear refuses it; asked once there is a key to try. */
export function useLinearAccount(on: boolean): Asked<LinearUser | "refused"> {
  const ask = () => client.call("linear.viewer", {}).catch((error: unknown) => {
    if (hasCode(error, ErrorCode.UNAUTHORIZED)) return "refused" as const;
    throw error;
  });
  // Of the key before, an answer may still be on its way.
  const keys = useApp((s) => s.linearKeys);
  return useAsked(`linear.viewer ${keys}`, on ? ask : null);
}

export function useSlackStatus() {
  const member = useApp((s) => s.identity?.member ?? false);
  return useAsked(SLACK, member ? () => client.call("slack.status", {}) : null);
}

/** Asked again while it shows, as its own settings do: phones come and go. */
export function usePhoneStatus(): Asked<MobileHostStatus> {
  return useAsked(usePhoneQuestion(), () => client.call("mobile.status", {}), 2000);
}

function Account() {
  const identity = useApp((s) => s.identity);
  const signingIn = useIdentity((s) => s.signingIn);
  if (identity?.email) {
    return (
      <Row id="account-settings" hint={<span className="selectable" data-testid="account-email">{identity.email}</span>}>
        <Button onClick={() => void signOut()} data-testid="account-settings">Sign out</Button>
      </Row>
    );
  }
  return (
    <Row id="account-settings" hint={identity && (identity.can_sign_in ? `To ${signInPurpose(identity)}.` : "Signing in is not set up on this computer.")}>
      {identity?.can_sign_in && (
        <Button onClick={() => void signIn()} disabled={signingIn} data-testid="account-settings">
          {signingIn ? "Finish in your browser…" : "Sign in"}
        </Button>
      )}
    </Row>
  );
}

function Linear() {
  const { enabled, key_saved, key_from_env } = useSettings().now.settings.linear;
  const keyed = key_saved || key_from_env;
  const { answer: account, waits } = useLinearAccount(enabled && keyed);
  const hint = keyed && !enabled ? "Off: tickets are attached by their number only." : waits ? WAITS[waits]("Linear")
    : account === "refused" ? "Linear refuses your key." : account ? `Connected as ${account.name}.` : undefined;
  return (
    <Row id="linear-key" hint={hint}>
      <OpenPanel id="linear-key">{!keyed ? "Add a key" : account === "refused" ? "Change the key" : "Manage"}</OpenPanel>
    </Row>
  );
}

function LinearPanel() {
  const { now, update, busy } = useSettings();
  const { enabled, key_saved, key_from_env } = now.settings.linear;
  const { answer: account, waits } = useLinearAccount(enabled && (key_saved || key_from_env));
  return (
    <div className="space-y-4">
      <Field label="API key" hint="In Linear: Settings › Security & access › API keys">
        <KeyField saved={key_saved} busy={busy} onSave={async (api_key) => {
          const saved = await update({ linear: { api_key } });
          if (saved) useApp.setState((s) => ({ linearKeys: s.linearKeys + 1 }));
          return saved;
        }} />
      </Field>
      <p role="status" className={cx("text-[12px]", account === "refused" ? "text-attention" : "text-muted")}>
        {account === "refused" ? "Linear refuses this key: make another one there, then paste it here."
          : account ? `It works: you are ${account.name}.` : waits === "silent" && "Linear does not answer: the key is not checked."}
      </p>
      {key_from_env && <p className="text-[12px] text-attention">CHAUFFEUR_LINEAR_API_KEY is set for Chauffeur: it is used instead.</p>}
      <Lines>
        <Line id="linear-enabled" title="Use Linear" hint="Off, tickets are attached by their number only.">
          <Switch id="linear-enabled" on={enabled} onChange={(on) => void update({ linear: { enabled: on } })} />
        </Line>
      </Lines>
    </div>
  );
}

/** A saved key shows as dots, with Replace and Remove; otherwise a field to paste one. */
function KeyField({ saved, busy, onSave }: { saved: boolean; busy: boolean; onSave: (key: string) => Promise<boolean> }) {
  const [key, setKey] = useState("");
  const [editing, setEditing] = useState(false);
  const save = async () => {
    if (key.trim() && (await onSave(key.trim()))) {
      setKey("");
      setEditing(false);
    }
  };
  if (saved && !editing) {
    return (
      <div className="flex items-center gap-2">
        <span className={cx(inputClass, "flex items-center text-muted")}>•••••••••••• saved</span>
        <Button size="sm" onClick={() => setEditing(true)} disabled={busy} data-testid="linear-key-replace">Replace</Button>
        <Button size="sm" variant="danger" onClick={() => void onSave("")} disabled={busy} data-testid="linear-key-remove">Remove</Button>
      </div>
    );
  }
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <input type="password" autoFocus={editing} value={key} onChange={(event) => setKey(event.target.value)} placeholder="Paste the key"
        autoComplete="off" spellCheck={false} className={inputClass} data-testid="linear-key-field" />
      <Button variant="primary" type="submit" disabled={!key.trim()} busy={busy}>Save</Button>
      {editing && <Button variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>}
    </form>
  );
}

function Slack() {
  const { answer, waits } = useSlackStatus();
  const signedOut = useApp((s) => s.slackSignedOut);
  const name = signedOut ? null : answer?.identity?.name;
  const hint = signedOut ? "Signed out: messages no longer reach this computer." : waits ? WAITS[waits]("Slack") : name ? `Connected as ${name}.` : undefined;
  return (
    <Row id="slack-settings" hint={hint}>
      <OpenPanel id="slack-settings">{name ? "Manage" : waits && !signedOut ? "Open" : "Connect"}</OpenPanel>
    </Row>
  );
}

function Phone() {
  const { answer, waits, again } = usePhoneStatus();
  const paired = !!answer?.paired_devices;
  const stands = paired ? mobileSetupHint(answer) : undefined;
  const hint = waits === "silent" ? "Its state could not be read." : stands?.replace(/[^…]$/, "$&.");
  return (
    <Row id="mobile-settings" hint={hint}>
      {waits === "silent" && <Button onClick={again}>Retry</Button>}
      <OpenPanel id="mobile-settings">{!answer ? "Open" : paired ? "Manage" : answer.enabled ? "Connect" : "Set up"}</OpenPanel>
    </Row>
  );
}

function CloudMachine() {
  const { workers } = useSettings().now.settings;
  return (
    <Row id="worker-settings">
      <OpenPanel id="worker-settings">{workers?.project ? "Manage" : "Set up"}</OpenPanel>
    </Row>
  );
}

function CloudMachinePanel() {
  const { now, update, busy } = useSettings();
  const { workers } = now.settings;
  return (
    <div className="space-y-6">
      <CloudConfiguration settings={now.settings} update={update} busy={busy} />
      <WorkerSettings key={`${workers?.project}:${workers?.zone}`} />
    </div>
  );
}

function StartTickets() {
  const { now, update } = useSettings();
  const { enabled, start_tickets } = now.settings.linear;
  return (
    <Row id="linear-start-tickets">
      <Switch id="linear-start-tickets" on={start_tickets} disabled={!enabled} onChange={(on) => void update({ linear: { start_tickets: on } })} />
    </Row>
  );
}

function OtherMachines() {
  const { machines } = useSettings().now.settings.transfer;
  return (
    <Row id="transfer-settings">
      <OpenPanel id="transfer-settings">{machines.length ? plural(machines.length, "machine") : "Add"}</OpenPanel>
    </Row>
  );
}

function OtherMachinesPanel() {
  const { now, update, busy } = useSettings();
  return <TransferSettings settings={now.settings} update={update} busy={busy} />;
}

function Extensions() {
  return (
    <Row id="extensions">
      <Button onClick={() => openSettings(true, "extensions")} aria-label="Open the extensions" data-testid="extensions">Open</Button>
    </Row>
  );
}

export const connectionsRows = {
  "account-settings": Account,
  "linear-key": Linear,
  "slack-settings": Slack,
  "mobile-settings": Phone,
  "worker-settings": CloudMachine,
  "agent-tools": AgentTools,
  "linear-start-tickets": StartTickets,
  "transfer-settings": OtherMachines,
  extensions: Extensions,
};

export const connectionsPanels = {
  "linear-key": LinearPanel,
  "slack-settings": SlackSettings,
  "mobile-settings": MobileSettings,
  "worker-settings": CloudMachinePanel,
  "transfer-settings": OtherMachinesPanel,
};
