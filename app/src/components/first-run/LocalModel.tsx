// Working without an account: a model that runs on this machine through Ollama, in Codex. Folded in
// the first step, since it is slower and weaker (docs/adr/0037-local-models.md).

import type { OllamaStatus } from "@chauffeur/protocol";
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { isMac } from "@/lib/keys";
import { installLabel, isEmbeddingModel, pullLabel, SUGGESTED_MODELS, triedRank } from "@/lib/localModels";
import { errorMessage } from "@/lib/rpc";
import { client, useApp } from "@/state/app";
import { Button, Spinner } from "../ui";

const [SUGGESTED] = SUGGESTED_MODELS;

export function LocalModel({ onUse }: { onUse: (model: string) => void }) {
  const [status, setStatus] = useState<OllamaStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Ollama is being installed for a model asked for here, which follows. */
  const [modelNext, setModelNext] = useState(false);
  const codexMissing = useApp((s) => !!s.usage?.find((usage) => usage.agent === "codex")?.not_installed);

  useEffect(() => {
    let live = true;
    const read = () => client.call("ollama.status", {}).then((next) => { if (live) setStatus(next); }, (e: unknown) => { if (live) setError(errorMessage(e)); });
    void read();
    const timer = setInterval(() => void read(), 1500);
    return () => { live = false; clearInterval(timer); };
  }, []);

  const ready = status?.models.filter((model) => !isEmbeddingModel(model.name)).sort((a, b) => triedRank(`ollama/${a.name}`) - triedRank(`ollama/${b.name}`))[0]?.name;
  const pull = status?.pulls.find((one) => !isEmbeddingModel(one.model));
  const failed = error ?? status?.installing?.error ?? pull?.error ?? null;
  const under = !failed && (status?.installing ? installLabel(status.installing) : pull ? pullLabel(pull) : null);

  const [asking, setAsking] = useState(false);
  const executable = !!status?.executable;
  // The daemon keeps why the last download stopped until the next one starts.
  const download = async () => {
    setAsking(true);
    setError(null);
    setModelNext(!executable);
    try {
      await (executable ? client.call("ollama.pull", { model: SUGGESTED.name }) : client.call("ollama.install", {}));
      setStatus(await client.call("ollama.status", {}));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setAsking(false);
    }
  };
  useEffect(() => {
    if (modelNext && executable) void download();
  }, [modelNext, executable]);

  const line = "mt-1 flex flex-wrap items-center gap-3 rounded-lg border border-line px-3.5 py-2.5 text-[12.5px] text-muted";
  if (codexMissing) return <div className={line}>It runs in Codex, which is not installed on {isMac ? "this Mac" : "this computer"}.</div>;
  if (ready) {
    return (
      <div className={line} data-testid="local-model">
        <span className="min-w-0 flex-1"><span className="font-mono text-fg">{ready}</span> is here. It works offline, more slowly: keep it for small tasks.</span>
        <Button onClick={() => onUse(`ollama/${ready}`)}>Continue with it</Button>
      </div>
    );
  }
  const byHand = status && !status.executable && status.download_size === null;
  return (
    <div className={line} data-testid="local-model">
      <span className="min-w-0 flex-1">
        {failed
          ? <span role="alert" className="text-danger selectable">Could not download it: {failed}</span>
          : under
            ? <span role="status" className="flex items-center gap-2"><Spinner /> {under}</span>
            : byHand
              ? <>It needs Ollama: install it with <code className="font-mono text-fg selectable">{status.install}</code>, then come back.</>
              : `It works offline, more slowly: keep it for small tasks. ${SUGGESTED.size} to download.`}
      </span>
      {!under && !byHand && (
        <Button disabled={!status} busy={asking} onClick={() => void download()}>
          {!asking && <Download size={13} />} {failed ? "Try again" : "Download"}
        </Button>
      )}
    </div>
  );
}
