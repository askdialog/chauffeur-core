import { describe, expect, test } from "bun:test";
import { claudeLogin, claudeLoginCancel, claudeLoginCode } from "../src/agents/claude/login.ts";
import { claudeUsage } from "../src/agents/claude/usage.ts";
import { codexLogin, codexLoginCancel } from "../src/agents/codex/login.ts";
import { readCodexUsage } from "../src/agents/codex/usage.ts";
import { readVibeUsage, vibeLogin } from "../src/agents/vibe/account.ts";
import { silentLogger } from "../src/log.ts";
import { FakeAcp } from "./support/acp-fakes.ts";
import { FakeAppServer, HOOK } from "./support/codex-fakes.ts";
import { FakeQuery, flush } from "./support/fakes.ts";

function codexDeps(prepare: (server: FakeAppServer) => void = () => {}) {
  const made: FakeAppServer[] = [];
  return {
    made,
    deps: {
      spawn: (options: ConstructorParameters<typeof FakeAppServer>[0]) => {
        const server = new FakeAppServer(options);
        prepare(server);
        made.push(server);
        return server;
      },
      resolveExecutable: () => "/usr/local/bin/codex",
      baseEnv: { PATH: "/usr/bin" },
      hookCommand: () => HOOK,
    },
  };
}

/** An idle Claude CLI as the SDK gives it, with the account and login answers set by the test. */
class LoginQuery extends FakeQuery {
  account: Record<string, unknown> = { email: "dev@example.com", apiProvider: "firstParty" };
  completion: Promise<unknown> = new Promise(() => {});
  async accountInfo() {
    return this.account;
  }
  async claudeAuthenticate(loginWithClaudeAi: boolean) {
    this.calls.push(`claudeAuthenticate:${loginWithClaudeAi}`);
    return { manualUrl: "https://claude.ai/oauth/manual", automaticUrl: "https://claude.ai/oauth/auto" };
  }
  claudeOAuthWaitForCompletion() {
    return this.completion;
  }
  /** Settles the flow as the CLI would with the code: a wrong one fails it. */
  settle: (code: string, state: string | undefined) => Promise<unknown> = async () => {};
  claudeOAuthCallback(code: string, state?: string) {
    this.calls.push(`claudeOAuthCallback:${code}:${state}`);
    return this.settle(code, state);
  }
}

function claudeDeps(prepare: (query: LoginQuery) => void) {
  return {
    query: ({ prompt, options }: { prompt: AsyncIterable<never>; options: never }) => {
      const query = new LoginQuery(prompt, options);
      prepare(query);
      return query;
    },
    resolveExecutable: () => undefined,
    baseEnv: {},
  } as never;
}

