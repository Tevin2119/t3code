import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Git from "../vcs/GitVcsDriver.ts";

// Leave room for the prompt and envelope under the linked request limit.
const maxBytes = 5 * 1024 * 1024;
const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
export const BoardPreparation = Schema.Struct({
  board: Schema.String,
  team: Schema.String,
  base: Schema.String,
  candidate: sha,
  transfer: Schema.optional(
    Schema.Struct({
      parent: sha,
      pack: Schema.String.check(Schema.isMaxLength(Math.ceil(maxBytes / 3) * 4)),
    }),
  ),
});
const refused = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "T3 could not verify the board candidate. Check the shared base and the 5 MiB transfer limit.",
  });

const command = (
  git: Git.GitVcsDriver["Service"],
  cwd: string,
  args: string[],
  stdin?: string | Uint8Array,
) =>
  git
    .execute({
      operation: "boardCandidate." + args[0],
      cwd,
      args: ["--no-replace-objects", ...args],
      timeoutMs: 30000,
      env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
      ...(stdin === undefined ? {} : { stdin }),
    })
    .pipe(Effect.map((r) => r.stdout.trim()));

// Pack only committed objects beyond the board branch. Never snapshot the working directory.
export const packCandidate = (
  git: Git.GitVcsDriver["Service"],
  fs: FileSystem.FileSystem,
  cwd: string,
  base: string,
  candidate: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* command(git, cwd, ["check-ref-format", "refs/heads/" + base]);
      const parent = yield* command(git, cwd, [
        "merge-base",
        candidate,
        "refs/remotes/origin/" + base,
      ]).pipe(
        Effect.catch(() => command(git, cwd, ["merge-base", candidate, "refs/heads/" + base])),
      );
      if (!/^[a-f0-9]{40}$/.test(parent)) return yield* refused();
      if (parent === candidate) return { parent, pack: "" };
      const dir = yield* fs.makeTempDirectoryScoped();
      const prefix = dir + "/candidate";
      const hash = yield* command(
        git,
        cwd,
        ["pack-objects", "--revs", "--quiet", prefix],
        candidate + "\n^" + parent + "\n",
      );
      if (!/^[a-f0-9]{40}$/.test(hash)) return yield* refused();
      const file = prefix + "-" + hash + ".pack";
      if (Number((yield* fs.stat(file)).size) > maxBytes) return yield* refused();
      return { parent, pack: Buffer.from(yield* fs.readFile(file)).toString("base64") };
    }),
  ).pipe(Effect.mapError(refused));

export const receiveCandidate = (
  git: Git.GitVcsDriver["Service"],
  fs: FileSystem.FileSystem,
  cwd: string,
  input: typeof BoardPreparation.Type,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { candidate, base, transfer } = input;
      const has = (id: string) =>
        command(git, cwd, ["rev-parse", "--verify", id + "^{commit}"]).pipe(
          Effect.map((value) => value === id),
          Effect.orElseSucceed(() => false),
        );
      if (yield* has(candidate)) return;
      if (!transfer) return yield* refused();
      const { parent, pack } = transfer;
      const bytes = Buffer.from(pack, "base64");
      if (bytes.length > maxBytes || bytes.toString("base64") !== pack) return yield* refused();
      yield* command(git, cwd, ["check-ref-format", "refs/heads/" + base]);
      if (!(yield* has(parent))) {
        yield* command(git, cwd, [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          "origin",
          "refs/heads/" + base,
        ]);
        if (!(yield* has(parent))) return yield* refused();
      }
      if (parent === candidate) return;
      // Quarantine until Git verifies connectivity and ancestry. Import only the requested graph.
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* command(git, dir, ["init", "--quiet"]);
      const objects = yield* command(git, cwd, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "objects",
      ]);
      if (!objects || /[\r\n]/.test(objects)) return yield* refused();
      yield* fs.writeFileString(dir + "/.git/objects/info/alternates", objects + "\n");
      yield* command(
        git,
        dir,
        ["index-pack", "--strict", "--stdin", "--max-input-size=" + maxBytes],
        bytes,
      );
      yield* command(git, dir, ["merge-base", "--is-ancestor", parent, candidate]);
      yield* command(git, cwd, [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        dir,
        candidate,
      ]);
      if (!(yield* has(candidate))) return yield* refused();
    }),
  ).pipe(Effect.mapError(refused));
