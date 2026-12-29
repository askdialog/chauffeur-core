import { expect, test } from "bun:test";
import { checkRelay, explanations, RelayError } from "../src/relay-response";
import { pairingScript } from "../src/pairing-page";

test("the pairing page knows both languages for a refused invitation", async () => {
  const response = new Response("too_many_codes", { status: 429 });
  await expect(checkRelay(response)).rejects.toMatchObject({ refused: "too_many_codes" });
  const script = pairingScript(explanations);
  expect(script).toContain("five minutes");
  expect(script).toContain("cinq minutes");
  expect(() => new Function(script)).not.toThrow();
});

test("data comes back at the time the relay gave, even after several health checks", async () => {
  const start = Date.now();
  const response = new Response("too_much_data", { status: 429, headers: { "Retry-After": "120" } });
  const result = await checkRelay(response).catch((error: unknown) => error);
  if (!(result instanceof RelayError)) throw new Error("Missing refusal");
  expect(result.refused).toBe("too_much_data");
  expect(result.retryAt).toBeGreaterThanOrEqual(start + 120_000);
  expect(result.retryAt).toBeLessThanOrEqual(Date.now() + 120_000);
});

test("an unknown gateway response is never shown or treated as an account refusal", async () => {
  await expect(checkRelay(new Response("gateway error", { status: 502 }))).rejects.toMatchObject({ refused: "sign_in_unchecked" });
});
