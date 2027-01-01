import { dictationRow, settledDictation } from "@/lib/dictation";
import { openExternal } from "@/lib/native";
import { errorMessage } from "@/lib/rpc";
import { downloadDictation, readDictation, removeDictation, useDictation, useDictationStatus } from "@/state/dictation";
import { toast } from "@/state/toasts";
import { SetupProgress } from "../SetupProgress";
import { Button } from "../ui";
import { Row } from "./Row";

const LICENCE = "https://creativecommons.org/licenses/by/4.0/";

export function Dictation() {
  const status = useDictationStatus();
  const unread = useDictation((s) => s.unread);
  const asking = useDictation((s) => s.asking);
  if (!status) return (
    <Row id="dictation" below={unread && <p role="alert" className="text-[12px] text-danger selectable">Could not check dictation: {unread}</p>}>
      <Button size="sm" aria-disabled={!unread} onClick={() => unread && void readDictation()} data-testid="dictation">{unread ? "Try again" : "Checking…"}</Button>
    </Row>
  );
  const row = dictationRow(status);
  return (
    <Row
      id="dictation"
      hint={<SetupProgress row={row ?? settledDictation(status)} />}
      // Its licence asks for the credit.
      below={status.state !== "unsupported" && (
        <p className="text-[12px] text-muted">
          Parakeet, by NVIDIA (<button type="button" className="text-accent hover:underline" onClick={() => void openExternal(LICENCE).catch((error) => toast(`Could not open the browser: ${errorMessage(error)}`, "error"))}>CC BY 4.0</button>)
        </p>
      )}
    >
      {row?.action && status.completed > 0 && <Button size="sm" disabled={asking} onClick={() => void removeDictation()} data-testid="dictation-remove">Remove</Button>}
      {/* One button throughout, which keeps the keyboard. */}
      {status.state !== "unsupported" && (
        <Button size="sm" variant={row?.action ? "primary" : "secondary"} busy={asking} onClick={() => void (row?.action ? downloadDictation() : removeDictation())} data-testid="dictation">
          {row ? (row.action ?? "Cancel") : "Remove"}
        </Button>
      )}
    </Row>
  );
}
