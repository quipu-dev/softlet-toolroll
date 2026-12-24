import test from "node:test";
import assert from "node:assert/strict";
import {
  LINEAGE_RECORD,
  SUBAGENT_DEFAULTS,
  SUBAGENT_EVENT_BYTES,
  SubagentError,
  Subagents,
  lineageOf,
  type HostRecord,
  type HostSession,
  type SubagentHost,
  type SubagentLimits,
  type TurnOutcome
} from "./subagent.ts";

type FakeSession = HostSession & {
  recs: HostRecord[];
};

type RunHandler = (input: {
  session: HostSession;
  turnId: string;
  prompt: string;
  signal: AbortSignal;
  parentId: string;
  depth: number;
}) => Promise<TurnOutcome>;

class Fixture implements SubagentHost {
  readonly sessions = new Map<string, FakeSession>();
  readonly order: string[] = [];
  readonly active = new Map<string, { turnId: string; controller: AbortController; parentId?: string }>();
  readonly events: Array<{ parentId: string; block: string; text: string }> = [];
  current = "";
  limitsValue: SubagentLimits = { ...SUBAGENT_DEFAULTS };
  onRun: RunHandler | undefined;
  #clock = 1000;
  #sequence = 0;

  tick(): number {
    this.#clock += 10;
    return this.#clock;
  }

  addSession(seed?: string): FakeSession {
    this.#sequence += 1;
    const id = seed ?? `sess-${this.#sequence}`;
    const session: FakeSession = {
      id,
      recs: [],
      records() {
        return this.recs;
      },
      append: (type: string, data: Record<string, unknown>) => {
        const record = { type, time: this.tick(), data: { ...data } };
        session.recs.push(record);
        return record;
      }
    };
    this.sessions.set(id, session);
    this.order.push(id);
    return session;
  }

  createRoot(): FakeSession {
    const root = this.addSession();
    this.current = root.id;
    return root;
  }

  limits(): SubagentLimits {
    return this.limitsValue;
  }

  createChildSession(): HostSession {
    // A child is a session the reader never has open: `current` is untouched.
    return this.addSession();
  }

  openSession(id: string): HostSession | undefined {
    return this.sessions.get(id);
  }

  sessionIds(): string[] {
    return [...this.order];
  }

  beginTurn(sessionId: string, turn: { turnId: string; parentId?: string }): AbortController {
    const controller = new AbortController();
    this.active.set(sessionId, {
      turnId: turn.turnId,
      controller,
      ...(turn.parentId === undefined ? {} : { parentId: turn.parentId })
    });
    return controller;
  }

  endTurn(sessionId: string, turnId: string): void {
    const held = this.active.get(sessionId);
    if (held?.turnId === turnId) this.active.delete(sessionId);
  }

  abortTurn(sessionId: string): boolean {
    const held = this.active.get(sessionId);
    if (held === undefined) return false;
    held.controller.abort();
    return true;
  }

  isRunning(sessionId: string): boolean {
    return this.active.has(sessionId);
  }

  async runTurn(input: {
    session: HostSession;
    turnId: string;
    prompt: string;
    signal: AbortSignal;
    parentId: string;
    depth: number;
  }): Promise<TurnOutcome> {
    input.session.append("turn/start", { turnId: input.turnId, text: input.prompt });
    if (this.onRun !== undefined) return this.onRun(input);
    await new Promise<void>((done) => {
      if (input.signal.aborted) done();
      else input.signal.addEventListener("abort", () => done(), { once: true });
    });
    input.session.append("turn/end", { turnId: input.turnId, status: "interrupted", reason: "user" });
    return { status: "stopped" };
  }

  deliverEvent(parentId: string, event: { block: string; text: string }): void {
    this.events.push({ parentId, ...event });
    this.sessions.get(parentId)?.append("message/context", {
      block: event.block,
      mode: "event",
      text: event.text
    });
  }
}

