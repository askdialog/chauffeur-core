// Settings › This Mac: search by meaning (docs/adr/local-hybrid-search.md), its switch, how far its
// index is, and its model.

import type { OllamaPull, SearchStatus } from "@chauffeur/protocol";
import { useEffect, useState } from "react";
import { pullLabel } from "@/lib/localModels";
import { errorMessage } from "@/lib/rpc";
import { semanticLine } from "@/lib/search";
import { client } from "@/state/app";
import { Button } from "../ui";
import { Row, Switch, TextControl, useSettings } from "./Row";

function SearchByMeaning() {
  const { now, update, apart } = useSettings();
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [pull, setPull] = useState<OllamaPull | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stopped = false;
    const refresh = async () => {
      try {
        const [search, ollama] = await Promise.all([client.call("search.status", {}), client.call("ollama.status", {})]);
        if (stopped) return;
        setStatus(search);
        setPull(ollama.pulls.find((one) => one.model === search.model) ?? null);
      } catch (failure) {
        if (!stopped) setError(errorMessage(failure));
      }
    };
    void refresh();
    // The indexing's and a download's progress come by asking again, as an update's does.
    const timer = setInterval(() => void refresh(), 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  const download = async (model: string) => {
    setError(null);
    try {
      await client.call("ollama.pull", { model });
    } catch (failure) {
      setError(`Could not download ${model}: ${errorMessage(failure)}`);
    }
  };
  const on = now.settings.search.semantic;
  const line = on && status ? semanticLine(status) : null;
  return (
    <Row id="search-semantic" below={!apart && (line || pull || error) && (
      <div className="space-y-1.5 text-[12px]" data-testid="search-status">
        {line && <p className="text-muted">{line.text}</p>}
        {pull && <p className="text-muted">{pullLabel(pull)}</p>}
        {status && line?.action === "download" && !(pull && !pull.error) && (
          <Button size="sm" onClick={() => void download(status.model)} data-testid="search-download-model">Download {status.model}</Button>
        )}
        {error && <p role="alert" className="text-danger selectable">{error}</p>}
      </div>
    )}>
      <Switch id="search-semantic" on={on} onChange={(semantic) => void update({ search: { semantic } })} />
    </Row>
  );
}

function SearchModel() {
  const { now, update } = useSettings();
  const { semantic, embedding_model } = now.settings.search;
  return (
    <Row id="search-embedding-model">
      <TextControl id="search-embedding-model" value={embedding_model} disabled={!semantic} onSave={(model) => void update({ search: { embedding_model: model } })} />
    </Row>
  );
}

export const searchRows = { "search-semantic": SearchByMeaning, "search-embedding-model": SearchModel };
