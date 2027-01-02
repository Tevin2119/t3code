import * as NodeServices from "@effect/platform-node/NodeServices";
import { type DeploymentAgentWriteInput } from "@t3tools/contracts/deploymentAgentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { McpInvocationContext, type McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BoardAgentTools, actorOf, layer } from "./BoardAgentTools.ts";
import { sameRepositoryFolder } from "./deploymentOperations.ts";
import { agentEngine, agentEngineHttp, type AgentEngine } from "./boardAgentEngine.testkit.ts";
import * as DeliveryService from "./DeliveryService.ts";

const THREAD = ThreadId.make("thread-agent-1");
const scope: McpInvocationScope = {
  environmentId: EnvironmentId.make("env-here"),
  requestNamespace: "session",
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
  thread: {
    threadId: THREAD,
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
};
const BY = `T3 thread ${THREAD}`;

const services = (engine: AgentEngine) =>
  layer.pipe(
    Layer.provideMerge(Layer.fresh(DeliveryService.layer(deriveProviderInstanceConfigMap))),
    Layer.provideMerge(SecureRandom.layerWebCrypto),
    Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provide(SecureRandom.layerWebCrypto))),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, {})),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "board-agent-tools-" })),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(
      ServerSettings.layerTest({ delivery: { enabled: true, engineUrl: "http://127.0.0.1:4320" } }),
    ),
    Layer.provideMerge(agentEngineHttp(engine)),
  );

const run = <A, E>(
  engine: AgentEngine,
  effect: Effect.Effect<A, E, BoardAgentTools | DeliveryService.DeliveryService>,
) => effect.pipe(Effect.provide(services(engine)), Effect.scoped);

const failureOf = <A, E extends { readonly message: string; readonly code?: string }>(
  effect: Effect.Effect<A, E>,
) =>
  Effect.flip(effect).pipe(Effect.map((error) => ({ code: error.code, message: error.message })));

const outcomes = (result: {
  readonly items?: ReadonlyArray<{ readonly id: string; readonly outcome: string }> | undefined;
}) => (result.items ?? []).map((item) => [item.id, item.outcome]);

it("names the calling thread, a linked sender, or the client, never like a machine", () => {
  assert.equal(actorOf(scope), BY);
  const linked: McpInvocationScope = {
    ...scope,
    thread: undefined,
    client: {
      sessionId: "s",
      label: "Peer",
      access: "full-access",
      linked: true,
      senderThread: {
        environmentId: EnvironmentId.make("env-there"),
        threadId: ThreadId.make("t-9"),
        title: "T",
      },
    },
  };
  assert.equal(actorOf(linked), "T3 thread t-9 (linked)");
  assert.equal(
    actorOf({ ...linked, client: { ...linked.client!, senderThread: undefined } }),
    "T3 client Peer",
  );
});

it.effect("boards: protected by deployment or by repository, removed only after a dry run", () => {
  const engine = agentEngine();
  engine.addRepository("illusivetrading-journal");
  engine.addBoard("shipping", { deploymentProjectId: "proj-1" });
  engine.addBoard("journal", { repository: "illusivetrading-journal", deploymentProjectId: null });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const listed = yield* tools.board(scope, { action: "list" });
      assert.deepEqual(
        listed.boards.map((board) => [board.id, board.protected]),
        [
          ["shipping", true],
          ["journal", true],
        ],
      );
      assert.isTrue(listed.repositories?.every((repository) => repository.id !== "qualification"));

      const created = yield* tools.board(scope, {
        action: "create",
        title: "Work",
        repository: "app",
      });
      assert.deepInclude(created.boards[0], { id: "work", protected: false });
      const noTitle = yield* failureOf(tools.board(scope, { action: "create", repository: "app" }));
      assert.equal(noTitle.message, "This action needs `title`.");
      const edited = yield* tools.board(scope, { action: "edit", board: "work", title: "Items" });
      assert.equal(edited.boards[0]?.title, "Items");
      const guarded = yield* failureOf(tools.board(scope, { action: "remove", board: "journal" }));
      assert.match(guarded.message, /protected/);

      const kept = engine.addTask({ set: "work" });
      const preview = yield* tools.board(scope, { action: "remove", board: "work" });
      assert.deepEqual(preview.tasks, [kept.id]);
      assert.isString(preview.dryRunToken);
      assert.match(preview.next ?? "", /only if they agree/);
      assert.isFalse(engine.writes.some((write) => write.path.endsWith("/remove")));
      // A task joined the board since: the confirm is refused and nothing is removed.
      engine.addTask({ set: "work" });
      const changed = yield* failureOf(
        tools.board(scope, {
          action: "remove",
          board: "work",
          confirm: true,
          dryRunToken: preview.dryRunToken!,
        }),
      );
      assert.match(changed.message, /changed since the dry run/);
      const again = yield* tools.board(scope, { action: "remove", board: "work" });
      const reused = yield* failureOf(
        tools.board(scope, { action: "remove", board: "work", confirm: true }),
      );
      assert.match(reused.message, /needs the `dryRunToken`/);
      const removed = yield* tools.board(scope, {
        action: "remove",
        board: "work",
        confirm: true,
        dryRunToken: again.dryRunToken!,
      });
      assert.lengthOf(removed.tasks ?? [], 2);
      assert.isUndefined(removed.dryRunToken);
      assert.isNull(engine.tasks.get(kept.id)?.set);
      assert.isTrue(engine.writes.every((write) => write.body.by === BY));
    }),
  );
});

it.effect("lists by every predicate here, and paging ends at the engine's window", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.addBoard("other");
  const old = engine.addTask({ title: "Old cleanup", origin: "thread:x" });
  const draft = engine.addTask({ state: "draft", lane: "draft", title: "Draft cleanup" });
  // Same origin on another board: the engine's origin search alone would return it too.
  const elsewhere = engine.addTask({ set: "other", origin: "thread:x" });
  const newest = engine.addTask({ title: "Newest" });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const ids = (filter: Record<string, string>, limit?: number) =>
        tools
          .tasks(scope, { action: "list", filter, ...(limit === undefined ? {} : { limit }) })
          .pipe(Effect.map((result) => result.tasks?.map((task) => task.id)));
      assert.deepEqual(yield* ids({}), [newest.id, elsewhere.id, draft.id, old.id]);
      assert.deepEqual(yield* ids({ board: "work", origin: "thread:x" }), [old.id]);
      assert.deepEqual(yield* ids({ lane: "draft" }), [draft.id]);
      assert.deepEqual(yield* ids({ state: "ready", query: "cleanup" }), [old.id]);
      assert.deepEqual(yield* ids({ query: `#${draft.number}` }), [draft.id]);
      assert.deepEqual(yield* ids({ updatedBefore: draft.updated }), [old.id]);
      const page = yield* tools.tasks(scope, { action: "list", limit: 2 });
      assert.deepEqual([page.more, page.truncated], [true, false]);

      for (let index = 0; index < 500; index++) engine.addTask({ set: "other" });
      // Older than the engine's newest 500: unreachable, and the list says so rather than "more".
      const beyond = yield* tools.tasks(scope, {
        action: "list",
        filter: { updatedBefore: newest.updated! },
      });
      assert.deepEqual([beyond.tasks, beyond.more, beyond.truncated], [[], false, true]);
    }),
  );
});

