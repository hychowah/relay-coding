// A device's worker: Codex's own `codex-exec-server` (docs/remote-devices.md), the one program this app runs on another
// device. This module finds the build that matches this computer's Codex, puts it on the device over SSH with its
// SHA-256 checked there, starts it on standard input and output (`--listen stdio`, newline-delimited JSON-RPC), and
// speaks the few of its calls the code browser and Git review need: file metadata, directory listings and file reads
// with symbolic links never followed, canonical paths, and a program run with an argument list. Only a user's action
// on the screen connects; a connection closes after five quiet minutes. Nothing here retries a call: a call written
// and not answered is unconfirmed (json-rpc.ts), and the caller says so.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, dirname, isAbsolute, join, normalize, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { DeviceUnavailable, type Device } from "../devices.ts";
import { openPeer, RpcUnavailable, RpcUnconfirmed, type Link, type Peer } from "../json-rpc.ts";
import { runSsh, script, spawnSsh, SSH_FAILURES, sshFailure, type SshFailure } from "./ssh.ts";

/** How a device's worker stands, as the screen shows it. Every reason is a phrase safe to show, without a full stop. */
export type DeviceState = "disconnected" | "connecting" | "connected" | "incompatible" | SshFailure;
export interface DeviceStatus { state: DeviceState; reason?: string }

/** The Codex build the worker must match: its version, this computer's target, and where its files are for a target. */
export interface WorkerBuild { version: string; target: string; files(target: string): Promise<WorkerFiles | { missing: string }> }
/** The worker's files on this computer: the executor and, for Linux, the `bwrap` its sandbox uses when it has one. */
export interface WorkerFiles { execServer: string; bwrap?: string }

const IDLE = 5 * 60_000; // ms a connection stays open with no call
const CALL_WAIT = 30_000; // ms a call may take
const LINE_LIMIT = 8 * 1024 * 1024; // bytes of one message from the worker to this app; a longer one ends the connection
const EXECUTOR_LINE_LIMIT = 64 * 1024 * 1024; // bytes of one message to Codex, the most Codex's executor sends
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.]+)?$/;
const TARGET = /^[a-z0-9_]+-[a-z0-9_]+-[a-z0-9_]+(?:-[a-z0-9_]+)?$/;

/** A device's platform as Codex names its builds, from `uname -s -m`; undefined for one Codex has no build for. */
export function targetOf(uname: string): string | undefined {
  const [system, machine] = uname.trim().split(/\s+/);
  const arch = machine === "x86_64" || machine === "amd64" ? "x86_64" : machine === "aarch64" || machine === "arm64" ? "aarch64" : undefined;
  if (!arch) return undefined;
  if (system === "Linux") return `${arch}-unknown-linux-musl`;
  if (system === "Darwin") return `${arch}-apple-darwin`;
  return undefined;
}

/**
 * The build this computer's Codex is: its standalone package (the folder that holds `bin/codex` and
 * `codex-package.json`). A device on this computer's target gets the package's own executor; another target gets the
 * files of the same version's release in `<workersDir>/<version>/<target>/`, which the user puts there.
 */
