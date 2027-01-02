import * as SessionStore from "../auth/SessionStore.ts";
import { mcpClientScopes } from "@t3tools/contracts/auth";
import { DeliveryError } from "@t3tools/contracts/delivery";
import { LinkedArrivalProofResult } from "@t3tools/contracts/linkedDelivery";
import { LINKED_HANDOFF_MCP_MAX_BYTES } from "@t3tools/contracts/linkedDelivery";
import { linkedHandoffPeerResult } from "@t3tools/contracts/linkedDelivery";
import { LinkedHandoffPeerResponses } from "@t3tools/contracts/linkedDelivery";
import { type LinkedHandoffPeerRequest } from "@t3tools/contracts/linkedDelivery";
import { DeliveryDiscoveryInput } from "@t3tools/contracts/deliveryDiscovery";
import { type DeliveryDiscoverySnapshot } from "@t3tools/contracts/deliveryDiscovery";
import { type LinkedDeliveryDiagnostic } from "@t3tools/contracts/linkedDelivery";
import { LinkedDeliveryRead } from "@t3tools/contracts/linkedDelivery";
import { LinkedDeliveryAction } from "@t3tools/contracts/linkedDelivery";
import { type LinkedDeliveryBoardsResult } from "@t3tools/contracts/linkedDelivery";
import { LINKED_ACTION_APPLIED } from "@t3tools/contracts/linkedDelivery";
import { LinkedDeliveryActionResult } from "@t3tools/contracts/linkedDelivery";
import { LinkedDeliveryResults } from "@t3tools/contracts/linkedDelivery";
import { linkedDeliveryResult } from "@t3tools/contracts/linkedDelivery";
import { type PeerLink } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
  type OrchestratorMcpEnvironmentLinksResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";

import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked, callerLinkOrigin } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as DeliveryService from "../delivery/DeliveryService.ts";
import { makeLinkedHandoffs, type LinkedHandoffs } from "../delivery/linkedHandoffs.ts";
import { linkedReturnPeer } from "../delivery/linkedReturn.ts";
import { emptyDiscovery, invalidDiscoveryCards } from "../delivery/deliveryDiscovery.ts";

type Scope = McpInvocationContext.McpInvocationScope;

type LinkedResult<A> = {
  readonly environmentId: EnvironmentId;
  readonly data: A | null;
  readonly diagnostic: LinkedDeliveryDiagnostic | null;
  readonly message?: string;
};

type LinkedRequest = LinkedDeliveryRead | LinkedDeliveryAction;
type LinkedOperation = LinkedRequest["operation"];
type LinkedResultData<K extends LinkedOperation> = (typeof LinkedDeliveryResults)[K]["Type"];
type LinkedTarget = {
  readonly peerEnvironmentId: EnvironmentId;
  readonly fresh?: boolean | undefined;
};
const noLinkedResult = (environmentId: EnvironmentId, diagnostic: LinkedDeliveryDiagnostic) => ({
  environmentId,
  data: null,
  diagnostic,
});

const linkedCacheKey = (link: PeerLink, request: LinkedRequest) =>
  JSON.stringify([link.environmentId, link.access, DateTime.formatIso(link.linkedAt), request]);

const isLinkedRequest = Schema.is(Schema.Union([LinkedDeliveryRead, LinkedDeliveryAction]));

const actionOperations = new Set<LinkedOperation>([
  "comment",
  "answer",
  "control",
  "steer",
  "take",
  "renew",
  "release",
]);
const cachedOperations = new Set<LinkedOperation>([
  "discover",
  "boards",
  "board",
  "search",
  "task",
  "messages",
  "timeline",
]);

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
const decodeLinkedAction = Schema.decodeUnknownOption(LinkedDeliveryActionResult);