it.effect("one task: edit, submit, move and close in one call; discard after a dry run", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  engine.addRepository("api");
  engine.addBoard("api-board", { repository: "api" });
  const draft = engine.addTask({ state: "draft", lane: "draft" });
  const live = engine.addTask({ run: { id: "run-1", state: "running", stage: "build" } });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const task = (input: Parameters<typeof tools.task>[1]) => tools.task(scope, input);
      assert.equal((yield* task({ action: "edit", task: draft.id, body: "New" })).body, "New");
      assert.deepInclude(yield* task({ action: "submit", task: draft.id }), { lane: "queue" });
      const late = yield* failureOf(task({ action: "edit", task: draft.id, body: "Late" }));
      assert.match(late.message, /has been submitted/);
      assert.deepInclude(yield* task({ action: "move", task: draft.id, lane: "paused" }), {
        lane: "paused",
      });
      const otherRepo = yield* failureOf(
        task({ action: "move", task: draft.id, board: "api-board" }),
      );
      assert.match(otherRepo.message, /Pass `base`/);
      const relocated = yield* task({
        action: "move",
        task: draft.id,
        board: "api-board",
        base: "main",
      });
      assert.equal(relocated.board, "api-board");

      const liveClose = yield* failureOf(task({ action: "close", task: live.id, reason: "Stale" }));
      assert.match(liveClose.message, /live run/);
      // Close is one call: there is no dry run for it.
      const closed = yield* task({ action: "close", task: live.id, reason: "Stale", force: true });
      assert.isUndefined(closed.dryRunToken);
      assert.equal(engine.writes.at(-1)?.body.force, true);
      assert.deepInclude(closed, { state: "closed", live: false });

      const fresh = engine.addTask({ state: "draft", lane: "draft" });
      const discard = yield* task({ action: "discard", task: fresh.id });
      assert.isTrue(engine.tasks.has(fresh.id));
      // Submitted since the dry run: the confirm finds it changed and leaves it.
      engine.tasks.get(fresh.id)!.state = "ready";
      const changed = yield* failureOf(
        task({
          action: "discard",
          task: fresh.id,
          confirm: true,
          dryRunToken: discard.dryRunToken!,
        }),
      );
      assert.match(changed.message, /changed since the dry run/);
      engine.tasks.get(fresh.id)!.state = "draft";
      const retry = yield* task({ action: "discard", task: fresh.id });
      const gone = yield* task({
        action: "discard",
        task: fresh.id,
        confirm: true,
        dryRunToken: retry.dryRunToken!,
      });
      assert.deepInclude(gone, { id: fresh.id, state: "discarded" });
      assert.isFalse(engine.tasks.has(fresh.id));
    }),
  );
});

it.effect("a bulk close binds its call, its list and each task, and re-checks each one", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  const stale = [engine.addTask(), engine.addTask(), engine.addTask()];
  const live = engine.addTask({ run: { id: "run-2", state: "running", stage: "build" } });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const close = (fields: Record<string, unknown>) =>
        tools.tasks(scope, { action: "close", reason: "Stale", ...fields });
      const byIds = yield* close({ tasks: [stale[0]!.id, "task-missing"] });
      assert.deepEqual(outcomes(byIds), [
        [stale[0]!.id, "would-act"],
        ["task-missing", "not-found"],
      ]);
      assert.isEmpty(engine.writes);

      const filter = { board: "work" };
      const preview = yield* close({ filter });
      assert.deepEqual(outcomes(preview), [
        [live.id, "skipped"],
        [stale[2]!.id, "would-act"],
        [stale[1]!.id, "would-act"],
        [stale[0]!.id, "would-act"],
      ]);
      // Another filter spelling that matches the same: still another call.
      const otherFilter = yield* failureOf(
        close({
          filter: { board: "work", state: "ready" },
          confirm: true,
          dryRunToken: preview.dryRunToken!,
        }),
      );
      assert.match(otherFilter.message, /differs from its dry run/);

      const second = yield* close({ filter });
      engine.addTask();
      const grew = yield* failureOf(
        close({ filter, confirm: true, dryRunToken: second.dryRunToken! }),
      );
      assert.match(grew.message, /changed since the dry run/);
      assert.isEmpty(engine.writes);

      const third = yield* close({ filter: { board: "work", query: "Task" } });
      // One task starts a run after the dry run: it is skipped, the others close.
      engine.tasks.get(stale[1]!.id)!.run = { id: "run-3", state: "running", stage: "build" };
      const done = yield* close({
        filter: { query: "Task", board: "work" },
        confirm: true,
        dryRunToken: third.dryRunToken!,
      });
      const byId = new Map(done.items?.map((item) => [item.id, item]));
      assert.equal(byId.get(stale[1]!.id)?.message, "changed since the dry run");
      assert.equal(byId.get(stale[0]!.id)?.outcome, "done");
      assert.equal(byId.get(live.id)?.outcome, "skipped");
      assert.equal(engine.tasks.get(stale[1]!.id)?.state, "ready");
      assert.equal(engine.tasks.get(stale[0]!.id)?.state, "closed");
      const used = yield* failureOf(
        close({
          filter: { query: "Task", board: "work" },
          confirm: true,
          dryRunToken: third.dryRunToken!,
        }),
      );
      assert.match(used.message, /unknown or expired/);
      assert.isTrue(engine.writes.every((write) => write.body.by === BY));
    }),
  );
});

it.effect("bulk close binds the parts of an explicitly selected split task", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  const part = { id: "p", number: 77, state: "ready", title: "First" };
  const parent = engine.addTask({ state: "split", detail: { parts: [part] } });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const close = (fields: Record<string, unknown>) =>
        tools.tasks(scope, { action: "close", reason: "Superseded", force: true, ...fields });
      const filtered = yield* close({ filter: { board: "work" } });
      assert.equal(filtered.items?.[0]?.outcome, "skipped");
      const tasks = [parent.id];
      const unforced = yield* close({ tasks, force: false });
      assert.equal(unforced.items?.[0]?.outcome, "skipped");
      const preview = yield* close({ tasks });
      assert.include(preview.items?.[0]?.message, "#77");
      parent.detail = { parts: [{ ...part, id: "q", number: 78 }] };
      const stale = yield* close({ tasks, confirm: true, dryRunToken: preview.dryRunToken! });
      assert.equal(stale.items?.[0]?.outcome, "skipped");
      assert.isEmpty(engine.writes);
      const fresh = yield* close({ tasks });
      const done = yield* close({ tasks, confirm: true, dryRunToken: fresh.dryRunToken! });
      assert.equal(done.items?.[0]?.outcome, "done");
      assert.equal(engine.writes.at(-1)?.body.force, true);
    }),
  );
});

