/**
 * Reference orchestration for subagents as durable child sessions.
 *
 * A child is an ordinary session whose first record is `session/lineage`. The
 * parent link is the only stored hierarchy fact; status comes from the child's
 * own turn records plus the host's active-turn table. The module owns admission,
 * recursion, completion events, wait and recursive stop; the host owns the
 * session store, active turns, running a child turn and delivering a parent
 * event. None of those are an adapter interface: they are this reference's
 * smallest way to run the behavior. A target cell adapts them to its own seams.
 */

export const LINEAGE_RECORD = "session/lineage";
export const SUBAGENT_EVENT_BYTES = 2048;
export const WAIT_MAX_SECONDS = 120;
export const SUBAGENT_DEFAULTS = { maxConcurrent: 4, maxDepth: 2 } as const;

const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const EVENT_TAG = "subagent";
const POLL_MS = 100;

export type SubagentLimits = {
  /** Active child turns across the host; 0 disables spawning. */
  maxConcurrent: number;
  /** Deepest child depth allowed; 0 disables spawning from the root. */
  maxDepth: number;
};

export type SessionLineage = {
  parentId: string;
  parentTurnId?: string;
  toolCallId?: string;
  depth: number;
  name?: string;
  label?: string;
};

export type HostRecord = {
  type: string;
  time: number;
  data: Record<string, unknown>;
};

export type HostSession = {
  id: string;
  records(): readonly HostRecord[];
  append(type: string, data: Record<string, unknown>): unknown;
};

export type TurnOutcome = {
  status: string;
  text?: string;
  error?: string;
};

export type SubagentHost = {
  limits(): SubagentLimits;
  /** Create a session that is not the one the reader has open. */
  createChildSession(): HostSession;
  openSession(id: string): HostSession | undefined;
  sessionIds(): string[];
  beginTurn(sessionId: string, turn: { turnId: string; parentId?: string }): AbortController;
  endTurn(sessionId: string, turnId: string): void;
  abortTurn(sessionId: string): boolean;
  isRunning(sessionId: string): boolean;
  runTurn(input: {
    session: HostSession;
    turnId: string;
    prompt: string;
    signal: AbortSignal;
    parentId: string;
    depth: number;
  }): Promise<TurnOutcome>;
  /** Write an event to the parent session; a running parent turn reads it next. */
  deliverEvent(parentId: string, event: { block: string; text: string }): void;
};

export type SubagentErrorCode =
  | "shutting_down"
  | "prompt_required"
  | "depth_limit"
  | "too_many_subagents"
  | "invalid_name"
  | "name_taken"
  | "not_found";

export class SubagentError extends Error {
  readonly code: SubagentErrorCode;

  constructor(code: SubagentErrorCode, message?: string) {
    super(message ?? code);
    this.name = "SubagentError";
    this.code = code;
  }
}

export type SubagentStatus =
  | "running"
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted"
  | "starting";

export type SubagentNode = {
  id: string;
  parentId: string;
  depth: number;
  name?: string;
  label?: string;
  title?: string;
  status: SubagentStatus;
  running: boolean;
  startedAt?: number;
  endedAt?: number;
  children: SubagentNode[];
};

export type SpawnReceipt = {
  id: string;
  name: string;
  depth: number;
  status: "running";
  label?: string;
};

export type SpawnInput = {
  parent: HostSession;
  parentTurnId?: string;
  toolCallId?: string;
  prompt: string;
  label?: string;
  name?: string;
};

export type WaitResult = {
  id: string;
  settled: boolean;
  status: SubagentStatus;
  answer?: string;
  error?: string;
  waitedMs: number;
};

type Waiter = {
  promise: Promise<void>;
  resolve: () => void;
  settled: boolean;
  status?: SubagentStatus;
  answer?: string;
  error?: string;
};

type TurnState = {
  turnId: string;
  startedAt?: number;
  endedAt?: number;
  end?: { status: string; reason?: string };
  answer?: string;
};

