import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DeliveryService from "../delivery/DeliveryService.ts";
import { peerThreadVisibility } from "../delivery/linkedThreadAccess.ts";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
} from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { eventStreamResponse } from "../eventStreamResponse.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadViewers } from "../orchestration-v2/ThreadViewers.ts";
import * as ServerSettings from "../serverSettings.ts";
import { subscribeOrchestrationV2Thread } from "../ws.ts";
import { linkedSnapshotHash } from "./linkedSnapshotHash.ts";

/** How soon an open stream ends after its link is revoked here. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);
const NO_STORE = { "cache-control": "no-store" };

// The owner's thread types hold DateTime values; the JSON codec writes them as strings.
const encodeStreamItem = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);
const encodeHistoryPage = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeItem = Schema.encodeEffect(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));

const omitLinkOrigin = <T extends { readonly linkOrigin?: unknown }>({
  linkOrigin: _,
  ...rest
}: T) => rest;

const redactEventOrigin = <T extends { readonly payload: object }>(event: T): T => {
  if (!("linkOrigin" in event.payload)) return event;
  const payload = { ...event.payload };
  Reflect.deleteProperty(payload, "linkOrigin");
  return { ...event, payload };
};

const redactStreamItem = (
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem => {
  if (item.kind === "snapshot") {
    return {
      ...item,
      projection: { ...item.projection, thread: omitLinkOrigin(item.projection.thread) },
    };
  }
  if (item.kind === "event") return { ...item, event: redactEventOrigin(item.event) };
  return item;
};

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/**
 * Admits a peer link's session, as `/mcp` does: no browser origin, the link's own bearer, and no
 * managed policy turning links off here. Every access level may read, as each reads through `/mcp`.
 */
const admitLink = Effect.fn("linkThreadHttp.admitLink")(function* (
  delivery: DeliveryService.DeliveryService["Service"],
  environmentId: EnvironmentId,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  // Verifying renews the link's session, as each `/mcp` call does.
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") return refusal(401, "unauthorized");
  if (!client.value.peerLink) return refusal(403, "not_a_link_session");
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return refusal(403, "linked_environments_off");
  }
  const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
  const threadId = params.get("thread");
  if (!threadId) return refusal(400, "invalid_request");
  const threads = yield* ThreadManagement.ThreadManagementService;
  // The index comes first: while it is unknown, a missing thread and a hidden one answer alike.
  // Each verdict holds until the generation it came from stops being current, or a write here.
  const visibility = Effect.fn("linkThreadHttp.visibility")(function* (threadId: ThreadId) {
    const epoch = yield* delivery.ownerVisibilityEpoch;
    const ownerTied = yield* delivery.ownerTiedThreads(environmentId).pipe(Effect.option);
    if (ownerTied._tag === "None") return { seen: "unknown" as const, until: 0, epoch };
    const until = ownerTied.value.expiresAt;
    const current = yield* threads.getThreadShell(threadId).pipe(Effect.option);
    if (current._tag === "None") return { seen: "unreadable" as const, until, epoch };
    if (current.value === null || current.value.deletedAt !== null) {
      return { seen: "hidden" as const, until, epoch };
    }
    const seen = yield* peerThreadVisibility(
      current.value,
      threads,
      delivery,
      ownerTied.value,
      false,
    );
    return { seen, until, epoch };
  });
  const verdict = yield* visibility(ThreadId.make(threadId));
  const admitted = verdict.seen;
  if (admitted === "unknown") return refusal(503, "peer_visibility_unavailable");
  if (admitted === "unreadable") return refusal(500, "thread_read_failed");
  if (admitted === "hidden") return refusal(404, "thread_not_found");
  const shell = yield* threads.getThreadShell(ThreadId.make(threadId)).pipe(Effect.option);
  if (shell._tag === "None") return refusal(500, "thread_read_failed");
  if (shell.value === null || shell.value.deletedAt !== null) {
    return refusal(404, "thread_not_found");
  }
  // A stream decides again once its verdict's generation is a second old, so a thread hidden on
  // the owner may keep streaming for up to 1 s; a write here is seen on the very next item.
  const resolvedId = shell.value.id;
  let held: Effect.Success<ReturnType<typeof visibility>> = verdict;
  const deliveryTied = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now < held.until && (yield* delivery.ownerVisibilityEpoch) === held.epoch) {
      return held.seen !== "visible";
    }
    held = yield* visibility(resolvedId);
    return held.seen !== "visible";
  });
  return {
    threadId: shell.value.id,
    deliveryTied,
    params,
    linkExpiresAt: client.value.linkExpiresAt,
    /** Completes once the link's session no longer admits it. */
    revoked: verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (current) => current._tag === "None",
      }),
    ),
  };
});

