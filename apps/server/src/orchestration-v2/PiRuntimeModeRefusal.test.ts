import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { buildInitialPiProviderSnapshot } from "@t3tools/provider-pi/testing";
import {
  PI_RUNTIME_MODES,
  runtimeModeProblem,
} from "@t3tools/provider-core/server/runtimeModeSupport";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { PiOrchestratorReplayHarness } from "./Adapters/PiAdapterV2.testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import { readReplayFixtureTranscript } from "./testkit/ProviderReplayFixtures.ts";

const instanceId = ProviderInstanceId.make("pi");

it.effect.each(["approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
  "Pi %s: refusal preserves mode and permits the same command after switching",
  (runtimeMode) =>
    Effect.gen(function* () {
      const snapshot: ServerProvider = {
        ...(yield* buildInitialPiProviderSnapshot({
          enabled: true,
          binaryPath: "pi",
          launchArgs: "",
          customModels: [],
        })),
        instanceId,
        driver: ProviderDriverKind.make("pi"),
      };
      const transcript = yield* PiOrchestratorReplayHarness.decodeTranscript(
        yield* readReplayFixtureTranscript(
          new URL("./testkit/fixtures/simple/pi_transcript.ndjson", import.meta.url),
        ),
      );
      const registry = PiOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript);
      const layer = ProviderReplayHarness.layerWithRegistry(
        { name: `pi-mode-${runtimeMode}` },
        registry,
        {
          runEffectWorker: false,
          enforceRuntimeModeAvailability: true,
          providerInstances: {
            getInstance: () =>
              Effect.succeed({
                snapshot: { getSnapshot: Effect.succeed(snapshot) },
              } as ProviderInstance),
          },
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const threadId = ThreadId.make(`thread:pi:${runtimeMode}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${runtimeMode}`),
          threadId,
          projectId: ProjectId.make("project:pi-modes"),
          title: "Replay fixture: simple",
          modelSelection: { instanceId, model: "openrouter/deepseek/deepseek-v4-flash" },
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const command = {
          type: "message.dispatch",
          commandId: CommandId.make(`send:${runtimeMode}`),
          threadId,
          messageId: MessageId.make(`message:${runtimeMode}`),
          text: "Respond with the following text: fixture simple ok",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        } as const;
        if (runtimeMode !== "full-access") {
          const refused = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.ok(refused._tag === "OrchestratorRuntimeModeRefusedError");
          assert.equal(refused.runtimeMode, runtimeMode);
          assert.equal(refused.reason, runtimeModeProblem(PI_RUNTIME_MODES, runtimeMode));
          assert.include(refused.message, refused.reason);
          yield* worker.drain();
          const records = yield* orchestrator.getThreadRecords(threadId, [
            "runs",
            "providerSessions",
          ]);
          assert.equal(records.thread.runtimeMode, runtimeMode);
          assert.lengthOf(records.runs, 0);
          assert.lengthOf(records.providerSessions, 0);
          assert.ok(Option.isNone(yield* receipts.getByCommandId(command.commandId)));
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`switch:${runtimeMode}`),
            threadId,
            runtimeMode: "full-access",
          });
        }
        // Subscribe before draining the start effect, then await the persisted completion.
        const completed = yield* orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.threadId === threadId &&
              event.payload.status === "completed",
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* orchestrator.dispatch(command);
        yield* worker.drain();
        yield* Fiber.join(completed);
        yield* worker.drain();
        const records = yield* orchestrator.getThreadRecords(threadId, [
          "runs",
          "providerSessions",
        ]);
        assert.equal(records.thread.runtimeMode, "full-access");
        assert.equal(records.runs[0]?.status, "completed");
        assert.lengthOf(records.providerSessions, 1);
      }).pipe(Effect.provide(layer));
    }),
);