it.effect(
  "a bulk move that kept the board cannot be confirmed as a move to a board named keep",
  () => {
    const engine = agentEngine();
    engine.addBoard("work");
    engine.addBoard("keep");
    const picked = engine.addTask({ state: "draft", lane: "draft" });
    return run(
      engine,
      Effect.gen(function* () {
        const tools = yield* BoardAgentTools;
        const preview = yield* tools.tasks(scope, {
          action: "move",
          tasks: [picked.id],
          lane: "queue",
        });
        const refused = yield* failureOf(
          tools.tasks(scope, {
            action: "move",
            tasks: [picked.id],
            lane: "queue",
            board: "keep",
            confirm: true,
            dryRunToken: preview.dryRunToken!,
          }),
        );
        assert.match(refused.message, /differs from its dry run/);
        assert.isEmpty(engine.writes);
        assert.equal(engine.tasks.get(picked.id)?.set, "work");
      }),
    );
  },
);

it.effect("a board with more tasks than one read shows is not previewed for removal", () => {
  const engine = agentEngine();
  engine.addBoard("big");
  for (let index = 0; index < 500; index++) engine.addTask({ set: "big" });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const refused = yield* failureOf(tools.board(scope, { action: "remove", board: "big" }));
      assert.match(refused.message, /Close or move some of its tasks first/);
      assert.isEmpty(engine.writes);
    }),
  );
});

it.effect("a bulk move sends the lane each card was seen in", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  const picked = [
    engine.addTask({ state: "draft", lane: "draft" }),
    engine.addTask({ state: "draft", lane: "draft" }),
  ];
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const tasks = picked.map((task) => task.id);
      const preview = yield* tools.tasks(scope, { action: "move", tasks, lane: "queue" });
      const done = yield* tools.tasks(scope, {
        action: "move",
        tasks,
        lane: "queue",
        confirm: true,
        dryRunToken: preview.dryRunToken!,
      });
      assert.deepEqual(
        outcomes(done).map(([, outcome]) => outcome),
        ["done", "done"],
      );
      assert.isTrue(
        engine.writes.every((write) => write.path.endsWith("/move") && write.body.seen === "draft"),
      );
    }),
  );
});

it.effect("only owner approval consumes a linked stop, once and before expiry", () => {
  const engine = agentEngine();
  const client = { sessionId: "s", label: "Laptop", access: "full-access", linked: true } as const;
  const peer = { ...scope, thread: undefined, client };
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      for (const denied of [
        scope,
        { ...scope, client },
        { ...peer, client: { ...client, linked: false } },
        { ...peer, client: { ...client, access: "auto" as const } },
        {
          ...peer,
          client: {
            ...client,
            narrowedTo: { runtimeMode: "auto" as const, interactionMode: "default" as const },
          },
        },
      ])
        yield* Effect.flip(tools.requestStop(denied));
      const request = yield* tools.requestStop(peer);
      assert.deepEqual(yield* tools.requestStop(peer), request);
      const listed = yield* tools.engineControl({ action: "list-stop-requests" });
      assert.equal(listed.requests?.[0]?.id, request.id);
      assert.notInclude(JSON.stringify(listed), engine.key);
      const approve = (requestId: string) =>
        tools.engineControl({ action: "approve-stop", requestId });
      yield* Effect.flip(
        approve(request.id).pipe(Effect.provideService(McpInvocationContext, peer)),
      );
      yield* tools.engineControl({ action: "dismiss-stop", requestId: request.id });
      yield* Effect.flip(approve(request.id));
      const expired = yield* tools.requestStop(peer);
      yield* TestClock.adjust("15 minutes");
      yield* Effect.flip(approve(expired.id));
      assert.isEmpty(engine.writes);
      const next = yield* tools.requestStop(peer);
      const receipt = yield* approve(next.id);
      assert.equal(receipt.action, "stop");
      assert.equal(receipt.state, "accepted");
      yield* Effect.flip(approve(next.id));
      assert.lengthOf(engine.writes, 1);
    }),
  );
});

it.effect(
  "engine controls use the saved key, refuse without one, and repeat no engine words",
  () => {
    const engine = agentEngine();
    return run(
      engine,
      Effect.gen(function* () {
        const tools = yield* BoardAgentTools;
        const delivery = yield* DeliveryService.DeliveryService;
        const unset = yield* Effect.flip(tools.engineLifecycle({ action: "restart" }));
        assert.deepInclude(unset, {
          reason: "refused",
          detail: DeliveryService.NO_BOARD_APPROVAL_KEY,
        });
        assert.isEmpty(engine.writes);

        yield* delivery.setBoardApprovalKey(engine.key);
        const receipt = yield* tools.engineLifecycle({ action: "restart" });
        assert.deepEqual(receipt, {
          accepted: true,
          id: "5f0c2b8e-0d7e-4f61-9d1e-2a4b6c8d0e1f",
          action: "restart",
        });
        assert.notInclude(JSON.stringify(receipt), engine.key);
        assert.deepEqual(engine.writes.at(-1)?.body, { key: engine.key, action: "restart" });
        const update = yield* tools.engineControl({ action: "update", commit: "c".repeat(40) });
        // The engine's answer echoes the key in its id and an extra field: only fixed formats pass.
        assert.deepEqual(update, {
          ok: true,
          action: "update",
          state: "accepted",
          id: null,
          commit: "c".repeat(40),
          channel: "qa",
        });
        assert.notInclude(JSON.stringify(update), engine.key);

        yield* delivery.setBoardApprovalKey("an old passphrase");
        const wrong = yield* Effect.flip(tools.engineControl({ action: "update" }));
        assert.equal(wrong.detail, DeliveryService.keyedRefusal(403));
        assert.isUndefined(wrong.body);
        assert.notInclude(JSON.stringify(wrong), "an old passphrase");
      }),
    );
  },
);

