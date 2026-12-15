// The one way this app reaches another device: the user's own OpenSSH client, run with an argument list. The device's
// destination comes only from the devices file (devices.ts checks it is an alias or user@host, never an option); the
// options are fixed here and close every door a connection could open besides its one command: no forwarding of any
// kind, no agent or X11, no control master, no command from the user's config, no terminal, no host key accepted
// that the user's known_hosts does not already hold, and no prompt. The remote command is one of this module's fixed
// scripts, run by `sh` whatever the login shell is, with values that are checked to hold no quote or shell character.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { userEnvironment } from "../config.ts";
import type { Device } from "../devices.ts";

const OPTIONS = ["-T", "-x", "-a",
  "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no",
  "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
  "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "RemoteCommand=none", "-o", "RequestTTY=no",
  "-o", "PermitLocalCommand=no", "-o", "VerifyHostKeyDNS=no", "-o", "Tunnel=no", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
  "-o", "LogLevel=ERROR"];

/** Why a connection to a device failed, as the screen tells the user. */
export type SshFailure = "host-key" | "auth" | "unreachable";
export const SSH_FAILURES: Record<SshFailure, string> = {
  "host-key": "Its host key is not verified. Connect once with ssh in a terminal, check the fingerprint, then try again",
  auth: "SSH could not sign in. Check that your SSH key or agent works for this device",
  unreachable: "The device could not be reached over SSH",
};

/** What OpenSSH's own messages (exit status 255) say went wrong; undefined when the remote command itself failed. */
export function sshFailure(code: number | null, stderr: string): SshFailure | undefined {
  if (code !== 255) return undefined;
  if (/host key verification failed|remote host identification has changed|no \S+ host key is known|host key for .* has changed/i.test(stderr)) return "host-key";
  if (/permission denied|too many authentication failures|no supported authentication methods/i.test(stderr)) return "auth";
  return "unreachable";
}

// A value placed inside a remote script: letters, digits and . _ / - only, so it needs no quoting in any shell.
const PLAIN = /^[A-Za-z0-9._/-]+$/;
/** A remote script: `sh -c '<body>'`. The body holds no single quote or backslash, so every shell passes it as is. */
export function script(body: string, values: string[] = []) {
  if (/['\\]/.test(body) || values.some((value) => !PLAIN.test(value))) throw new Error("unsafe remote script");
  return `sh -c '${body}'`;
}

/** ssh's arguments for one command on `device`. */
export const sshArguments = (device: Pick<Device, "ssh">, command: string) => [...OPTIONS, "--", device.ssh, command];

/** The environment ssh runs with: the user's (their agent socket, home and config), without this app's settings. */
const sshEnvironment = () => userEnvironment(process.env);

export interface SshResult { code: number | null; stdout: Buffer; stderr: string }

/** Runs one remote command to its end, with `input` on its standard input. Never throws for an exit status. */
export function runSsh(sshPath: string, device: Pick<Device, "ssh">, command: string,
  { input, timeout = 30_000, maxBuffer = 1024 * 1024 }: { input?: Buffer; timeout?: number; maxBuffer?: number } = {}): Promise<SshResult> {
  return new Promise((done) => {
    const child = execFile(sshPath, sshArguments(device, command), { env: sshEnvironment(), timeout, maxBuffer, encoding: "buffer", killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 255) : 0;
        done({ code, stdout: stdout ?? Buffer.alloc(0), stderr: String(stderr ?? "").slice(0, 4000) });
      });
    child.stdin?.on("error", () => {}); // ssh may end before it reads its input
    child.stdin?.end(input);
  });
}

/** Starts a long-lived remote command whose standard input and output the caller speaks over. */
export function spawnSsh(sshPath: string, device: Pick<Device, "ssh">, command: string): ChildProcess {
  return spawn(sshPath, sshArguments(device, command), { env: sshEnvironment(), stdio: ["pipe", "pipe", "pipe"] });
}
