// A scratch engine serving the frozen task-to-thread contract (BOARD-REVAMP-UI-SPEC.md 6a), with
// the shapes of the merged engine half (Operation-PaperClip main at a658892b), the task claim of
// slice 1, and slice 5's activity ingest and steer queue (conversation.mjs at f6dd59e0). A model, not the engine: BoardTaskThreads.engine.test.ts runs against the real one.
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

export interface ScratchLink {
  readonly environmentId: string;
  readonly threadId: string;
  readonly setBy: string;
  readonly setAt: string;
}

export interface ScratchRelated extends ScratchLink {
  readonly key: string;
  readonly role: "side" | "linked";
}

export interface ScratchTask {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly team: string;
  readonly set: string | null;
  lane: string;
  state: string;
  submitted: boolean;
  held: boolean;
  seatModels?: Record<string, { model: string | null; harness: string; source: string }>;
  /** Served on the card as given, over the fields above: an engine shape T3 may not read. */
  served?: Record<string, unknown>;
  run?: {
    readonly id: string;
    readonly execution?: { readonly mode: string };
    readonly candidate?: string | null;
  } | null;
  hold?: {
    readonly stage: string;
    readonly deadline: string;
    readonly handoff: "handed" | null;
  } | null;
}

interface Lease {
  readonly holder: string;
  readonly origin: string;
  heartbeat: number;
}

interface Activity {
  readonly seq: number;
  readonly at: string;
  readonly kind: string;
  readonly excerpt: string | null;
  readonly setBy: string;
}

export interface ScratchSteer {
  readonly id: number;
  readonly author: string;
  readonly text: string;
  state: "pending" | "delivered" | "failed";
  failure: string | null;
}

/**
 * A native attempt v2 as the engine's native-builds.mjs keeps it: the engine's step
 * of a run on a board with "t3" execution, claimed, attached and completed by T3.
 */
export interface ScratchAttempt {
  readonly version: 2;
  readonly id: string;
  readonly run: string;
  readonly task: string;
  readonly stage: string;
  readonly kind: string;
  readonly seat: string;
  readonly role: string | null;
  readonly lead: boolean;
  leadBinding?: {
    environmentId: string;
    threadId: string;
    commandId: string;
    childThreadId: string | null;
  };
  readonly leadCandidate?: string | null;
  readonly access: "full" | "workspace" | "read-only";
  readonly contract: string;
  readonly participants?: ReadonlyArray<{
    seat: string;
    role: string | null;
    harness: string;
    model: string | null;
  }>;
  readonly worktree: string;
  readonly harness: string;
  readonly model: string | null;
  readonly prompt: string;
  state: string;
  owner: string | null;
  native: Record<string, string | null> | null;
  cancelRequested: boolean;
  result: Record<string, unknown> | null;
}

const TERMINAL_ATTEMPT = ["completed", "failed", "cancelled", "interrupted"];

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

const ENVIRONMENT_PART = /^[^\s\p{C}/]{1,256}$/u;
const THREAD_PART = /^[^\s\p{C}]{1,1024}$/u;
const LEASE_MS = 120_000;
const CLOSED = ["completed", "closed", "rejected", "cancelled"];

const refused = (status: number, error: string, details: Record<string, unknown> = {}): Answer => ({
  status,
  body: { error, ...details },
});
const sameTarget = (
  a: { environmentId: string; threadId: string } | null,
  b: { environmentId: string; threadId: string } | null,
) => a !== null && b !== null && a.environmentId === b.environmentId && a.threadId === b.threadId;