function setup(options: { limits?: SubagentLimits } = {}): { fixture: Fixture; service: Subagents; root: FakeSession } {
  const fixture = new Fixture();
  if (options.limits !== undefined) fixture.limitsValue = options.limits;
  const service = new Subagents(fixture);
  const root = fixture.createRoot();
  return { fixture, service, root };
}

function complete(input: { session: HostSession; turnId: string }, text: string): TurnOutcome {
  input.session.append("turn/assistant", { text });
  input.session.append("turn/end", { turnId: input.turnId, status: "done" });
  return { status: "completed", text };
}

const settle = (ms = 20): Promise<void> => new Promise((done) => setTimeout(done, ms));

function rejectsWith(code: string): (error: unknown) => boolean {
  return (error: unknown): boolean => {
    assert.ok(error instanceof SubagentError, "expected a SubagentError");
    assert.equal(error.code, code);
    return true;
  };
}

test("spawns a child session whose first record is lineage and leaves the reader's session current", async () => {
  const { fixture, service, root } = setup();
  const receipt = await service.spawn({ parent: root, prompt: "做一件事", label: "小任务" });

  assert.deepEqual(receipt, { id: "sess-2", name: "agent-1", depth: 1, status: "running", label: "小任务" });
  const child = fixture.openSession("sess-2");
  assert.ok(child !== undefined);
  if (child === undefined) return;
  const records = child.records();
  assert.equal(records[0]?.type, LINEAGE_RECORD);
  assert.deepEqual(lineageOf(records), {
    parentId: root.id,
    depth: 1,
    name: "agent-1",
    label: "小任务"
  });
  assert.equal(records[1]?.type, "session/title");
  assert.equal(fixture.current, root.id);
  assert.equal(lineageOf(root.records()), undefined);

  service.stopById(receipt.id);
  await settle();
});

test("validates prompt, names and defaults sibling names in order", async () => {
  const { fixture, service, root } = setup();
  await assert.rejects(service.spawn({ parent: root, prompt: "   " }), rejectsWith("prompt_required"));
  await assert.rejects(service.spawn({ parent: root, prompt: "x", name: "Upper" }), rejectsWith("invalid_name"));
  await assert.rejects(service.spawn({ parent: root, prompt: "x", name: "lead" }), rejectsWith("invalid_name"));

  const first = await service.spawn({ parent: root, prompt: "一" });
  const second = await service.spawn({ parent: root, prompt: "二" });
  assert.equal(first.name, "agent-1");
  assert.equal(second.name, "agent-2");
  await assert.rejects(
    service.spawn({ parent: root, prompt: "三", name: "agent-1" }),
    rejectsWith("name_taken")
  );
  const named = await service.spawn({ parent: root, prompt: "四", name: "worker-1" });
  assert.equal(named.name, "worker-1");

  service.shutdown();
  await settle();
});

test("enforces recursion depth and the global concurrency cap without queueing", async () => {
  const { fixture, service, root } = setup({ limits: { maxConcurrent: 1, maxDepth: 1 } });
  const child = await service.spawn({ parent: root, prompt: "第一件" });
  await assert.rejects(service.spawn({ parent: root, prompt: "第二件" }), rejectsWith("too_many_subagents"));

  const childSession = fixture.openSession(child.id);
  assert.ok(childSession !== undefined);
  if (childSession === undefined) return;
  await assert.rejects(
    service.spawn({ parent: childSession, prompt: "更深一层" }),
    rejectsWith("depth_limit")
  );

  service.stopById(child.id);
  await settle();
  assert.equal(service.running, 0);

  fixture.limitsValue = { maxConcurrent: 4, maxDepth: 0 };
  await assert.rejects(service.spawn({ parent: root, prompt: "关闭时" }), rejectsWith("depth_limit"));
});

