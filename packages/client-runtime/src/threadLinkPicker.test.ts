import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  threadLinkCandidates,
  threadLinkMatcher,
  threadLinkPickerNotice,
} from "./threadLinkPicker.ts";

it.each([
  ["cafe", "Café planning", undefined],
  ["café", "Café planning", undefined],
  ["ışık", "Işık planı", "tr-TR"],
  ["ΒΑΣ", "ΒΑΣΗ", undefined],
  ["demo redirect login", "Fix login redirect demo", undefined],
])("matches %s against %s", (query, text, locale) => {
  expect(threadLinkMatcher(query, locale)(text)).toBeTruthy();
});

it("never offers server-owned work", () => {
  const environmentId = EnvironmentId.make("env-a");
  const thread = (id: string, updatedAt: string, engineIntake?: string) => ({
    id: ThreadId.make(id),
    environmentId,
    title: `Thread ${id}`,
    archivedAt: null,
    updatedAt,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(id),
      ...(engineIntake === undefined ? {} : { engineIntake }),
    },
  });
  const { candidates } = threadLinkCandidates(
    [
      thread("older", "2026-11-01T00:00:00.000Z"),
      thread("newer", "2026-11-02T00:00:00.000Z"),
      thread("board-task", "2026-11-03T00:00:00.000Z", "board-task:board-1:task-7"),
    ],
    environmentId,
    () => 1,
  );
  expect(candidates.map((candidate) => candidate.id)).toEqual(["newer", "older"]);
});

it("tells when the only matching active threads are on other environments", () => {
  const here = EnvironmentId.make("environment-here");
  const remote = EnvironmentId.make("environment-remote");
  const thread = (environmentId: EnvironmentId, title: string, archivedAt: string | null) => ({
    environmentId,
    title,
    archivedAt,
    updatedAt: "2026-12-01T00:00:00.000Z",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make(title),
    },
  });
  const threads = [
    thread(here, "Release notes", null),
    thread(here, "Deploy fix", "2026-12-01T00:00:00.000Z"),
    thread(remote, "Deploy fix", null),
    thread(remote, "Old plan", "2026-12-01T00:00:00.000Z"),
  ];
  const search = (query: string) => {
    const matches = threadLinkMatcher(query);
    return threadLinkCandidates(threads, here, (candidate) => matches(candidate.title));
  };

  expect(search("deploy")).toEqual({ candidates: [], matchesElsewhere: true });
  expect(search("old plan")).toEqual({ candidates: [], matchesElsewhere: false });
  expect(search("release")).toEqual({ candidates: [threads[0]], matchesElsewhere: false });
  expect(search("  ")).toEqual({ candidates: [threads[0]], matchesElsewhere: false });
});

it("lists a phrase match before a newer thread that only shares the words", () => {
  const environmentId = EnvironmentId.make("environment-here");
  const phrase = {
    environmentId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("Fix login"),
    },
    title: "Fix login",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  const words = {
    environmentId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("Login fix"),
    },
    title: "Login fix",
    updatedAt: "2026-12-02T00:00:00.000Z",
  };
  const matches = threadLinkMatcher("fix login");
  expect(
    threadLinkCandidates([words, phrase], environmentId, ({ title }) => matches(title)).candidates,
  ).toEqual([phrase, words]);
});

it("keeps searching until other environments answer, unless a match there already explains it", () => {
  const notice = (input: Partial<Parameters<typeof threadLinkPickerNotice>[0]>) =>
    threadLinkPickerNotice({
      localPending: false,
      localFailed: false,
      otherPending: false,
      matchesElsewhere: false,
      ...input,
    });
  expect(notice({ localPending: true, matchesElsewhere: true })).toBe("searching");
  expect(notice({ localFailed: true, otherPending: true })).toBe("failed");
  expect(notice({ otherPending: true })).toBe("searching");
  expect(notice({ otherPending: true, matchesElsewhere: true })).toBe("elsewhere");
  expect(notice({})).toBe("none");
});
