import { keptSize, settledRow, setupRow, UNREAD_ROW } from "@/lib/searchSetup";
import { SearchProgress, useSearchStatus, useSearchSwitch } from "../SearchByMeaning";
import { Button } from "../ui";
import { Row, TextControl, useSettings } from "./Row";

function SearchByMeaning() {
  const [status, setStatus] = useSearchStatus();
  const { busy, turnOn, turnOff, free } = useSearchSwitch(setStatus);
  const row = status ? setupRow(status) ?? settledRow(status) : UNREAD_ROW;
  const kept = status && keptSize(status);
  const action = row.action ? turnOn : turnOff;
  return (
    <Row id="search-semantic" hint={<SearchProgress row={row} />}>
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