test("a child spawns a grandchild, waits for it, and the tree is nested", async () => {
  const { fixture, service, root } = setup({ limits: { maxConcurrent: 4, maxDepth: 2 } });
  fixture.onRun = async (input) => {
    if (input.prompt === "一层") {
      const grand = await service.spawn({ parent: input.session, prompt: "两层", label: "孙代理" });
      const waited = await service.wait({ caller: input.session, id: grand.id, timeoutMs: 2000 });
      const answer = `孙代理回答：${waited.answer ?? ""}`;
      return complete(input, answer);
    }
    return complete(input, "2");
  };

  const child = await service.spawn({ parent: root, prompt: "一层", label: "递归测试" });
  const result = await service.wait({ caller: root, id: child.id, timeoutMs: 2000 });
  assert.equal(result.settled, true);
  assert.equal(result.status, "completed");
  assert.equal(result.answer, "孙代理回答：2");

  const tree = service.tree(root.id);
  assert.equal(tree.length, 1);
  assert.equal(tree[0]?.id, child.id);
  assert.equal(tree[0]?.depth, 1);
  assert.equal(tree[0]?.children.length, 1);
  assert.equal(tree[0]?.children[0]?.depth, 2);
  assert.equal(tree[0]?.children[0]?.label, "孙代理");
  assert.equal(tree[0]?.children[0]?.status, "completed");
  assert.equal(service.running, 0);

  const parentEvent = fixture.events.find((event) => event.parentId === root.id);
  assert.ok(parentEvent !== undefined);
  assert.match(parentEvent.text, /^<softlet:event kind="subagent">/);
  assert.match(parentEvent.text, /孙代理回答：2/);
  const childEvent = fixture.events.find((event) => event.parentId === child.id);
  assert.ok(childEvent !== undefined);
  assert.match(childEvent.text, /最终回答：\n2/);
});

test("wait times out while the child is running, settles with the answer, and rejects non-descendants", async () => {
  const { fixture, service, root } = setup();
  let finish: ((outcome: TurnOutcome) => void) | undefined;
  fixture.onRun = (input) =>
    new Promise<TurnOutcome>((done) => {
      finish = (outcome) => {
        if (outcome.text !== undefined) input.session.append("turn/assistant", { text: outcome.text });
        input.session.append("turn/end", {
          turnId: input.turnId,
          status: outcome.status === "completed" ? "done" : "failed"
        });
        done(outcome);
      };
    });

  const receipt = await service.spawn({ parent: root, prompt: "慢任务" });
  const early = await service.wait({ caller: root, id: receipt.id, timeoutMs: 30 });
  assert.equal(early.settled, false);
  assert.equal(early.status, "running");
  assert.equal(service.node(receipt.id)?.status, "running");

  finish?.({ status: "completed", text: "答案在这里" });
  const later = await service.wait({ caller: root, id: receipt.id, timeoutMs: 500 });
  assert.equal(later.settled, true);
  assert.equal(later.status, "completed");
  assert.equal(later.answer, "答案在这里");

  const other = fixture.createRoot();
  await assert.rejects(
    service.wait({ caller: other, id: receipt.id, timeoutMs: 10 }),
    rejectsWith("not_found")
  );
  assert.throws(
    () => service.stop({ caller: other, id: receipt.id }),
    rejectsWith("not_found")
  );
});

test("the parent event truncates a long answer to its byte tail and marks the cut", async () => {
  const { fixture, service, root } = setup();
  fixture.onRun = async (input) => complete(input, "字".repeat(2000));
  const receipt = await service.spawn({ parent: root, prompt: "长回答" });
  await service.wait({ caller: root, id: receipt.id, timeoutMs: 1000 });

  const event = fixture.events.find((entry) => entry.parentId === root.id);
  assert.ok(event !== undefined);
  const tail = event.text.split("最终回答：\n")[1]?.split("\n")[0] ?? "";
  assert.ok(Buffer.byteLength(tail, "utf8") <= SUBAGENT_EVENT_BYTES);
  assert.ok(Buffer.byteLength(tail, "utf8") > SUBAGENT_EVENT_BYTES - 6);
  assert.match(event.text, /这里只有尾部/);
});

