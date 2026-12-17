/**
 * Reference proxy for computer use through the cua-driver CLI.
 *
 * cua-driver ships dozens of MCP-style tools (windows, accessibility trees,
 * pointer and keyboard actions, batching). Their names and schemas change with
 * the driver, so this module exposes one tool with `{tool, args}` instead of
 * mirroring every schema: the model asks the driver what exists (`list`,
 * `describe`) and passes arguments through to the named tool.
 *
 * Screenshots are handed off through a scratch file owned by this module. The
 * bytes are read, passed to an injected attachment sink, and deleted; they
 * never ride inside the textual result. This reference has no dependency on a
 * cell, a package or a third-party image library. The sink is the embedding's
 * seam for whatever immutable image store it already has.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/** Beyond this the structured result is cut; the driver's own bounds are tighter. */
export const MAX_RESULT_CHARS = 200_000;
/** A single cua-driver call may not hold the turn forever. */
export const CALL_TIMEOUT_MS = 120_000;
export const DAEMON_WAIT_MS = 5_000;
const DAEMON_STATUS_TIMEOUT_MS = 3_000;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

/** Whatever the embedding uses to freeze an image; only `admit` is called. */
export type AttachmentSink = {
  admit(input: { data: Buffer; name?: string }): Promise<unknown>;
};

export type ComputerOptions = {
  /** Scratch screenshots live under `<root>/.softlet/computer/`. */
  root: string;
  /** Where screenshots are admitted; without it a screenshot result is refused. */
  attachments?: AttachmentSink;
  /** The cua-driver executable; omitted means resolve from the environment. */
  bin?: string;
  /** How long to wait for an auto-started daemon to answer `status`. */
  daemonWaitMs?: number;
  /** Per-call timeout; a seam for short-lived embeddings and tests. */
  callTimeoutMs?: number;
};

export type ComputerService = {
  run: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<JsonValue>;
};

type ExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
  spawnError?: NodeJS.ErrnoException;
};

/** Daemon starts are shared per binary so parallel sessions do not race. */
const starting = new Map<string, Promise<void>>();

export function createComputer(options: ComputerOptions): ComputerService {
  const scratch = join(options.root, ".softlet", "computer");
  const bin = options.bin ?? resolveBinary();
  const waitMs = options.daemonWaitMs ?? DAEMON_WAIT_MS;
  const timeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;

  async function run(request: Record<string, unknown>, signal?: AbortSignal): Promise<JsonValue> {
    const tool = typeof request.tool === "string" ? request.tool.trim() : "";
    if (tool === "") throw new Error("tool_required");

    if (tool === "list") return listTools(signal);
    if (tool === "describe") {
      const name = nameOf((request.args as Record<string, unknown> | undefined)?.name);
      return describeTool(name, signal);
    }
    if (!TOOL_NAME.test(tool)) throw new Error(`invalid_tool: ${tool}`);

    const rawArgs = request.args;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
      throw new Error("args_must_be_object");
    }
    const args: Record<string, unknown> = { ...((rawArgs as Record<string, unknown> | undefined) ?? {}) };
    // The tool owns the screenshot handoff; a caller path would bypass the
    // attachment sink (or collide with a file it did not expect us to touch).
    delete args.screenshot_out_file;

    mkdirSync(scratch, { recursive: true });
    const shot = join(scratch, `${randomUUID()}.png`);
    const callArgs = ["call", "--screenshot-out-file", shot, tool, JSON.stringify(args)];

    try {
      let ran = await execCua(bin, callArgs, signal, timeoutMs);
      if (ran.code !== 0 && daemonNotRunning(ran)) {
        await ensureDaemon(bin, waitMs);
        ran = await execCua(bin, callArgs, signal, timeoutMs);
      }
      if (ran.aborted) throw new Error("aborted");
      if (ran.timedOut) throw new Error(`cua_timeout: ${tool} (${Math.round(timeoutMs / 1000)}s)`);
      if (ran.spawnError !== undefined) throw spawnFailure(bin, ran.spawnError);
      if (ran.code !== 0) {
        const detail = (ran.stderr || ran.stdout).trim();
        throw new Error(`cua_error: ${detail.slice(0, 2000) || `exit ${String(ran.code)}`}`);
      }

      let result = parseOutput(ran.stdout);
      if (result !== null && typeof result === "object" && !Array.isArray(result)) {
        // The CLI strips this when writing the file; drop it if a version ever
        // returns both, so a screenshot never rides inside the text result.
        delete (result as Record<string, unknown>).screenshot_png_b64;
      }
      result = limit(result);

      const screenshot = takeScreenshot(shot);
      if (screenshot === undefined) return result;
      if (options.attachments === undefined) throw new Error("image_store_unavailable");
      const attachment = await options.attachments.admit({ data: screenshot, name: `${tool}.png` });
      return { kind: "image", attachment, result } as unknown as JsonObject;
    } finally {
      rmSync(shot, { force: true });
    }
  }

  async function listTools(signal?: AbortSignal): Promise<JsonValue> {
    const ran = await execCua(bin, ["list-tools"], signal, timeoutMs);
    checkRan(bin, ran);
    const tools: JsonObject[] = [];
    for (const line of ran.stdout.split("\n")) {
      const text = line.trim();
      if (text === "") continue;
      const at = text.indexOf(":");
      tools.push(
        at < 0
          ? ({ name: text } as unknown as JsonObject)
          : ({ name: text.slice(0, at).trim(), description: text.slice(at + 1).trim() } as unknown as JsonObject)
      );
    }
    return { tools } as unknown as JsonObject;
  }

  async function describeTool(name: string, signal?: AbortSignal): Promise<JsonValue> {
    const ran = await execCua(bin, ["describe", name], signal, timeoutMs);
    checkRan(bin, ran);
    return ran.stdout.trim();
  }

  return { run };
}

