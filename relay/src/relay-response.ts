import type { Refusal } from "./server";

export const explanations = {
  account_not_admitted: ["Sign in with another Google account or use your own relay.", "Utilisez un autre compte Google ou votre propre relais."],
  account_blocked: ["This account is blocked. Use your own relay.", "Ce compte est bloqué. Utilisez votre propre relais."],
  sign_in_unchecked: ["The relay is unreachable. Try again shortly.", "Le relais ne répond pas. Réessayez dans un instant."],
  too_many_devices: ["Remove an unused phone before adding another.", "Retirez un téléphone inutilisé avant d’en ajouter un autre."],
  too_many_codes: ["Too many codes are waiting. Try again in five minutes.", "Trop de codes en attente. Réessayez dans cinq minutes."],
  too_many_connections: ["Too many connections. Turn phone access off on another computer.", "Trop de connexions. Coupez l’accès sur un autre ordinateur."],
  too_much_data: ["Data limit reached. Try again later.", "Limite de données atteinte. Réessayez plus tard."],
  relay_full: ["The relay is full. Try again shortly.", "Le relais est complet. Réessayez dans un instant."],
} satisfies Partial<Record<Refusal, [string, string]>>;

export class RelayError extends Error {
  constructor(readonly refused: keyof typeof explanations, readonly retryAt?: number) {
    super(refused);
  }
}

/** Only pass codes the pairing page knows, never text from a relay. */
export async function checkRelay(response: Response) {
  if (response.ok) return;
  const code = (await response.text()).trim();
  const delay = Number(response.headers.get("Retry-After"));
  const retryAt = delay > 0 && delay <= 86400 ? Date.now() + delay * 1000 : undefined;
  for (const known of Object.keys(explanations)) {
    if (known === code) throw new RelayError(known as keyof typeof explanations, retryAt);
  }
  throw new RelayError(response.status === 403 ? "account_not_admitted" : "sign_in_unchecked");
}