export function scratchEngine(
  options: {
    readonly key?: string;
    readonly cap?: number;
    /** `false` models an engine before slice 2: no card carries `boardThread`. */
    readonly servesLink?: boolean;
    /** `false` models an engine before slice 5: no conversation mirror and no steer queue. */
    readonly servesConversation?: boolean;
    /**
     * `true` models the engine after its source-scoped amendment (spec 6a): activity keyed by
     * `(task, setBy, seq)`, and a detail that serves `sourceScoped` and `sourceFloors`. Default is
     * the legacy engine, which keys by `(task, seq)` and serves neither.
     */
    readonly sourceScoped?: boolean;
    /** `false` models an engine before slice L2: no related threads and no routes for them. */
    readonly servesRelated?: boolean;
    /**
     * Set, the engine serves `/api/health` advertising lead execution this way and a board
     * execution read with `boardMode`. Unset models the default: neither route is served.
     */
    readonly leadExecution?: boolean;
    readonly boardMode?: "engine" | "t3" | null;
  } = {},
) {
  const key = options.key ?? "scratch approval passphrase";
  const tasks = new Map<string, ScratchTask>();
  const links = new Map<string, ScratchLink>();
  /** Each task's related threads by key, in the order they were first set (lib/related-threads.mjs). */
  const related = new Map<string, Map<string, ScratchRelated>>();
  const servesRelated = options.servesRelated !== false;
  const leases = new Map<string, Lease>();
  /** Each task's thread heartbeat (slice S2): the board thread it renewed, by the engine clock. */
  const beats = new Map<string, { environmentId: string; threadId: string; at: number }>();
  const events: Array<{ kind: string; task: string; data: unknown }> = [];
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  const sets = new Map<string, { path: string | null }>();
  const activity = new Map<string, Array<Activity>>();
  const steers: Array<ScratchSteer & { readonly task: string }> = [];
  /** Every steer the run under way took, as the engine's steer route records it (slice E1). */
  const steered: Array<{
    task: string;
    text: string;
    by: string;
    from: string;
    ref: string | null;
  }> = [];
  /** Requests whose path matches are lost on the way, once each, as a dropped connection. */
  const drops: Array<RegExp> = [];
  /** Requests whose path matches are answered with this instead, once each, before routing. */
  const answers: Array<{ readonly path: RegExp; readonly answer: Answer }> = [];
  const attempts = new Map<string, ScratchAttempt>();
  const attestations: Array<Record<string, unknown>> = [];
  let teams: unknown = [];
  let clock = Date.parse("2026-11-22T10:00:00.000Z");
  let holderSeq = 0;
  let down = false;
  let sourceScoped = options.sourceScoped === true;
  /** Link writes the engine is answering now, and the most it ever answered at once. */
  const linkWrites = { inFlight: 0, most: 0 };
  /** Approval keys the engine is checking now; past two at once it refuses with 403, as approval.mjs does. */
  const keyChecks = { inFlight: 0, most: 0, refused: 0 };
  /** Runs once, just before the next link write is admitted: another writer getting in first. */
  let beforeNextPut: (() => void) | null = null;
  /** Runs once, just before the next task detail is answered: the task changing mid-pass. */
  let beforeNextDetail: (() => void) | null = null;

  const live = () => {
    for (const [task, lease] of leases) {
      if (clock - lease.heartbeat > LEASE_MS) leases.delete(task);
    }
    return leases;
  };
  const conversing = options.servesLink !== false && options.servesConversation !== false;
  const cardOf = (task: ScratchTask) => ({
    id: task.id,
    number: task.number,
    title: task.title,
    team: task.team,
    set: task.set,
    lane: task.lane,
    state: task.state,
    submitted: task.submitted ? "2026-11-22T09:00:00.000Z" : null,
    held: task.held,
    run: task.run ?? null,
    hold: task.hold ?? null,
    ...(task.seatModels === undefined ? {} : { seatModels: task.seatModels }),
    ...(options.servesLink === false ? {} : { boardThread: links.get(task.id) ?? null }),
    ...(servesRelated ? { relatedThreads: [...(related.get(task.id)?.values() ?? [])] } : {}),
    ...(conversing ? { conversation: mirrorOf(task.id), steers: steerCounts(task.id) } : {}),
    ...task.served,
  });
  /** Each source's highest seq; a row below its source's floor is superseded. */
  const floorsOf = (rows: ReadonlyArray<Activity>) => {
    const floors = new Map<string, number>();
    for (const row of rows) floors.set(row.setBy, Math.max(floors.get(row.setBy) ?? -1, row.seq));
    return floors;
  };
  const mirrorOf = (id: string) => {
    const rows = activity.get(id) ?? [];
    if (rows.length === 0) return null;
    // Scoped: the last-arrived row that stands. Legacy: the highest seq, whoever sent it.
    const floors = floorsOf(rows);
    const top = sourceScoped
      ? rows.findLast((row) => row.seq === floors.get(row.setBy))!
      : rows.reduce((a, b) => (b.seq > a.seq ? b : a));
    return { count: rows.length, lastAt: top.at, lastKind: top.kind, lastExcerpt: top.excerpt };
  };
  /** The task detail's conversation: the legacy object, or the scoped one, never null. */
  const detailConversationOf = (id: string) => {
    const rows = activity.get(id) ?? [];
    if (!sourceScoped)
      return (
        mirrorOf(id) && {
          ...mirrorOf(id),
          latest: rows.toSorted((a, b) => b.seq - a.seq).slice(0, 10),
        }
      );
    const floors = floorsOf(rows);
    return {
      ...(mirrorOf(id) ?? { count: 0, lastAt: null, lastKind: null, lastExcerpt: null }),
      sourceScoped: true,
      sourceFloors: Object.fromEntries(floors),
      latest: rows
        .filter((row) => row.seq === floors.get(row.setBy))
        .toReversed()
        .slice(0, 10),
    };
  };
  const steersOf = (id: string) =>
    steers
      .filter((steer) => steer.task === id)
      .toReversed()
      .map(({ task: _task, ...steer }) => steer);
  const steerCounts = (id: string) => {
    const counts = { pending: 0, delivered: 0, failed: 0 };
    for (const steer of steersOf(id)) counts[steer.state] += 1;
    return counts;
  };

  const ingest = (id: string, body: Record<string, unknown>): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, `no task ${id}`, { code: "not-found", task: null });
    const invalid = (field: string) =>
      refused(400, `bad ${field}`, { code: "invalid-field", field });
    if (typeof body.at !== "string" || Number.isNaN(Date.parse(body.at))) return invalid("at");
    if (!["message", "steer", "summary"].includes(body.kind as string)) return invalid("kind");
    if (typeof body.excerpt === "string" && [...body.excerpt].length > 200)
      return invalid("excerpt");
    if (!Number.isSafeInteger(body.seq) || (body.seq as number) < 0) return invalid("seq");
    if (typeof body.setBy !== "string" || !ENVIRONMENT_PART.test(body.setBy))
      return invalid("setBy");
    const rows = activity.get(id) ?? [];
    activity.set(id, rows);
    if (rows.some((row) => row.seq === body.seq && (!sourceScoped || row.setBy === body.setBy)))
      return { status: 200, body: { task: id, conversation: mirrorOf(id), unchanged: true } };
    const row = {
      seq: body.seq as number,
      at: body.at,
      kind: body.kind as string,
      excerpt: typeof body.excerpt === "string" ? body.excerpt : null,
      setBy: body.setBy,
    };
    rows.push(row);
    events.push({ kind: "task.conversation-activity", task: id, data: { activity: row } });
    return { status: 200, body: { task: id, conversation: mirrorOf(id) } };
  };

  const settle = (id: string, steerId: number, how: string, body: Record<string, unknown>) => {
    const task = tasks.get(id);
    if (!task) return refused(404, `no task ${id}`, { code: "not-found", task: null });
    const steer = steers.find((item) => item.id === steerId && item.task === id);
    if (!steer) return refused(404, `no steer ${steerId}`, { code: "not-found", steer: null });
    const reason = how === "failed" ? String(body.reason ?? "").trim() : null;
    if (how === "failed" && !reason)
      return refused(400, "say why", { code: "invalid-field", field: "reason" });
    if (steer.state !== "pending" && steer.state !== how)
      return refused(409, `steer ${steerId} is already ${steer.state}`, { code: "conflict" });
    if (steer.state === how) return { status: 200, body: { task: id, steer, unchanged: true } };
    steer.state = how as ScratchSteer["state"];
    steer.failure = reason;
    events.push({ kind: `task.steer-${how}`, task: id, data: { steer: steerId } });
    return { status: 200, body: { task: id, steer } };
  };

  const putLink = (id: string, body: Record<string, unknown>): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, `no task ${id.slice(0, 40)}`, { code: "not-found", task: null });
    const invalid = (field: string, error: string) =>
      refused(400, error, { code: "invalid-field", field });
    const { environmentId, threadId, setBy, expect } = body;
    if (typeof environmentId !== "string" || !ENVIRONMENT_PART.test(environmentId))
      return invalid(
        "environmentId",
        "environmentId is 1-256 characters without whitespace, control characters or /",
      );
    if (typeof threadId !== "string" || !THREAD_PART.test(threadId))
      return invalid(
        "threadId",
        "threadId is 1-1024 characters without whitespace or control characters; / : and % are allowed",
      );
    if (typeof setBy !== "string" || !ENVIRONMENT_PART.test(setBy))
      return invalid("setBy", "setBy names the T3 environment that writes the link");
    let believed: { environmentId: string; threadId: string } | null = null;
    const expectsNone = expect === null;
    if (expect !== undefined && !expectsNone) {
      const value = expect as Record<string, unknown>;
      if (
        typeof expect !== "object" ||
        Array.isArray(expect) ||
        typeof value.environmentId !== "string" ||
        typeof value.threadId !== "string"
      )
        return invalid(
          "expect",
          "expect is the link believed current: null, or { environmentId, threadId }",
        );
      believed = { environmentId: value.environmentId, threadId: value.threadId };
    }
    const previous = links.get(id) ?? null;
    if (expectsNone && previous)
      return refused(409, "a board thread is set; the caller believed none was", {
        code: "conflict",
        current: previous,
        expect: null,
      });
    if (believed && !sameTarget(believed, previous))
      return refused(409, "the board thread changed since the caller read it", {
        code: "conflict",
        current: previous,
        expect: believed,
      });
    if (previous && sameTarget(previous, { environmentId, threadId }))
      return {
        status: 200,
        body: { task: id, number: task.number, boardThread: previous, unchanged: true },
      };
    const boardThread = {
      environmentId,
      threadId,
      setBy,
      setAt: DateTime.formatIso(DateTime.makeUnsafe(clock)),
    };
    links.set(id, boardThread);
    events.push({ kind: "task.board-thread-set", task: id, data: { previous, boardThread } });
    return { status: 200, body: { task: id, number: task.number, boardThread } };
  };

  /** The thread heartbeat route (slice S2): only the task's current board thread renews it. */
  const ackLink = (id: string, body: Record<string, unknown>): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, `no task ${id.slice(0, 40)}`, { code: "not-found", task: null });
    const { environmentId, threadId, setBy } = body;
    if (
      typeof environmentId !== "string" ||
      !ENVIRONMENT_PART.test(environmentId) ||
      typeof threadId !== "string" ||
      !THREAD_PART.test(threadId) ||
      typeof setBy !== "string" ||
      !ENVIRONMENT_PART.test(setBy)
    )
      return refused(400, "a heartbeat reads as { environmentId, threadId, setBy }", {
        code: "invalid-field",
      });
    const boardThread = links.get(id) ?? null;
    if (!sameTarget(boardThread, { environmentId, threadId }))
      return refused(409, "this conversation is not the task's board thread", {
        code: "conflict",
        current: boardThread,
      });
    beats.set(id, { environmentId, threadId, at: clock });
    return {
      status: 200,
      body: {
        task: id,
        number: task.number,
        boardThread,
        heartbeat: DateTime.formatIso(DateTime.makeUnsafe(clock)),
        heartbeatMs: LEASE_MS,
      },
    };
  };

  const putRelated = (id: string, relatedKey: string, body: Record<string, unknown>): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, `no task ${id.slice(0, 40)}`, { code: "not-found", task: null });
    const { environmentId, threadId, role, setBy } = body;
    if (
      typeof environmentId !== "string" ||
      !ENVIRONMENT_PART.test(environmentId) ||
      typeof threadId !== "string" ||
      !THREAD_PART.test(threadId) ||
      (role !== "side" && role !== "linked") ||
      typeof setBy !== "string" ||
      !ENVIRONMENT_PART.test(setBy)
    )
      return refused(400, "a related thread reads as { environmentId, threadId, role, setBy }", {
        code: "invalid-field",
      });
    const target = { environmentId, threadId };
    if (sameTarget(links.get(id) ?? null, target))
      return refused(400, "this is the task's own board thread", { code: "board-thread" });
    const rows = related.get(id) ?? new Map<string, ScratchRelated>();
    const elsewhere = [...rows.values()].find(
      (link) => link.key !== relatedKey && sameTarget(link, target),
    );
    if (elsewhere) return refused(409, "already related", { code: "conflict", current: elsewhere });
    const previous = rows.get(relatedKey) ?? null;
    if (
      previous &&
      sameTarget(previous, target) &&
      previous.role === role &&
      previous.setBy === setBy
    )
      return {
        status: 200,
        body: { task: id, number: task.number, relatedThread: previous, unchanged: true },
      };
    const relatedThread = {
      key: relatedKey,
      environmentId,
      threadId,
      role,
      setBy,
      setAt: DateTime.formatIso(DateTime.makeUnsafe(clock)),
    } as const;
    rows.set(relatedKey, relatedThread);
    related.set(id, rows);
    events.push({ kind: "task.related-thread-set", task: id, data: { previous, relatedThread } });
    return { status: 200, body: { task: id, number: task.number, relatedThread } };
  };

  const clearRelated = (id: string, relatedKey: string, body: Record<string, unknown>): Answer => {
    if (!tasks.has(id))
      return refused(404, `no task ${id.slice(0, 40)}`, { code: "not-found", task: null });
    const previous = related.get(id)?.get(relatedKey) ?? null;
    if (previous) {
      related.get(id)!.delete(relatedKey);
      events.push({
        kind: "task.related-thread-cleared",
        task: id,
        data: { previous, by: body.setBy },
      });
    }
    return { status: 204, body: null };
  };

  const clearLink = (id: string): Answer => {
    if (!tasks.has(id))
      return refused(404, `no task ${id.slice(0, 40)}`, { code: "not-found", task: null });
    const previous = links.get(id) ?? null;
    if (previous) {
      links.delete(id);
      events.push({ kind: "task.board-thread-cleared", task: id, data: { previous } });
    }
    return { status: 204, body: null };
  };

  const claim = (id: string, body: Record<string, unknown>): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, "no such task");
    if (typeof body.origin !== "string" || !body.origin.trim())
      return refused(400, "name the thread origin the claim is made from");
    if (!task.submitted)
      return refused(409, `#${task.number} is not submitted; only submitted work is claimed`);
    if (task.state === "moving" || task.state === "moved")
      return refused(409, `#${task.number} moved to another machine; it is claimed there`);
    if (CLOSED.includes(task.state))
      return refused(409, `#${task.number} is ${task.state}; finished work is not claimed`);
    if (task.held) return refused(409, `#${task.number} is paused; resume it before it is claimed`);
    const held = live().get(id);
    if (held) return refused(409, `#${task.number} is already claimed by ${held.origin}`);
    const cap = options.cap ?? 4;
    if (live().size >= cap)
      return refused(409, `the task cap is reached: ${live().size} of ${cap} slots are taken`);
    const lease = { holder: `holder-${++holderSeq}`, origin: body.origin.trim(), heartbeat: clock };
    leases.set(id, lease);
    events.push({ kind: "orchestration.claimed", task: id, data: { origin: lease.origin } });
    return {
      status: 200,
      body: { claimed: true, task: id, holder: lease.holder, origin: lease.origin },
    };
  };
  const withLease = (
    id: string,
    body: Record<string, unknown>,
    then: (lease: Lease) => Answer,
  ): Answer => {
    const task = tasks.get(id);
    if (!task) return refused(404, "no such task");
    const lease = live().get(id);
    if (!lease) return refused(404, `no live lease holds #${task.number}`);
    if (body.holder !== lease.holder) return refused(409, "the lease holder does not match");
    return then(lease);
  };

  /** Attempts whose claim the engine refuses for want of a slot. */
  const claimRefusals = new Set<string>();
  /** The v2 rules of native-builds.mjs: owner, receipt and immutability. */
  const attemptAct = (id: string, action: string, body: Record<string, unknown>): Answer => {
    const record = attempts.get(id);
    if (!record) return refused(404, "No native build has this attempt id.");
    if (record.leadBinding && action === "complete" && body.reconciliation) {
      const proof = body.reconciliation as Record<string, unknown>;
      const binding = record.leadBinding;
      const rejection = proof.rejection as Record<string, unknown> | undefined;
      if (
        body.key !== key ||
        !record.cancelRequested ||
        body.state !== "cancelled" ||
        body.text ||
        body.owner !== record.owner ||
        body.environmentId !== binding.environmentId ||
        proof.commandId !== binding.commandId ||
        (record.lead
          ? body.threadId !== binding.threadId
          : body.childThreadId !== binding.childThreadId) ||
        (proof.outcome === "not-started"
          ? (record.native &&
              (record.lead ||
                record.native.runId != null ||
                body.threadId != null ||
                record.native.childThreadId !== binding.childThreadId ||
                rejection?.status !== "rejected" ||
                rejection.threadId !== binding.threadId ||
                rejection.commandId !== binding.commandId ||
                rejection.commandType !== "delegated_task.request")) ||
            proof.dispatchFenced !== true ||
            body.runId !== undefined
          : proof.outcome !== "terminated" ||
            !body.runId ||
            !proof.status ||
            (record.native?.runId && body.runId !== record.native.runId))
      )
        return refused(409, "Unverified reconciliation");
      record.state = "cancelled";
      record.result = { text: "" };
      return { status: 200, body: record };
    }
    if (record.leadCandidate !== undefined) {
      const lease = live().get(record.task);
      if (
        !lease ||
        record.cancelRequested ||
        body.holder !== lease.holder ||
        (action === "claim" && record.owner && !record.native)
      )
        return refused(409, "The current lead must authorize this assignment.");
    }
    if (action === "claim") {
      // No slot under the engine's limits: the claim is refused, and the step waits on.
      if (!record.owner && claimRefusals.has(id))
        return refused(409, "no slot is free: the host's QA limit is reached", {
          code: "conflict",
          limit: "qa",
        });
      if (typeof body.owner !== "string" || !body.owner.trim())
        return refused(400, "A native coordinator identity is required.");
      if (body.worktree !== record.worktree)
        return refused(400, "Attach the native coordinator to this build's existing worktree.");
      if (record.owner && record.owner !== body.owner)
        return refused(409, "This native attempt already has a coordinator.");
      if (!TERMINAL_ATTEMPT.includes(record.state)) {
        if (record.leadCandidate !== undefined) {
          const link = links.get(record.task);
          if (!link || body.owner !== "t3-board:" + link.environmentId)
            return refused(409, "Wrong environment.");
          const commandId = record.lead
            ? `message:board-brief:${id}:dispatch`
            : `board-stage:${link.threadId}:${id}:seat`;
          record.leadBinding = {
            environmentId: link.environmentId,
            threadId: link.threadId,
            commandId,
            childThreadId: record.lead
              ? null
              : "thread:delegated-task:" + encodeURIComponent(commandId),
          };
        }
        record.owner = body.owner;
        record.state = "claimed";
        events.push({ kind: "native.claimed", task: record.task, data: { attempt: id } });
      }
      return { status: 200, body: record };
    }
    if (!record.owner || record.owner !== body.owner)
      return refused(409, "This native attempt belongs to another coordinator.");
    if (action === "attach") {
      if (typeof body.environmentId !== "string")
        return refused(400, "A native attempt receipt names the T3 environment it runs in.");
      const native = record.lead
        ? typeof body.threadId === "string"
          ? {
              environmentId: body.environmentId,
              threadId: body.threadId,
              runId: typeof body.runId === "string" ? body.runId : null,
            }
          : null
        : typeof body.childThreadId === "string"
          ? { environmentId: body.environmentId, childThreadId: body.childThreadId }
          : null;
      if (native === null) return refused(400, "The native attempt receipt is incomplete.");
      if (record.native && JSON.stringify(record.native) !== JSON.stringify(native))
        return refused(400, "A native attempt cannot change its thread.");
      if (!record.native)
        events.push({ kind: "native.attached", task: record.task, data: { attempt: id, native } });
      record.native = native;
      return { status: 200, body: record };
    }
    const thread = record.lead ? record.native?.threadId : record.native?.childThreadId;
    const given = record.lead ? body.threadId : body.childThreadId;
    if (!record.native || !thread || given !== thread)
      return refused(400, "Native completion does not match the attached thread.");
    if (!TERMINAL_ATTEMPT.includes(body.state as string) || typeof body.text !== "string")
      return refused(400, "Invalid native terminal result.");
    if (TERMINAL_ATTEMPT.includes(record.state)) {
      if (record.state !== body.state || record.result?.text !== body.text)
        return refused(400, "Native terminal results are immutable.");
      return { status: 200, body: record };
    }
    const contributions = (body.contributions ?? []) as ReadonlyArray<Record<string, unknown>>;
    if (contributions.length > 0 && record.kind !== "team-plan")
      return refused(400, "Only a team plan carries contributions.");
    const seats = new Set((record.participants ?? []).map((item) => item.seat));
    if (contributions.some((item) => !seats.has(item.seat as string)))
      return refused(400, "Each contribution names a participant of the team plan.");
    record.state = body.state as string;
    record.result = {
      text: body.text,
      reason: body.reason ?? null,
      contributions,
      model: body.model ?? null,
      harness: body.harness ?? null,
    };
    events.push({ kind: "native.completed", task: record.task, data: { attempt: id } });
    return { status: 200, body: record };
  };

  const handle = (
    method: string,
    pathname: string,
    raw: unknown,
    search: URLSearchParams = new URLSearchParams(),
  ): Answer => {
    const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    requests.push({ method, path: pathname, body: raw });
    const forced = answers.findIndex((entry) => entry.path.test(pathname));
    if (forced >= 0) return answers.splice(forced, 1)[0]!.answer;
    if (options.leadExecution !== undefined && method === "GET") {
      if (pathname === "/api/health")
        return {
          status: 200,
          body: {
            ok: true,
            capabilities: { launcherLifecycle: true, leadExecution: options.leadExecution },
          },
        };
      const board = /^\/api\/boards\/([^/]+)\/execution$/.exec(pathname);
      if (board) {
        const mode = options.boardMode ?? null;
        return {
          status: 200,
          body: {
            board: board[1],
            entry: mode && { mode, by: "Sam", since: "2026-12-01T00:00:00.000Z" },
          },
        };
      }
    }
    if (method === "GET" && pathname === "/api/native-builds") {
      const pending = [...attempts.values()]
        .filter((record) => !TERMINAL_ATTEMPT.includes(record.state))
        .map(({ prompt: _prompt, ...record }) => record);
      // Version 1 is what coordinators decode; v2 records are listed with ?version=2 only.
      return search.get("version") === "2"
        ? { status: 200, body: { version: 2, access: ["full", "read-only"], pending } }
        : { status: 200, body: { version: 1, enabled: false, access: ["full"], pending: [] } };
    }
    const attempt = /^\/api\/native-builds\/(att-[\w-]+)(?:\/(claim|attach|complete))?$/.exec(
      pathname,
    );
    if (attempt && method === "GET" && attempt[2] === undefined) {
      const record = attempts.get(attempt[1]!);
      return record ? { status: 200, body: record } : refused(404, "No native build here.");
    }
    if (attempt && method === "POST" && attempt[2] !== undefined)
      return attemptAct(attempt[1]!, attempt[2], body);
    const attest = /^\/api\/runs\/([\w-]+)\/seat-attestations$/.exec(pathname);
    if (attest && method === "POST") {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      const attestation = {
        environmentId: body.environmentId,
        threadId: body.threadId,
        run: attest[1],
        seat: body.seat,
        model: body.model,
        harness: body.harness ?? null,
        setBy: body.setBy,
      };
      attestations.push(attestation);
      events.push({ kind: "run.seat-attested", task: "", data: attestation });
      return { status: 200, body: { attestation } };
    }
    if (method === "GET" && pathname === "/api/lanes") {
      // A task that moved away has no lane and is on no board; one on its way keeps its lane.
      const cards = [...tasks.values()].filter((task) => task.state !== "moved").map(cardOf);
      return {
        status: 200,
        body: {
          lanes: [...new Set(cards.map((card) => card.lane))].map((lane) => ({
            lane,
            title: lane,
            cards: cards.filter((card) => card.lane === lane),
          })),
          sets: [...sets].map(([id, target]) => ({ id, target })),
        },
      };
    }
    if (method === "GET" && pathname === "/api/teams") return { status: 200, body: teams };
    const detail = /^\/api\/tasks\/([\w-]+)$/.exec(pathname);
    if (method === "GET" && detail) {
      const run = beforeNextDetail;
      beforeNextDetail = null;
      run?.();
      const task = tasks.get(detail[1]!);
      // `thread` keeps meaning the task id; the conversation is only ever `boardThread`. A moved
      // task is still answered for, with its state and no lane.
      return task
        ? {
            status: 200,
            body: {
              ...cardOf(task),
              body: "Complete the task.",
              acceptance: [],
              ...(task.seatModels === undefined
                ? {}
                : {
                    roster: Array.isArray(teams)
                      ? teams.find((team) => team.team === task.team)?.seats
                      : [],
                  }),
              ...(task.state === "moved" ? { lane: null } : {}),
              thread: task.id,
              source: null,
              ...(conversing
                ? {
                    conversation: detailConversationOf(task.id),
                    steers: steersOf(task.id),
                  }
                : {}),
            },
          }
        : refused(404, `no task ${detail[1]}`);
    }
    // The moved guard of every task write, which runs before the key is looked at.
    const touched =
      method !== "GET" ? /^\/api\/(tasks|runs|threads)\/([\w-]+)\/(?!moved$)/.exec(pathname) : null;
    const guarded = touched ? tasks.get(touched[2]!) : undefined;
    if (guarded?.state === "moving")
      return refused(
        409,
        `#${guarded.number} is on its way to another machine; it takes no work until that is settled`,
        { code: "moved" },
      );
    if (guarded?.state === "moved")
      return refused(409, `#${guarded.number} moved to another machine; it is worked there now`, {
        code: "moved",
      });
    const link = /^\/api\/tasks\/([\w-]+)\/board-thread$/.exec(pathname);
    if (link && (method === "PUT" || method === "DELETE")) {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      if (method === "DELETE") return clearLink(link[1]!);
      const before = beforeNextPut;
      beforeNextPut = null;
      before?.();
      return putLink(link[1]!, body);
    }
    const ack = /^\/api\/tasks\/([\w-]+)\/board-thread\/ack$/.exec(pathname);
    if (ack && method === "POST") {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      return ackLink(ack[1]!, body);
    }
    const relatedRoute = servesRelated
      ? /^\/api\/tasks\/([\w-]+)\/threads\/([\w-]{1,80})$/.exec(pathname)
      : null;
    if (relatedRoute && (method === "PUT" || method === "DELETE")) {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      return method === "DELETE"
        ? clearRelated(relatedRoute[1]!, relatedRoute[2]!, body)
        : putRelated(relatedRoute[1]!, relatedRoute[2]!, body);
    }
    const keyed = conversing
      ? /^\/api\/tasks\/([\w-]+)\/(activity|steers\/(\d+)\/(delivered|failed))$/.exec(pathname)
      : null;
    if (keyed && method === "POST") {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      return keyed[2] === "activity"
        ? ingest(keyed[1]!, body)
        : settle(keyed[1]!, Number(keyed[3]), keyed[4]!, body);
    }
    // A person's keyed decision, as a client relays it through `act` (an approval dialog).
    const decision = /^\/api\/tasks\/([\w-]+)\/approve$/.exec(pathname);
    if (decision && method === "POST") {
      if (body.key !== key)
        return refused(403, "the approval key is wrong or missing", { code: "refused" });
      return { status: 200, body: { task: decision[1], approved: true } };
    }
    const steerRoute = /^\/api\/tasks\/([\w-]+)\/steer$/.exec(pathname);
    if (steerRoute && method === "POST") {
      const task = tasks.get(steerRoute[1]!);
      if (!task) return refused(404, `no task ${steerRoute[1]}`, { code: "not-found" });
      const from = body.from ?? "board";
      if (from !== "board" && from !== "thread")
        return refused(400, "from is board or thread", { code: "invalid-field", field: "from" });
      if (["approved", "pr-open", "merged", "rejected", "closed"].includes(task.state))
        return refused(409, `this task is ${task.state}; there is no run to steer`);
      if (!task.run) return refused(409, "no run is under way on this task");
      const text = String(body.text ?? "").trim();
      // A repeated `ref` is answered as the first steer and never applied again.
      const ref = typeof body.ref === "string" ? body.ref : null;
      if (ref !== null && steered.some((entry) => entry.task === task.id && entry.ref === ref))
        return { status: 200, body: { task: task.id } };
      steered.push({ task: task.id, text, by: String(body.by ?? ""), from, ref });
      // A steer typed in the thread is already there: it is never queued back to it.
      if (from === "board")
        steers.push({
          id: steers.length + 1,
          task: task.id,
          author: String(body.by ?? ""),
          text,
          state: "pending",
          failure: null,
        });
      return { status: 200, body: { task: task.id } };
    }
    const lease = /^\/api\/orchestration\/tasks\/([\w-]+)\/(claim|ack|release)$/.exec(pathname);
    if (lease && method === "POST") {
      const id = lease[1]!;
      if (lease[2] === "claim") return claim(id, body);
      if (lease[2] === "ack")
        return withLease(id, body, (held) => {
          held.heartbeat = clock;
          return { status: 200, body: { renewed: true, task: id } };
        });
      return withLease(id, body, () => {
        leases.delete(id);
        return { status: 200, body: { released: true, task: id } };
      });
    }
    return refused(404, `no route ${method} ${pathname}`);
  };

  return {
    key,
    events,
    requests,
    handle,
    claimRefusals,
    addTask(task: Partial<ScratchTask> & Pick<ScratchTask, "id">) {
      const added: ScratchTask = {
        number: 1000 + tasks.size,
        title: `Task ${task.id}`,
        team: "development",
        set: "work",
        lane: "implementation",
        state: "running",
        submitted: true,
        held: false,
        ...task,
      };
      tasks.set(added.id, added);
      return added;
    },
    task: (id: string) => tasks.get(id)!,
    attempts,
    attestations,
    /** A step the engine queues for T3, as develop() queues it under "t3" execution. */
    queueAttempt: (
      attempt: Pick<ScratchAttempt, "id" | "task" | "stage" | "kind" | "seat"> &
        Partial<ScratchAttempt>,
    ) => {
      const record: ScratchAttempt = {
        version: 2,
        run: "run-1",
        role: null,
        lead: false,
        access: "full",
        contract: attempt.kind,
        worktree: "/work/run-1",
        harness: "claude",
        model: "claude-fable-5-1",
        prompt: `Do the ${attempt.kind} step.`,
        state: "queued",
        owner: null,
        native: null,
        cancelRequested: false,
        result: null,
        ...attempt,
      };
      attempts.set(record.id, record);
      return record;
    },
    /** The engine's cancel: an unclaimed step ends here, a claimed one is asked to stop. */
    cancelAttempt: (id: string) => {
      const record = attempts.get(id)!;
      record.cancelRequested = true;
      if (!record.owner) record.state = "cancelled";
    },
    removeTask: (id: string) => {
      tasks.delete(id);
      links.delete(id);
      leases.delete(id);
    },
    setBoard: (id: string, path: string | null) => sets.set(id, { path }),
    setTeams: (value: unknown) => {
      teams = value;
    },
    linkOf: (id: string) => links.get(id) ?? null,
    relatedOf: (id: string) => [...(related.get(id)?.values() ?? [])],
    /** Another writer's link, written as the engine would write it. */
    writeLink: (id: string, link: { environmentId: string; threadId: string; setBy: string }) =>
      putLink(id, link),
    leaseOf: (id: string) => live().get(id) ?? null,
    /** The task's thread heartbeat while it is live and its thread is still the link. */
    heartbeatOf: (id: string) => {
      const beat = beats.get(id);
      return beat && clock - beat.at <= LEASE_MS && sameTarget(beat, links.get(id) ?? null)
        ? beat
        : null;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    beforeNextPut: (run: () => void) => {
      beforeNextPut = run;
    },
    beforeNextDetail: (run: () => void) => {
      beforeNextDetail = run;
    },
    setDown: (value: boolean) => {
      down = value;
    },
    isDown: () => down,
    linkWrites,
    keyChecks,
    /** A person's steer, queued the way the engine's steer route queues it. */
    queueSteer: (task: string, text: string) => {
      const steer = {
        id: steers.length + 1,
        task,
        author: "Tevin",
        text,
        state: "pending" as const,
        failure: null,
      };
      steers.push(steer);
      return steer.id;
    },
    steer: (id: number) => steers.find((steer) => steer.id === id)!,
    steeredOf: (task: string) => steered.filter((entry) => entry.task === task),
    activityOf: (task: string) => activity.get(task) ?? [],
    /** Another source's ingest, as its own server would send it. */
    ingestFrom: (task: string, row: { seq: number; setBy: string; kind?: string }) =>
      ingest(task, { at: "2026-11-23T00:00:00.000Z", kind: "message", ...row }),
    /** The engine installed, or rolled back, between two passes of one running server. */
    setSourceScoped: (value: boolean) => {
      sourceScoped = value;
    },
    dropNext: (path: RegExp) => {
      drops.push(path);
    },
    /** The next request to `path` is answered so, as a failing engine would answer it. */
    answerNext: (path: RegExp, status: number, body: unknown) => {
      answers.push({ path, answer: { status, body } });
    },
    /** Whether this request is lost on the way: true once for each drop that matches it. */
    drops: (path: string) => {
      const at = drops.findIndex((drop) => drop.test(path));
      if (at < 0) return false;
      drops.splice(at, 1);
      return true;
    },
  };
}

