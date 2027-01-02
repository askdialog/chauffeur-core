import { expect, test } from "bun:test";
import { secretStore } from "./secretStore";

test("credentials are said to be in the Keychain on macOS and in the keyring or a private file on Linux", () => {
  expect(secretStore(false, true)).toBe("the Keychain");
  expect(secretStore(true, true)).toBe("le trousseau");
  expect(secretStore(false, false)).toBe("the system keyring or, if unavailable, a file only you can read");
  expect(secretStore(true, false)).toBe("le trousseau du système ou, à défaut, un fichier que vous seul pouvez lire");
});
