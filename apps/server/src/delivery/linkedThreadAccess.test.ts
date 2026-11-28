import { describe, expect, it } from "@effect/vitest";
import { DeliveryError, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { filterPeerThreadRows } from "./linkedThreadAccess.ts";
import * as DeliveryService from "./DeliveryService.ts";

const scope = {
  environmentId: EnvironmentId.make("receiver"),
  capabilities: new Set<never>(),
  issuedAt: 0,
  requestNamespace: "peer",
  thread: undefined,
  client: { sessionId: "peer", label: "Peer", access: "full-access", linked: true },
} as const;

const shellAt = (id: ThreadId, createdAt: string) => ({
  id,
  deletedAt: null,
  createdAt: DateTime.makeUnsafe(createdAt),
  creationSource: "mcp" as const,
  lineage: {
    rootThreadId: id,
    parentThreadId: null,
    relationshipToParent: null,
    launchedFromThreadId: null,
  },
});

it.effect("reads each thread in a launch chain once per linked list", () =>
  Effect.gen(function* () {
    const ids = Array.from({ length: 60 }, (_, index) => ThreadId.make(`launch:${index}`));
    const shells = new Map(
      ids.map((id, index) => [
        id,
        {
          id,
          deletedAt: null,
          createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
          creationSource: "mcp" as const,
          lineage: {
            rootThreadId: id,
            parentThreadId: null,
            relationshipToParent: null,
            launchedFromThreadId: ids[index - 1] ?? null,
          },
        },
      ]),
    );
    let shellReads = 0;
    let bindingReads = 0;
    const threads = {
      getLegacyLaunchAncestor: () => Effect.succeed(null),
      getThreadShell: (id: ThreadId) =>
        Effect.sync(() => {
          shellReads++;
          return shells.get(id) ?? null;
        }),
    };
    const service = yield* DeliveryService.DeliveryService;
    const visible = yield* filterPeerThreadRows(scope, ids.toReversed(), (id) => id, threads, {
      ...service,
      threadHasDeliveryBinding: () =>
        Effect.sync(() => {
          bindingReads++;
          return false;
        }),
    });
    expect(visible).toEqual(ids.toReversed());
    expect(bindingReads).toBe(ids.length);
    expect(shellReads).toBe(ids.length);
  }).pipe(Effect.provide(DeliveryService.layerTestWithThreadIndex({}))),
);

describe("while the owner's engine cannot answer", () => {
  const plain = ThreadId.make("plain");
  const hidden = ThreadId.make("hidden-task");
  const shared = ThreadId.make("shared-task");
  const fresh = ThreadId.make("made-after-the-index");
  const builtAt = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-01T00:00:00.000Z"));
  const shells = new Map([
    [plain, shellAt(plain, "2026-01-01T00:00:00.000Z")],
    [hidden, shellAt(hidden, "2026-01-01T00:00:00.000Z")],
    [shared, shellAt(shared, "2026-01-01T00:00:00.000Z")],
    [fresh, shellAt(fresh, "2026-07-01T00:00:00.000Z")],
  ]);
  const threads = {
    getLegacyLaunchAncestor: () => Effect.succeed(null),
    getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
  };
  const list = (
    ids: ReadonlyArray<ThreadId>,
    index: DeliveryService.DeliveryService["Service"]["ownerTiedThreads"],
  ) =>
    DeliveryService.DeliveryService.pipe(
      Effect.flatMap((service) =>
        filterPeerThreadRows(scope, ids, (id) => id, threads, {
          ...service,
          ownerTiedThreads: index,
        }),
      ),
      Effect.provide(DeliveryService.layerTestWithThreadIndex({})),
    );
  const lastGood = () =>
    Effect.succeed({
      ties: new Map([
        [hidden, false],
        [shared, true],
      ]),
      stale: { requestedAt: builtAt, writtenSince: false },
    });

  it.effect("answers a retryable error rather than an empty list", () =>
    Effect.gen(function* () {
      const failure = yield* list([plain], () =>
        Effect.fail(new DeliveryError({ reason: "unreachable", detail: "Restarting." })),
      ).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "peer_visibility_unavailable" });
    }),
  );

  it.effect("still hides a thread its last good index says is hidden", () =>
    Effect.gen(function* () {
      expect(yield* list([plain, hidden], lastGood)).toEqual([plain]);
    }),
  );

  it.effect.each([
    { name: "a thread made after the index", id: fresh },
    { name: "a shared task thread, whose board may have turned private", id: shared },
  ])("answers retryable for $name", ({ id }) =>
    Effect.gen(function* () {
      const failure = yield* list([plain, id], lastGood).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: "peer_visibility_unavailable" });
    }),
  );
});
