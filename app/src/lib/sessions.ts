import type { LoginSessionInfo } from "@chauffeur/protocol";
import { hourText } from "./clock";
import { momentText } from "./later";

/** What a session's state reads as, after its label: `signed in until 18:20`. */
export function sessionStateText(session: LoginSessionInfo, now = new Date(), hour = hourText): string {
  if (session.logging_in) return "login running…";
  switch (session.state) {
    case "holds":
      if (!session.expires_at) return "signed in";
      return `signed in until ${momentText(new Date(session.expires_at), now, hour).replace(/^(at|on) /, "")}`;
    case "expired":
      return "signed out";
    case "unchecked":
      return "not checked yet";
  }
}
