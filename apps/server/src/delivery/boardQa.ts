import {
  canonicalJsonDigest,
  DeliveryQaReceiptInput,
  DeliveryQaReceiptResult,
  OrchestratorMcpFailure,
  type ThreadId,
  type EnvironmentId,
  type OrchestrationV2Run,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Hex from "effect/encoding/Hex";
import { ServerConfig } from "../config.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { DeliveryService } from "./DeliveryService.ts";

const refused = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: "Cannot verify the QA assignment, checkout or evidence.",
  });
type Receipt = typeof DeliveryQaReceiptInput.Type;
type Proof = NonNullable<OrchestratorMcpThreadReadResult["boardQa"]>;
const inRange = (index: number, count: number) =>
  Number.isSafeInteger(index) && index >= 0 && index < count;
type Binding = Pick<Proof, "assignment" | "candidate" | "checklist"> & {
  readonly acceptanceCount?: number | undefined;
};
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(DeliveryQaReceiptInput));
const decodeResult = Schema.decodeUnknownEffect(DeliveryQaReceiptResult);
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(DeliveryQaReceiptInput));

const correctionSuffix = ".corrected";
const validEvidence = (receipt: Receipt) =>
  receipt.evidence.every((ref) => /^[^\s\p{C}]{1,1024}$/u.test(ref));

const writeOnce = Effect.fn("BoardQa.writeOnce")(function* (
  fs: FileSystem.FileSystem,
  file: string,
  json: string,
) {
  yield* fs
    .writeFileString(file, json, { flag: "wx", mode: 0o600 })
    .pipe(
      Effect.catch(() =>
        fs
          .readFileString(file)
          .pipe(
            Effect.flatMap((existing) =>
              existing === json ? Effect.void : Effect.fail(refused()),
            ),
          ),
      ),
    );
});

// A cancelled task alone says nothing about whether the engine accepted its handoff.
export const makeQaRefusals = Effect.gen(function* () {
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  return Effect.fn("BoardQa.refusal")(function* (
    binding: { key: string; seat: string; taskId: string; machine: string; threadId: string },
    record = false,
  ) {
    if (!fs || !paths || !config) return yield* refused();
    const directory = paths.join(config.stateDir, "board-qa-refusals");
    const file = paths.join(directory, canonicalJsonDigest([binding.key, binding.taskId]));
    const digest = canonicalJsonDigest(binding);
    if (record) {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      yield* writeOnce(fs, file, digest);
    }
    if (!(yield* fs.exists(file))) return false;
    if ((yield* fs.readFileString(file)) !== digest) return yield* refused();
    return true;
  }, Effect.mapError(refused));
});

