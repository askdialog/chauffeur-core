// Settings › This Mac: what Chauffeur does with the machine it runs on.

import type { KeepAwake } from "@chauffeur/protocol";
import { type ReactNode, useState } from "react";
import { settingOf, SLEEP_TEXT } from "@/lib/settings";
import { spotlightText } from "@/lib/spotlight";
import { excludeFromSpotlight, useSpotlightStatus } from "@/state/spotlight";
import { Button } from "../ui";
import { Dictation } from "./Dictation";
import { Choice, NumberControl, Row, Switch, useSettings } from "./Row";
import { searchRows } from "./SearchByMeaning";

/** `keep_awake`: its control, and what is to do or to know of it under its line. On its page and in Essentials. */
export function useKeepAwake(): { control: ReactNode; note: ReactNode } {
  const { now, update } = useSettings();
  const { keep_awake, sudoers_rule, lid_closed_available } = now.settings.power;
  const [pending, setPending] = useState<KeepAwake | null>(null);
  const choose = async (mode: KeepAwake) => {
    setPending(mode);
    await update({ power: { keep_awake: mode } });
    setPending(null);
  };
  // Installing or removing the rule waits for macOS's password window.
  const asking = pending === "lid_closed" ? !sudoers_rule : pending !== null && keep_awake === "lid_closed" && sudoers_rule;
  const modes: KeepAwake[] = lid_closed_available ? ["while_working", "lid_closed", "never"] : ["while_working", "never"];
  return {
    control: (
      <Choice id="keep-awake-never" title={settingOf("keep-awake-never").title} value={keep_awake} choices={modes} text={(mode) => SLEEP_TEXT[mode].name}
        detail={(mode) => SLEEP_TEXT[mode].detail} width={340} onChange={(mode) => void choose(mode)} />
    ),
    note: asking ? (
      <p className="text-[12px] text-attention" data-testid="admin-prompt-hint">macOS asks for an administrator's password, in its own window: answer it there.</p>
    ) : keep_awake !== "lid_closed" ? null : sudoers_rule ? (
      <p className="text-[12px] text-muted">A rule, /etc/sudoers.d/chauffeur-pmset, lets Chauffeur turn sleep off and on, and nothing else. Another choice removes it.</p>
    ) : (
      <p className="text-[12px] text-attention">Closing the lid still sleeps the Mac: the rule that prevents it is missing. Choose another mode, then this one again.</p>
    ),
  };
}

function Sleep() {
  const { control, note } = useKeepAwake();
  return <Row id="keep-awake-never" below={note}>{control}</Row>;
}

function StartAtLogin() {
  const { now, update } = useSettings();
  return (
    <Row id="start-at-login">
      <Switch id="start-at-login" on={now.settings.start_at_login} onChange={(start_at_login) => void update({ start_at_login })} />
    </Row>
  );
}

function LowestBattery() {
  const { now, update } = useSettings();
  return (
    <Row id="keep-awake-min-battery">
      <Choice id="keep-awake-min-battery" title={settingOf("keep-awake-min-battery").title} value={now.settings.power.min_battery_percent} choices={[10, 20, 30, 50]}
        text={(percent) => `${percent}%`} width={120} onChange={(min_battery_percent) => void update({ power: { min_battery_percent } })} />
    </Row>
  );
}

function Spotlight() {
  const status = useSpotlightStatus();
  return (
    <Row id="spotlight-row" hint={status && spotlightText(status.state)}>
      {status?.state === "indexed" && <Button onClick={() => void excludeFromSpotlight()} data-testid="spotlight-row">See how</Button>}
    </Row>
  );
}

function Port() {
  const { now, update } = useSettings();
  return (
    <Row id="daemon-port">
      <NumberControl id="daemon-port" value={now.settings.daemon_port} min={1024} max={65535} onSave={(daemon_port) => void update({ daemon_port })} />
    </Row>
  );
}

export const machineRows = {
  "keep-awake-never": Sleep,
  "start-at-login": StartAtLogin,
  ...searchRows,
  dictation: Dictation,
  "keep-awake-min-battery": LowestBattery,
  "spotlight-row": Spotlight,
  "daemon-port": Port,
};