const production = {
  id: "app-production",
  repository: "app",
  title: "App",
  branch: "main",
  environment: "production",
  mode: "manual",
  adapter: "firebase-hosting",
  firebase: { firebaseProject: "example-project", target: "app" },
  configuredSite: "app-production",
  promotesTo: null,
  latestCommit: "a".repeat(40),
  liveCommit: "b".repeat(40),
};
const qa = {
  ...production,
  id: "app-qa",
  branch: "qa",
  environment: "qa",
  firebase: { ...production.firebase, target: "app-sandbox" },
  configuredSite: "app-sandbox",
  promotesTo: "production",
};
const release = {
  id: "cand-abcdef012345",
  projectId: production.id,
  commit: production.latestCommit,
  state: "ready",
  updatedAt: "2026-11-28T10:00:00.000Z",
  evidence: { site: production.configuredSite, private: "command output" },
};
const deploymentsEngine = () => {
  const engine = agentEngine();
  const receipt = { id: "secret-deploy-test" };
  const projects = [qa, production].map((project) => ({ ...project }));
  const candidate = { ...release };
  const repository = { path: "/fixture/app" };
  const routes: Array<{ id: string; board: string }> = [];
  const comparePoints = {
    fromLive: qa.liveCommit,
    fromTip: qa.latestCommit,
    toLive: production.liveCommit,
    toTip: production.latestCommit,
  };
  const compareSide = ({ id, branch, environment }: typeof production | typeof qa) => ({
    id,
    branch,
    environment,
    servedFolder: null,
  });

  return {
    ...engine,
    projects,
    candidate,
    comparePoints,
    receipt,
    repository,
    routes,
    handle(method: string, path: string, body: Record<string, unknown>, query: URLSearchParams) {
      if (method === "GET" && path === "/api/deployments")
        return {
          status: 200,
          body: {
            version: 1,
            projects,
            candidates: [
              candidate,
              {
                ...release,
                id: "cand-2",
                projectId: qa.id,
                evidence: { site: qa.configuredSite },
              },
            ],
            repositories: [
              {
                id: "app",
                title: "App",
                path: repository.path,
                branches: ["main", "qa"],
                defaultBase: "main",
                kind: "owned",
                ok: true,
              },
            ],
          },
        };
      if (method === "GET" && path === "/api/deployments/compare")
        return {
          status: 200,
          body: {
            from: compareSide(qa),
            to: compareSide(production),
            points: comparePoints,
            promote: "promote",
            problem: null,
          },
        };
      if (method === "GET" && path === "/api/delivery") return { status: 200, body: { routes } };
      if (
        method === "POST" &&
        (path.startsWith("/api/deployments/") ||
          path === "/api/delivery/routes" ||
          /^\/api\/boards\/[\w-]+\/deployment$/.test(path))
      ) {
        engine.writes.push({ path, body });
        if (body.key !== "secret-deploy-test")
          return { status: 403, body: { error: `Wrong key: ${String(body.key)}` } };
        return { status: 200, body: { ...receipt, echoed: body.key } };
      }
      return engine.handle(method, path, body, query);
    },
  };
};

it.effect(
  "deployment inventory is available without a key and writes summarize engine receipts",
  () => {
    const engine = deploymentsEngine();
    return run(
      engine,
      Effect.gen(function* () {
        const tools = yield* BoardAgentTools;
        const delivery = yield* DeliveryService.DeliveryService;
        const listed = yield* delivery.readDeployments({ action: "list" });
        assert.deepEqual(listed.repositories, [{ id: "app", branches: ["main", "qa"] }]);
        assert.deepInclude(listed.projects[1], {
          id: production.id,
          branch: "main",
          mode: "manual",
          liveCommit: production.liveCommit,
          target: production.firebase,
          lastResult: { id: release.id, commit: release.commit, state: "ready" },
        });
        const read = yield* tools.deployments(scope, {
          action: "get",
          args: { projectId: production.id },
        });
        assert.property(read, "candidates");
        assert.notInclude(JSON.stringify(read), "command output");
        const badArgs = yield* failureOf(
          tools.deployments(scope, {
            action: "get",
            args: { projectId: 10 },
          }),
        );
        assert.equal(badArgs.code, "invalid_request");

        const discover = { action: "discover", projectId: production.id, by: "Sam" } as const;
        const toolCall = { action: discover.action, args: { projectId: production.id, by: "Sam" } };
        const unset = yield* failureOf(tools.deployments(scope, toolCall));
        assert.equal(unset.message, DeliveryService.NO_BOARD_APPROVAL_KEY);
        assert.isEmpty(engine.writes);

        yield* delivery.setBoardApprovalKey("old-deploy-key");
        const wrong = yield* Effect.flip(delivery.writeDeployments(discover, "test"));
        assert.equal(wrong.detail, DeliveryService.keyedRefusal(403));
        assert.isUndefined(wrong.body);
        assert.notInclude(JSON.stringify(wrong), "old-deploy-key");

        yield* delivery.setBoardApprovalKey("secret-deploy-test");
        const result = yield* tools.deployments(scope, toolCall);
        assert.deepEqual(result, {
          state: "submitted",
          id: null,
          dryRunToken: null,
          preview: null,
        });
        assert.deepEqual(engine.writes.at(-1), {
          path: "/api/deployments/discover",
          body: { projectId: production.id, by: "Sam", key: "secret-deploy-test" },
        });

        const qualify = { action: "qualify", candidateId: release.id, by: "Sam" } as const;
        engine.receipt.id = "7365637265742d6465706c6f792d74657374";
        assert.isNull((yield* delivery.writeDeployments(qualify, "test")).id);
        engine.receipt.id = "promo-abcdef012345";
        assert.isNull((yield* delivery.writeDeployments(qualify, "test")).id);
        engine.receipt.id = release.id;
        assert.equal((yield* delivery.writeDeployments(qualify, "test")).id, release.id);
      }),
    );
  },
);

it.effect("deployment consent previews require the matching single-use token and a name", () => {
  const engine = deploymentsEngine();
  Object.assign(engine.projects[1]!, { commands: { qualify: ["test"] } });
  const changes = [
    {
      action: "create_project",
      repository: "app",
      environment: "staging",
      mode: "auto-qualify",
      adapter: "firebase-hosting",
      target: qa.firebase,
    },
    { action: "configure_instance", projectId: production.id, mode: "full-auto" },
    { action: "configure_instance", projectId: production.id, mode: "auto-qualify" },
    { action: "adopt", candidateId: release.id },
    { action: "deploy", candidateId: release.id },
    { action: "promote", from: qa.id },
  ] satisfies ReadonlyArray<DeploymentAgentWriteInput>;
  return run(
    engine,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("secret-deploy-test");
      for (const change of changes) {
        const before = engine.writes.length;
        const call = (input: DeploymentAgentWriteInput, caller = "caller") =>
          delivery.writeDeployments(input, caller);
        const dry = yield* call(change);
        assert.equal(dry.state, "dry-run");
        assert.isNotNull(dry.preview);
        assert.isNotNull(dry.dryRunToken);
        assert.notInclude(JSON.stringify(dry), "secret-deploy-test");
        if (change.action !== "create_project")
          assert.deepEqual(dry.preview?.commands.qualify, { argv: ["test"], truncated: false });
        const confirm = { ...change, confirm: true, by: "Sam" };
        yield* Effect.flip(call(confirm));
        yield* Effect.flip(call({ ...confirm, dryRunToken: "bogus" }));
        yield* Effect.flip(call({ ...change, confirm: true, dryRunToken: dry.dryRunToken! }));
        assert.lengthOf(engine.writes, before);
        const accepted = yield* call({ ...confirm, dryRunToken: dry.dryRunToken! });
        assert.equal(accepted.state, "submitted");
        assert.notInclude(JSON.stringify(accepted), "secret-deploy-test");
        assert.propertyVal(engine.writes.at(-1)?.body, "by", "Sam");
        assert.notProperty(engine.writes.at(-1)?.body, "dryRunToken");
        if (change.action === "configure_instance" && change.mode === "full-auto")
          assert.propertyVal(engine.writes.at(-1)?.body, "confirmed", true);
        yield* Effect.flip(call({ ...confirm, dryRunToken: dry.dryRunToken! }));
        assert.lengthOf(engine.writes, before + 1);
      }
    }),
  );
});

