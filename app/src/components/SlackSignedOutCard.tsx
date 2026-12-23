// The sidebar's card for a Slack session that expired or was revoked: until the user signs in again,
// « Ouvrir dans Chauffeur » in Slack no longer reaches this Mac. In French, as Settings › Slack is.

import { MessageSquare, X } from "lucide-react";
import { useState } from "react";
import { openSettings, useApp } from "@/state/app";
import { Button, IconButton } from "./ui";

export function SlackSignedOutCard() {
  const signedOut = useApp((s) => s.slackSignedOut);
  const [closed, setClosed] = useState(false);
  if (!signedOut || closed) return null;
  return (
    <div className="mx-2 mb-2 shrink-0 rounded-lg border border-line bg-raised p-2.5 text-[12px] shadow-sm" data-testid="slack-signed-out">
      <div className="flex items-start gap-2">
        <MessageSquare size={14} className="mt-px shrink-0 text-attention" />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-fg">Slack est déconnecté</div>
          <p className="mt-0.5 text-muted">« Ouvrir dans Chauffeur » n’arrive plus sur ce Mac.</p>
          <Button size="sm" className="mt-2" onClick={() => openSettings(true, "slack")} data-testid="slack-signed-out-reconnect">
            Se reconnecter
          </Button>
        </div>
        <IconButton title="Fermer" onClick={() => setClosed(true)}>
          <X size={12} />
        </IconButton>
      </div>
    </div>
  );
}
