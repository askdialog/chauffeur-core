import { readFileSync, statSync } from "node:fs";
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";

export type MobileGrant = { subject: string; expiresAt: number };
/** Of an account Google vouches for, that this relay does not take. */
export type MobileRefusal = "account_not_admitted" | "account_blocked";
/** Null for a token that proves nothing here. Throws when Google's keys cannot be read. */
export type MobileAccess = (credential: string) => Promise<MobileGrant | MobileRefusal | null>;

const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

/** The account of a token that Google signed for this app; null for any other token. */
async function account(credential: string, audience: string, keys: JWTVerifyGetKey) {
  try {
    const { payload } = await jwtVerify(credential, keys, {
      algorithms: ["RS256"],
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience,
      requiredClaims: ["sub", "exp", "email", "email_verified"],
    });
    if (!payload.sub || typeof payload.exp !== "number" ||
        payload.aud !== audience || (payload.azp !== undefined && payload.azp !== audience) ||
        typeof payload.email !== "string") return null;
    return {
      grant: { subject: payload.sub, expiresAt: payload.exp * 1000 },
      email: payload.email.toLowerCase(),
      verified: payload.email_verified === true,
      hostedDomain: typeof payload.hd === "string" ? payload.hd.toLowerCase() : "",
    };
  } catch (error) {
    // Anything else is Google that could not be reached: no reason to turn the account away.
    if (error instanceof errors.JOSEError && error.code !== "ERR_JOSE_GENERIC" && error.code !== "ERR_JWKS_TIMEOUT") return null;
    throw error;
  }
}

/** Admits a Google Workspace and the addresses invited. */
export function googleMobileAccess(
  audience: string,
  workspace: string,
  invitations: readonly string[],
  keys: JWTVerifyGetKey = googleKeys,
): MobileAccess {
  const invited = new Set(invitations.map(email => email.trim().toLowerCase()));
  return async (credential) => {
    const known = await account(credential, audience, keys);
    if (!known) return null;
    const { grant, email, verified, hostedDomain } = known;
    // Google can vouch for current ownership of Gmail and Workspace addresses.
    const member = hostedDomain === workspace && email.endsWith(`@${workspace}`);
    const guest = invited.has(email) && (email.endsWith("@gmail.com") || hostedDomain !== "");
    return verified && (member || guest) ? grant : "account_not_admitted";
  };
}

/** Admits every Google account whose address is verified. */
export function everyone(audience: string, keys: JWTVerifyGetKey = googleKeys): MobileAccess {
  return async (credential) => {
    const known = await account(credential, audience, keys);
    return known && (known.verified ? known.grant : "account_not_admitted");
  };
}

/** `access`, less the accounts of the list at `path`. */
export function exceptBlocked(access: MobileAccess, path: string): MobileAccess {
  const blocked = blockedAccounts(path);
  return async (credential) => {
    const grant = await access(credential);
    return grant && typeof grant === "object" && blocked().has(grant.subject) ? "account_blocked" : grant;
  };
}

/**
 * The accounts listed at `path`, one identifier (`sub`) a line, what follows a `#` aside. Read again
 * once the file changes, so that blocking one restarts nothing; kept as last read while it cannot be.
 */
function blockedAccounts(path: string) {
  const changed = () => statSync(path).mtimeMs;
  const read = () => new Set(readFileSync(path, "utf8").split("\n").map((line) => line.split("#")[0]!.trim()).filter(Boolean));
  // Missing from the start is a mistake in the configuration, which would block nobody in silence.
  let since = changed();
  let blocked = read();
  return () => {
    try {
      const now = changed();
      if (now !== since) { blocked = read(); since = now; }
    } catch { /* Being replaced: the next request reads it. */ }
    return blocked;
  };
}
