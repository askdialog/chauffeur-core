// The sidebar's card for a Slack session that expired or was revoked: until the user signs in again,
// « Ouvrir dans Chauffeur » in Slack no longer reaches this Mac. In French, as its settings are.

import { MessageSquare } from "lucide-react";
import { openSettings, useApp } from "@/state/app";
import { FootCard, useClosable } from "./FootCard";
import { Button } from "./ui";

export function SlackSignedOutCard() {
  const signedOut = useApp((s) => s.slackSignedOut);
  const [closed, close] = useClosable("slack");
  if (!signedOut || closed) return null;
  return (
    <FootCard id="slack-signed-out" icon={MessageSquare} tone="attention" title="Slack est déconnecté" onClose={close} closeTitle="Fermer">
      <p className="mt-0.5 text-muted">« Ouvrir dans Chauffeur » n’arrive plus sur cet ordinateur.</p>
      <Button size="sm" className="mt-2" onClick={() => openSettings(true, "slack")} data-testid="slack-signed-out-reconnect">
        Se reconnecter
      </Button>
    </FootCard>
  );
}
