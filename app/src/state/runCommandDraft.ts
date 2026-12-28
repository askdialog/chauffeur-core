// What the user has made of a run command an agent proposed, until they answer: it goes with the card's button
// as with the Inbox's A key, and stays while the card is away. Apart from the app's daemon state: a share's
// page has the card too.

import type { RunCommandAnswer } from "@chauffeur/protocol";
import { create } from "zustand";

/** By request; none while the card shows the command as it was proposed, for the user. */
export const useRunCommandDraft = create<Record<string, RunCommandAnswer>>(() => ({}));
