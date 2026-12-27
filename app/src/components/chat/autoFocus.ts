import { createContext } from "react";

/**
 * Whether what is written in (the composer, a question) takes the keyboard as it appears. Not where
 * the conversation shows beside a list the user goes through: there it waits for them.
 */
export const AutoFocusContext = createContext(true);