export const cleanCandidate = Effect.fn("BoardQa.cleanCandidate")(
  function* (
    git: GitVcsDriver["Service"] | undefined,
    cwd: string | null,
    run: OrchestrationV2Run,
    candidate: string,
  ) {
    const strategy = run.workspacePreparation;
    if (
      !git ||
      !cwd ||
      cwd !== run.preparedWorktreePath ||
      strategy?.type !== "worktree" ||
      strategy.baseRef !== candidate ||
      !/^[a-f0-9]{40}$/.test(candidate)
    )
      return false;
    const status = yield* git.execute({
      operation: "boardQa.status",
      cwd,
      args: [
        "--no-optional-locks",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
    });
    return (
      status.exitCode === 0 &&
      !status.stdoutTruncated &&
      status.stdout.split("\0").every((entry) => entry === "" || entry.startsWith("?? .qa/")) &&
      (yield* git.resolveCommit({ cwd, revision: "HEAD" })).commitSha === candidate
    );
  },
  Effect.orElseSucceed(() => false),
);

// The peer can reach its own T3 server, but a link need not work in reverse. Only the
// coordinator files with the engine, after the exact run ends and Git verifies the checkout.
export const makeBoardQa = Effect.gen(function* () {
  const git = Option.getOrUndefined(yield* Effect.serviceOption(GitVcsDriver));
  const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig));
  const threads = Option.getOrUndefined(yield* Effect.serviceOption(ThreadManagementService));
  const inspect = Effect.fn("BoardQa.inspect")(function* (
    threadId: ThreadId,
    binding: Binding,
    filing?: { provider: string; input: Receipt },
  ) {
    if (!threads || !fs || !paths || !config) return yield* refused();
    const { thread, runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
    const run = runs[0];
    if (
      runs.length !== 1 ||
      !run ||
      (filing
        ? run.providerInstanceId !== filing.provider || run.status !== "running"
        : run.status !== "completed") ||
      !(yield* cleanCandidate(git, thread.worktreePath, run, binding.candidate))
    )
      return yield* refused();
    const directory = paths.join(
      config.stateDir,
      "board-qa",
      canonicalJsonDigest([
        threadId,
        run.id,
        binding.assignment,
        binding.candidate,
        binding.checklist,
      ]),
    );
    if (filing) {
      if (
        binding.acceptanceCount === undefined ||
        !inRange(filing.input.acceptanceIndex, binding.acceptanceCount) ||
        !validEvidence(filing.input)
      )
        return yield* refused();
      const json = yield* encodeReceipt(filing.input);
      if (json.length > 8192) return yield* refused();
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      const file = paths.join(directory, String(filing.input.acceptanceIndex));
      // Older servers accepted unusable refs. Keep the original immutable and allow one valid correction.
      const original = (yield* fs.exists(file))
        ? yield* decodeReceipt(yield* fs.readFileString(file))
        : undefined;
      yield* writeOnce(
        fs,
        original && !validEvidence(original) ? file + correctionSuffix : file,
        json,
      );
    }
    const names = (yield* fs.exists(directory)) ? yield* fs.readDirectory(directory) : [];
    const originals = names.filter((name) => /^\d+$/.test(name));
    const entries = new Set(originals);
    const usable = originals.filter(
      (name) =>
        binding.acceptanceCount === undefined || inRange(Number(name), binding.acceptanceCount),
    );
    if (
      usable.length > 128 ||
      names.some(
        (name) =>
          !entries.has(name) &&
          (!name.endsWith(correctionSuffix) ||
            !entries.has(name.slice(0, -correctionSuffix.length))),
      )
    )
      return yield* refused();
    const receipts: Receipt[] = [];
    for (const name of usable) {
      const file = paths.join(directory, name);
      const original = yield* decodeReceipt(yield* fs.readFileString(file));
      if (String(original.acceptanceIndex) !== name) return yield* refused();
      if (validEvidence(original)) receipts.push(original);
      else if (yield* fs.exists(file + correctionSuffix)) {
        const correction = yield* decodeReceipt(yield* fs.readFileString(file + correctionSuffix));
        if (correction.acceptanceIndex !== original.acceptanceIndex || !validEvidence(correction))
          return yield* refused();
        receipts.push(correction);
      }
    }
    return { ...binding, runId: run.id, receipts } satisfies Proof;
  }, Effect.mapError(refused));
  return inspect;
});

export const publishBoardQa = Effect.fn("BoardQa.publish")(function* (
  delivery: DeliveryService["Service"],
  input: {
    task: string;
    run: string;
    seat: string;
    environmentId: EnvironmentId;
    threadId: ThreadId;
    coordinator: EnvironmentId;
    holder: Redacted.Redacted<string>;
    candidate: string;
    acceptance: readonly string[];
    proof: Proof;
  },
) {
  const { candidate, acceptance, proof } = input;
  // Older peers could stage out-of-range indexes. Validate the entire usable set before writing.
  const receipts = proof.receipts.filter((row) => inRange(row.acceptanceIndex, acceptance.length));
  if (
    proof.candidate !== candidate ||
    proof.checklist !== canonicalJsonDigest(acceptance) ||
    new Set(receipts.map((row) => row.acceptanceIndex)).size !== receipts.length ||
    !receipts.every(validEvidence)
  )
    return yield* refused();
  const key = yield* delivery.boardApprovalKey;
  if (!key) return yield* refused();
  const filed = new Set<number>();
  for (const { acceptanceIndex: index, verdict, evidence } of receipts) {
    const item = acceptance[index];
    if (item === undefined || filed.has(index)) return yield* refused();
    const digest = yield* Effect.tryPromise({
      try: () => crypto.subtle.digest("SHA-256", new TextEncoder().encode(item)),
      catch: refused,
    });
    const hash = Hex.encode(new Uint8Array(digest).subarray(0, 8));
    const result = yield* delivery.boardThreadAct({
      method: "POST",
      path: "/api/tasks/" + input.task + "/qa-receipts",
      body: {
        holder: Redacted.value(input.holder),
        candidate,
        run: input.run,
        seat: input.seat,
        seatThread: { threadId: input.threadId, environmentId: input.environmentId },
        acceptance: { index, hash },
        verdict,
        evidence,
        filedBy: input.coordinator,
        key,
      },
    });
    const { qaReceipt } = yield* decodeResult(result.body);
    if (
      qaReceipt.run !== input.run ||
      qaReceipt.seat !== input.seat ||
      qaReceipt.seatThread?.threadId !== input.threadId ||
      qaReceipt.seatThread.environmentId !== input.environmentId ||
      qaReceipt.acceptance?.index !== index ||
      qaReceipt.acceptance.hash !== hash ||
      qaReceipt.verdict !== verdict
    )
      return yield* refused();
    filed.add(index);
  }
  return filed;
}, Effect.mapError(refused));