export async function codexBuild(codexPath: string, workersDir: string): Promise<WorkerBuild | { missing: string }> {
  const command = await findCommand(codexPath);
  const missing = { missing: "This app found no Codex standalone package to match the device's worker to" };
  if (!command) return missing;
  const release = dirname(dirname(await realpath(command)));
  let described: any;
  try { described = JSON.parse(await readFile(join(release, "codex-package.json"), "utf8")); } catch { return missing; }
  const { version, target, execServer, resourcesDir } = described ?? {};
  const inside = (path: unknown) => typeof path === "string" && !isAbsolute(path) && !normalize(path).startsWith("..") ? join(release, path) : undefined;
  if (typeof version !== "string" || !VERSION.test(version) || typeof target !== "string" || !TARGET.test(target) || !inside(execServer)) return missing;
  const own = { execServer: inside(execServer)!, bwrap: inside(typeof resourcesDir === "string" ? join(resourcesDir, "bwrap") : undefined) };
  return {
    version, target,
    async files(wanted) {
      const folder = wanted === target ? undefined : join(workersDir, version, wanted);
      const execServerPath = folder ? join(folder, "bin", "codex-exec-server") : own.execServer;
      if (!await executable(execServerPath))
        return { missing: `The device needs Codex ${version}'s worker for ${wanted}. Put that release's bin/codex-exec-server in ${join(workersDir, version, wanted)}` };
      const bwrapPath = folder ? join(folder, "codex-resources", "bwrap") : own.bwrap;
      return { execServer: execServerPath, ...(wanted.includes("linux") && bwrapPath && await executable(bwrapPath) ? { bwrap: bwrapPath } : {}) };
    },
  };
}

