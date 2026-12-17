/**
 * The sudo unlock window: obtain root through `sudo -S` with a password the
 * user typed in the target's UI, without touching sudoers or systemd.
 *
 * The password lives only in this process's memory for one window
 * (UNLOCK_TTL_MS). Validation uses `sudo -k -S -p '' -v` and is followed
 * immediately by `sudo -k`, so the OS keeps no sudo timestamp and the memory
 * window is the only way in. A privileged caller gets a spawn spec whose stdin
 * carries the password — never argv, environment, logs, session records or
 * tool results.
 */
import { spawn, type ChildProcess } from "node:child_process";

/** How long one unlock lasts; mirrors sudo's default 15-minute timestamp. */
export const UNLOCK_TTL_MS = 15 * 60 * 1000;
/** Failed password checks allowed per window before unlock backs off. */
export const MAX_UNLOCK_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 60_000;
const EXEC_TIMEOUT_MS = 15_000;
/** How much of an exec's stdout is kept; the rest is drained and dropped. */
const MAX_EXEC_BYTES = 64 * 1024;

export type ExecOptions = { stdin?: string; timeoutMs?: number; maxBytes?: number };

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Set when the command could not run or did not finish in time. */
  error?: "missing" | "timeout" | "failed";
  /** True when stdout was longer than maxBytes and was cut. */
  truncated?: boolean;
};

export type Exec = (command: string, args: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

/** Default runner: pipes only, no shell; stdin carries the password. */
export const defaultExec: Exec = (command, args, options = {}) =>
  new Promise((resolve) => {
    const maxBytes = options.maxBytes ?? MAX_EXEC_BYTES;
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ exitCode: null, stdout: "", stderr: "", error: "missing" });
      return;
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let settled = false;
    const finish = (result: ExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ exitCode: null, stdout: "", stderr: "", error: "timeout" });
    }, options.timeoutMs ?? EXEC_TIMEOUT_MS);
    timer.unref?.();
    child.once("error", () => finish({ exitCode: null, stdout: "", stderr: "", error: "missing" }));
    child.stdout?.on("data", (chunk: Buffer) => {
      // Keep one byte past the cap so the caller can tell it was cut.
      if (outBytes <= maxBytes) {
        const room = maxBytes + 1 - outBytes;
        if (chunk.length > room) truncated = true;
        out.push(chunk.subarray(0, Math.max(0, room)));
        outBytes += chunk.subarray(0, Math.max(0, room)).length;
      } else {
        truncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const room = 8 * 1024 - errBytes;
      if (room > 0) {
        err.push(chunk.subarray(0, Math.min(chunk.length, room)));
        errBytes += Math.min(chunk.length, room);
      }
    });
    child.once("close", (code) =>
      finish({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        ...(truncated ? { truncated: true } : {})
      })
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(options.stdin ?? "");
  });

export type PrivilegeStatus = { available: boolean; unlocked: boolean; until?: number };

export type UnlockFailReason = "password_required" | "invalid_password" | "too_many_attempts" | "sudo_unavailable";

export type UnlockResult = { ok: true; until: number } | { ok: false; reason: UnlockFailReason };

/** How one command runs as root: the password rides on stdin, never argv/env. */
export type PrivilegeSpec = { file: string; args: readonly string[]; stdin: string };

export class PrivilegeError extends Error {
  readonly code: "privilege_locked" | "sudo_unavailable";

  constructor(code: "privilege_locked" | "sudo_unavailable", message: string = code) {
    super(message);
    this.name = "PrivilegeError";
    this.code = code;
  }
}

export type Privilege = {
  status(): Promise<PrivilegeStatus>;
  unlock(password: string): Promise<UnlockResult>;
  lock(): Promise<void>;
  /** Spawn spec for one privileged command; throws while locked. */
  spec(command: string): Promise<PrivilegeSpec>;
};

export type PrivilegeOptions = {
  /** Test seam; defaults to a pipe-only spawner. */
  exec?: Exec;
  /** Test seam for the unlock window. */
  now?: () => number;
  ttlMs?: number;
  sudo?: string;
};

export function createPrivilege(options: PrivilegeOptions = {}): Privilege {
  const exec = options.exec ?? defaultExec;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? UNLOCK_TTL_MS;
  const sudo = options.sudo ?? "sudo";

  let available: Promise<boolean> | undefined;
  /** The password while unlocked; dropped the moment the window closes. */
  let password: string | undefined;
  let until = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempts: number[] = [];

  function sudoAvailable(): Promise<boolean> {
    available ??= exec(sudo, ["-V"], { timeoutMs: 5_000 }).then(
      (result) => result.error === undefined && result.exitCode === 0
    );
    return available;
  }

  function clearMemory(): void {
    password = undefined;
    until = 0;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  }

  async function revoke(): Promise<void> {
    await exec(sudo, ["-k"], { timeoutMs: 5_000 }).catch(() => undefined);
  }

  function expireIfNeeded(): void {
    if (password !== undefined && now() >= until) {
      clearMemory();
      void revoke();
    }
  }

  function drop(): void {
    const had = password !== undefined;
    clearMemory();
    if (had) void revoke();
  }

  return {
    async status() {
      expireIfNeeded();
      const ready = await sudoAvailable();
      return {
        available: ready,
        unlocked: ready && password !== undefined,
        ...(ready && password !== undefined ? { until } : {})
      };
    },

    async unlock(candidate: string) {
      expireIfNeeded();
      if (candidate === "") return { ok: false, reason: "password_required" };
      const t = now();
      while (attempts.length > 0 && t - (attempts[0] ?? 0) >= ATTEMPT_WINDOW_MS) attempts.shift();
      if (attempts.length >= MAX_UNLOCK_ATTEMPTS) return { ok: false, reason: "too_many_attempts" };
      if (!(await sudoAvailable())) return { ok: false, reason: "sudo_unavailable" };
      attempts.push(t);
      // `-k -v` throws away any cached timestamp and validates the password.
      const result = await exec(sudo, ["-k", "-S", "-p", "", "-v"], {
        stdin: `${candidate}\n`,
        timeoutMs: EXEC_TIMEOUT_MS
      });
      if (result.error !== undefined || result.exitCode !== 0) return { ok: false, reason: "invalid_password" };
      // `-v` left a timestamp on this tty; drop it so the only way back in is
      // this process's memory window, not `sudo -n` from a sibling shell.
      await exec(sudo, ["-k"], { timeoutMs: 5_000 }).catch(() => undefined);
      attempts.length = 0;
      clearMemory();
      password = candidate;
      until = now() + ttlMs;
      timer = setTimeout(() => {
        clearMemory();
        void revoke();
      }, ttlMs);
      timer.unref?.();
      return { ok: true, until };
    },

    async lock() {
      drop();
      await revoke();
    },

    async spec(command) {
      expireIfNeeded();
      if (!(await sudoAvailable())) throw new PrivilegeError("sudo_unavailable", "sudo_unavailable");
      if (password === undefined) throw new PrivilegeError("privilege_locked", "privilege_locked");
      return {
        file: sudo,
        args: ["-S", "-p", "", "--", "/bin/bash", "-c", command],
        stdin: `${password}\n`
      };
    }
  };
}
