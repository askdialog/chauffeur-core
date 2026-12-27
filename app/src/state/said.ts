// What conversations last said or ask, for the lists that show it in a line (the Inbox,
// Automations): read a few at a time while they are listed, and again once something new happens.

import type { ChatInfo, WaitResult } from "@chauffeur/protocol";
import { useEffect } from "react";
import { create } from "zustand";
import { errorMessage } from "@/lib/rpc";
import { client, upsertChats, useApp } from "./app";

/** A conversation listed: its last event and the requests it waits on tell when it says something new. */
export type Listed = {
  chat: string;
  at: string | null;
  requests: string[];
  /** What the app holds of it, when nothing else brings it up to date after a reconnection: what is read takes its place. */
  held?: ChatInfo;
};

/** What the listed conversations say, by conversation, moment and requests. */
const useKnown = create<Record<string, WaitResult>>(() => ({}));
const keyOf = ({ chat, at, requests }: Listed) => `${chat}@${at}#${requests.join()}`;

/** Conversations read at a time, whatever the length of the list. */
const READS = 3;
let wanted: Listed[] = [];
const reading = new Set<string>();
/** Known from before the last reconnection: still shown, but read again, for nothing was heard meanwhile. */
let unheard = new Set<string>();
useApp.subscribe((s, before) => {
  if (s.connection.status !== "open" || before.connection.status === "open") return;
  unheard = new Set(Object.keys(useKnown.getState()));
  readNext();
});

/** Reads the conversations not known yet, from the top of the list. */
function readNext() {
  while (reading.size < READS) {
    const next = wanted.find((one) => !reading.has(keyOf(one)) && (!(keyOf(one) in useKnown.getState()) || unheard.has(keyOf(one))));
    if (!next) return;
    void read(next, keyOf(next)).then(readNext);
  }
}

async function read({ chat, held }: Listed, key: string): Promise<void> {
  reading.add(key);
  try {
    const said = await client.call("workspace.wait", { workspace: chat, timeout_secs: 0 });
    // Out of the list meanwhile, or asking something else: not kept.
    if (wanted.some((one) => keyOf(one) === key)) {
      unheard.delete(key);
      useKnown.setState({ [key]: said });
    }
    // News of it heard meanwhile are newer than this answer.
    if (held && useApp.getState().chats[chat] === held) upsertChats(said.chats);
  } catch (error) {
    // Read again when the list next changes, as after a reconnection.
    wanted = wanted.filter((one) => keyOf(one) !== key);
    console.warn("what a listed conversation says", errorMessage(error));
  } finally {
    reading.delete(key);
  }
}

/** Keeps at hand what the listed conversations say, and nothing of those that left. */
export function useReadListed(listed: Listed[]) {
  useEffect(() => {
    wanted = listed;
    const keep = new Set(wanted.map(keyOf));
    const known = useKnown.getState();
    if (Object.keys(known).some((key) => !keep.has(key))) {
      useKnown.setState(Object.fromEntries(Object.entries(known).filter(([key]) => keep.has(key))), true);
    }
    readNext();
  }, [listed]);
  useEffect(
    () => () => {
      wanted = [];
    },
    [],
  );
}

/** What a listed conversation says; null while unknown. */
export const useSaid = (listed: Listed | null): WaitResult | null => useKnown((s) => (listed && s[keyOf(listed)]) ?? null);