const executable = (path: string) => access(path, constants.X_OK).then(() => true, () => false);
// A bare command is looked for as agentEnvironment finds Codex: the service's PATH, then ~/.local/bin.
async function findCommand(command: string) {
  if (command.includes("/")) return await executable(command) ? command : undefined;
  for (const folder of [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin")]) {
    if (folder && await executable(join(folder, command))) return join(folder, command);
  }
}

// A file's SHA-256, kept while its size and time stay the same.
const hashes = new Map<string, { size: number; mtime: number; hash: string }>();
async function sha256(path: string) {
  const info = await stat(path), kept = hashes.get(path);
  if (kept && kept.size === info.size && kept.mtime === info.mtimeMs) return kept.hash;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  const digest = hash.digest("hex");
  hashes.set(path, { size: info.size, mtime: info.mtimeMs, hash: digest });
  return digest;
}

/** A file's metadata on the device, never following a symbolic link. */
export interface RemoteMetadata { isDirectory: boolean; isFile: boolean; isSymlink: boolean; size: number; modifiedAtMs?: number }
/**
 * A program's end on the device: its exit code (null when it was killed) and its bounded output; `truncated` when a
 * partial run was stopped at its bounds.
 */
export interface RemoteRun { code: number | null; stdout: string; stderr: string; truncated?: boolean }

/**
 * One device's connected worker. A call the worker refuses throws RpcRefused (json-rpc.ts); one it cannot take or did
 * not answer, as when the connection ends, throws DeviceUnavailable (devices.ts) with the device's reason.
 */
export interface WorkerChannel {
  metadata(path: string): Promise<RemoteMetadata>;
  /** Each path's metadata, never following a symbolic link; undefined for one that could not be read. */
  metadataBatch(paths: string[]): Promise<(RemoteMetadata | undefined)[]>;
  readDirectory(path: string): Promise<{ name: string; isDirectory: boolean; isFile: boolean }[]>;
  canonical(path: string): Promise<string>;
  readFile(path: string): Promise<Buffer>;
  /**
   * Runs `argv` in `cwd` with the device user's core environment (HOME, PATH, USER…); it is stopped after `timeout`
   * or `maxBytes` of output, which throws, or with `partial` answers the output read until then, `truncated`.
   */
  run(argv: string[], cwd: string, options?: { timeout?: number; maxBytes?: number; partial?: boolean }): Promise<RemoteRun>;
}

export interface Worker {
  /** How the device stands now. */
  status(): DeviceStatus;
  /** The connected worker, connecting first when it is not. Throws DeviceUnavailable, and sets the status, when it cannot. */
  channel(): Promise<WorkerChannel>;
  /**
   * Starts another copy of the device's worker, deployed and checked as `channel`'s, for another client (Codex's
   * app-server, through codex-remote.ts) to speak to over the link; the caller closes it. Throws as `channel` does.
   */
  executor(): Promise<StreamLink>;
  close(): void;
}

/** A link whose reading can be held while its reader is behind. */
export interface StreamLink extends Link { pause(): void; resume(): void }

const FOLDER_OPEN = "The worker's folder on the device, or a folder above it up to and including the home folder (such as ~/.cache), " +
  "is not the user's own or others can write to it. On the device, chmod go-w that folder";

/** The SSH command and build a device's workers use. */
export interface WorkerContext { sshPath: string; build: () => Promise<WorkerBuild | { missing: string }> }

const failure = (state: DeviceState, reason: string) => Object.assign(new Error(reason), { state });

/** Puts the matching worker on the device when it is not there yet; answers the command that starts it there. */
async function deploy(context: WorkerContext, device: Device, build: WorkerBuild): Promise<string> {
  const probe = await runSsh(context.sshPath, device, script("uname -s -m"));
  const refused = sshFailure(probe.code, probe.stderr);
  if (refused) throw failure(refused, SSH_FAILURES[refused]);
  const target = probe.code === 0 ? targetOf(probe.stdout.toString()) : undefined;
  if (!target) throw failure("incompatible", "Codex has no worker for this device's system yet; Linux and macOS on x86-64 or ARM64 are supported");
  const files = await build.files(target);
  if ("missing" in files) throw failure("incompatible", files.missing);
  const wanted = [{ name: "bin/codex-exec-server", path: files.execServer }, ...(files.bwrap ? [{ name: "codex-resources/bwrap", path: files.bwrap }] : [])];
  const hashes = await Promise.all(wanted.map((file) => sha256(file.path)));
  const folder = `.cache/relay-coding/codex-exec-server/${build.version}-${target}-${hashes[0].slice(0, 12)}`;
  const hashOf = (file: string) => `( sha256sum "$d/${file}" 2>/dev/null || shasum -a 256 "$d/${file}" ) | cut -c1-64`;
  // The folder that holds each file, and every folder above it up to the home folder, must be the user's own and
  // closed to others' writes, or the device's other users could change a file between its check and its start.
  const home = `h="\${HOME%/}"; [ -n "$h" ] || exit 96; d="$h/${folder}"; own() { p="$1"; while :; do ` +
    `[ -O "$p" ] && [ -z "$(find -H "$p" -prune -perm -020 -print)$(find -H "$p" -prune -perm -002 -print)" ] || exit 96; ` +
    `[ "$p" = "$h" ] && return 0; p=$(dirname "$p"); done; }; `;
  const ownFolders = wanted.map((file) => `own "$d/${posix.dirname(file.name)}"; `).join("");
  const present = await runSsh(context.sshPath, device, script(
    `d="$HOME/${folder}"; for f in ${wanted.map((file) => file.name).join(" ")}; do if [ -f "$d/$f" ]; then ${hashOf("$f")}; else echo missing; fi; done`,
    [folder, ...wanted.map((file) => file.name)]));
  if (present.code !== 0) throw failure("incompatible", "The device cannot check its worker: it needs sh, and sha256sum or shasum");
  const found = present.stdout.toString().trim().split("\n");
  for (const [index, file] of wanted.entries()) {
    if (found[index] === hashes[index]) continue;
    // Into a temporary name in a folder only this user can open, checked there, then moved into place.
    const installed = await runSsh(context.sshPath, device, script(
      `set -e; umask 077; ${home}mkdir -p "$(dirname "$d/${file.name}")"; chmod 700 "$d"; own "$(dirname "$d/${file.name}")"; ` +
      `p="$d/${file.name}.part"; cat > "$p"; ` +
      `h=$( ( sha256sum "$p" 2>/dev/null || shasum -a 256 "$p" ) | cut -c1-64 ); ` +
      `if [ "$h" = "${hashes[index]}" ]; then chmod 700 "$p"; mv -f "$p" "$d/${file.name}"; else rm -f "$p"; exit 97; fi`,
      [folder, file.name, hashes[index]]), { input: await readFile(file.path), timeout: 10 * 60_000 });
    if (installed.code === 97) throw failure("incompatible", "The worker did not arrive intact on the device");
    if (installed.code === 96) throw failure("incompatible", FOLDER_OPEN);
    if (installed.code !== 0) throw failure("unreachable", "The worker could not be copied to the device");
  }
  // Every file checked again at every start, so a file changed on the device since is never run.
  return script(home + ownFolders + wanted.map((file, index) => `[ "$( ${hashOf(file.name)} )" = "${hashes[index]}" ] || exit 97; `).join("") +
    `exec "$d/bin/codex-exec-server" --listen stdio`, [folder, ...wanted.map((file) => file.name), ...hashes]);
}

/** A link over ssh's standard input and output, one message a line, each at most LINE_LIMIT bytes. */
function sshLink(child: ReturnType<typeof spawnSsh>, limit = LINE_LIMIT): StreamLink & { stderr(): string } {
  let ended = false, pending = "", stderr = "";
  const listeners: ((text: string) => void)[] = [];
  child.stdin!.on("error", () => {});
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => { stderr = (stderr + text).slice(-4000); });
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (text: string) => {
    pending += text;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      for (const listener of listeners) listener(line);
    }
    if (pending.length > limit) child.kill("SIGKILL");
  });
  const closed = new Promise<void>((done) => {
    const end = () => { if (ended) return; ended = true; done(); };
    child.once("close", end);
    child.once("error", end);
  });
  return {
    open: () => !ended && child.stdin!.writable,
    send: (text) => { child.stdin!.write(text + "\n"); },
    onText: (listener) => { listeners.push(listener); },
    closed,
    close: () => { child.stdin!.end(); setTimeout(() => child.kill("SIGTERM"), 5_000).unref(); },
    terminate: () => { child.kill("SIGKILL"); },
    pause: () => { child.stdout!.pause(); },
    resume: () => { child.stdout!.resume(); },
    stderr: () => stderr,
  };
}