it.effect(
  "a refused deployment instance says which of adapter, target or commands is wrong",
  () => {
    const engine = deploymentsEngine();
    const create = { action: "create_project", repository: "app", environment: "develop" } as const;
    return run(
      engine,
      Effect.gen(function* () {
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey("secret-deploy-test");
        const refusal = (input: DeploymentAgentWriteInput) =>
          Effect.flip(delivery.writeDeployments(input, "caller")).pipe(
            Effect.map((error) => error.detail),
          );
        assert.match(
          yield* refusal({ ...create, adapter: "engine" }),
          /engine adapter releases only the engine's own checkout.*command adapter/,
        );
        assert.match(
          yield* refusal({ ...create, adapter: "command", commands: { qualify: ["test"] } }),
          /needs qualify, deploy and verify/,
        );
        assert.match(
          yield* refusal({ ...create, adapter: "firebase-hosting" }),
          /target \(firebaseProject and target\) goes with the firebase-hosting adapter/,
        );
        assert.isEmpty(engine.writes);
      }),
    );
  },
);

it.effect(
  "deployment confirmations expire and reject changed candidates, promotion tips and callers",
  () => {
    const engine = deploymentsEngine();
    return run(
      engine,
      Effect.gen(function* () {
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey("secret-deploy-test");
        const deploy = { action: "deploy", candidateId: release.id } as const;
        const promote = { action: "promote", from: qa.id } as const;
        const expired = yield* delivery.writeDeployments(deploy, "caller");
        yield* TestClock.adjust("15 minutes");
        yield* Effect.flip(
          delivery.writeDeployments(
            {
              ...deploy,
              by: "Sam",
              confirm: true,
              dryRunToken: expired.dryRunToken!,
            },
            "caller",
          ),
        );

        const dry = yield* delivery.writeDeployments(deploy, "caller");
        const confirm = { ...deploy, by: "Sam", confirm: true, dryRunToken: dry.dryRunToken! };
        yield* Effect.flip(delivery.writeDeployments(confirm, "other"));
        engine.candidate.updatedAt = "2026-11-28T11:00:00.000Z";
        yield* Effect.flip(delivery.writeDeployments(confirm, "caller"));

        const promotion = yield* delivery.writeDeployments(promote, "caller");
        engine.comparePoints.toTip = "c".repeat(40);
        yield* Effect.flip(
          delivery.writeDeployments(
            {
              ...promote,
              by: "Sam",
              confirm: true,
              dryRunToken: promotion.dryRunToken!,
            },
            "caller",
          ),
        );
        assert.isEmpty(engine.writes);
      }),
    );
  },
);

it.effect.each([
  { action: "deploy", candidateId: release.id },
  { action: "promote", from: qa.id },
] satisfies ReadonlyArray<DeploymentAgentWriteInput>)(
  "$action requires a token for production even when the target and site end in sandbox",
  (change) => {
    const engine = deploymentsEngine();
    const destination = engine.projects[1]!;
    destination.firebase = qa.firebase;
    destination.configuredSite = qa.configuredSite;
    engine.candidate.evidence = { ...release.evidence, site: qa.configuredSite };
    return run(
      engine,
      Effect.gen(function* () {
        const delivery = yield* DeliveryService.DeliveryService;
        yield* delivery.setBoardApprovalKey("secret-deploy-test");
        const input = { ...change, by: "Sam" };
        const dry = yield* delivery.writeDeployments(input, "caller");
        assert.equal(dry.state, "dry-run");
        assert.equal(dry.preview?.instance?.environment, "production");
        yield* Effect.flip(delivery.writeDeployments({ ...input, confirm: true }, "caller"));
        assert.isEmpty(engine.writes);
        yield* delivery.writeDeployments(
          { ...input, confirm: true, dryRunToken: dry.dryRunToken! },
          "caller",
        );
        assert.lengthOf(engine.writes, 1);
      }),
    );
  },
);

it.effect("manual deployment configuration previews command, adapter and target changes", () => {
  const engine = deploymentsEngine();
  const project = engine.projects[0]!;
  Object.assign(project, { commands: { setup: ["install"], qualify: ["test"] } });
  return run(
    engine,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("secret-deploy-test");
      const by = "Sam";
      const longArg = "x".repeat(125);
      const qualify = ["test", "--key=secret-deploy-test", longArg, "4", "5", "6", "7", "8", "9"];
      const input = {
        action: "configure_instance",
        projectId: qa.id,
        mode: "manual",
        promotesTo: null,
        commands: { qualify },
        by,
      } as const;
      const dry = yield* delivery.writeDeployments(input, "caller");
      assert.equal(dry.state, "dry-run");
      assert.deepEqual(dry.preview?.commands.qualify, {
        argv: ["test", "--key=[redacted]", longArg.slice(0, 100), "4", "5", "6", "7", "8"],
        truncated: true,
      });
      assert.deepEqual(dry.preview?.commands.setup, { argv: ["install"], truncated: false });
      assert.notInclude(JSON.stringify(dry), "secret-deploy-test");
      const target = yield* delivery.writeDeployments(
        {
          ...input,
          commands: undefined,
          target: { ...qa.firebase, target: "another-target" },
        },
        "caller",
      );
      assert.equal(target.state, "dry-run");
      const adapter = yield* delivery.writeDeployments(
        {
          ...input,
          adapter: "command",
          commands: { qualify: ["test"], deploy: ["publish"], verify: ["check"] },
        },
        "caller",
      );
      assert.equal(adapter.state, "dry-run");
      assert.deepEqual(adapter.preview?.commands.deploy, { argv: ["publish"], truncated: false });
      assert.isEmpty(engine.writes);
      const saved = yield* delivery.writeDeployments(
        { ...input, confirm: true, dryRunToken: dry.dryRunToken! },
        "caller",
      );
      assert.equal(saved.state, "submitted");
      assert.deepEqual(engine.writes.at(-1)?.body, {
        repository: qa.repository,
        branch: qa.branch,
        environment: qa.environment,
        mode: "manual",
        adapter: qa.adapter,
        firebase: qa.firebase,
        commands: { setup: ["install"], qualify },
        promotesTo: null,
        by,
        key: "secret-deploy-test",
      });
      const deployed = yield* delivery.writeDeployments(
        { action: "deploy", candidateId: "cand-2", by },
        "caller",
      );
      assert.equal(deployed.state, "dry-run");
      const qualified = yield* delivery.writeDeployments(
        { action: "qualify", candidateId: release.id, by },
        "caller",
      );
      assert.equal(qualified.state, "submitted");
      const adopted = yield* delivery.writeDeployments(
        {
          action: "adopt",
          candidateId: release.id,
          commit: production.liveCommit,
          by,
        },
        "caller",
      );
      assert.equal(adopted.state, "submitted");
    }),
  );
});