describe("agent accounts", () => {
  test.each([
    ["completed", true, null],
    ["completed", false, "a new Vibe process could not read the credentials"],
    ["save_error:permission denied", false, "Vibe could not save its credentials"],
  ] as const)("Vibe checks saved credentials after browser sign-in (%s, authenticated: %s)", async (persistResult, authenticated, error) => {
    const processes: FakeAcp[] = [];
    let completed = false;
    const deps = {
      baseEnv: {},
      resolveExecutable: () => "/usr/bin/vibe-acp",
      spawn(options: ConstructorParameters<typeof FakeAcp>[0]) {
        const signIn = processes.length === 0;
        const process = new FakeAcp(options);
        processes.push(process);
        const request = process.request.bind(process);
        process.request = async <T>(method: string, params: unknown): Promise<T> => {
          if (signIn && method === "authenticate") {
            // The ACP SDK forwards only methodId and the fields inside _meta.
            const { methodId, _meta } = params as { methodId: string; _meta?: { action?: string; attemptId?: string } };
            expect(methodId).toBe("browser-auth-delegated");
            const completing = _meta?.action === "complete";
            if (completing) {
              expect(_meta.attemptId).toBe("vibe-login");
              completed = true;
            }
            const details = completing
              ? { status: "completed", attemptId: "vibe-login", persistResult }
              : { attemptId: "vibe-login", signInUrl: "https://example.com/vibe" };
            return { _meta: { "browser-auth-delegated": details } } as T;
          }
          if (method === "_auth/status") {
            expect(signIn).toBe(false);
            expect(processes[0]?.closed).toBe(true);
            return { authenticated: authenticated && completed } as T;
          }
          return request<T>(method, params);
        };
        return process;
      },
    };
    const done = Promise.withResolvers<[boolean, string | null]>();
    expect(await vibeLogin(deps, silentLogger, (success, reason) => done.resolve([success, reason])))
      .toEqual({ url: "https://example.com/vibe" });
    expect(await done.promise).toEqual([error === null, error ? `${error}. Run \`vibe --setup\` in a terminal to sign in directly` : null]);
    expect(processes).toHaveLength(persistResult === "completed" ? 2 : 1);
  });

  test("Claude logged in to nothing reads as signed out, without asking its usage", async () => {
    const usage = await claudeUsage(
      claudeDeps((query) => {
        query.account = { tokenSource: "none", apiProvider: "firstParty" };
      }),
    );
    expect(usage).toEqual({ plan: null, windows: [], extra_usage: null, signed_out: "Claude Code is not logged in" });
  });

  test("a login Claude's service refuses reads as expired, for the user to sign in again", async () => {
    const usage = await claudeUsage(
      claudeDeps((query) => {
        Object.assign(query, {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
            throw new Error("API Error: 401 OAuth token has expired");
          },
        });
      }),
    );
    expect(usage).toMatchObject({ signed_out: "API Error: 401 OAuth token has expired", expired: true });
  });

  test("a key Mistral refuses reads as expired, no key as signed out only", async () => {
    const read = (authenticated: boolean) =>
      readVibeUsage(
        {
          baseEnv: {},
          resolveExecutable: () => "/usr/bin/vibe-acp",
          spawn(options: ConstructorParameters<typeof FakeAcp>[0]) {
            const process = new FakeAcp(options);
            process.failures.set("session/new", new Error("Invalid API key"));
            const request = process.request.bind(process);
            process.request = async <T>(method: string, params: unknown) => (method === "_auth/status" ? ({ authenticated } as T) : request<T>(method, params));
            return process;
          },
        },
        silentLogger,
      );
    expect(await read(true)).toMatchObject({ signed_out: "Invalid API key", expired: true });
    const never = await read(false);
    expect(never.signed_out).toBe("Mistral Vibe is not signed in");
    expect(never.expired).toBeUndefined();
  });

  test("Codex logged out reads as signed out", async () => {
    const { deps } = codexDeps((server) => {
      server.account = { account: null, requiresOpenaiAuth: true, workspaceRouting: null };
    });
    expect(await readCodexUsage(deps, silentLogger)).toEqual({ plan: null, windows: [], extra_usage: null, signed_out: "Codex is not logged in" });
  });

  test("Claude's login gives the page that comes back to the CLI, and says when it completed", async () => {
    let finish!: () => void;
    let query: LoginQuery | undefined;
    const ended: Array<[boolean, string | null]> = [];
    const result = await claudeLogin(
      claudeDeps((q) => {
        query = q;
        q.completion = new Promise<void>((resolve) => (finish = resolve));
      }),
      (success, error) => ended.push([success, error]),
    );
    expect(result).toEqual({ url: "https://claude.ai/oauth/auto" });
    expect(query?.calls).toContain("claudeAuthenticate:true");
    expect(ended).toEqual([]);
    finish();
    await flush();
    expect(ended).toEqual([[true, null]]);
  });

  test("Claude's login gives up after its timeout", async () => {
    const ended: Array<[boolean, string | null]> = [];
    await claudeLogin(
      claudeDeps(() => {}),
      (success, error) => ended.push([success, error]),
      false,
      10,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ended).toEqual([[false, "the login was not completed in time"]]);
  });

  test("Claude's headless login gives the manual page and completes with the code pasted back", async () => {
    let finish!: () => void;
    let query: LoginQuery | undefined;
    const ended: Array<[boolean, string | null]> = [];
    const result = await claudeLogin(
      claudeDeps((q) => {
        query = q;
        q.completion = new Promise<void>((resolve) => (finish = resolve));
        q.settle = async () => finish();
      }),
      (success, error) => ended.push([success, error]),
      true,
    );
    expect(result).toEqual({ url: "https://claude.ai/oauth/manual", asks_code: true });
    await claudeLoginCode(" abc123#state-9\n");
    expect(query?.calls).toContain("claudeOAuthCallback:abc123:state-9");
    await flush();
    expect(ended).toEqual([[true, null]]);
    expect(() => claudeLoginCode("again#x")).toThrow("No Claude Code login waits for a code");
  });

  test("a code Claude refuses fails the call and ends the login", async () => {
    let fail!: (error: Error) => void;
    const ended: Array<[boolean, string | null]> = [];
    await claudeLogin(
      claudeDeps((q) => {
        q.completion = new Promise<void>((_, reject) => (fail = reject));
        q.settle = async () => {
          const error = new Error("Invalid code");
          fail(error);
          throw error;
        };
      }),
      (success, error) => ended.push([success, error]),
      true,
    );
    await expect(claudeLoginCode("wrong#s")).rejects.toThrow("Claude Code refused the code: Invalid code");
    await flush();
    expect(ended).toEqual([[false, "Invalid code"]]);
  });

  test("a login replaced by a newer one is not reported; a cancelled one is", async () => {
    const ended: Array<[boolean, string | null]> = [];
    const deps = claudeDeps(() => {});
    await claudeLogin(deps, (success, error) => ended.push([success, error]), true);
    await claudeLogin(deps, (success, error) => ended.push([success, error]), true);
    expect(ended).toEqual([]);
    claudeLoginCancel();
    expect(ended).toEqual([[false, "the login was cancelled"]]);
  });

  test("Codex's headless login gives the device code page and its code", async () => {
    const { deps, made } = codexDeps();
    const ended: Array<[boolean, string | null]> = [];
    const result = await codexLogin(deps, silentLogger, (success, error) => ended.push([success, error]), true);
    expect(result).toEqual({ url: "https://auth.openai.com/codex/device", user_code: "ABCD-1234" });
    const [server] = made;
    expect(server?.sent("account/login/start")).toEqual([{ type: "chatgptDeviceCode" }]);
    server?.push({ method: "account/login/completed", params: { loginId: "device-1", success: true, error: null, onboardingEntrypoint: null } });
    await flush();
    expect(ended).toEqual([[true, null]]);
  });

  test("Codex's device code login that times out says how to turn device code sign-in on", async () => {
    const { deps } = codexDeps();
    const ended: Array<[boolean, string | null]> = [];
    await codexLogin(deps, silentLogger, (success, error) => ended.push([success, error]), true, 10);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ended).toHaveLength(1);
    expect(ended[0]?.[0]).toBe(false);
    expect(ended[0]?.[1]).toContain("turn device code sign-in on in ChatGPT → Settings → Security");
  });

  test("cancelling Codex's login cancels it in the app-server and reports it", async () => {
    const { deps, made } = codexDeps();
    const ended: Array<[boolean, string | null]> = [];
    await codexLogin(deps, silentLogger, (success, error) => ended.push([success, error]), true);
    codexLoginCancel();
    expect(made[0]?.sent("account/login/cancel")).toEqual([{ loginId: "device-1" }]);
    expect(ended).toEqual([[false, "the login was cancelled"]]);
  });

  test("Codex's login gives ChatGPT's page, and says when it completed", async () => {
    const { deps, made } = codexDeps();
    const ended: Array<[boolean, string | null]> = [];
    const result = await codexLogin(deps, silentLogger, (success, error) => ended.push([success, error]));
    expect(result).toEqual({ url: "https://auth.openai.com/oauth/authorize?state=1" });
    const [server] = made;
    expect(server?.sent("account/login/start")).toEqual([{ type: "chatgpt" }]);
    server?.push({ method: "account/login/completed", params: { loginId: "login-1", success: true, error: null, onboardingEntrypoint: null } });
    await flush();
    expect(ended).toEqual([[true, null]]);
    expect(server?.closed).toBe(true);
  });
});
