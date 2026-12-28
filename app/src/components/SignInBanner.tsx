// The sidebar's one-time sign-in banner: offered to a user signed out, until they sign in or say
// Not now; never again after that (`SIGN_IN_BANNER_KEY`).

import { LogIn } from "lucide-react";
import { SIGN_IN_BANNER_KEY, signInBannerShown, signInPurpose } from "@/lib/members";
import { useApp } from "@/state/app";
import { signIn, useIdentity } from "@/state/identity";
import { FootCard, useClosable } from "./FootCard";
import { Button } from "./ui";

function storedDone(): boolean {
  try { return localStorage.getItem(SIGN_IN_BANNER_KEY) === "1"; }
  catch { return false; }
}

export function SignInBanner() {
  const identity = useApp((s) => s.identity);
  const signingIn = useIdentity((s) => s.signingIn);
  const [closed, close] = useClosable("sign-in");
  if (!signInBannerShown(identity, closed || storedDone())) return null;
  const dismiss = () => {
    try { localStorage.setItem(SIGN_IN_BANNER_KEY, "1"); }
    catch { /* Storage unavailable: it comes back at the next launch. */ }
    close();
  };
  return (
    <FootCard id="sign-in-banner" icon={LogIn} tone="accent" title={`Sign in with Google to ${signInPurpose(identity)}`}>
      <div className="mt-2 flex gap-1.5">
        <Button size="sm" variant="primary" disabled={signingIn} onClick={() => void signIn()} data-testid="sign-in-banner-sign-in">
          {signingIn ? "Finish in your browser…" : "Sign in"}
        </Button>
        <Button size="sm" variant="ghost" onClick={dismiss} data-testid="sign-in-banner-dismiss">
          Not now
        </Button>
      </div>
    </FootCard>
  );
}