export type ScratchEngine = ReturnType<typeof scratchEngine>;

/** The scratch engine behind the HTTP client the delivery service uses for the real one. */
export const scratchEngineHttp = (engine: ScratchEngine) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.suspend(() => {
        const url = new URL(request.url);
        if (engine.isDown() || engine.drops(url.pathname))
          return Effect.fail(new Error("connection refused") as never);
        const body =
          request.body._tag === "Uint8Array"
            ? decodeJson(new TextDecoder().decode(request.body.body))
            : undefined;
        const answer = () => {
          const { status, body: answered } = engine.handle(
            request.method,
            url.pathname,
            body,
            url.searchParams,
          );
          return HttpClientResponse.fromWeb(
            request,
            status === 204
              ? new Response(null, { status: 204 })
              : Response.json(answered, { status }),
          );
        };
        const keyed = typeof body === "object" && body !== null && "key" in body;
        if (request.method !== "PUT" && !keyed) return Effect.sync(answer);
        const put = request.method === "PUT";
        // A keyed write or a link write takes a turn of the scheduler, so two sent at once would be
        // seen together.
        if (put) engine.linkWrites.inFlight += 1;
        engine.linkWrites.most = Math.max(engine.linkWrites.most, engine.linkWrites.inFlight);
        if (keyed) engine.keyChecks.inFlight += 1;
        engine.keyChecks.most = Math.max(engine.keyChecks.most, engine.keyChecks.inFlight);
        const overCap = keyed && engine.keyChecks.inFlight > 2;
        return Effect.yieldNow.pipe(
          Effect.map(() => {
            if (!overCap) return answer();
            engine.keyChecks.refused += 1;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { error: "the approval key is wrong or missing", code: "refused" },
                { status: 403 },
              ),
            );
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (put) engine.linkWrites.inFlight -= 1;
              if (keyed) engine.keyChecks.inFlight -= 1;
            }),
          ),
        );
      }),
    ),
  );