const uri = (path: string) => pathToFileURL(path).href;
const decode = (value: unknown) => typeof value === "string" ? Buffer.from(value, "base64") : Buffer.alloc(0);

// `down` is the error for a call the worker could not take or did not answer.
function channelOver(peer: Peer, down: () => DeviceUnavailable): WorkerChannel {
  const call = <T = any>(method: string, params: object, wait?: number) => peer.request<T>(method, params, wait === undefined ? {} : { wait })
    .catch((error) => { throw error instanceof RpcUnavailable || error instanceof RpcUnconfirmed ? down() : error; });
  return {
    async metadata(path) {
      const answer: any = await call("fs/getMetadata", { path: uri(path), followSymlinks: false, sandbox: null });
      return { isDirectory: !!answer?.isDirectory, isFile: !!answer?.isFile, isSymlink: !!answer?.isSymlink, size: Number(answer?.size) || 0 };
    },
    async metadataBatch(paths) {
      const found: (RemoteMetadata | undefined)[] = [];
      for (let from = 0; from < paths.length; from += 100) {
        const answer: any = await call("fs/getMetadataBatch", { paths: paths.slice(from, from + 100).map(uri), followSymlinks: false, sandbox: null });
        const results: unknown[] = Array.isArray(answer?.results) ? answer.results : [];
        for (let index = 0; index < Math.min(100, paths.length - from); index++) {
          const entry: any = results[index], meta = entry?.Ok ?? entry?.ok;
          found.push(meta && typeof meta === "object" ? { isDirectory: !!meta.isDirectory, isFile: !!meta.isFile, isSymlink: !!meta.isSymlink, size: Number(meta.size) || 0,
            modifiedAtMs: Number.isFinite(meta.modifiedAtMs) ? meta.modifiedAtMs : undefined } : undefined);
        }
      }
      return found;
    },
    async readDirectory(path) {
      const answer: any = await call("fs/readDirectory", { path: uri(path), sandbox: null });
      return (Array.isArray(answer?.entries) ? answer.entries : []).filter((entry: any) => typeof entry?.fileName === "string")
        .map((entry: any) => ({ name: entry.fileName, isDirectory: !!entry.isDirectory, isFile: !!entry.isFile }));
    },
    async canonical(path) {
      const answer: any = await call("fs/canonicalize", { path: uri(path), sandbox: null });
      if (typeof answer?.path !== "string") throw new Error("the device's worker did not name the path");
      return fileURLToPath(answer.path);
    },
    async readFile(path) {
      return decode((await call<any>("fs/readFile", { path: uri(path), followSymlinks: false, sandbox: null }))?.dataBase64);
    },
    async run(argv, cwd, { timeout = 10_000, maxBytes = 32 * 1024 * 1024, partial = false } = {}) {
      const processId = randomUUID(), deadline = Date.now() + timeout;
      await call("process/start", { processId, argv, cwd: uri(cwd), env: {}, tty: false, pipeStdin: false, arg0: null,
        envPolicy: { inherit: "core", ignoreDefaultExcludes: false, exclude: [], set: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" }, includeOnly: [] } });
      const out: Buffer[] = [], err: Buffer[] = [];
      // The executor numbers each output chunk, the exit and the close, and keeps only its last MiB of output: a
      // closed process whose numbers outrun the chunks read lost output, which is refused rather than returned short.
      // A partial run that stops answers only its output up to the first gap in the numbers (which may be the exit).
      let afterSeq: number | null = null, bytes = 0, received = 0, expected = 1, whole: number | undefined;
      const stop = async (why: string) => {
        if (!partial) throw new Error(why);
        await call("process/terminate", { processId }).catch(() => {});
        const stdout = Buffer.concat(out);
        return { code: null, stdout: stdout.subarray(0, whole ?? stdout.length).toString("utf8"), stderr: "", truncated: true };
      };
      try {
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) return await stop("the command took too long on the device");
          const answer: any = await call("process/read", { processId, afterSeq, maxBytes: 1024 * 1024, waitMs: Math.min(1_000, left) });
          const chunks: any[] = Array.isArray(answer?.chunks) ? answer.chunks : [];
          for (const chunk of chunks) {
            if (chunk?.seq !== expected) whole ??= out.reduce((sum, part) => sum + part.length, 0);
            expected = Number(chunk?.seq) + 1;
            const data = decode(chunk?.chunk), stream = chunk?.stream === "stderr" ? err : out;
            if (bytes + data.length > maxBytes) {
              stream.push(data.subarray(0, maxBytes - bytes));
              return await stop("the command's output on the device is too large");
            }
            bytes += data.length;
            stream.push(data);
          }
          received += chunks.length;
          // `nextSeq` is the first number not yet read.
          if (typeof answer?.nextSeq === "number" && answer.nextSeq > 0) afterSeq = answer.nextSeq - 1;
          const done = answer?.exited && answer?.failure ? true : answer?.closed && !chunks.length;
          if (!done) continue;
          if (!answer.failure && received !== answer.nextSeq - 3) return await stop("the command's output on the device was not kept whole");
          return { code: typeof answer.exitCode === "number" ? answer.exitCode : null,
            stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8").slice(0, 4000) };
        }
      } catch (error) {
        await call("process/terminate", { processId }).catch(() => {});
        throw error;
      }
    },
  };
}

/** The worker of one device. Nothing connects until a caller asks for `channel` or `executor`. */
export function createWorker(context: WorkerContext, device: Device): Worker {
  let state: DeviceStatus = { state: "disconnected" };
  let opening: Promise<{ peer: Peer; channel: WorkerChannel }> | undefined, idle: NodeJS.Timeout | undefined;
  let generation = 0, deployed: { version: string; command: Promise<string> } | undefined;

  // The start command of the worker matching this computer's Codex, deployed once per Codex version; a failure is tried
  // again at the next action.
  async function launch() {
    const build = await context.build();
    if ("missing" in build) throw failure("incompatible", build.missing);
    if (deployed?.version !== build.version) {
      const command = deploy(context, device, build);
      deployed = { version: build.version, command };
      command.catch(() => { if (deployed?.command === command) deployed = undefined; });
    }
    return { build, command: await deployed.command };
  }

  async function open() {
    const mine = ++generation;
    state = { state: "connecting" };
    const { build, command } = await launch();
    const child = spawnSsh(context.sshPath, device, command);
    const link = sshLink(child);
    const peer = openPeer(link, { onNotification() {}, onRequest(id) { peer.respondError(id, -32601, "not supported"); } },
      { wait: CALL_WAIT, name: `${device.name}'s worker` });
    // What the end of this connection says of the device, unless a newer connection has replaced it.
    void link.closed.then(() => {
      if (mine !== generation) return;
      opening = undefined;
      clearTimeout(idle);
      const refused = sshFailure(child.exitCode, link.stderr());
      if (refused) state = { state: refused, reason: SSH_FAILURES[refused] };
      else if (child.exitCode === 97) { deployed = undefined; state = { state: "incompatible", reason: "The worker on the device changed; it is copied again at the next connection" }; }
      else if (child.exitCode === 96) state = { state: "incompatible", reason: FOLDER_OPEN };
      // A connection refused after it opened keeps the reason it was refused for.
      else if (state.state === "connected" || state.state === "connecting") state = { state: "disconnected" };
    });
    let answer: any;
    try { answer = await peer.request("initialize", { clientName: "relay_coding_sessions" }); }
    catch {
      link.terminate();
      await link.closed;
      throw state.state === "disconnected" || state.state === "connecting" ? failure("incompatible", "The device's worker did not start") : failure(state.state, state.reason ?? "");
    }
    // The executor names its release, or "0.0.0" when its build does not know it (Codex 0.177.3's standalone package, as
    // seen on a real device); the SHA-256 check before every start already ties the file to this computer's Codex.
    const version = answer?.environmentInfo?.executorVersion;
    if (typeof answer?.sessionId !== "string" || (version !== undefined && version !== "0.0.0" && version !== build.version)) {
      link.terminate();
      throw failure("incompatible", `The device's worker is not Codex ${build.version}'s`);
    }
    peer.notify("initialized");
    state = { state: "connected" };
    return { peer, channel: channelOver(peer, () => new DeviceUnavailable(device.id, state.state === "connected" ? "The device's worker did not answer" : state.reason ?? "The connection to the device closed")) };
  }

  return {
    status: () => state,
    async channel() {
      const pending = opening ??= open().catch((error) => {
        opening = undefined;
        const known = (error as { state?: DeviceState }).state;
        state = known && known !== "connecting" && known !== "disconnected" ? { state: known, reason: error.message }
          : { state: "unreachable", reason: SSH_FAILURES.unreachable };
        throw new DeviceUnavailable(device.id, state.reason!);
      });
      const { peer, channel } = await pending;
      clearTimeout(idle);
      idle = setTimeout(() => peer.close(), IDLE);
      idle.unref();
      return channel;
    },
    async executor() {
      try { return sshLink(spawnSsh(context.sshPath, device, (await launch()).command), EXECUTOR_LINE_LIMIT); }
      catch (error) {
        const known = (error as { state?: DeviceState }).state;
        if (known) state = { state: known, reason: (error as Error).message };
        throw new DeviceUnavailable(device.id, known ? (error as Error).message : SSH_FAILURES.unreachable);
      }
    },
    close() { clearTimeout(idle); generation++; void opening?.then(({ peer }) => peer.close(), () => {}); opening = undefined; state = { state: "disconnected" }; },
  };
}