it.effect("retries a blocked deployment through MCP only after matching confirmation", () => {
  const engine = deploymentsEngine();
  engine.receipt.id = release.id;
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("secret-deploy-test");
      const input = { action: "retry", args: { candidateId: release.id, by: "Sam" } } as const;
      const readyCandidate = yield* failureOf(tools.deployments(scope, input));
      assert.include(readyCandidate.message, "Only a blocked candidate can be retried.");

      Object.assign(engine.candidate, { state: "blocked" });
      const preview = yield* tools.deployments(scope, input);
      assert.deepInclude(preview, { state: "dry-run" });
      assert.deepEqual("preview" in preview ? preview.preview?.candidate : null, {
        id: release.id,
        commit: release.commit,
        state: "blocked",
      });
      const confirmation = { ...input.args, confirm: true };
      yield* failureOf(tools.deployments(scope, { ...input, args: confirmation }));

      // A newer attempt on the same revision requires a new preview.
      Object.assign(engine.candidate, { updatedAt: "2026-11-29T10:00:00.000Z" });
      yield* failureOf(
        tools.deployments(scope, {
          ...input,
          args: {
            ...confirmation,
            dryRunToken: "dryRunToken" in preview ? preview.dryRunToken : null,
          },
        }),
      );
      assert.isEmpty(engine.writes);

      const fresh = yield* tools.deployments(scope, input);
      const result = yield* tools.deployments(scope, {
        ...input,
        args: { ...confirmation, dryRunToken: "dryRunToken" in fresh ? fresh.dryRunToken : null },
      });
      assert.deepInclude(result, { id: release.id, state: "submitted" });
      assert.deepEqual(engine.writes, [
        {
          path: `/api/deployments/candidates/${release.id}/action`,
          body: { action: "retry", by: "Sam", key: "secret-deploy-test" },
        },
      ]);
    }),
  );
});

it.effect("a deploy-only command edit survives MCP decoding and needs confirmation", () => {
  const engine = deploymentsEngine();
  Object.assign(engine.projects[1]!, {
    adapter: "command",
    firebase: null,
    commands: { qualify: ["test"], deploy: ["publish"], verify: ["check"] },
  });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const preview = yield* tools.deployments(scope, {
        action: "configure_instance",
        args: { projectId: production.id, commands: { deploy: ["publish", "--new"] }, by: "Sam" },
      });
      assert.deepInclude(preview, { state: "dry-run" });
      assert.propertyVal(
        "preview" in preview ? preview.preview?.commands.deploy : null,
        "truncated",
        false,
      );
      assert.deepEqual("preview" in preview ? preview.preview?.commands.deploy.argv : null, [
        "publish",
        "--new",
      ]);
      assert.isEmpty(engine.writes);
    }),
  );
});

it.effect("saved-key engine controls share the server's two key checks", () => {
  const engine = agentEngine();
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      const receipts = yield* Effect.all(
        Array.from({ length: 4 }, () => tools.engineLifecycle({ action: "restart" })),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(receipts, 4);
      assert.equal(engine.keyChecks.most, 2);
    }),
  );
});

// A linked machine reaches this engine only through its fenced /api/linked routes.
it.effect("a linked caller reaches none of the board tools or the saved-key controls", () => {
  const engine = agentEngine();
  engine.addBoard("work");
  const task = engine.addTask({ title: "Private work" });
  const linked: McpInvocationScope = {
    ...scope,
    thread: undefined,
    client: { sessionId: "s", label: "Peer", access: "full-access", linked: true },
  };
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      const asPeer = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(McpInvocationContext, linked), Effect.flip);
      yield* asPeer(tools.board(linked, { action: "list" }));
      yield* asPeer(tools.board(linked, { action: "share", board: "work" }));
      yield* asPeer(
        delivery.setBoardLinkedVisibility({ boardId: "work", visibility: "shared", by: "Peer" }),
      );
      assert.lengthOf(engine.writes, 0);
      yield* asPeer(tools.tasks(linked, { action: "list" }));
      yield* asPeer(
        tools.task(linked, { action: "close", task: task.id, reason: "Not needed", force: true }),
      );
      yield* asPeer(tools.engineLifecycle({ action: "restart" }));
      assert.equal(engine.keyChecks.most, 0);
      // The owner still reads the same board.
      const listed = yield* tools.tasks(scope, { action: "list" });
      assert.deepEqual(
        listed.tasks?.map((item) => [item.id, item.state]),
        [[task.id, task.state]],
      );
    }),
  );
});

it("an engine-folded path names the registered folder it came from", () => {
  assert.isTrue(sameRepositoryFolder("c:/users/sam/app", "C:/Users/Sam/App"));
  assert.isTrue(sameRepositoryFolder("c:/users/sam/app", "C:\\Users\\Sam\\App\\"));
  assert.isTrue(sameRepositoryFolder("/home/sam/App", "/home/sam/App/"));
  assert.isFalse(sameRepositoryFolder("c:/users/sam/app", "C:/Users/Sam/Other"));
  assert.isFalse(sameRepositoryFolder("/home/sam/App", "/home/sam/app"));
});

