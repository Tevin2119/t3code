/**
 * The owner's serving controls for agents: a T3 checkout update, the engine's offered update, and
 * a board's execution mode. Each change previews, then acts on a named confirm of that preview.
 */
import {
  type CheckoutUpdateState,
  DeliveryEngineVersions,
  DeliveryError,
  deliveryLeadExecutionSupported,
  type DeliveryBoardExecutionMode,
  type DeliveryEngineLifecycleInput,
  type DeliveryServeResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CheckoutUpdate from "../checkoutUpdate/CheckoutUpdate.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as BoardAgentTools from "./BoardAgentTools.ts";
import * as Delivery from "./DeliveryService.ts";
import { approverName, makeDeliveryPreviews } from "./deliveryPreviews.ts";

type ServeAction = DeliveryServeResult["action"];
export type ServeInput = DeliveryEngineLifecycleInput & { readonly action: ServeAction };

/** Who asks: previews bind to `namespace`; a linked caller is refused everything. */
export interface ServeCaller {
  readonly namespace: string;
  readonly linked: boolean;
}

/** An MCP caller, as `serve` sees it. */
export const callerOf = (scope: McpInvocationContext.McpInvocationScope): ServeCaller => ({
  namespace: `mcp:${scope.requestNamespace}`,
  linked: McpInvocationContext.isLinkedDeliveryCaller(scope),
});

export class ServeUpdates extends Context.Service<
  ServeUpdates,
  {
    /**
     * `t3-update`, `engine-update` or `execution` for this caller. Without `confirm` it previews;
     * with `confirm`, its `dryRunToken` and `by` it acts on exactly what the preview showed.
     */
    readonly serve: (
      caller: ServeCaller,
      input: ServeInput,
    ) => Effect.Effect<DeliveryServeResult, DeliveryError>;
  }
>()("t3/delivery/ServeUpdates") {}

const invalid = (detail: string) => new DeliveryError({ reason: "invalid", detail });
const refused = (detail: string) => new DeliveryError({ reason: "refused", detail });
const decodeVersions = Schema.decodeUnknownOption(DeliveryEngineVersions);
const ENGINE_MODES: ReadonlyArray<DeliveryBoardExecutionMode> = ["engine", "t3", "lead"];
/** How long a lead request waits for the engine's health; no answer reads as unsupported. */
const LEAD_READ_WAIT = Duration.seconds(5);
const LEAD_UNSUPPORTED =
  "This engine does not advertise lead execution, so the board's mode was not changed. Choose engine or t3.";
const LEAD_UNREAD =
  "The engine's capabilities could not be read, so lead execution is treated as unsupported and the board's mode was not changed.";
const MODE_PLACE = { engine: "the engine", t3: "T3 threads", lead: "a lead" } as const;

/** How long a preview waits for the checkout supervisor to finish the check it asked for. */
const CHECK_WAIT = Duration.seconds(20);
/** How long a read waits for the supervisor's first state after the server started. */
const STATE_WAIT = Duration.seconds(5);

const result = (
  action: ServeAction,
  fields: Partial<Omit<DeliveryServeResult, "action">> &
    Pick<DeliveryServeResult, "state" | "note">,
): DeliveryServeResult => ({
  action,
  running: null,
  offered: null,
  board: null,
  mode: null,
  dryRunToken: null,
  id: null,
  ...fields,
});

const field = (body: unknown, name: string): unknown =>
  typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined;

const make = Effect.gen(function* () {
  const delivery = yield* Delivery.DeliveryService;
  const tools = yield* BoardAgentTools.BoardAgentTools;
  const checkout = yield* CheckoutUpdate.CheckoutUpdate;
  const previews = yield* makeDeliveryPreviews<string, DeliveryError>(invalid);

  const checkoutRefusal = (error: { readonly reason: string }) => refused(error.reason);
  const latestCheckout = checkout.states.pipe(
    Stream.runHead,
    Effect.timeoutOption(STATE_WAIT),
    Effect.map(Option.flatten),
    Effect.mapError(checkoutRefusal),
  );
  /**
   * Asks the supervisor to look now, and answers its state once that check has finished. A check
   * that fails or does not finish is refused: the old offer may be stale.
   */
  const checkedCheckout = Effect.gen(function* () {
    const before = yield* latestCheckout;
    yield* checkout.check.pipe(Effect.mapError(checkoutRefusal));
    const after = yield* checkout.states.pipe(
      Stream.filter(
        (state) =>
          state.phase !== "checking" &&
          (Option.isNone(before) || state.checkedAt !== before.value.checkedAt),
      ),
      Stream.runHead,
      Effect.timeoutOption(CHECK_WAIT),
      Effect.map(Option.flatten),
      Effect.mapError(checkoutRefusal),
    );
    if (Option.isNone(after))
      return yield* refused(
        "The checkout supervisor's check did not finish, so the offer may be stale. Try again shortly.",
      );
    if (after.value.checkProblem)
      return yield* refused(
        `${after.value.checkProblem} Nothing is offered until a check succeeds.`,
      );
    return after.value;
  });

  const engineVersions = delivery
    .read({ path: "/api/health" })
    .pipe(
      Effect.flatMap((response) =>
        Effect.fromOption(decodeVersions(field(response.body, "versions"))).pipe(
          Effect.mapError(() =>
            invalid("This engine does not report its versions. Update the engine launcher."),
          ),
        ),
      ),
    );

  const requireKey = delivery.boardApprovalKey.pipe(
    Effect.flatMap((key) =>
      key ? Effect.void : Effect.fail(refused(Delivery.NO_BOARD_APPROVAL_KEY)),
    ),
  );

  const t3Update = Effect.fn("ServeUpdates.t3Update")(function* (
    binding: string,
    input: ServeInput,
  ) {
    const action = "t3-update" as const;
    const describe = (state: CheckoutUpdateState) => ({
      running: state.running.commit,
      offered: state.available?.commit ?? null,
    });
    if (input.confirm !== true) {
      const state = yield* checkedCheckout;
      if (state.phase !== "idle" && state.phase !== "failed")
        return result(action, {
          ...describe(state),
          state: "busy",
          note: `An update is already ${state.phase}. Check again later.`,
        });
      if (state.available === null)
        return result(action, {
          ...describe(state),
          state: "current",
          note: "This T3 server already runs the newest commit of the branch it follows.",
        });
      return result(action, {
        ...describe(state),
        state: "preview",
        dryRunToken: yield* previews.preview(binding, state.available.commit),
        note: `Installs ${state.available.behind} newer commit(s): "${state.available.subject}". The server restarts into it; running turns continue afterwards. Resend with confirm: true, dryRunToken and by.`,
      });
    }
    const by = approverName(input.by);
    if (by === null) return yield* invalid("Supply the approving person's name in by.");
    const found = yield* latestCheckout;
    const offered = Option.getOrNull(Option.map(found, (state) => state.available?.commit ?? null));
    const shown = yield* previews.confirmed(input.dryRunToken, binding);
    if (Option.isNone(found) || offered !== shown)
      return yield* invalid("The offered T3 update changed since the preview. Preview again.");
    const answer = yield* checkout.startExpected(shown).pipe(Effect.mapError(checkoutRefusal));
    if (!answer.accepted)
      return yield* refused(answer.reason ?? "The checkout supervisor refused the update.");
    yield* Effect.logInfo("T3 checkout update started by an agent", {
      by,
      from: found.value.running.commit,
      to: offered,
    });
    return result(action, {
      ...describe(found.value),
      state: "accepted",
      note: "The checkout supervisor accepted it; not finished: it builds the commit and restarts into it. Running turns continue afterwards. Preview again later to see the new running commit.",
    });
  });

  const engineUpdate = Effect.fn("ServeUpdates.engineUpdate")(function* (
    binding: string,
    input: ServeInput,
  ) {
    const action = "engine-update" as const;
    const versions = yield* engineVersions;
    const running = versions.running?.commit ?? null;
    const offered = versions.updateAvailable ? (versions.available?.commit ?? null) : null;
    const phase = versions.update?.phase;
    if (input.confirm !== true) {
      yield* requireKey;
      if (phase === "draining" || phase === "snapshotting" || phase === "starting")
        return result(action, {
          running,
          offered,
          state: "busy",
          note: `An engine update is already ${phase}. Check again later.`,
        });
      if (offered === null)
        return result(action, {
          running,
          state: "current",
          note: versions.problem ?? "The engine runs the newest release offered on its channel.",
        });
      return result(action, {
        running,
        offered,
        state: "preview",
        dryRunToken: yield* previews.preview(binding, `${versions.channel} ${offered}`),
        note: `Installs ${offered} on the ${versions.channel} channel. Running seats pause while the engine restarts. Resend with confirm: true, dryRunToken and by.`,
      });
    }
    const by = approverName(input.by);
    if (by === null) return yield* invalid("Supply the approving person's name in by.");
    const shown = yield* previews.confirmed(input.dryRunToken, binding);
    if (offered === null || `${versions.channel} ${offered}` !== shown)
      return yield* invalid("The offered engine update changed since the preview. Preview again.");
    const receipt = yield* tools.engineControl({
      action: "update",
      commit: offered,
      channel: versions.channel,
    });
    yield* Effect.logInfo("Engine update started by an agent", { by, from: running, to: offered });
    return result(action, {
      running,
      offered,
      id: receipt.id,
      state: "accepted",
      note: "Accepted, not finished: the engine drains, then restarts into it. Preview again later to see the new running commit.",
    });
  });

  const readMode = Effect.fn("ServeUpdates.readMode")(function* (board: string) {
    const boards = yield* delivery.read({ path: "/api/boards" });
    const known =
      Array.isArray(boards.body) && boards.body.some((entry) => field(entry, "id") === board);
    if (!known) return yield* invalid(`No board ${board}. List them with delivery_board list.`);
    // Engines before a read route answer 404 here: the mode is then unreported, not "engine".
    const read = yield* delivery
      .read({ path: `/api/boards/${encodeURIComponent(board)}/execution` })
      .pipe(
        Effect.map((response) => BoardAgentTools.savedMode(response.body)),
        Effect.catchIf(
          (error) => error.reason === "refused" && error.status === 404,
          () => Effect.succeed(null),
        ),
      );
    return read;
  });

  // A lead request is refused unless this engine answers, in time, that it runs lead mode.
  const requireLead = Effect.fn("ServeUpdates.requireLead")(function* () {
    const read = yield* delivery.read({ path: "/api/health" }).pipe(
      Effect.map((response) => Option.some(deliveryLeadExecutionSupported(response.body))),
      Effect.timeoutOption(LEAD_READ_WAIT),
      Effect.map(Option.flatten),
      Effect.orElseSucceed(() => Option.none<boolean>()),
    );
    if (Option.isNone(read)) return yield* refused(LEAD_UNREAD);
    if (!read.value) return yield* refused(LEAD_UNSUPPORTED);
  });

  const execution = Effect.fn("ServeUpdates.execution")(function* (
    binding: string,
    input: ServeInput,
  ) {
    const action = "execution" as const;
    const board = input.board;
    if (board === undefined) return yield* invalid("Name the board.");
    if (input.mode !== undefined && !ENGINE_MODES.includes(input.mode))
      return yield* invalid("The execution mode is engine, t3 or lead.");
    const current = yield* readMode(board);
    const unreported = current === null ? " This engine does not report the current mode." : "";
    if (input.mode === undefined)
      return result(action, {
        board,
        mode: current,
        state: "read",
        note:
          current === null
            ? "This engine does not report a board's execution mode. Runs default to engine."
            : `Model steps on this board run in ${MODE_PLACE[current]}.${current === "lead" ? " A run the engine cannot take in lead mode records the mode it fell back to." : ""}`,
      });
    if (input.confirm !== true) {
      yield* requireKey;
      if (input.mode === "lead") yield* requireLead();
      if (current === input.mode)
        return result(action, { board, mode: current, state: "current", note: "Already set." });
      return result(action, {
        board,
        mode: input.mode,
        state: "preview",
        dryRunToken: yield* previews.preview(binding, input.mode),
        note: `Runs admitted from now on take ${input.mode}; runs in flight keep theirs.${unreported} Resend with confirm: true, dryRunToken and by.`,
      });
    }
    const by = approverName(input.by);
    if (by === null) return yield* invalid("Supply the approving person's name in by.");
    if ((yield* previews.confirmed(input.dryRunToken, binding)) !== input.mode)
      return yield* invalid("This confirm names another mode than its preview. Preview again.");
    const key = yield* delivery.boardApprovalKey;
    if (!key) return yield* refused(Delivery.NO_BOARD_APPROVAL_KEY);
    if (by.includes(key)) return yield* invalid("Supply the approving person's name in by.");
    // Support can be withdrawn between the preview and its confirm.
    if (input.mode === "lead") yield* requireLead();
    const saved = yield* delivery.setBoardExecution(board, { mode: input.mode, by, key });
    return result(action, {
      board,
      mode: BoardAgentTools.savedMode(saved.body) ?? input.mode,
      state: "done",
      note: "Saved. Runs admitted from now on take this mode.",
    });
  });

  return ServeUpdates.of({
    serve: Effect.fn("ServeUpdates.serve")(function* (caller, input) {
      if (caller.linked)
        return yield* refused("Only this environment's owner can update or switch what it serves.");
      // A confirm acts only on its own preview: same caller, action and board.
      const binding = `${caller.namespace}\u0000${input.action}\u0000${input.board ?? ""}`;
      switch (input.action) {
        case "t3-update":
          return yield* t3Update(binding, input);
        case "engine-update":
          return yield* engineUpdate(binding, input);
        case "execution":
          return yield* execution(binding, input);
      }
    }),
  });
});

export const layer = Layer.effect(ServeUpdates, make);

const turnedOff = () =>
  Effect.fail(new DeliveryError({ reason: "disabled", detail: "Delivery is turned off." }));

/** Inert service, for suites that only need the tool surface to resolve. */
export const layerTest = Layer.succeed(ServeUpdates, ServeUpdates.of({ serve: turnedOff }));
