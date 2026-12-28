/**
 * What this Mac is called in System Settings, `MacBook Pro de Nadia`, for a phone that has several;
 * null where nothing says so, or not in time. Read each time: its owner may change it while the host runs.
 */
export async function macName(command: string[] = ["/usr/sbin/scutil", "--get", "ComputerName"], timeout = 2_000): Promise<string | null> {
  try {
    const child = Bun.spawn(command, { stdout: "pipe", stderr: "ignore", timeout, killSignal: "SIGKILL" });
    const name = (await new Response(child.stdout).text()).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    return (await child.exited) === 0 && name ? name : null;
  } catch {
    return null;
  }
}