export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    readonly listLinkedBoards: (input: {
      readonly fresh?: boolean | undefined;
    }) => Effect.Effect<typeof LinkedDeliveryBoardsResult.Type>;
    readonly linkedDelivery: <K extends LinkedOperation>(
      target: LinkedTarget,
      request: LinkedRequest & { readonly operation: K },
    ) => Effect.Effect<LinkedResult<LinkedResultData<K>>>;
    readonly bringLinkedTask: LinkedHandoffs["bring"];
    readonly sendLinkedTask: LinkedHandoffs["send"];
    readonly listLinkedHandoffs: LinkedHandoffs["list"];
    readonly retryLinkedHandoff: LinkedHandoffs["retry"];
    readonly receiveLinkedHandoff: (
      request: LinkedHandoffPeerRequest,
    ) => Effect.Effect<
      (typeof LinkedHandoffPeerResponses)[LinkedHandoffPeerRequest["operation"]]["Type"],
      DeliveryError,
      | DeliveryService.DeliveryService
      | McpInvocationContext.McpInvocationContext
      | ServerEnvironment.ServerEnvironment
    >;
    readonly linkedSendDestination: LinkedHandoffs["sendDestination"];
    readonly readLinkedAsAgent: (
      scope: Scope,
      target: LinkedTarget,
      request: LinkedDeliveryRead,
    ) => Effect.Effect<LinkedResult<LinkedResultData<LinkedDeliveryRead["operation"]>>>;
    /** Discovery keeps routing failures as bounded diagnostics, not peer-supplied error text. */
    readonly readDelivery: (
      scope: Scope,
      input: DeliveryDiscoveryInput,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<DeliveryDiscoverySnapshot, never, DeliveryService.DeliveryService>;
    /** `t3_thread_read` there. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there, only while the thread is under `captainClaimId` if given. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
      captainClaimId?: string,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

const isRuntimeMode = Schema.is(RuntimeMode);

/** Longer than the peer client's own retry of a safe call, about 45 seconds, so that decides. */
const READ_TIMEOUT = "60 seconds";

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const newId = random.uuidV4().pipe(Effect.orDie);
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    idempotent: boolean,
    headers?: { readonly questionCursor?: string; readonly captainClaimId?: string },
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    // A pending upload lives here, so it cannot go with the call.
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "A launch in a linked environment cannot carry attachments yet.",
      });
    }
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    return yield* peers.call({
      environmentId,
      tool: toolName,
      ...headers,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      success: success as Schema.Decoder<A>,
      idempotent,
    });
  });

  const linkedCache = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly until: number;
      readonly read: Effect.Effect<LinkedResult<LinkedResultData<LinkedOperation>>>;
    }
  >();
  const cacheLock = yield* Semaphore.make(1);
  const evictLinked = (environmentId: EnvironmentId) => {
    for (const [key, entry] of linkedCache) {
      if (entry.environmentId === environmentId) linkedCache.delete(key);
    }
  };

  const linkedDelivery = Effect.fn("PeerForwarding.linkedDelivery")(function* (
    target: LinkedTarget,
    request: LinkedRequest,
  ) {
    const { peerEnvironmentId: environmentId } = target;
    if (!isLinkedRequest(request)) return noLinkedResult(environmentId, "refused");
    if (links.disabled !== undefined) return noLinkedResult(environmentId, "not-linked");
    const stored = yield* links.get(environmentId).pipe(Effect.result);
    if (stored._tag === "Failure") return noLinkedResult(environmentId, "offline");
    if (Option.isNone(stored.success)) return noLinkedResult(environmentId, "not-linked");
    const link = stored.success.value;
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return noLinkedResult(environmentId, "unauthorized");
    }
    const action = actionOperations.has(request.operation);
    if (action && link.access === "read-only") return noLinkedResult(environmentId, "read-only");

    const options = {
      environmentId,
      tool: action ? "delivery_linked_act" : "delivery_linked_read",
      arguments: { request },
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      maxResponseBytes: 10 * 1024 * 1024,
    } as const;
    const readCall = Effect.suspend(() =>
      peers.call({
        ...options,
        success: linkedDeliveryResult(LinkedDeliveryResults[request.operation]),
        idempotent: true,
      }),
    );
    // The owner applied an action it answered without a diagnostic, so data this version cannot
    // read is reported as done rather than unsupported, which would invite a second attempt.
    const actCall = Effect.suspend(() =>
      peers.call({ ...options, success: linkedDeliveryResult(Schema.Unknown) }),
    ).pipe(
      Effect.map((result) =>
        Option.getOrElse(decodeLinkedAction(result), () => ({
          ...result,
          data: null,
          ...(result.diagnostic === null ? { message: LINKED_ACTION_APPLIED } : {}),
        })),
      ),
    );
    // A read outlasts the client's own bounded retry through a release swap there.
    const call = (action ? actCall : readCall).pipe(
      Effect.timeout(action ? "15 seconds" : READ_TIMEOUT),
      Effect.map((result) =>
        result.environmentId === environmentId
          ? result
          : noLinkedResult(environmentId, "environment-mismatch"),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          noLinkedResult(
            environmentId,
            error._tag !== "OrchestratorMcpFailure"
              ? "offline"
              : error.code === "capability_denied"
                ? "unauthorized"
                : error.code === "environment_mismatch"
                  ? "environment-mismatch"
                  : error.code === "response_too_large"
                    ? "response-too-large"
                    : error.code === "invalid_request"
                      ? "unsupported"
                      : "offline",
          ),
        ),
      ),
    );
    if (action) {
      evictLinked(environmentId);
      return yield* call.pipe(Effect.ensuring(Effect.sync(() => evictLinked(environmentId))));
    }
    if (!cachedOperations.has(request.operation)) return yield* call;
    const key = linkedCacheKey(link, request);
    const read = yield* cacheLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const existing = linkedCache.get(key);
        if (!target.fresh && existing !== undefined && existing.until > now) return existing.read;
        const shared = yield* Effect.cached(
          call.pipe(
            Effect.tap((result) =>
              Effect.sync(() => {
                if (result.diagnostic !== null && linkedCache.get(key)?.read === shared)
                  linkedCache.delete(key);
              }),
            ),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                if (linkedCache.get(key)?.read === shared) linkedCache.delete(key);
              }),
            ),
          ),
        );
        const oldest = linkedCache.keys().next();
        if (linkedCache.size >= 12 && !oldest.done) linkedCache.delete(oldest.value);
        linkedCache.set(key, { environmentId, until: now + 5_000, read: shared });
        return shared;
      }),
    );
    return yield* read;
  });

  const handoffLink = Effect.fn("PeerForwarding.handoffLink")(function* (
    environmentId: EnvironmentId,
    acting: boolean,
  ) {
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (McpInvocationContext.isLinkedDeliveryCaller(Option.getOrUndefined(scope))) {
      return yield* new DeliveryError({
        reason: "refused",
        detail: "A peer cannot forward a hand-off.",
      });
    }
    if (links.disabled !== undefined) {
      return yield* new DeliveryError({
        reason: "disabled",
        detail: links.disabled,
      });
    }
    const found = yield* links.get(environmentId).pipe(
      Effect.tapError((cause) => Effect.logDebug("The peer link could not be read.", { cause })),
      Effect.mapError(
        () =>
          new DeliveryError({
            reason: "unreachable",
            detail: "The peer link could not be read.",
          }),
      ),
    );
    if (
      Option.isNone(found) ||
      DateTime.isLessThanOrEqualTo(found.value.expiresAt, yield* DateTime.now)
    ) {
      return yield* new DeliveryError({
        reason: "refused",
        detail: "The peer link is missing or expired.",
      });
    }
    if (acting && found.value.access === "read-only") {
      return yield* new DeliveryError({ reason: "refused", detail: "The peer link is read-only." });
    }
    return found.value;
  });

  const handoffPhase = Effect.fn("PeerForwarding.handoffPhase")(function* <
    Request extends LinkedHandoffPeerRequest,
  >(
    environmentId: EnvironmentId,
    request: Request,
  ): Effect.fn.Return<
    (typeof LinkedHandoffPeerResponses)[Request["operation"]]["Type"],
    DeliveryError
  > {
    const acting = request.operation !== "get" && request.operation !== "list";
    const carriesBundle = request.operation === "prepare" || request.operation === "import";
    yield* handoffLink(environmentId, acting);
    const success = LinkedHandoffPeerResponses[request.operation] as Schema.Decoder<
      (typeof LinkedHandoffPeerResponses)[Request["operation"]]["Type"]
    >;
    if (acting) evictLinked(environmentId);
    const result = yield* peers
      .call({
        environmentId,
        tool: acting ? "delivery_linked_handoff" : "delivery_linked_handoff_read",
        arguments: { request },
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: linkedHandoffPeerResult(success),
        maxResponseBytes:
          request.operation === "prepare" ? LINKED_HANDOFF_MCP_MAX_BYTES : 10 * 1024 * 1024,
        idempotent: !acting,
      })
      .pipe(
        Effect.timeout(carriesBundle || !acting ? READ_TIMEOUT : "15 seconds"),
        Effect.tapError((cause) =>
          Effect.logDebug("The linked machine did not confirm the hand-off phase.", { cause }),
        ),
        Effect.mapError(
          () =>
            new DeliveryError({
              reason: "unreachable",
              detail: "The linked machine did not confirm the hand-off phase.",
            }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (acting) evictLinked(environmentId);
          }),
        ),
      );
    if (result.environmentId !== environmentId) {
      return yield* new DeliveryError({
        reason: "invalid",
        detail: "The hand-off answered from another environment.",
      });
    }
    if (result.error !== null) {
      return yield* new DeliveryError({
        reason: result.error.refused ? "refused" : "unreachable",
        detail: result.error.message.slice(0, 500),
        ...(result.error.status === undefined ? {} : { status: result.error.status }),
      });
    }
    return result.data;
  });

  const provePeer = Effect.fn("PeerForwarding.provePeer")(function* (
    sessionId: string,
    expectedPeer?: EnvironmentId,
  ) {
    if (links.disabled !== undefined) return null;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    const challenge = yield* newId;
    const stored = yield* links.listStored.pipe(Effect.orElseSucceed(() => []));
    const now = yield* DateTime.now;
    const eligible = stored.filter(
      (link) =>
        (expectedPeer === undefined || link.environmentId === expectedPeer) &&
        link.access !== "read-only" &&
        DateTime.isGreaterThan(link.expiresAt, now),
    );
    const matching = yield* Effect.forEach(
      eligible,
      (link) =>
        Effect.gen(function* () {
          const callerSessionId = yield* links.actingSessionId(link.environmentId);
          if (callerSessionId === null) return null;
          const proof = yield* links.challengeArrival(
            sessionId,
            challenge,
            link.environmentId,
            callerSessionId,
          );
          if (proof === null) return null;
          const answer = yield* peers
            .call({
              environmentId: link.environmentId,
              tool: "delivery_linked_origin",
              arguments: { environmentId, challenge, claim: proof.claim },
              limits: { runtimeMode: "full-access", interactionMode: "default" },
              success: LinkedArrivalProofResult,
              maxResponseBytes: 4096,
              idempotent: true,
            })
            .pipe(Effect.timeout("15 seconds"));
          return answer.environmentId === link.environmentId &&
            answer.proof !== null &&
            (yield* proof.verify(answer.proof))
            ? link.environmentId
            : null;
        }).pipe(Effect.orElseSucceed(() => null)),
      { concurrency: 4 },
    );
    const matches = matching.filter((peer) => peer !== null);
    return matches.length === 1 ? (matches[0] ?? null) : null;
  });

  const receiveLinkedHandoff = Effect.fn("PeerForwarding.receiveLinkedHandoff")(function* (
    request: LinkedHandoffPeerRequest,
  ) {
    const { client, capabilities } = yield* McpInvocationContext.McpInvocationContext;
    const delivery = yield* DeliveryService.DeliveryService;
    const peer =
      request.operation === "import"
        ? linkedReturnPeer(request.bundle.handoff)
        : request.operation === "settle"
          ? linkedReturnPeer(request.handoff)
          : null;
    const verified =
      peer !== null &&
      client?.linked === true &&
      client.access !== "read-only" &&
      capabilities.has("orchestration")
        ? yield* provePeer(client.sessionId, peer)
        : null;
    return yield* delivery.peerHandoff(request, verified ?? undefined);
  });

  const resolveArrivalPeer = Effect.fn("PeerForwarding.resolveArrivalPeer")(function* (
    peer: string,
    expectedPeer?: EnvironmentId,
  ) {
    const scope = yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext);
    if (
      McpInvocationContext.isLinkedDeliveryCaller(Option.getOrUndefined(scope)) ||
      links.disabled !== undefined
    )
      return null;
    return yield* provePeer(peer, expectedPeer);
  });

  const returnId = Effect.fn("PeerForwarding.returnId")(function* (handoff: string) {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const id = yield* environment.getEnvironmentId;
    const suffix = yield* crypto.digestHex(Digest.sha256, new TextEncoder().encode(handoff));
    return `back-${id}-${suffix.slice(0, 32)}`;
  });

  const handoffs = makeLinkedHandoffs(
    handoffPhase,
    (environmentId) => handoffLink(environmentId, true),
    links.listStored.pipe(
      Effect.map((stored) => stored.map((link) => link.environmentId)),
      Effect.tapError((cause) => Effect.logDebug("The peer links could not be read.", { cause })),
      Effect.mapError(
        () =>
          new DeliveryError({ reason: "unreachable", detail: "The peer links could not be read." }),
      ),
    ),
    newId,
    returnId,
    resolveArrivalPeer,
  );

  const listLinkedBoards = Effect.fn("PeerForwarding.listLinkedBoards")(function* (input: {
    readonly fresh?: boolean | undefined;
  }) {
    if (links.disabled !== undefined) return { links: [], diagnostic: "not-linked" as const };
    const listed = yield* links.listStored.pipe(Effect.result);
    if (listed._tag === "Failure") return { links: [], diagnostic: "offline" as const };
    const statuses = yield* Effect.forEach(
      listed.success,
      (link) =>
        linkedDelivery(
          { ...input, peerEnvironmentId: link.environmentId },
          { operation: "boards" },
        ).pipe(
          Effect.map((result) => ({
            ...result,
            data:
              result.data !== null && "boards" in result.data && !("preflight" in result.data)
                ? result.data
                : null,
            label: link.label,
            access: link.access,
          })),
        ),
      { concurrency: 4 },
    );
    return { links: statuses, diagnostic: null };
  });

  const readLinkedAsAgent = Effect.fn("PeerForwarding.readLinkedAsAgent")(function* (
    scope: Scope,
    target: LinkedTarget,
    request: LinkedDeliveryRead,
  ) {
    const { peerEnvironmentId } = target;
    if (
      !scope.capabilities.has("orchestration") ||
      McpInvocationContext.isLinkedDeliveryCaller(scope)
    ) {
      return noLinkedResult(peerEnvironmentId, "unauthorized");
    }
    if (scope.linkedEnvironments === false) return noLinkedResult(peerEnvironmentId, "not-linked");
    const caller = yield* forwardingCaller(scope).pipe(Effect.option);
    if (Option.isNone(caller) || callerLinkOrigin(caller.value) !== undefined) {
      return noLinkedResult(peerEnvironmentId, "unauthorized");
    }
    return yield* linkedDelivery(target, request);
  });

  const readLinkedRunPreflight = Effect.fn("PeerForwarding.readLinkedRunPreflight")(function* (
    scope: Scope,
    input: DeliveryDiscoveryInput,
  ) {
    const origin = scope.thread?.linkOrigin;
    if (
      scope.client !== undefined ||
      scope.thread?.deliveryOriginUnknown ||
      origin?.access !== "full-access" ||
      scope.linkedEnvironments !== true ||
      !scope.capabilities.has("orchestration") ||
      !input.preflight ||
      !input.board ||
      !input.team ||
      input.task !== undefined ||
      input.route !== undefined ||
      input.cards ||
      Option.isNone(sessions)
    )
      return null;

    const active = yield* sessions.value.listActive().pipe(Effect.orElseSucceed(() => []));
    if (
      !active.some(
        (session) =>
          session.sessionId === origin.sessionId &&
          mcpClientScopes("full-access").every((permission) => session.scopes.includes(permission)),
      )
    )
      return null;

    const delivery = yield* DeliveryService.DeliveryService;
    // Use the shared-board read. The run does not inherit the engine owner's permissions.
    return yield* delivery
      .readLinked(
        {
          operation: "discover",
          fresh: true,
          preflight: true,
          board: input.board,
          team: input.team,
        },
        input.folder,
      )
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          client: { ...origin, access: "full-access", linked: true },
        }),
        Effect.orElseSucceed(() => null),
      );
  });

  const readDelivery = Effect.fn("PeerForwarding.readDelivery")(function* (
    scope: Scope,
    input: DeliveryDiscoveryInput,
    environmentId?: EnvironmentId,
  ): Effect.fn.Return<DeliveryDiscoverySnapshot, never, DeliveryService.DeliveryService> {
    const target = remoteTarget(scope, environmentId);
    if (McpInvocationContext.isLinkedDeliveryCaller(scope)) {
      if (target === undefined) {
        const preflight = yield* readLinkedRunPreflight(scope, input);
        if (preflight !== null) return preflight;
      }
      return {
        ...emptyDiscovery(
          input,
          { environmentId: target ?? scope.environmentId },
          "unavailable",
          DateTime.formatIso(yield* DateTime.now),
          null,
        ),
        diagnostics: ["unauthorized"],
      };
    }
    if (target === undefined) {
      const delivery = yield* DeliveryService.DeliveryService;
      return yield* delivery.discover(input, {
        environmentId: scope.environmentId,
        authorized: scope.capabilities.has("orchestration"),
        ...(scope.thread === undefined
          ? {}
          : {
              threadId: scope.thread.threadId,
              providerInstanceId: scope.thread.providerInstanceId,
            }),
        toolsSupported: true,
      });
    }
    const empty = emptyDiscovery(
      input,
      { environmentId: target },
      "remote",
      DateTime.formatIso(yield* DateTime.now),
      null,
    );
    if (invalidDiscoveryCards(input)) return { ...empty, diagnostics: ["invalid-request"] };
    let read = yield* readLinkedAsAgent(
      scope,
      { peerEnvironmentId: target, fresh: input.fresh || input.preflight },
      {
        operation: "discover",
        fresh: input.fresh,
        preflight: input.preflight,
        board: input.board,
        team: input.team,
        task: input.task,
        route: input.route,
        cards: input.cards,
      },
    );
    if (read.data !== null && "preflight" in read.data) return read.data;
    if (
      read.diagnostic === "unsupported" &&
      !input.preflight &&
      !input.cards &&
      !input.task &&
      !input.route &&
      !input.team
    ) {
      read = yield* readLinkedAsAgent(
        scope,
        { peerEnvironmentId: target, fresh: input.fresh },
        {
          operation: "boards",
        },
      );
    }
    if (read.data !== null && "boards" in read.data) {
      const boards = read.data.boards.filter(
        ({ id }) => input.board === undefined || input.board === id,
      );
      return {
        ...empty,
        boards: boards.slice(0, 12).map(({ id }) => ({ id, branch: null })),
        truncated: boards.length > 12,
      };
    }
    switch (read.diagnostic) {
      case "unauthorized":
      case "environment-mismatch":
      case "response-too-large":
        return { ...empty, diagnostics: [read.diagnostic] };
      case "not-linked":
        return { ...empty, diagnostics: ["remote-unpaired"] };
      case "unsupported":
        return { ...empty, diagnostics: ["unsupported-server"] };
      default:
        return { ...empty, diagnostics: ["unreachable"] };
    }
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (scope, environmentId, input) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
      true,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
    captainClaimId,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
      false,
      captainClaimId === undefined ? undefined : { captainClaimId },
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      true,
      questionCursor === undefined ? undefined : { questionCursor },
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(
        scope,
        tool.name,
        tool.parametersSchema,
        tool.successSchema,
        environmentId,
        args,
        // An Idempotent annotation alone cannot protect a write the peer may have applied.
        // Writes repeat only through the scoped clientRequestId checked by the client.
        // Internal read proxies can omit Readonly; thread reads only acknowledge delivery.
        tool.name === "t3_thread_read" ||
          tool.name === "orchestrator_capabilities" ||
          Context.get(tool.annotations, Tool.Readonly),
      );
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (validateThreadWaitTimeoutMs((params as OrchestratorMcpThreadWaitInput).timeoutMs).pipe(
          Effect.flatMap((timeoutMs) => {
            const wait = (timeoutMs: number) =>
              waitForThread(scope, environmentId, {
                ...(params as OrchestratorMcpThreadWaitInput),
                timeoutMs,
              });
            if (scope.thread === undefined) return wait(timeoutMs);
            // The peer cannot see a steer sent here, so end its wait by asking where things stand.
            const steered = threads.awaitUserSteer(scope.thread.threadId);
            return wait(timeoutMs).pipe(
              Effect.asSome,
              Effect.raceFirst(Effect.as(steered, Option.none<OrchestratorMcpThreadWaitResult>())),
              Effect.flatMap(Option.match({ onNone: () => wait(1), onSome: Effect.succeed })),
            );
          }),
          // For this server's own followers, which wait without an agent.
          Effect.map(({ captainClaimId: _, ...answer }) => answer),
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    return Effect.andThen(requireEnabled, forwarded);
  };

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      return {
        environmentId: scope.environmentId,
        links: listed.map((link) => ({
          environmentId: link.environmentId,
          label: link.label,
          status: link.status,
          access: link.access,
          expiresAt: DateTime.formatIso(link.expiresAt),
          lastError: link.lastError,
        })),
        notListed: notListedHint((yield* environment.getDescriptor).label),
      };
    },
  );

  return PeerForwarding.of({
    call,
    readDelivery,
    listLinkedBoards,
    bringLinkedTask: handoffs.bring,
    sendLinkedTask: handoffs.send,
    listLinkedHandoffs: handoffs.list,
    retryLinkedHandoff: handoffs.retry,
    linkedSendDestination: handoffs.sendDestination,
    receiveLinkedHandoff,
    linkedDelivery: linkedDelivery as PeerForwarding["Service"]["linkedDelivery"],
    readLinkedAsAgent: readLinkedAsAgent as PeerForwarding["Service"]["readLinkedAsAgent"],
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