/** The parent link a session carries, or undefined when the session is a root. */
export function lineageOf(records: readonly HostRecord[]): SessionLineage | undefined {
  for (const record of records) {
    if (record.type !== LINEAGE_RECORD) continue;
    const data = record.data;
    if (typeof data.parentId !== "string" || data.parentId === "") return undefined;
    if (typeof data.depth !== "number" || !Number.isInteger(data.depth) || data.depth < 1) return undefined;
    return {
      parentId: data.parentId,
      ...(typeof data.parentTurnId === "string" && data.parentTurnId !== ""
        ? { parentTurnId: data.parentTurnId }
        : {}),
      ...(typeof data.toolCallId === "string" && data.toolCallId !== ""
        ? { toolCallId: data.toolCallId }
        : {}),
      depth: data.depth,
      ...(typeof data.name === "string" && data.name !== "" ? { name: data.name } : {}),
      ...(typeof data.label === "string" && data.label !== "" ? { label: data.label } : {})
    };
  }
  return undefined;
}

/** The last turn in a session's own record stream. */
function lastTurnOf(records: readonly HostRecord[]): TurnState | undefined {
  let turn: TurnState | undefined;
  for (const record of records) {
    if (record.type === "turn/start") {
      const turnId = typeof record.data.turnId === "string" ? record.data.turnId : "";
      if (turnId === "") continue;
      turn = { turnId, startedAt: record.time };
    } else if (turn === undefined) {
      continue;
    } else if (record.type === "turn/assistant" && typeof record.data.text === "string") {
      turn.answer = record.data.text;
    } else if (record.type === "turn/end" && record.data.turnId === turn.turnId) {
      const status = typeof record.data.status === "string" ? record.data.status : "done";
      const reason = typeof record.data.reason === "string" ? record.data.reason : undefined;
      turn.end = { status, ...(reason === undefined ? {} : { reason }) };
      turn.endedAt = record.time;
    }
  }
  return turn;
}

function statusOf(turn: TurnState | undefined, running: boolean): SubagentStatus {
  if (running) return "running";
  if (turn === undefined) return "starting";
  if (turn.end === undefined) return "interrupted";
  if (turn.end.status === "done") return "completed";
  if (turn.end.status === "failed") return "failed";
  if (turn.end.reason === "user") return "stopped";
  return "interrupted";
}

function answerOf(records: readonly HostRecord[]): string | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record === undefined) continue;
    if (record.type === "turn/assistant" && typeof record.data.text === "string") return record.data.text;
  }
  return undefined;
}

function titleOf(session: HostSession): string | undefined {
  const records = session.records();
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.type === "session/title" && typeof record.data.title === "string") return record.data.title;
  }
  return undefined;
}

/** The longest suffix at or below `maxBytes`, never cutting a surrogate pair. */
function tailBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (let index = text.length - 1; index >= 0; ) {
    const code = text.charCodeAt(index);
    const width =
      index > 0 &&
      code >= 0xdc00 &&
      code <= 0xdfff &&
      text.charCodeAt(index - 1) >= 0xd800 &&
      text.charCodeAt(index - 1) <= 0xdbff
        ? 2
        : 1;
    const char = text.slice(index - width + 1, index + 1);
    const size = Buffer.byteLength(char, "utf8");
    if (bytes + size > maxBytes) break;
    out = char + out;
    bytes += size;
    index -= width;
  }
  return out;
}

