import * as DeliveryService from "../delivery/DeliveryService.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  DeliveryError,
  EnvironmentId,
  EventId,
  type OrchestrationV2StoredEvent,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  type PeerLinkThreadReadError,
  PEER_LINK_THREAD_HISTORY_ROUTE,
  PEER_LINK_THREAD_ITEM_ROUTE,
  PEER_LINK_THREAD_STREAM_ROUTE,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { boundedSnapshotProjection } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { TestClock } from "effect/testing";

import * as ServerHttp from "../http.ts";

import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkThreadHttp from "./linkThreadHttp.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerThreadRelay from "./PeerThreadRelay.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { linkThreadStream: true });
const boxThread = ThreadId.make("thread:box");
const boxItem = TurnItemId.make("item:box");
const input = { environmentId: box.environmentId, threadId: boxThread };

const boxShell = {
  ...liveThreadShell(boxThread, { activeRunId: null }),
  title: "On the box",
  linkOrigin: { sessionId: "unrelated-peer-session", label: "Other peer" },
};
const boxProjection = idleThreadProjection(boxShell);

const archived = (sequence: number): OrchestrationV2StoredEvent => ({
  sequence,
  commandId: null,
  event: {
    id: EventId.make(`event:${sequence}`),
    type: "thread.archived",
    threadId: boxThread,
    occurredAt: DateTime.makeUnsafe(0),
    payload: boxProjection.thread,
  },
});

/**
 * B, serving one thread to its links: `live` feeds the thread's live events, and `closed`
 * completes when B's stream of them is torn down.
 */
const serveBoxWithTaskThread = Effect.fn("PeerThreadRelay.test.serveBox")(function* (
  taskThread: "marker" | "shared" | "engine-down" | false,
) {
  const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
  const closed = yield* Deferred.make<void>();
  const shell =
    taskThread === "marker"
      ? { ...boxShell, lineage: { ...boxShell.lineage, engineIntake: "board-task:work:task-test" } }
      : boxShell;
  const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? shell : null),
    ensureLegacyTranscript: () => Effect.void,
    getThreadSnapshotWindow: () =>
      Effect.succeed({ snapshotSequence: 7, projection: boxProjection } as never),
    streamStoredEventsFrom: () =>
      Stream.fromQueue(live).pipe(Stream.ensuring(Deferred.succeed(closed, undefined))),
    getThreadHistoryPage: (_threadId, cursor) =>
      Effect.succeed({ snapshotSequence: 7, items: [], hasMoreHistory: false, nextCursor: cursor }),
    getTurnItem: () => Effect.succeed({ item: null }),
  });
  let visibilityChecks = 0;
  /** How old each generation answer already is, whether the owner hid the thread, and its epoch. */
  const owner = { generationAge: 0, hidden: false, epoch: 0 };
  const delivery = Layer.effect(
    DeliveryService.DeliveryService,
    Effect.map(DeliveryService.DeliveryService, (service) => ({
      ...service,
      ownerVisibilityEpoch: Effect.sync(() => owner.epoch),
      ownerTiedThreads: () =>
        Effect.gen(function* () {
          visibilityChecks++;
          if (taskThread === "engine-down") {
            return yield* new DeliveryError({ reason: "unreachable", detail: "Restarting." });
          }
          const ties = new Map<ThreadId, boolean>(
            owner.hidden
              ? [[boxThread, false]]
              : taskThread === "shared"
                ? [[boxThread, true]]
                : [],
          );
          const now = yield* Clock.currentTimeMillis;
          return DeliveryService.ownerThreadIndexFixture(ties, 0, now - owner.generationAge);
        }),
    })),
  ).pipe(Layer.provide(DeliveryService.layerTest));
  const peer = yield* servePeer(box, Layer.empty, LinkThreadHttp.layer).pipe(
    Effect.provide(
      Layer.mergeAll(
        threads,
        delivery,
        Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
      ),
    ),
  );
  return { ...peer, live, closed, owner, visibilityChecks: () => visibilityChecks };
});

