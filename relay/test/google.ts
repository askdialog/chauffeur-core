// Google accounts that exist only here: tokens a key of our own signs, in the shape of Google's.
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

export const audience = "chauffeur.apps.googleusercontent.com";

export async function fakeGoogle() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  return {
    keys: createLocalJWKSet({ keys: [{ ...await exportJWK(publicKey), kid: "google" }] }),
    sign: (claims: JWTPayload, target = audience) => new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "google" })
      .setIssuer("https://accounts.google.com")
      .setAudience(target)
      .setExpirationTime(claims.exp ?? new Date(Date.now() + 60 * 60_000))
      .sign(privateKey),
  };
}

/** A personal account: no Workspace, an address Google verified. */
export const person = (name: string) => ({ sub: name, email: `${name}@gmail.com`, email_verified: true });
