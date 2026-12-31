// The microphone beside what is written to an agent: macOS's own dictation, whose text comes at the
// caret as it is said. Nothing on Linux or in a browser, which have none to start.

import { Mic } from "lucide-react";
import { macDesktop, startDictation } from "@/lib/native";
import { toast } from "@/state/toasts";
import { IconButton } from "../ui";

export function DictateButton({ focus, disabled }: {
  /** Puts the caret back in the field: the press took it. */
  focus: () => void;
  disabled?: boolean;
}) {
  if (!macDesktop) return null;
  const dictate = async () => {
    focus();
    if (!(await startDictation())) toast("Could not start dictation: turn it on in System Settings › Keyboard.", "error");
  };
  return (
    <IconButton title="Dictate" onClick={() => void dictate()} disabled={disabled}>
      <Mic size={13} />
    </IconButton>
  );
}