function nameOf(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name === "") throw new Error("args.name_required");
  if (!TOOL_NAME.test(name)) throw new Error(`invalid_tool: ${name}`);
  return name;
}

function checkRan(bin: string, ran: ExecResult): void {
  if (ran.aborted) throw new Error("aborted");
  if (ran.timedOut) throw new Error("cua_timeout");
  if (ran.spawnError !== undefined) throw spawnFailure(bin, ran.spawnError);
  if (ran.code !== 0) {
    const detail = (ran.stderr || ran.stdout).trim();
    throw new Error(`cua_error: ${detail.slice(0, 2000) || `exit ${String(ran.code)}`}`);
  }
}

function spawnFailure(bin: string, error: NodeJS.ErrnoException): Error {
  if (error.code === "ENOENT") {
    return new Error(`cua_driver_not_found: 没有找到 ${bin}（安装 cua-driver 或设置 CUA_DRIVER_BIN）`);
  }
  return new Error(`cua_driver_spawn_failed: ${error.message}`);
}

function daemonNotRunning(ran: ExecResult): boolean {
  return `${ran.stderr}\n${ran.stdout}`.toLowerCase().includes("daemon is not running");
}

function parseOutput(stdout: string): JsonValue {
  const raw = stdout.trim();
  if (raw === "") return {} as unknown as JsonObject;
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
}

function limit(value: JsonValue): JsonValue {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= MAX_RESULT_CHARS) return value;
  return {
    truncated: true,
    output: text.slice(0, MAX_RESULT_CHARS),
    note: "cua-driver 输出过大，已截断；用 query / max_elements / since 缩小返回量。"
  } as unknown as JsonObject;
}

function takeScreenshot(path: string): Buffer | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0) return undefined;
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

/** Follow `CUA_DRIVER_BIN`, then PATH, then the usual install dirs. */
export function resolveBinary(): string {
  const explicit = process.env.CUA_DRIVER_BIN?.trim();
  if (explicit !== undefined && explicit !== "") return explicit;
  const names = process.platform === "win32" ? ["cua-driver.exe", "cua-driver.cmd", "cua-driver"] : ["cua-driver"];
  const dirs = [
    ...(process.env.PATH ?? "").split(delimiter).filter((dir) => dir !== ""),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".cua-driver", "bin")
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return "cua-driver";
}

async function ensureDaemon(bin: string, waitMs: number): Promise<void> {
  const existing = starting.get(bin);
  if (existing !== undefined) return existing;
  const attempt = (async () => {
    await startDaemon(bin);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await delay(120);
      const status = await execCua(bin, ["status"], undefined, DAEMON_STATUS_TIMEOUT_MS);
      if (status.spawnError !== undefined) throw spawnFailure(bin, status.spawnError);
      if (status.code === 0 && /daemon is running/i.test(status.stdout)) return;
    }
    throw new Error("cua_driver_unavailable: cua-driver 守护进程没有启动（cua-driver serve）");
  })();
  starting.set(bin, attempt);
  attempt.finally(() => {
    if (starting.get(bin) === attempt) starting.delete(bin);
  }).catch(() => {});
  return attempt;
}

function startDaemon(bin: string): Promise<void> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
    } catch {
      resolve();
      return;
    }
    child.on("error", () => resolve());
    child.unref();
    resolve();
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function execCua(bin: string, argv: string[], signal: AbortSignal | undefined, timeoutMs: number): Promise<ExecResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        aborted: false,
        timedOut: false,
        spawnError: error as NodeJS.ErrnoException
      });
      return;
    }

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, spawnError?: NodeJS.ErrnoException): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        aborted,
        timedOut,
        ...(spawnError === undefined ? {} : { spawnError })
      });
    };

    const onAbort = (): void => {
      aborted = true;
      if (child.exitCode === null) child.kill("SIGKILL");
    };

    timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode === null) child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => finish(null, error as NodeJS.ErrnoException));
    child.on("close", (code) => finish(code));

    if (signal !== undefined) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