it.effect("configure_instance accepts the engine's lower-cased copy of a Windows path", () => {
  const engine = deploymentsEngine();
  engine.repository.path = "C:/Users/Sam/App";
  Object.assign(engine.projects[0]!, { path: "c:/users/sam/app" });
  return run(
    engine,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("secret-deploy-test");
      const input = { action: "configure_instance", projectId: qa.id, by: "Sam" } as const;
      const saved = yield* delivery.writeDeployments(input, "caller");
      assert.equal(saved.state, "submitted");

      engine.repository.path = "C:/Users/Sam/Elsewhere";
      const moved = yield* Effect.flip(delivery.writeDeployments(input, "caller"));
      assert.equal(
        moved.detail,
        "The repository path has changed. Check the engine's deployment configuration.",
      );
      const duplicate = yield* Effect.flip(
        delivery.writeDeployments(
          { action: "create_project", repository: "app", environment: "qa" },
          "caller",
        ),
      );
      assert.include(duplicate.detail, "already have a deployment instance");
    }),
  );
});

it.effect("an agent links a board, saves its route and unlinks it, each previewed first", () => {
  const engine = deploymentsEngine();
  engine.addBoard("web", { repository: "app", base: "qa" });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey("secret-deploy-test");
      const link = { action: "link_board", board: "web", projectId: qa.id, by: "Sam" } as const;

      const wrongBranch = yield* Effect.flip(
        delivery.writeDeployments({ ...link, projectId: production.id }, "caller"),
      );
      assert.include(wrongBranch.detail, "board's repository and target branch");
      const unknown = yield* Effect.flip(
        delivery.writeDeployments({ ...link, board: "nope" }, "caller"),
      );
      assert.include(unknown.detail, "No board has that id");
      const nothingLinked = yield* Effect.flip(
        delivery.writeDeployments({ action: "unlink_board", board: "web", by: "Sam" }, "caller"),
      );
      assert.include(nothingLinked.detail, "no linked deployment instance");

      const dry = yield* tools.deployments(scope, {
        action: "link_board",
        args: { board: "web", projectId: qa.id },
      });
      assert.deepInclude(dry, { state: "dry-run" });
      const preview = "preview" in dry ? dry.preview : null;
      assert.equal(preview?.instance?.id, qa.id);
      assert.isEmpty(engine.writes);
      const token = "dryRunToken" in dry ? dry.dryRunToken! : "";
      const unnamed = yield* failureOf(
        tools.deployments(scope, {
          action: "link_board",
          args: { board: "web", projectId: qa.id, confirm: true, dryRunToken: token },
        }),
      );
      assert.equal(unnamed.message, "Supply the approving person's name in by.");
      const linked = yield* delivery.writeDeployments(
        { ...link, confirm: true, dryRunToken: token },
        "mcp:session",
      );
      assert.equal(linked.state, "submitted");
      assert.deepEqual(engine.writes.at(-1), {
        path: "/api/boards/web/deployment",
        body: { deploymentProjectId: qa.id, by: "Sam", key: "secret-deploy-test" },
      });

      const route = { action: "save_route", board: "web", projectId: qa.id, by: "Sam" } as const;
      const routeDry = yield* delivery.writeDeployments(route, "caller");
      assert.equal(routeDry.state, "dry-run");
      assert.equal(routeDry.preview?.instance?.id, qa.id);
      engine.receipt.id = "web-qa";
      const saved = yield* delivery.writeDeployments(
        { ...route, confirm: true, dryRunToken: routeDry.dryRunToken! },
        "caller",
      );
      assert.deepEqual(saved, {
        state: "submitted",
        id: "web-qa",
        dryRunToken: null,
        preview: null,
      });
      assert.deepEqual(engine.writes.at(-1), {
        path: "/api/delivery/routes",
        body: {
          id: "web-qa",
          board: "web",
          project: qa.id,
          autoMerge: false,
          by: "Sam",
          key: "secret-deploy-test",
        },
      });
      engine.routes.push({ id: "web-qa", board: "web" });
      const again = yield* Effect.flip(delivery.writeDeployments(route, "caller"));
      assert.include(again.detail, "already saved");

      engine.addBoard("web", { repository: "app", base: "qa", deploymentProjectId: qa.id });
      const unlink = { action: "unlink_board", board: "web", by: "Sam" } as const;
      const unlinkDry = yield* delivery.writeDeployments(unlink, "caller");
      assert.equal(unlinkDry.preview?.instance?.id, qa.id);
      yield* delivery.writeDeployments(
        { ...unlink, confirm: true, dryRunToken: unlinkDry.dryRunToken! },
        "caller",
      );
      assert.deepEqual(engine.writes.at(-1)?.body, {
        deploymentProjectId: null,
        by: "Sam",
        key: "secret-deploy-test",
      });
    }),
  );
});

it.effect("reads the board's QA stop reason and resumes the same task after a preview", () => {
  const engine = agentEngine();
  const runState = { id: "run-qa", state: "paused", stage: "qa" };
  const task = engine.addTask({
    held: true,
    lane: "paused",
    detail: {
      run: null,
      actions: ["resume"],
      card: { waitingOn: "person", run: runState, blocker: "paused by a person" },
      brief: { why: "Paused by a person.", happened: ["Only one independent provider answered."] },
      publishing: { blockers: ["no run of this task is approved"] },
    },
  });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const current = yield* tools.task(scope, { action: "get", task: task.id });
      assert.deepEqual(current.run, runState);
      assert.equal(current.blocker, "Paused by a person.");
      assert.deepEqual(current.happened, ["Only one independent provider answered."]);
      assert.deepEqual(current.publishingBlockers, ["no run of this task is approved"]);
      assert.deepEqual(current.actions, ["resume"]);

      const refused = yield* failureOf(tools.task(scope, { action: "retry", task: task.id }));
      assert.include(refused.message, "does not offer retry");
      const preview = yield* tools.task(scope, { action: "resume", task: task.id });
      assert.deepEqual(engine.writes, []);
      runState.stage = "review";
      const stale = yield* failureOf(
        tools.task(scope, {
          action: "resume",
          task: task.id,
          confirm: true,
          dryRunToken: preview.dryRunToken!,
        }),
      );
      assert.include(stale.message, "changed since the dry run");
      assert.deepEqual(engine.writes, []);
      const fresh = yield* tools.task(scope, { action: "resume", task: task.id });
      const result = yield* tools.task(scope, {
        action: "resume",
        task: task.id,
        confirm: true,
        dryRunToken: fresh.dryRunToken!,
      });
      assert.isFalse(result.held);
      assert.deepEqual(engine.writes, [
        {
          path: `/api/tasks/${task.id}/control`,
          body: { action: "resume", by: BY },
        },
      ]);
    }),
  );
});

