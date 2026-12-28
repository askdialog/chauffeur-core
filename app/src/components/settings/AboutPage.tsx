// Settings › About: which Chauffeur this is, and what to hand over when it goes wrong.

import type { ErrorReports } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { daemonMismatch, updateNote } from "@/lib/about";
import { checkForUpdates } from "@/lib/checkForUpdates";
import { debugModeLabel } from "@/lib/debugMode";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { REPORTS_TEXT, settingOf } from "@/lib/settings";
import { client, toast, useApp } from "@/state/app";
import { useUpdate } from "@/state/update";
import { version as APP_VERSION } from "../../../package.json";
import { Button } from "../ui";
import { Choice, Row, Switch, useSettings } from "./Row";

/** The version of this app is the one its UI was built with (the release bumps it with the shell's). */
function Version() {
  const connection = useApp((s) => s.connection);
  const status = useUpdate((s) => s.status);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    // Read again every minute while the app runs; the page may be the first to need it.
    if (!status) client.call("update.status", {}).then((next) => useUpdate.setState({ status: next })).catch(() => {});
  }, [status]);
  const mismatch = daemonMismatch(APP_VERSION, connection.status === "open" ? connection.daemonVersion : undefined);
  const newer = updateNote(status);
  const releases = status?.releases_url;
  const latest = !!releases && !status.available && !status.check_error;
  return (
    <Row id="version" hint={<span className="selectable" data-testid="about">Chauffeur {APP_VERSION}{latest && ", up to date"}.</span>} below={(mismatch || newer) && (
      <>
        {mismatch && <p className="text-[12px] text-attention selectable">{mismatch}</p>}
        {newer && <p className="text-[12px] text-muted">{newer}</p>}
      </>
    )}>
      {releases && (
        <>
          <Button variant="ghost" onClick={() => void openExternal(releases).catch((error) => toast(`Could not open the browser: ${errorMessage(error)}`, "error"))}>
            What's new
          </Button>
          <Button busy={checking} onClick={() => {
            setChecking(true);
            void checkForUpdates().finally(() => setChecking(false));
          }} data-testid="version">
            Check
          </Button>
        </>
      )}
    </Row>
  );
}

function ExportLogs() {
  const [exporting, setExporting] = useState(false);
  const run = async () => {
    setExporting(true);
    try {
      const { path } = await client.call("logs.export", { reveal: true });
      toast(`Exported to ${path.split("/").pop() ?? path} in Downloads`);
    } catch (error) {
      toast(`Could not export the diagnostic: ${errorMessage(error)}`, "error");
    } finally {
      setExporting(false);
    }
  };
  return (
    <Row id="export-logs">
      <Button busy={exporting} onClick={() => void run()} data-testid="export-logs">Export</Button>
    </Row>
  );
}

/** On for 24 hours (docs/adr/debug-mode-and-logs-export.md). */
function DebugMode() {
  const { now, update } = useSettings();
  const until = debugModeLabel(now.settings.debug_until);
  return (
    <Row id="debug-mode" hint={until && `${until}.`}>
      <Switch id="debug-mode" on={until !== null} onChange={(debug_mode) => void update({ debug_mode })} />
    </Row>
  );
}

function Reports() {
  const { now, update } = useSettings();
  const modes: ErrorReports[] = ["always", "ask", "never"];
  return (
    <Row id="error-reports">
      <Choice id="error-reports" title={settingOf("error-reports").title} value={now.settings.error_reports} choices={modes} text={(mode) => REPORTS_TEXT[mode]}
        width={170} onChange={(error_reports) => void update({ error_reports })} />
    </Row>
  );
}

function SettingsFile() {
  const { now } = useSettings();
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await client.call("settings.open", {});
    } catch (error) {
      toast(`Could not open ${now.settings.file}: ${errorMessage(error)}`, "error");
    } finally {
      setOpening(false);
    }
  };
  return (
    <Row id="open-settings-file">
      <Button busy={opening} onClick={() => void open()} title={now.settings.file} data-testid="open-settings-file">Open</Button>
    </Row>
  );
}

export const aboutRows = {
  version: Version,
  "export-logs": ExportLogs,
  "debug-mode": DebugMode,
  "error-reports": Reports,
  "open-settings-file": SettingsFile,
};