test("stop aborts a node and its whole subtree and both settle as stopped", async () => {
  const { fixture, service, root } = setup({ limits: { maxConcurrent: 4, maxDepth: 3 } });
  const child = await service.spawn({ parent: root, prompt: "一层" });
  const childSession = fixture.openSession(child.id);
  assert.ok(childSession !== undefined);
  if (childSession === undefined) return;
  const grand = await service.spawn({ parent: childSession, prompt: "两层" });
  assert.equal(service.running, 2);

  const stopped = service.stopById(child.id);
  assert.equal(stopped.stopped, 2);
  assert.equal(fixture.active.get(child.id)?.controller.signal.aborted, true);
  assert.equal(fixture.active.get(grand.id)?.controller.signal.aborted, true);

  const result = await service.wait({ caller: root, id: child.id, timeoutMs: 500 });
  assert.equal(result.settled, true);
  assert.equal(result.status, "stopped");
  await settle();
  assert.equal(service.running, 0);
  assert.equal(service.node(grand.id)?.status, "stopped");
});

test("a failing run leaves a closed failed turn and tells the parent", async () => {
  const { fixture, service, root } = setup();
  fixture.onRun = async () => {
    throw new Error("model unavailable");
  };
  const receipt = await service.spawn({ parent: root, prompt: "会失败" });
  const result = await service.wait({ caller: root, id: receipt.id, timeoutMs: 500 });

  assert.equal(result.settled, true);
  assert.equal(result.status, "failed");
  assert.equal(result.error, "model unavailable");
  const child = fixture.openSession(receipt.id);
  assert.ok(child !== undefined);
  if (child === undefined) return;
  const lastEnd = child.records().filter((record) => record.type === "turn/end").at(-1);
  assert.equal(lastEnd?.data.status, "failed");
  assert.equal(lastEnd?.data.reason, "error");
  assert.ok(child.records().some((record) => record.type === "message/notice"));
  assert.equal(service.node(receipt.id)?.status, "failed");
  const event = fixture.events.find((entry) => entry.parentId === root.id);
  assert.match(event?.text ?? "", /失败/);
  assert.match(event?.text ?? "", /model unavailable/);
});

test("a resumed child is announced and waited from its log without a live waiter", async () => {
  const { fixture, service, root } = setup();
  const child = fixture.addSession("sess-resumed");
  child.append(LINEAGE_RECORD, { parentId: root.id, depth: 1, name: "agent-9", label: "续跑" });
  child.append("session/title", { title: "续跑" });
  child.append("turn/start", { turnId: "turn-r1", text: "继续" });
  child.append("turn/assistant", { text: "续跑完成" });
  child.append("turn/end", { turnId: "turn-r1", status: "done" });

  service.announceIfChild(child);
  const event = fixture.events.find((entry) => entry.parentId === root.id);
  assert.ok(event !== undefined);
  assert.match(event.text, /续跑完成/);
  assert.match(event.text, /已完成/);

  const waited = await service.wait({ caller: root, id: child.id, timeoutMs: 10 });
  assert.equal(waited.settled, true);
  assert.equal(waited.status, "completed");
  assert.equal(waited.answer, "续跑完成");
  assert.equal(service.node(child.id)?.name, "agent-9");
});

test("the session list can tell roots from children and collect a subtree for deletion", async () => {
  const { fixture, service, root } = setup({ limits: { maxConcurrent: 4, maxDepth: 3 } });
  const child = await service.spawn({ parent: root, prompt: "一层" });
  const childSession = fixture.openSession(child.id);
  assert.ok(childSession !== undefined);
  if (childSession === undefined) return;
  const grand = await service.spawn({ parent: childSession, prompt: "两层" });

  const roots = fixture.sessionIds().filter((id) => {
    const session = fixture.openSession(id);
    return session !== undefined && lineageOf(session.records()) === undefined;
  });
  assert.deepEqual(roots, [root.id]);
  assert.deepEqual(service.descendants(root.id).sort(), [child.id, grand.id].sort());

  service.shutdown();
  await settle();
});
