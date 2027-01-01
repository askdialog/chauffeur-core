import { keptSize, settledRow, setupRow, UNREAD_ROW } from "@/lib/searchSetup";
import { useSearchStatus, useSearchSwitch } from "../SearchByMeaning";
import { SetupProgress } from "../SetupProgress";
import { Button } from "../ui";
import { Row, TextControl, useSettings } from "./Row";

function SearchByMeaning() {
  const { read } = useSettings();
  const [status, setStatus, error, retry] = useSearchStatus();
  const { busy, turnOn, turnOff, free } = useSearchSwitch((next) => {
    setStatus(next);
    read();
  });
  if (error) return (
    <Row id="search-semantic" below={<p role="alert" className="text-[12px] text-danger selectable">Could not check search by meaning: {error}</p>}>
      <Button size="sm" onClick={retry} data-testid="search-semantic">Try again</Button>
    </Row>
  );
  const row = status ? setupRow(status) ?? settledRow(status) : UNREAD_ROW;
  const kept = status && keptSize(status);
  const action = row.action ? turnOn : turnOff;
  return (
    <Row id="search-semantic" hint={<SetupProgress row={row} />}>
      {kept && <Button size="sm" busy={busy === "free"} disabled={!!busy} onClick={() => void free()}>Free up {kept}</Button>}
      <Button
        size="sm"
        variant={row.action ? "primary" : "secondary"}
        busy={busy === "on" || busy === "off"}
        disabled={!!busy}
        aria-disabled={!status}
        onClick={() => status && void action()}
        data-testid="search-semantic"
      >
        {status ? row.action ?? "Turn off" : "Checking…"}
      </Button>
    </Row>
  );
}

function SearchModel() {
  const { now, update, busy } = useSettings();
  return (
    <Row id="search-embedding-model">
      <TextControl id="search-embedding-model" value={now.settings.search.embedding_model} disabled={busy} onSave={(model) => void update({ search: { embedding_model: model } })} />
    </Row>
  );
}

export const searchRows = { "search-semantic": SearchByMeaning, "search-embedding-model": SearchModel };