const withLinkExpiry = (
  response: HttpServerResponse.HttpServerResponse,
  linkExpiresAt: DateTime.Utc | undefined,
) =>
  linkExpiresAt === undefined
    ? response
    : HttpServerResponse.setHeader(
        response,
        McpInvocationContext.LINK_EXPIRES_AT_HEADER,
        DateTime.formatIso(linkExpiresAt),
      );

// The owner's thread subscription with a bounded snapshot: the same items, in the same order.
const streamRoute = (
  delivery: DeliveryService.DeliveryService["Service"],
  environmentId: EnvironmentId,
) =>
  HttpRouter.add(
    "GET",
    PEER_LINK_THREAD_STREAM_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitLink(delivery, environmentId);
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const viewers = yield* ThreadViewers;
      const ifSnapshotMatches = admitted.params.get("ifSnapshotMatches");
      const items = yield* subscribeOrchestrationV2Thread({
        threadId: admitted.threadId,
        acceptBoundedSnapshot: true,
        ...(admitted.params.get("compactTurnItems") === "1"
          ? { acceptCompactTurnItems: true }
          : {}),
        ...(admitted.params.get("dedupeBodies") === "1" ? { acceptDedupedBodies: true } : {}),
        ...(admitted.params.get("compactIds") === "1" ? { acceptCompactIds: true } : {}),
        ...(admitted.params.get("textDeltas") === "1" ? { acceptTextDeltas: true } : {}),
        ...(admitted.params.get("compactItemBodies") === "1"
          ? { acceptCompactItemBodies: true }
          : {}),
      }).pipe(Effect.option);
      if (items._tag === "None") return refusal(500, "thread_read_failed");
      return withLinkExpiry(
        eventStreamResponse(
          Stream.unwrap(viewers.view(admitted.threadId).pipe(Effect.as(items.value))).pipe(
            Stream.takeWhileEffect(() => admitted.deliveryTied.pipe(Effect.map((tied) => !tied))),
            // A failed read closes the response; the linking environment reports it and reconnects.
            Stream.catchCause(() => Stream.empty),
            Stream.interruptWhen(admitted.revoked),
            Stream.map(redactStreamItem),
          ),
          (item) => {
            if (!ifSnapshotMatches || item.kind !== "snapshot") return encodeStreamItem(item);
            // Compare after the owner's normal projection, compaction and delta seeding.
            return encodeStreamItem(item).pipe(
              Effect.filterOrElse(
                (json) => linkedSnapshotHash(json) !== ifSnapshotMatches,
                () => encodeStreamItem({ kind: "synchronized" }),
              ),
            );
          },
        ),
        admitted.linkExpiresAt,
      );
    }),
  );

const historyRoute = (
  delivery: DeliveryService.DeliveryService["Service"],
  environmentId: EnvironmentId,
) =>
  HttpRouter.add(
    "GET",
    PEER_LINK_THREAD_HISTORY_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitLink(delivery, environmentId);
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const cursor = admitted.params.get("cursor");
      if (!cursor) return refusal(400, "invalid_request");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const compactIds = admitted.params.get("compactIds") === "1";
      const body = yield* threads.getThreadHistoryPage(admitted.threadId, cursor).pipe(
        Effect.map((page) => (compactIds ? { ...page, idTable: true as const } : page)),
        Effect.flatMap(encodeHistoryPage),
        Effect.option,
      );
      if (body._tag === "None") return refusal(500, "thread_read_failed");
      return withLinkExpiry(
        HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
        admitted.linkExpiresAt,
      );
    }),
  );

const itemRoute = (
  delivery: DeliveryService.DeliveryService["Service"],
  environmentId: EnvironmentId,
) =>
  HttpRouter.add(
    "GET",
    PEER_LINK_THREAD_ITEM_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitLink(delivery, environmentId);
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const itemId = admitted.params.get("item");
      if (!itemId) return refusal(400, "invalid_request");
      const threads = yield* ThreadManagement.ThreadManagementService;
      const body = yield* threads
        .getTurnItem({ threadId: admitted.threadId, itemId: TurnItemId.make(itemId) })
        .pipe(Effect.flatMap(encodeItem), Effect.option);
      if (body._tag === "None") return refusal(500, "thread_read_failed");
      return withLinkExpiry(
        HttpServerResponse.jsonUnsafe(body.value, { headers: NO_STORE }),
        admitted.linkExpiresAt,
      );
    }),
  );

/** What an environment serves of its threads to the environments linked to it. */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const delivery = yield* DeliveryService.DeliveryService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* environment.getEnvironmentId;
    return Layer.mergeAll(
      streamRoute(delivery, environmentId),
      historyRoute(delivery, environmentId),
      itemRoute(delivery, environmentId),
    );
  }),
);