it.effect("repairs the existing pinned QA run through the engine owner operation", () => {
  const engine = agentEngine();
  const candidate = "a".repeat(40);
  const task = engine.addTask({
    held: false,
    detail: { card: { run: { id: "run-qa", state: "paused", stage: "qa", candidate } } },
  });
  const request = {
    action: "repair-qa",
    task: task.id,
    seat: "qa-validate",
    by: "Taylor Owner",
  } as const;
  return run(
    engine,
    Effect.gen(function* () {
      const delivery = yield* DeliveryService.DeliveryService;
      yield* delivery.setBoardApprovalKey(engine.key);
      const tools = yield* BoardAgentTools;
      const preview = yield* tools.task(scope, request);
      assert.equal(preview.run?.candidate, candidate);
      assert.deepEqual(engine.writes, []);
      const repaired = yield* tools.task(scope, {
        ...request,
        confirm: true,
        dryRunToken: preview.dryRunToken!,
      });
      assert.equal(repaired.run?.id, "run-qa");
      assert.deepEqual(engine.writes, [
        {
          path: "/api/runs/run-qa/enable-qa-seat",
          body: { seat: "qa-validate", candidate, by: "Taylor Owner", key: engine.key },
        },
      ]);
      assert.notInclude(JSON.stringify(repaired), engine.key);
    }),
  );
});

it.effect("previews board sharing and restores privacy through the owner visibility route", () => {
  const engine = agentEngine();
  engine.addBoard("work", { linkedVisibility: "private" });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      for (const action of ["share", "unshare"] as const) {
        const visibility = action === "share" ? "shared" : "private";
        const input = { action, board: "work" };
        const count = engine.writes.length;
        const preview = yield* tools.board(scope, input);
        assert.isString(preview.dryRunToken);
        assert.notEqual(preview.boards[0]?.linkedVisibility, visibility);
        assert.lengthOf(engine.writes, count);
        const confirm = { ...input, confirm: true, dryRunToken: preview.dryRunToken! };
        const changed = yield* tools.board(scope, confirm);
        assert.equal(changed.boards[0]?.linkedVisibility, visibility);
        assert.deepEqual(engine.writes[count], {
          path: "/api/boards/work/linked-visibility",
          body: { visibility, by: BY },
        });
        assert.equal(
          (yield* tools.board(scope, { action: "list" })).boards[0]?.linkedVisibility,
          visibility,
        );
        yield* failureOf(tools.board(scope, confirm));
        assert.isUndefined((yield* tools.board(scope, input)).dryRunToken);
        assert.lengthOf(engine.writes, count + 1);
      }
    }),
  );
});

it.effect("blocks unsupported, protected, stale and cross-thread visibility changes", () => {
  const engine = agentEngine();
  engine.addBoard("legacy");
  engine.addBoard("work", { linkedVisibility: "private", deploymentProjectId: "deployment" });
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      yield* failureOf(tools.board(scope, { action: "share", board: "legacy" }));
      yield* failureOf(tools.board(scope, { action: "share", board: "work" }));
      const input = { action: "share", board: "work", force: true } as const;
      const preview = yield* tools.board(scope, input);
      yield* failureOf(
        tools.board(
          { ...scope, thread: { ...scope.thread!, threadId: ThreadId.make("other") } },
          { ...input, confirm: true, dryRunToken: preview.dryRunToken! },
        ),
      );
      const next = yield* tools.board(scope, input);
      engine.addBoard("work", { linkedVisibility: "private", repository: "other" });
      yield* failureOf(
        tools.board(scope, { ...input, confirm: true, dryRunToken: next.dryRunToken! }),
      );
      assert.lengthOf(engine.writes, 0);
    }),
  );
});

it.effect("a revision binds the exact change and leaves the task held until resume", () => {
  const engine = agentEngine();
  const task = engine.addTask({ state: "doing", held: true, lane: "paused" });
  const request = {
    action: "revise",
    task: task.id,
    body: "Keep the performance limit.",
    by: "Taylor Owner",
  } as const;
  return run(
    engine,
    Effect.gen(function* () {
      const tools = yield* BoardAgentTools;
      const preview = yield* tools.task(scope, request);
      assert.include(preview.next ?? "", request.body);
      const confirm = { ...request, dryRunToken: preview.dryRunToken!, confirm: true };
      const changed = yield* failureOf(
        tools.task(scope, { ...confirm, body: "Remove the limit." }),
      );
      assert.include(changed.message, "differs");
      const fresh = yield* tools.task(scope, request);
      assert.deepEqual(engine.writes, []);
      const exact = { ...confirm, dryRunToken: fresh.dryRunToken! };
      const result = yield* tools.task(scope, exact);
      assert.isTrue(result.held);
      yield* failureOf(tools.task(scope, exact));
      yield* failureOf(tools.task(scope, { ...request, task: engine.addTask().id }));
      assert.deepEqual(engine.writes, [
        {
          path: `/api/tasks/${task.id}/messages`,
          body: { kind: "change", text: request.body, by: `Taylor Owner via ${BY}` },
        },
      ]);
    }),
  );
});

it.effect(
  "sends an instruction and recovery with the caller and exact candidate without a prompt",
  () => {
    const engine = agentEngine();
    const candidate = "a".repeat(40);
    const task = engine.addTask({
      state: "doing",
      held: true,
      lane: "paused",
      detail: {
        card: { run: { id: "run-checks", state: "paused", stage: "checks", candidate } },
        settings: [
          {
            seat: "lead",
            effective: { active: "on", harness: "codex", model: "a", reasoning: null },
          },
        ],
        parts: [{ id: "child", number: 2, title: "Child", state: "ready" }],
      },
    });
    return run(
      engine,
      Effect.gen(function* () {
        const tools = yield* BoardAgentTools;
        const delivery = yield* DeliveryService.DeliveryService;
        const request = { task: task.id, action: "recover" } as const;
        yield* failureOf(tools.task(scope, request));
        assert.deepEqual(engine.writes, []);
        yield* delivery.setBoardApprovalKey(engine.key);
        const instruction = yield* tools.task(scope, {
          task: task.id,
          action: "instruct",
          body: "Keep the budget.",
          seat: "lead",
        });
        assert.equal(instruction.settings?.[0]?.effective.harness, "codex");
        assert.equal(instruction.parts?.[0]?.number, 2);
        const choice = { active: "on", harness: "kimi" } as const;
        yield* tools.task(scope, { task: task.id, action: "set-seat", seat: "lead", choice });
        const recovery = yield* tools.task(scope, request);
        const path = `/api/tasks/${task.id}/thread-action`;
        const expected = {
          key: engine.key,
          origin: `thread:env-here/${THREAD}`,
          run: "run-checks",
          candidate,
        };
        assert.deepEqual(engine.writes, [
          {
            path,
            body: { ...expected, action: "instruct", text: "Keep the budget.", seat: "lead" },
          },
          { path, body: { ...expected, action: "set-seat", seat: "lead", choice } },
          { path, body: { ...expected, action: "recover" } },
        ]);
        assert.isUndefined(recovery.dryRunToken);
        assert.notInclude(JSON.stringify([instruction, recovery]), engine.key);
      }),
    );
  },
);