function delay(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export class Subagents {
  readonly #host: SubagentHost;
  readonly #waiters = new Map<string, Waiter>();
  readonly #active = new Set<string>();
  #children = new Map<string, string[]>();
  #lineages = new Map<string, SessionLineage>();
  #indexBuilt = false;
  #stopping = false;
  #sequence = 0;

  constructor(host: SubagentHost) {
    this.#host = host;
  }

  get limits(): SubagentLimits {
    return this.#host.limits();
  }

  /** Active child turns, including turns the host restored after a restart. */
  get running(): number {
    return this.#runningIds().size;
  }

  #index(): void {
    if (this.#indexBuilt) return;
    this.#indexBuilt = true;
    this.#children = new Map();
    this.#lineages = new Map();
    for (const id of this.#host.sessionIds()) {
      const session = this.#host.openSession(id);
      if (session === undefined) continue;
      const lineage = lineageOf(session.records());
      if (lineage === undefined) continue;
      this.#lineages.set(id, lineage);
      const siblings = this.#children.get(lineage.parentId) ?? [];
      siblings.push(id);
      this.#children.set(lineage.parentId, siblings);
    }
  }

  #lineageOf(id: string): SessionLineage | undefined {
    this.#index();
    const indexed = this.#lineages.get(id);
    if (indexed !== undefined) return indexed;
    const session = this.#host.openSession(id);
    return session === undefined ? undefined : lineageOf(session.records());
  }

  #childrenOf(parentId: string): string[] {
    this.#index();
    return [...(this.#children.get(parentId) ?? [])];
  }

  #runningIds(): Set<string> {
    this.#index();
    const ids = new Set<string>();
    for (const id of this.#lineages.keys()) {
      if (this.#host.isRunning(id)) ids.add(id);
    }
    for (const id of this.#active) ids.add(id);
    return ids;
  }

  /** Direct children of a session, ordered by creation. */
  list(parentId: string): SubagentNode[] {
    return this.#childrenOf(parentId).map((id) => this.node(id)).filter((node): node is SubagentNode => node !== undefined);
  }

  /** The whole subtree under a session, nested. */
  tree(rootId: string): SubagentNode[] {
    return this.#childrenOf(rootId)
      .map((id) => this.node(id))
      .filter((node): node is SubagentNode => node !== undefined);
  }

  node(id: string): SubagentNode | undefined {
    const lineage = this.#lineageOf(id);
    if (lineage === undefined) return undefined;
    const session = this.#host.openSession(id);
    const records = session?.records() ?? [];
    const turn = lastTurnOf(records);
    const running = this.#host.isRunning(id) || this.#active.has(id);
    const title = session === undefined ? undefined : titleOf(session);
    return {
      id,
      parentId: lineage.parentId,
      depth: lineage.depth,
      ...(lineage.name === undefined ? {} : { name: lineage.name }),
      ...(lineage.label === undefined ? {} : { label: lineage.label }),
      ...(title === undefined ? {} : { title }),
      status: statusOf(turn, running),
      running,
      ...(turn?.startedAt === undefined ? {} : { startedAt: turn.startedAt }),
      ...(turn?.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
      children: this.#childrenOf(id)
        .map((child) => this.node(child))
        .filter((node): node is SubagentNode => node !== undefined)
    };
  }

  /** Every descendant id of a session, not including the session itself. */
  descendants(rootId: string): string[] {
    const out: string[] = [];
    const visit = (id: string): void => {
      for (const child of this.#childrenOf(id)) {
        out.push(child);
        visit(child);
      }
    };
    visit(rootId);
    return out;
  }

  async spawn(input: SpawnInput): Promise<SpawnReceipt> {
    if (this.#stopping) throw new SubagentError("shutting_down");
    const prompt = input.prompt.trim();
    if (prompt === "") throw new SubagentError("prompt_required");
    const limits = this.#host.limits();
    const parentDepth = lineageOf(input.parent.records())?.depth ?? 0;
    const depth = parentDepth + 1;
    if (depth > limits.maxDepth) {
      throw new SubagentError(
        "depth_limit",
        limits.maxDepth === 0
          ? "子代理已关闭（最大递归深度为 0）"
          : `当前深度 ${parentDepth}，最大递归深度 ${limits.maxDepth}`
      );
    }
    const running = this.#runningIds();
    if (running.size >= limits.maxConcurrent) {
      throw new SubagentError(
        "too_many_subagents",
        `正在运行 ${running.size} 个，上限 ${limits.maxConcurrent}；先等一个结束或停止一个`
      );
    }
    const existing = this.#childrenOf(input.parent.id)
      .map((id) => this.#lineageOf(id)?.name)
      .filter((name): name is string => name !== undefined);
    const name = this.#resolveName(input.name, existing);
    const label = typeof input.label === "string" ? input.label.trim() : "";

    const child = this.#host.createChildSession();
    child.append(LINEAGE_RECORD, {
      parentId: input.parent.id,
      ...(input.parentTurnId === undefined ? {} : { parentTurnId: input.parentTurnId }),
      ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId }),
      depth,
      name,
      ...(label === "" ? {} : { label })
    });
    child.append("session/title", { title: label === "" ? name : label });
    this.#indexBuilt = false;
    this.#index();

    this.#sequence += 1;
    const turnId = `turn-${Date.now().toString(36)}-${this.#sequence}`;
    const controller = this.#host.beginTurn(child.id, {
      turnId,
      parentId: input.parent.id
    });
    this.#active.add(child.id);
    const waiter = this.#waiters.get(child.id) ?? this.#makeWaiter(child.id);
    void this.#run(child, {
      turnId,
      prompt,
      signal: controller.signal,
      parentId: input.parent.id,
      depth,
      name,
      label: label === "" ? undefined : label,
      waiter
    });
    return {
      id: child.id,
      name,
      depth,
      status: "running",
      ...(label === "" ? {} : { label })
    };
  }

  #resolveName(requested: string | undefined, existing: readonly string[]): string {
    if (requested !== undefined && requested !== "") {
      if (!NAME_PATTERN.test(requested)) {
        throw new SubagentError("invalid_name", "小写字母开头，只含小写字母、数字、连字符，最长 32");
      }
      if (requested === "lead") throw new SubagentError("invalid_name", "lead 保留");
      if (existing.includes(requested)) throw new SubagentError("name_taken", requested);
      return requested;
    }
    let counter = 1;
    while (existing.includes(`agent-${counter}`)) counter += 1;
    return `agent-${counter}`;
  }

  #makeWaiter(id: string): Waiter {
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    const waiter: Waiter = { promise, resolve, settled: false };
    this.#waiters.set(id, waiter);
    return waiter;
  }

  async #run(
    child: HostSession,
    input: {
      turnId: string;
      prompt: string;
      signal: AbortSignal;
      parentId: string;
      depth: number;
      name: string;
      label?: string;
      waiter: Waiter;
    }
  ): Promise<void> {
    let outcome: TurnOutcome;
    try {
      outcome = await this.#host.runTurn({
        session: child,
        turnId: input.turnId,
        prompt: input.prompt,
        signal: input.signal,
        parentId: input.parentId,
        depth: input.depth
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      child.append("message/notice", { text: `子代理中止：${message}` });
      const last = lastTurnOf(child.records());
      if (last !== undefined && last.end === undefined) {
        child.append("turn/end", { turnId: last.turnId, status: "failed", reason: "error" });
      }
      outcome = { status: "failed", error: message };
    } finally {
      this.#active.delete(child.id);
      this.#host.endTurn(child.id, input.turnId);
    }

    const status: SubagentStatus =
      outcome.status === "completed" ? "completed" : input.signal.aborted ? "stopped" : "failed";
    const answer = outcome.text ?? outcome.error;
    input.waiter.settled = true;
    input.waiter.status = status;
    if (answer !== undefined) input.waiter.answer = answer;
    if (outcome.error !== undefined) input.waiter.error = outcome.error;
    input.waiter.resolve();

    this.#notify(input.parentId, {
      id: child.id,
      name: input.name,
      ...(input.label === undefined ? {} : { label: input.label }),
      depth: input.depth,
      status,
      ...(answer === undefined ? {} : { answer }),
      ...(outcome.error === undefined ? {} : { error: outcome.error })
    });
  }

  /** Tell the parent session that one child settled. Never starts a parent turn. */
  #notify(
    parentId: string,
    child: {
      id: string;
      name: string;
      label?: string;
      depth: number;
      status: SubagentStatus;
      answer?: string;
      error?: string;
    }
  ): void {
    const statusText =
      child.status === "completed" ? "已完成" : child.status === "stopped" ? "被停止" : "失败";
    const label = child.label === undefined ? "" : `「${child.label}」`;
    const lines = [`子代理 ${child.name}${label}（${child.id}，深度 ${child.depth}）${statusText}。`];
    const answer = child.answer ?? child.error;
    if (answer !== undefined && answer !== "") {
      lines.push("", "最终回答：", tailBytes(answer.trimEnd(), SUBAGENT_EVENT_BYTES));
      if (Buffer.byteLength(answer, "utf8") > SUBAGENT_EVENT_BYTES) {
        lines.push("（这里只有尾部；完整过程见该子代理会话）");
      }
    }
    const text = `<softlet:event kind="${EVENT_TAG}">\n${lines.join("\n")}\n</softlet:event>`;
    try {
      this.#host.deliverEvent(parentId, { block: EVENT_TAG, text });
    } catch {
      // A parent that vanished must not turn a settled child into a failure.
    }
  }

  /** Wait for one descendant to settle, or for the timeout/abort. */
  async wait(input: {
    caller: HostSession;
    id: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<WaitResult> {
    if (!this.#descendantOrSelf(input.caller.id, input.id)) {
      throw new SubagentError("not_found", "不是本会话的子代理");
    }
    const started = Date.now();
    const timeout = Math.max(0, input.timeoutMs);
    const waiter = this.#waiters.get(input.id);
    if (waiter !== undefined && waiter.settled) {
      return {
        id: input.id,
        settled: true,
        status: waiter.status ?? "completed",
        waitedMs: Date.now() - started,
        ...(waiter.answer === undefined ? {} : { answer: waiter.answer }),
        ...(waiter.error === undefined ? {} : { error: waiter.error })
      };
    }
    if (waiter !== undefined) {
      const outcome = await raceTimeout(waiter.promise, timeout, input.signal);
      if (outcome === "timeout") {
        const node = this.node(input.id);
        return {
          id: input.id,
          settled: false,
          status: node?.status ?? "running",
          waitedMs: Date.now() - started
        };
      }
      return {
        id: input.id,
        settled: true,
        status: waiter.status ?? "completed",
        waitedMs: Date.now() - started,
        ...(waiter.answer === undefined ? {} : { answer: waiter.answer }),
        ...(waiter.error === undefined ? {} : { error: waiter.error })
      };
    }
    // A turn the host resumed has no waiter here; wait for it without asking
    // the model to poll.
    if (this.#host.isRunning(input.id)) {
      const deadline = started + timeout;
      while (this.#host.isRunning(input.id) && Date.now() < deadline && input.signal?.aborted !== true) {
        await delay(POLL_MS);
      }
    }
    const node = this.node(input.id);
    if (node === undefined) throw new SubagentError("not_found", "没有这个子代理");
    const session = this.#host.openSession(input.id);
    const records = session?.records() ?? [];
    const answer = answerOf(records);
    return {
      id: input.id,
      settled: node.status !== "running" && node.status !== "starting",
      status: node.status,
      waitedMs: Date.now() - started,
      ...(answer === undefined ? {} : { answer })
    };
  }

  /** Stop one descendant and its whole subtree. */
  stop(input: { caller: HostSession; id: string }): { stopped: number } {
    if (!this.#descendantOrSelf(input.caller.id, input.id)) {
      throw new SubagentError("not_found", "不是本会话的子代理");
    }
    return this.stopById(input.id);
  }

  /** Stop any known child node and its whole subtree. */
  stopById(id: string): { stopped: number } {
    if (this.#lineageOf(id) === undefined) throw new SubagentError("not_found", "没有这个子代理");
    let stopped = 0;
    const visit = (nodeId: string): void => {
      for (const child of this.#childrenOf(nodeId)) visit(child);
      if (this.#host.abortTurn(nodeId)) stopped += 1;
    };
    visit(id);
    return { stopped };
  }

  /** A resumed child settles through the host's generic resume path. */
  announceIfChild(session: HostSession): void {
    const records = session.records();
    const lineage = lineageOf(records);
    if (lineage === undefined) return;
    const turn = lastTurnOf(records);
    const answer = answerOf(records);
    this.#notify(lineage.parentId, {
      id: session.id,
      name: lineage.name ?? session.id,
      ...(lineage.label === undefined ? {} : { label: lineage.label }),
      depth: lineage.depth,
      status: statusOf(turn, false),
      ...(answer === undefined ? {} : { answer })
    });
  }

  /** Abort every live child; the host is leaving. */
  shutdown(): void {
    this.#stopping = true;
    this.#index();
    for (const id of this.#lineages.keys()) {
      if (this.#host.isRunning(id)) this.#host.abortTurn(id);
    }
    for (const id of this.#active) this.#host.abortTurn(id);
  }

  #descendantOrSelf(rootId: string, id: string): boolean {
    if (rootId === id) return true;
    for (const child of this.#childrenOf(rootId)) {
      if (this.#descendantOrSelf(child, id)) return true;
    }
    return false;
  }
}

/** Resolve when `promise` settles, or on timeout/abort. */
async function raceTimeout(
  promise: Promise<void>,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<"settled" | "timeout"> {
  if (signal?.aborted === true) return "timeout";
  return new Promise((resolve) => {
    let done = false;
    const finish = (outcome: "settled" | "timeout"): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => finish("timeout");
    const timer = setTimeout(() => finish("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void promise.then(() => finish("settled"));
  });
}
