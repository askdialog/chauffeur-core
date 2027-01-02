import { hostname } from "node:os";

function clean(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/** Read each time because the owner may rename the computer while the host runs. */
export async function computerName(
  command = process.platform === "linux" ? ["hostnamectl", "--pretty"] : ["/usr/sbin/scutil", "--get", "ComputerName"],
  timeout = 2_000,
  fallback: string | null = process.platform === "linux" ? hostname() : null,
): Promise<string | null> {
  try {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", timeout, killSignal: "SIGKILL" });
    const name = clean(await new Response(child.stdout).text());
    if ((await child.exited) === 0 && name) return name;
  } catch {
    // Minimal Linux installations may not have hostnamectl.
  }
  return clean(fallback ?? "").replace(/\.local$/i, "") || null;
}