/** A, holding the link and relaying B's threads to its own clients. */
const serveBox = serveBoxWithTaskThread(false);

const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const answered = yield* Queue.unbounded<number>();
  const relay = yield* PeerThreadRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(
      Layer.effect(
        HttpClient.HttpClient,
        Effect.map(
          HttpClient.HttpClient,
          HttpClient.tap((response) => Queue.offer(answered, response.status)),
        ),
      ).pipe(Layer.provide(FetchHttpClient.layer)),
    ),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    settings: Context.get(linking, ServerSettings.ServerSettingsService),
    relay: Context.get(relay, PeerThreadRelay.PeerThreadRelay),
    /** The status of each answer the relay got, once its headers arrived. */
    answered,
  };
});

const encodeStreamItem = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadStreamItem)),
);

it.effect("relays a linked thread's snapshot and live items, and stops when the client does", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      const received = yield* Queue.unbounded<unknown>();
      const subscription = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      const snapshot = yield* Queue.take(received);
      expect(snapshot).toMatchObject({
        kind: "snapshot",
        snapshotSequence: 7,
        projection: { thread: { id: boxThread, title: "On the box" } },
      });
      expect(JSON.stringify(snapshot)).not.toContain("unrelated-peer-session");
      yield* Queue.offer(b.live, archived(8));
      const event = yield* Queue.take(received);
      expect(JSON.stringify(event)).not.toContain("unrelated-peer-session");
      expect(event).toMatchObject({
        kind: "event",
        sequence: 8,
        event: { type: "thread.archived", threadId: boxThread },
      });

      // The client unsubscribing ends B's stream, not only A's relay of it.
      yield* Fiber.interrupt(subscription);
      yield* Deferred.await(b.closed);

      expect(yield* a.relay.historyPage({ ...input, cursor: "cursor-1" })).toMatchObject({
        hasMoreHistory: false,
        nextCursor: "cursor-1",
      });
      expect(yield* a.relay.item({ ...input, itemId: boxItem })).toEqual({ item: null });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("re-checks a streamed thread's visibility at most once a second", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const received = yield* Queue.unbounded<unknown>();
      yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      yield* Queue.take(received);
      // Admission and a hundred items within one second ask the owner index once.
      for (let sequence = 8; sequence < 108; sequence++)
        yield* Queue.offer(b.live, archived(sequence));
      yield* Queue.takeN(received, 100);
      expect(b.visibilityChecks()).toBe(1);
      // The next second's first item asks once more.
      yield* TestClock.adjust("1 second");
      yield* Queue.offer(b.live, archived(108));
      yield* Queue.take(received);
      expect(b.visibilityChecks()).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("re-checks a stream when the generation its verdict came from stops being current", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      // Admitted on a generation answer already 0.9 s old.
      b.owner.generationAge = 900;
      const received = yield* Queue.unbounded<unknown>();
      yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.forkScoped,
      );
      yield* Queue.take(received);
      b.owner.generationAge = 0;
      yield* TestClock.adjust("99 millis");
      yield* Queue.offer(b.live, archived(8));
      yield* Queue.take(received);
      expect(b.visibilityChecks()).toBe(1);
      // At 1.0 s into that generation's life, not 1 s after admission.
      yield* TestClock.adjust("1 millis");
      yield* Queue.offer(b.live, archived(9));
      yield* Queue.take(received);
      expect(b.visibilityChecks()).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stops a stream on the very next item after a hide made here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");
      const received = yield* Queue.unbounded<unknown>();
      const relayed = yield* a.relay.subscribe(input).pipe(
        Stream.runForEach((item) => Queue.offer(received, item)),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* Queue.take(received);
      yield* Queue.offer(b.live, archived(8));
      yield* Queue.take(received);
      // A hide written through this machine moves its epoch; no time passes.
      b.owner.hidden = true;
      b.owner.epoch++;
      yield* Queue.offer(b.live, archived(9));
      yield* Fiber.join(relayed);
      expect(yield* Queue.size(received)).toBe(0);
      expect(b.visibilityChecks()).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the client when the linked environment closes the stream", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const ended = yield* a.relay
        .subscribe(input)
        .pipe(Stream.runDrain, Effect.flip, Effect.forkScoped);
      yield* Queue.end(b.live);
      expect(yield* Fiber.join(ended)).toMatchObject({ reason: "unreachable", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves a thread only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const linkBearer = `Bearer ${(yield* a.links.resolve(box.environmentId)).token}`;
      const agent = yield* b.auth.issueMcpClientSession({
        label: "ChatGPT",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const http = yield* HttpClient.HttpClient;
      const statusOf = (headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.get(
              `${b.url}${PEER_LINK_THREAD_STREAM_ROUTE}?thread=${encodeURIComponent(boxThread)}`,
            ).pipe(HttpClientRequest.setHeaders(headers)),
          )
          .pipe(Effect.map((response) => response.status));

      expect(yield* statusOf({})).toBe(401);
      // An outside agent's session reads through `/mcp`, never here.
      expect(yield* statusOf({ authorization: `Bearer ${agent.token}` })).toBe(403);
      // A browser page never holds a link's token, so no page's request is served.
      expect(yield* statusOf({ authorization: linkBearer, origin: "https://app.t3.codes" })).toBe(
        403,
      );
      yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* statusOf({ authorization: linkBearer })).toBe(403);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect.each(["marker", "shared"] as const)(
  "keeps delivery-tied threads out of raw peer transcript routes (%s)",
  (taskThread) =>
    Effect.scoped(
      Effect.gen(function* () {
        const box = yield* serveBoxWithTaskThread(taskThread);
        const laptop = yield* makeLaptop;
        yield* linkTo(laptop.links, box);
        const resolved = yield* laptop.links.resolve(input.environmentId);
        const http = yield* HttpClient.HttpClient;
        for (const route of [
          PEER_LINK_THREAD_STREAM_ROUTE,
          PEER_LINK_THREAD_HISTORY_ROUTE,
          PEER_LINK_THREAD_ITEM_ROUTE,
        ]) {
          const response = yield* http.execute(
            HttpClientRequest.get(
              `${box.url}${route}?thread=${encodeURIComponent(boxThread)}`,
            ).pipe(HttpClientRequest.bearerToken(resolved.token)),
          );
          expect(response.status).toBe(404);
          expect(yield* response.json).toEqual({ error: "thread_not_found" });
        }
      }),
    ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("answers a missing and an existing thread alike while the owner's engine is down", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const box = yield* serveBoxWithTaskThread("engine-down");
      const laptop = yield* makeLaptop;
      yield* linkTo(laptop.links, box);
      const resolved = yield* laptop.links.resolve(input.environmentId);
      const http = yield* HttpClient.HttpClient;
      const answerOf = (route: string, thread: ThreadId) =>
        http
          .execute(
            HttpClientRequest.get(`${box.url}${route}?thread=${encodeURIComponent(thread)}`).pipe(
              HttpClientRequest.bearerToken(resolved.token),
            ),
          )
          .pipe(
            Effect.flatMap((response) =>
              Effect.map(response.json, (body) => ({ status: response.status, body })),
            ),
          );
      for (const route of [
        PEER_LINK_THREAD_STREAM_ROUTE,
        PEER_LINK_THREAD_HISTORY_ROUTE,
        PEER_LINK_THREAD_ITEM_ROUTE,
      ]) {
        const existing = yield* answerOf(route, boxThread);
        expect(existing).toEqual({ status: 503, body: { error: "peer_visibility_unavailable" } });
        expect(yield* answerOf(route, ThreadId.make("thread:box-gone"))).toEqual(existing);
      }
      // The relay hears it as a restart to retry, not as a missing thread.
      expect(yield* laptop.relay.subscribe(input).pipe(Stream.runHead, Effect.flip)).toMatchObject({
        reason: "unreachable",
        message: "Box's board is restarting. Retry in a few seconds.",
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);

it.effect("tells a client why a linked environment's thread cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox;
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const session = (yield* b.linkedSessions)[0]!.sessionId;
      const reasonOf = (target: Partial<typeof input> = {}) =>
        a.relay.subscribe({ ...input, ...target }).pipe(
          Stream.runHead,
          Effect.flip,
          Effect.map(({ reason, label }: PeerLinkThreadReadError) => ({ reason, label })),
        );

      expect(yield* reasonOf({ threadId: ThreadId.make("thread:box-gone") })).toEqual({
        reason: "thread_not_found",
        label: "Box",
      });

      yield* Ref.set(b.bearers, []);
      expect(
        yield* reasonOf({ environmentId: EnvironmentId.make("environment-elsewhere") }),
      ).toEqual({ reason: "unknown_link", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
      expect(yield* reasonOf()).toEqual({ reason: "disabled", label: null });
      yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
      // A box from before it served threads to links is never asked for one.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box"));
      expect(yield* reasonOf()).toEqual({ reason: "incompatible", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      yield* b.auth.revokeSession(session);
      expect(yield* reasonOf()).toEqual({ reason: "rejected", label: "Box" });

      yield* Ref.set(b.bearers, []);
      yield* TestClock.adjust(Duration.days(31));
      expect(yield* reasonOf()).toEqual({ reason: "expired", label: "Box" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("leaves out what a newer linked environment sends that this one cannot pass on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const frames = [
        encodeStreamItem({ kind: "snapshot", snapshotSequence: 7, projection: boxProjection }),
        // An event type added after this version, which its schema reads but never writes.
        JSON.stringify({ kind: "event", sequence: 8, event: { type: "thread.teleported" } }),
        encodeStreamItem({ kind: "event", ...archived(9) }),
      ];
      const b = yield* servePeer(
        box,
        Layer.empty,
        HttpRouter.add(
          "GET",
          PEER_LINK_THREAD_STREAM_ROUTE,
          Effect.succeed(
            HttpServerResponse.stream(
              Stream.fromIterable(frames).pipe(
                Stream.map((frame) => `data: ${frame}\n\n`),
                Stream.concat(Stream.never),
                Stream.encodeText,
              ),
              { contentType: "text/event-stream" },
            ),
          ),
        ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const relayed = yield* a.relay.subscribe(input).pipe(Stream.take(2), Stream.runCollect);
      expect(relayed.map((item) => [item.kind, "sequence" in item ? item.sequence : null])).toEqual(
        [
          ["snapshot", null],
          ["event", 9],
        ],
      );
      // Each one goes on to this environment's client in the same encoding.
      expect(relayed.map((item) => encodeStreamItem(item))).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);

it.effect(
  "negotiates compact wire opt-ins and streams live events cleanly behind HTTP compression",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
        const turnItem = yield* decodeTurnItem({
          id: "item:peer-compact-1",
          threadId: boxThread,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "assistant_message",
          status: "completed",
          title: null,
          messageId: "msg:peer-compact-1",
          text: "Peer link compacted payload ".repeat(32),
          streaming: false,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        });
        const richProjection = {
          ...boxProjection,
          turnItems: [turnItem],
          visibleTurnItems: [
            {
              sourceThreadId: boxThread,
              sourceItemId: turnItem.id,
              visibility: "local" as const,
              position: 0,
              item: turnItem,
            },
          ],
        };
        const live = yield* Queue.unbounded<OrchestrationV2StoredEvent, Cause.Done>();
        const seenUrls = yield* Ref.make<ReadonlyArray<string>>([]);
        const recordUrls = HttpRouter.middleware(
          (httpEffect) =>
            Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
              Ref.update(seenUrls, (urls) => [...urls, request.url]).pipe(
                Effect.andThen(httpEffect),
              ),
            ),
          { global: true },
        );
        const threads = Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) => Effect.succeed(threadId === boxThread ? boxShell : null),
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshotWindow: () =>
            Effect.succeed({ snapshotSequence: 12, projection: richProjection } as never),
          streamStoredEventsFrom: () => Stream.fromQueue(live),
          getThreadHistoryPage: (_threadId, cursor) =>
            Effect.succeed({
              snapshotSequence: 12,
              items: richProjection.visibleTurnItems,
              hasMoreHistory: false,
              nextCursor: cursor,
            }),
          getTurnItem: () => Effect.succeed({ item: turnItem }),
        });
        const b = yield* servePeer(
          box,
          Layer.empty,
          Layer.mergeAll(LinkThreadHttp.layer, ServerHttp.layerHttpCompression, recordUrls),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              threads,
              Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
              DeliveryService.layerTest,
            ),
          ),
        );
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "read-only");

        // Default subscription without client opt-ins keeps turnItems/bodies expanded while
        // still using peer-to-peer compactIds (expanded transparently by PeerThreadRelay).
        const defaultReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const defaultSub = yield* a.relay.subscribe(input).pipe(
          Stream.runForEach((item) => Queue.offer(defaultReceived, item)),
          Effect.forkScoped,
        );
        const defaultFirst = yield* Queue.take(defaultReceived);
        expect(defaultFirst.kind).toBe("snapshot");
        if (defaultFirst.kind === "snapshot") {
          expect(defaultFirst.turnItemsOmitLocalVisible).toBeUndefined();
          expect(defaultFirst.projection.turnItems).toHaveLength(1);
        }
        yield* Fiber.interrupt(defaultSub);

        const received = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
        const subscription = yield* a.relay
          .subscribe({ ...input, acceptCompactTurnItems: true, acceptDedupedBodies: true })
          .pipe(
            Stream.runForEach((item) => Queue.offer(received, item)),
            Effect.forkScoped,
          );

        const first = yield* Queue.take(received);
        expect(first.kind).toBe("snapshot");
        if (first.kind === "snapshot") {
          expect(first.turnItemsOmitLocalVisible).toBe(true);
          expect(first.projection.turnItems).toEqual([]);
          const restored = boundedSnapshotProjection(first);
          expect(restored.turnItems).toHaveLength(1);
          expect(restored.turnItems[0]?.id).toBe(turnItem.id);
        }

        // Live event must flush immediately through HTTP compression while the SSE stream stays open.
        yield* Queue.offer(live, archived(13));
        const liveItem = yield* Queue.take(received);
        expect(liveItem).toMatchObject({
          kind: "event",
          sequence: 13,
          event: { type: "thread.archived", threadId: boxThread },
        });
        yield* Fiber.interrupt(subscription);

        const page = yield* a.relay.historyPage({ ...input, cursor: "cursor-compact" });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]?.item.id).toBe(turnItem.id);

        const urls = yield* Ref.get(seenUrls);
        const streamUrls = urls.filter((url) => url.startsWith(PEER_LINK_THREAD_STREAM_ROUTE));
        const defaultStreamUrl = streamUrls[0];
        const compactStreamUrl = streamUrls[1];
        const historyUrl = urls.find((url) => url.startsWith(PEER_LINK_THREAD_HISTORY_ROUTE));
        expect(defaultStreamUrl).not.toContain("compactTurnItems=1");
        expect(defaultStreamUrl).not.toContain("dedupeBodies=1");
        expect(defaultStreamUrl).toContain("compactIds=1");
        expect(compactStreamUrl).toContain("compactTurnItems=1");
        expect(compactStreamUrl).toContain("dedupeBodies=1");
        expect(compactStreamUrl).toContain("compactIds=1");
        expect(historyUrl).toContain("compactIds=1");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
