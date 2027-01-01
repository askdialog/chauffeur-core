// The newer Chauffeur the daemon found, and the restart onto it the user planned: followed for as long
// as the app runs, whether the sidebar's card shows or not. What the card says is worked out in
// `lib/update.ts`.

import type { PowerState, UpdateStatus } from "@chauffeur/protocol";
import { useEffect, useRef } from "react";
import { create } from "zustand";
import { relaunchApp } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { DISMISSED_KEY, idleForRestart, type RestartPlan, updating } from "@/lib/update";
import { client, toast, useApp } from "./app";

/** The daemon looks every 10 minutes: what it found shows within a minute. */
const POLL_MS = 60_000;
const FOLLOW_MS = 1_000;
const CHECK_AGAIN_MS = 60_000;
/** How long a daemon that started again on the way may take to find the version it lost. */
const FOUND_AGAIN_MS = 120_000;
/** How often the agents are read while a restart waits until none works. */
const IDLE_POLL_MS = 3_000;

export const useUpdate = create<{
  status: UpdateStatus | null;
  /** The version the user hid. */
  dismissed: string | null;
  plan: RestartPlan | null;
  /** What a restart planned for when no agent works waits for, as last read. */
  power: PowerState | null;
}>(() => ({ status: null, dismissed: localStorage.getItem(DISMISSED_KEY), plan: null, power: null }));

const set = useUpdate.setState;

/** When the window last asked GitHub. */
let lastCheck = 0;
/** Set once the app is being reopened, so that it is asked once. */
let relaunching = false;

/** Downloads and installs the version offered; without it, the planned restart has nothing to wait for. */
export async function installUpdate() {
  try {
    set({ status: await client.call("update.install", {}) });
  } catch (error) {
    set({ plan: null });
    toast(`Could not update Chauffeur: ${errorMessage(error)}`, "error");
  }
}

function restart() {
  if (relaunching) return;
  relaunching = true;
  relaunchApp().catch((error) => {
    relaunching = false;
    // The same plan again would change nothing, and restart nothing.
    set({ plan: null });
    toast(`Could not reopen Chauffeur: ${errorMessage(error)}`, "error");
  });
}

export function useFollowUpdate() {
  const connected = useApp((s) => s.connection.status === "open");
  const phase = useUpdate((s) => s.status?.phase);
  const plan = useUpdate((s) => s.plan);
  const available = useUpdate((s) => s.status?.available);

  useEffect(() => {
    if (!connected) return;
    const read = (method: "update.status" | "update.check") =>
      void client
        .call(method, {})
        .then((status) => set({ status }))
        .catch(() => {});
    const load = () => read("update.status");
    // Coming back to the window asks GitHub now, at most once a minute.
    const check = () => {
      if (Date.now() - lastCheck < CHECK_AGAIN_MS) return;
      lastCheck = Date.now();
      read("update.check");
    };
    load();
    const timer = setInterval(load, updating(useUpdate.getState().status) ? FOLLOW_MS : POLL_MS);
    window.addEventListener("focus", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", check);
    };
  }, [connected, phase]);

  // What the restart waited for is no more: a newer version came out meanwhile, or the daemon started again
  // on the way. The one offered now is the one to restart on.
  const began = useRef(false);
  useEffect(() => {
    const idle = phase === undefined || phase === "idle";
    if (!plan) began.current = false;
    else if (!idle) began.current = true;
    else if (began.current && available) {
      began.current = false;
      void installUpdate();
    } else if (began.current) {
      // None to install: the daemon started again on it, say. The plan is not for the next one.
      const over = setTimeout(() => set({ plan: null }), FOUND_AGAIN_MS);
      return () => clearTimeout(over);
    }
  }, [plan, phase, available]);

  // Once installed, the planned restart happens: at once, or when a read of the agents finds none
  // working. A failed installation drops the plan: the user chooses again under the error.
  useEffect(() => {
    if (!plan || !connected) return;
    if (phase === "failed") return set({ plan: null });
    if (phase !== "installed") return;
    if (plan === "now") return restart();
    let done = false;
    const look = () =>
      client
        .call("power.get", {})
        .then((power) => {
          if (done) return;
          set({ power });
          if (idleForRestart(power)) {
            done = true;
            restart();
          }
        })
        .catch(() => {});
    look();
    const timer = setInterval(look, IDLE_POLL_MS);
    return () => {
      done = true;
      clearInterval(timer);
    };
  }, [plan, connected, phase]);
}
