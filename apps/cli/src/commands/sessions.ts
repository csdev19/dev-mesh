import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { isSessionAllowed } from "../dataPlane/policy";
import { discoverTmuxSessions } from "../dataPlane/tmuxDiscovery";
import { formatDuration } from "../duration";
import { PolicyStore } from "../storage/policy";
import {
  EXIT_FAILURE,
  EXIT_OK,
  deviceAuth,
  openSession,
  reportError,
  sanitizeInline,
} from "./common";
import { runtimeOf } from "./expose";

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows.reduce<number[]>(
    (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, cell.length)),
    [],
  );
  return rows.map(
    (row) =>
      `  ${row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd()}`,
  );
}

/** `sessions --local`: what tmux has here, and what the sovereign policy lets a browser attach to. */
async function localSessions(ctx: CliContext): Promise<number> {
  const runtime = runtimeOf(ctx);
  const loaded = await new PolicyStore(ctx.home).loadDataPlane();
  if (loaded.problem !== undefined) {
    ctx.io.err(`warning: ${loaded.problem} The data plane stays closed.`);
  }
  const found = await discoverTmuxSessions({
    run: runtime.run,
    ...(runtime.tmuxBinary !== undefined ? { binary: runtime.tmuxBinary } : {}),
  });
  if (!found.ok) {
    ctx.io.err("error: tmux is not installed on this machine.");
    return EXIT_FAILURE;
  }
  if (found.sessions.length === 0) {
    ctx.io.out("No tmux sessions on this machine.");
  } else {
    ctx.io.out("tmux sessions on this machine:");
    for (const line of table(
      found.sessions.map((s) => [
        s.name,
        `${String(s.windows)} window(s)`,
        `${String(s.attachedClients)} attached`,
        isSessionAllowed(loaded.policy, s.name) ? "allowed from the web" : "not allowed",
      ]),
    )) {
      ctx.io.out(line);
    }
  }
  if (found.dropped > 0) {
    ctx.io.out(
      `${String(found.dropped)} session(s) with a name outside [A-Za-z0-9._:-]{1,64} are ignored.`,
    );
  }
  if (!loaded.policy.enabled || !loaded.policy.allowPty) {
    ctx.io.out(
      'The data plane is off. Set "dataPlane": { "enabled": true, "allowPty": true, "allowedSessions": [...] } in ~/.dev-mesh/policy.json to allow web terminals.',
    );
  }
  return EXIT_OK;
}

/** `dev-mesh sessions [--local]`: the session and preview directory of the workspace. */
export async function sessionsCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  if (args.flags.has("local")) return localSessions(ctx);
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);
  const [devices, sessions, previews] = await Promise.all([
    plane.listDevices(auth),
    plane.listSessions(auth),
    plane.listPreviews(auth),
  ]);
  if (devices.error) return reportError(ctx, devices.error);
  if (sessions.error) return reportError(ctx, sessions.error);
  if (previews.error) return reportError(ctx, previews.error);
  const names = new Map(devices.data.map((d) => [d.id, d.name]));
  const deviceName = (id: string): string => {
    const name = sanitizeInline(names.get(id) ?? id);
    return id === credentials.deviceId ? `${name} (this device)` : name;
  };
  const now = ctx.now();

  if (sessions.data.length === 0) {
    ctx.io.out("No tmux sessions are advertised.");
  } else {
    ctx.io.out("Terminal sessions:");
    for (const line of table(
      sessions.data.map((s) => [
        deviceName(s.deviceId),
        sanitizeInline(s.tmuxName),
        `${String(s.windows)} window(s)`,
        `${String(s.attachedClients)} attached`,
        s.transport === "tailscale_serve" ? "tailnet" : "relay",
        `${formatDuration(Math.max(0, now - s.updatedAt))} ago`,
      ]),
    )) {
      ctx.io.out(line);
    }
  }
  const activePreviews = previews.data.filter((p) => p.active);
  ctx.io.out("");
  if (activePreviews.length === 0) {
    ctx.io.out("No previews are exposed.");
  } else {
    ctx.io.out("Previews:");
    for (const line of table(
      activePreviews.map((p) => [
        deviceName(p.deviceId),
        `:${String(p.localPort)}`,
        sanitizeInline(p.label),
        p.projectTag !== undefined ? sanitizeInline(p.projectTag) : "",
        sanitizeInline(p.httpsUrl),
      ]),
    )) {
      ctx.io.out(line);
    }
  }
  return EXIT_OK;
}
