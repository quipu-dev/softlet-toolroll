import test from "node:test";
import assert from "node:assert/strict";
import {
  createPrivilege,
  MAX_UNLOCK_ATTEMPTS,
  ATTEMPT_WINDOW_MS,
  PrivilegeError,
  type Exec,
  type ExecOptions,
  type ExecResult
} from "./privilege.ts";

type Call = { command: string; args: readonly string[]; options?: ExecOptions };

/** A fake sudo: `-V` succeeds and `-k -v` checks the password on stdin. */
function harness(password = "right-password"): {
  exec: Exec;
  calls: Call[];
  setPassword: (next: string) => void;
  setSudo: (present: boolean) => void;
  setValidationError: (error: ExecResult["error"]) => void;
} {
  let current = password;
  let present = true;
  let validationError: ExecResult["error"];
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options): Promise<ExecResult> => {
    calls.push({ command, args, ...(options === undefined ? {} : { options }) });
    if (!present) return { exitCode: null, stdout: "", stderr: "", error: "missing" };
    if (args[0] === "-V") return { exitCode: 0, stdout: "Sudo 1.9\n", stderr: "" };
    if (args[0] === "-k" && args.length === 1) return { exitCode: 0, stdout: "", stderr: "" };
    if (args.includes("-v")) {
      if (validationError !== undefined) {
        return { exitCode: null, stdout: "", stderr: "", error: validationError };
      }
      return options?.stdin === `${current}\n`
        ? { exitCode: 0, stdout: "", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "Sorry, try again.\n" };
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected" };
  };
  return {
    exec,
    calls,
    setPassword: (next) => {
      current = next;
    },
    setSudo: (next) => {
      present = next;
    },
    setValidationError: (error) => {
      validationError = error;
    }
  };
}

test("starts locked and available", async () => {
  const h = harness();
  const p = createPrivilege({ exec: h.exec });
  assert.deepEqual(await p.status(), { available: true, unlocked: false });
});

test("reports sudo absence without spawning a shell", async () => {
  const h = harness();
  h.setSudo(false);
  const p = createPrivilege({ exec: h.exec });
  assert.deepEqual(await p.status(), { available: false, unlocked: false });
  assert.deepEqual(await p.unlock("x"), { ok: false, reason: "sudo_unavailable" });
  await assert.rejects(p.spec("id"), (error: unknown) => {
    return error instanceof PrivilegeError && error.code === "sudo_unavailable";
  });
});

test("refuses empty and wrong passwords without keeping them", async () => {
  const h = harness();
  const p = createPrivilege({ exec: h.exec });
  assert.deepEqual(await p.unlock(""), { ok: false, reason: "password_required" });
  assert.deepEqual(await p.unlock("wrong"), { ok: false, reason: "invalid_password" });
  assert.match(await p.status().then((s) => String(s.unlocked)), /false/);
  await assert.rejects(p.spec("id"), (error: unknown) => {
    return error instanceof PrivilegeError && error.code === "privilege_locked";
  });
});

test("validation errors fail closed as invalid_password", async () => {
  const h = harness();
  h.setValidationError("timeout");
  const p = createPrivilege({ exec: h.exec });
  assert.deepEqual(await p.unlock("right-password"), { ok: false, reason: "invalid_password" });
  assert.equal((await p.status()).unlocked, false);
});

test("unlocks and hands out a spawn spec with the password only on stdin", async () => {
  const h = harness();
  const p = createPrivilege({ exec: h.exec });
  const result = await p.unlock("right-password");
  assert.equal(result.ok, true);
  assert.deepEqual(await p.status(), {
    available: true,
    unlocked: true,
    until: result.ok ? result.until : 0
  });
  const spec = await p.spec("systemctl restart nginx");
  assert.equal(spec.file, "sudo");
  assert.deepEqual(spec.args, ["-S", "-p", "", "--", "/bin/bash", "-c", "systemctl restart nginx"]);
  assert.equal(spec.stdin, "right-password\n");
  assert.doesNotMatch(spec.args.join(" "), /right-password/);
  assert.doesNotMatch(JSON.stringify(result), /right-password/);
  assert.doesNotMatch(JSON.stringify(await p.status()), /right-password/);
});

test("leaves no sudo timestamp behind after unlocking", async () => {
  const h = harness();
  const p = createPrivilege({ exec: h.exec });
  assert.equal((await p.unlock("right-password")).ok, true);
  const validateAt = h.calls.findIndex((call) => call.args.includes("-v"));
  const revokeAt = h.calls.findIndex(
    (call, index) => index > validateAt && call.args[0] === "-k" && call.args.length === 1
  );
  assert.ok(validateAt >= 0);
  assert.ok(revokeAt > validateAt);
});

test("expires the unlock window and revokes sudo's timestamp", async () => {
  const h = harness();
  let now = 1_000;
  const p = createPrivilege({ exec: h.exec, now: () => now, ttlMs: 60_000 });
  assert.equal((await p.unlock("right-password")).ok, true);
  now += 60_001;
  assert.equal((await p.status()).unlocked, false);
  await assert.rejects(p.spec("id"), (error: unknown) => error instanceof PrivilegeError);
  assert.ok(h.calls.some((call) => call.args[0] === "-k" && call.args.length === 1));
});

test("locks on demand and clears the unlock", async () => {
  const h = harness();
  const p = createPrivilege({ exec: h.exec });
  assert.equal((await p.unlock("right-password")).ok, true);
  await p.lock();
  assert.equal((await p.status()).unlocked, false);
  await assert.rejects(p.spec("id"), (error: unknown) => {
    return error instanceof PrivilegeError && error.code === "privilege_locked";
  });
  const last = h.calls.at(-1);
  assert.deepEqual(last?.args, ["-k"]);
});

test("backs off after repeated wrong passwords", async () => {
  const h = harness();
  let now = 10_000;
  const p = createPrivilege({ exec: h.exec, now: () => now });
  for (let i = 0; i < MAX_UNLOCK_ATTEMPTS; i += 1) {
    assert.deepEqual(await p.unlock("wrong"), { ok: false, reason: "invalid_password" });
  }
  const before = h.calls.length;
  assert.deepEqual(await p.unlock("right-password"), { ok: false, reason: "too_many_attempts" });
  assert.equal(h.calls.length, before);
  now += ATTEMPT_WINDOW_MS;
  assert.equal((await p.unlock("right-password")).ok, true);
});

test("a successful unlock resets the failure history", async () => {
  const h = harness();
  let now = 10_000;
  const p = createPrivilege({ exec: h.exec, now: () => now });
  for (let i = 0; i < MAX_UNLOCK_ATTEMPTS - 1; i += 1) {
    await p.unlock("wrong");
  }
  assert.equal((await p.unlock("right-password")).ok, true);
  await p.lock();
  for (let i = 0; i < MAX_UNLOCK_ATTEMPTS; i += 1) {
    assert.deepEqual(await p.unlock("wrong"), { ok: false, reason: "invalid_password" });
  }
});

test("expired password fails the next spec and the window is cleared", async () => {
  const h = harness();
  let now = 1_000;
  const p = createPrivilege({ exec: h.exec, now: () => now, ttlMs: 5_000 });
  assert.equal((await p.unlock("right-password")).ok, true);
  const spec = await p.spec("id");
  assert.equal(spec.stdin, "right-password\n");
  now += 5_001;
  await assert.rejects(p.spec("id"), (error: unknown) => {
    return error instanceof PrivilegeError && error.code === "privilege_locked";
  });
});
