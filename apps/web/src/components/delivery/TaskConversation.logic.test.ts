import { parseTask } from "@t3tools/client-runtime/delivery/delivery";
import { describe, expect, it } from "vite-plus/test";

import {
  correctProgress,
  correctionWindow,
  holdsEngineBrief,
  mergeProgress,
  parseTaskFeed,
  projectThreadSeed,
  publicText,
  taskFeedPath,
  type FeedRead,
} from "./TaskConversation.logic";

// Fake values shaped like secrets and private words. None may reach anything the thread shows.
const SENTINELS = [
  "sk-FAKEfakeFAKE1234567890",
  "ghp_FAKEfakeFAKE1234567890",
  "AKIAFAKEFAKEFAKEFAKE",
  "PRIVATE-SEAT-OUTPUT-7731",
  "PROMPT-TEXT-SENTINEL-4410",
];

const task = (extra: Record<string, unknown> = {}) => {
  const view = parseTask({
    id: "t-fixture",
    number: 101,
    title: "Fix the sync",
    body: `Make the sync stop dropping rows. Token: ${SENTINELS[0]}\n\n## How to answer\n${SENTINELS[4]}`,
    requirements: ["Keep the rows", `Use key ${SENTINELS[2]}`],
    acceptance: ["No row is lost"],
    state: "doing",
    lane: "in-work",
    card: { id: "t-fixture", number: 101, title: "Fix the sync", lane: "in-work" },
    timeline: [
      {
        id: "e4",
        at: "2026-12-01T10:00:00Z",
        source: "event",
        kind: "task.submitted",
        text: "Submitted to team development.",
      },
      {
        id: "e5",
        at: "2026-12-01T10:01:00Z",
        source: "event",
        kind: "worktree.created",
        text: "Working folder made.",
        detail: true,
      },
      {
        id: "e6",
        at: "2026-12-01T10:02:00Z",
        source: "event",
        kind: "run.message-answered",
        text: `Answered: ${SENTINELS[3]}`,
      },
      {
        id: "m7",
        at: "2026-12-01T10:03:00Z",
        source: "message",
        kind: "comment",
        sender: "person",
        text: "Please hurry",
        seq: 7,
      },
      {
        id: "e8",
        at: "2026-12-01T10:04:00Z",
        source: "event",
        kind: "run.paused",
        text: `Stopped at build: password=${SENTINELS[1]}`,
      },
    ],
    ...extra,
  });
  if (!view) throw new Error("the fixture did not parse");
  return view;
};

const feedItem = (seq: number, extra: Record<string, unknown> = {}) => ({
  seq,
  at: `2026-12-01T11:0${seq % 10}:00Z`,
  run: "run-1",
  kind: "checks",
  text: `Checks ran ${seq}.`,
  result: { status: "pass", summary: "vp test: pass" },
  id: `event:t-fixture:${seq}:${extra.kind ?? "checks"}`,
  ...extra,
});

const read = (body: unknown): FeedRead => {
  const page = parseTaskFeed(
    { task: "t-fixture", next: null, ...(typeof body === "object" ? body : {}) },
    "t-fixture",
  );
  return page
    ? {
        kind: "page",
        page: mergeProgress({ items: [], lastSeq: 0, next: null }, page),
        incomplete: false,
      }
    : { kind: "failed" };
};
const seed = (feed: FeedRead, view = task(), nativeBrief = false) =>
  projectThreadSeed({ environmentId: "env-1", task: view, feed, nativeBrief });

describe("projectThreadSeed", () => {
  it("leads with the task's brief, built from its own fields only", () => {
    const { brief } = seed(read({ items: [], next: null }));
    expect(brief?.id).toBe("board-seed:brief:env-1:t-fixture");
    expect(brief?.title).toBe("Fix the sync");
    expect(brief?.body).toBe("Make the sync stop dropping rows. ••••••");
    expect(brief?.requirements).toEqual(["Keep the rows", "Use key ••••••"]);
    expect(brief?.acceptance).toEqual(["No row is lost"]);
  });

  it("shows the feed in engine order, once per seq, across overlapping pages", () => {
    const body = {
      items: [
        feedItem(12),
        feedItem(10),
        feedItem(12, { text: "Checks ran again." }),
        feedItem(11),
      ],
      next: null,
    };
    const { history } = seed(read(body));
    expect(history.kind === "items" && history.source).toBe("feed");
    expect(history.kind === "items" && history.items.map((item) => item.id)).toEqual([
      "board-seed:feed:t-fixture:event:t-fixture:10:checks",
      "board-seed:feed:t-fixture:event:t-fixture:11:checks",
      "board-seed:feed:t-fixture:event:t-fixture:12:checks",
    ]);
  });

  it("uses durable identities even when an engine reassigns sequence numbers", () => {
    const first = feedItem(1, { id: "event:t-fixture:1:checks" });
    const replay = feedItem(7, { id: "event:t-fixture:1:checks" });
    const other = feedItem(7, { id: "event:t-fixture:2:checks" });
    const { history } = seed(read({ items: [first, replay, other] }));
    expect(history.kind === "items" && history.items.map((item) => item.id)).toEqual([
      "board-seed:feed:t-fixture:event:t-fixture:1:checks",
      "board-seed:feed:t-fixture:event:t-fixture:2:checks",
    ]);
    expect(seed(read({ items: [replay] })).history).toMatchObject({
      items: [{ id: "board-seed:feed:t-fixture:event:t-fixture:1:checks" }],
    });
  });

  it("does not expose private events or fallback summaries, or call a missing page empty", () => {
    const page = parseTaskFeed(
      {
        task: "t-fixture",
        items: [
          feedItem(1, { visibility: "seat", text: SENTINELS[3] }),
          feedItem(2, { private: true, text: SENTINELS[3] }),
          feedItem(3, { kind: "fallback", result: { summary: SENTINELS[3] } }),
        ],
        next: 3,
      },
      "t-fixture",
    );
    expect(page?.items).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain(SENTINELS[3]);
    expect(
      seed(
        { kind: "page", page: { items: [], lastSeq: 3, next: 3 }, incomplete: true },
        task({ timeline: [] }),
      ).history,
    ).toEqual({ kind: "unavailable" });
    expect(parseTaskFeed({ task: "t-fixture", items: [], next: -1 }, "t-fixture")).toBeNull();
  });

  it("keeps two events with the same words as two items", () => {
    const body = { items: [feedItem(3, { text: "Same." }), feedItem(4, { text: "Same." })] };
    const { history } = seed(read(body));
    expect(history.kind === "items" && history.items.map((item) => item.text)).toEqual([
      "Same.",
      "Same.",
    ]);
  });

  it("gives the same seed when opened or reseeded again", () => {
    const body = { items: [feedItem(1), feedItem(2)], next: null };
    expect(seed(read(body))).toEqual(seed(read(structuredClone(body))));
    expect(seed({ kind: "failed" })).toEqual(seed({ kind: "failed" }));
  });

  it("drops the projected brief once the engine's own brief is a message of the thread", () => {
    const messages = [
      { id: "message:person-1" },
      { id: "message:board-brief:att-plan" },
      { id: "message:person-2" },
    ];
    expect(holdsEngineBrief(messages)).toBe(true);
    expect(holdsEngineBrief([{ id: "message:person-1" }])).toBe(false);
    const withNative = seed(read({ items: [feedItem(1)] }), task(), holdsEngineBrief(messages));
    expect(withNative.brief).toBeNull();
    expect(withNative.history.kind).toBe("items");
    // Nothing projected takes a native message's id.
    const ids = [
      withNative.brief?.id,
      ...(withNative.history.kind === "items"
        ? withNative.history.items.map((item) => item.id)
        : []),
    ];
    for (const message of messages) expect(ids).not.toContain(message.id);
  });

  it("never repeats a fallback's text, which is a seat's own answer", () => {
    const body = {
      items: [
        {
          id: "event:t-fixture:9:fallback",
          seq: 9,
          at: "2026-12-01T12:00:00Z",
          kind: "fallback",
          text: SENTINELS[3],
          fallback: { stage: "build", seat: "builder", fullAuto: false },
        },
        feedItem(10, { kind: "nudge", text: "reserved" }),
        feedItem(11, {
          kind: "full-auto",
          text: `Blocked: ${SENTINELS[1]}`,
          result: { status: "fail", summary: `token=${SENTINELS[0]}` },
        }),
        feedItem(12, {
          kind: "decision-asked",
          decision: { answer: { path: `/api/tasks/x/messages?k=${SENTINELS[2]}` } },
        }),
      ],
    };
    const { history } = seed(read(body));
    expect(history.kind === "items" && history.items).toEqual([
      {
        id: "board-seed:feed:t-fixture:event:t-fixture:9:fallback",
        at: "2026-12-01T12:00:00Z",
        text: null,
        summary: null,
        fallback: { stage: "build", seat: "builder" },
      },
      {
        id: "board-seed:feed:t-fixture:event:t-fixture:11:full-auto",
        at: "2026-12-01T11:01:00Z",
        text: "Blocked: ••••••",
        summary: "••••••",
        fallback: null,
      },
      {
        id: "board-seed:feed:t-fixture:event:t-fixture:12:decision-asked",
        at: "2026-12-01T11:02:00Z",
        text: "Checks ran 12.",
        summary: "vp test: pass",
        fallback: null,
      },
    ]);
  });

  it("falls back to the task's timeline on an engine without the feed, with its events only", () => {
    const { history } = seed({ kind: "failed" });
    expect(history.kind === "items" && history.source).toBe("timeline");
    expect(history.kind === "items" && history.items.map((item) => [item.id, item.text])).toEqual([
      ["board-seed:timeline:t-fixture:e4", "Submitted to team development."],
    ]);
  });

  it("falls back the same way when the feed answers with something that is not a feed", () => {
    expect(seed(read({ error: "no route" })).history.kind).toBe("items");
    expect(seed(read("<html>")).history).toEqual(seed({ kind: "failed" }).history);
  });

  it("says the history is unavailable when the engine serves neither feed nor timeline", () => {
    for (const timeline of [undefined, null, "e4"]) {
      const view = task({ timeline });
      expect(seed({ kind: "failed" }, view).history).toEqual({ kind: "unavailable" });
    }
  });

  it("says there is no activity yet for a feed or a timeline that is served and empty", () => {
    expect(seed(read({ items: [], next: null })).history).toMatchObject({
      kind: "items",
      source: "timeline",
    });
    expect(seed(read({ items: [], next: null }), task({ timeline: [] })).history).toEqual({
      kind: "empty",
      source: "feed",
    });
    expect(seed({ kind: "failed" }, task({ timeline: [] })).history).toEqual({
      kind: "empty",
      source: "timeline",
    });
  });

  it("claims neither state while the feed is still being read", () => {
    expect(seed({ kind: "pending" }).history).toMatchObject({ kind: "items", source: "timeline" });
    const pending = seed({ kind: "pending" }, task({ timeline: [] }));
    expect(pending.history).toEqual({ kind: "pending" });
    expect(pending.brief).not.toBeNull();
  });

  it("lets no sentinel reach the seed", () => {
    const body = {
      items: [
        {
          id: "event:t-fixture:1:fallback",
          seq: 1,
          kind: "fallback",
          text: SENTINELS[3],
          fallback: { stage: "qa", seat: "qa" },
        },
        feedItem(2, { text: `merge blocked: api_key=${SENTINELS[1]}` }),
      ],
    };
    const shown = JSON.stringify([seed(read(body)), seed({ kind: "failed" })]);
    for (const sentinel of SENTINELS) expect(shown).not.toContain(sentinel);
  });
});

describe("feed reading", () => {
  it("rejects foreign, mixed, legacy and malformed progress pages as a unit", () => {
    for (const item of [
      feedItem(1, { id: undefined }),
      feedItem(1, { id: "event:other:1:checks" }),
      feedItem(1, { id: "event:t-fixture:1:merge" }),
      feedItem(1, { id: "event:t-fixture:bad:checks" }),
    ]) {
      expect(
        parseTaskFeed({ task: "t-fixture", items: [feedItem(2), item], next: null }, "t-fixture"),
      ).toBeNull();
    }
    for (const owner of [undefined, "other"])
      expect(parseTaskFeed({ task: owner, items: [], next: null }, "t-fixture")).toBeNull();
  });

  it("never promotes legacy diagnostics with missing visibility to public history", () => {
    const timeline = [
      "run.paused",
      "run.failed",
      "attempt.ended",
      "task.submitted",
      "unknown.diagnostic",
    ].map((kind) => ({ id: kind, kind, source: "event", text: SENTINELS[3] }));
    expect(seed({ kind: "failed" }, task({ timeline })).history).toEqual({ kind: "unavailable" });
    expect(
      seed({ kind: "failed" }, task({ timeline: [{ ...timeline[0], private: true }] })).history,
    ).toEqual({ kind: "unavailable" });
    expect(JSON.stringify(seed({ kind: "failed" }, task({ timeline })))).not.toContain(
      SENTINELS[3],
    );
  });

  it.each([
    [2364, "worker-start", "worker", { seat: "builder", stage: "build" }],
    [2367, "worker-stop", "worker", { seat: "builder", state: "done" }],
    [2387, "worker-wait", "wait", { stage: "review", needsPerson: true }],
    [2391, "review-verdict", "review", { seat: "reviewer", verdict: "approve" }],
    [2395, "qa-verdict", "qa", { seat: "qa", verdict: "pass" }],
  ] as const)(
    "replays the public brief and progress in historical fixture #%s",
    (number, kind, field, detail) => {
      const id = "task-" + number;
      const view = task({ id, number, card: { id, number, title: "Current title" } });
      const page = parseTaskFeed(
        {
          task: id,
          items: [
            {
              kind: "brief",
              id: `revision:${id}:1:brief`,
              seq: 1,
              brief: { title: "Original title", body: "Original instructions", revision: 1 },
            },
            {
              kind,
              id: `event:${id}:4:${kind}`,
              seq: 8,
              [field]: { ...detail, receipt: SENTINELS[3] },
              text: "Progress",
            },
            {
              kind: "evidence-link",
              id: `event:${id}:5:evidence-link`,
              seq: 10,
              text: "Attached",
              evidence: "/api/files/f1",
            },
          ],
          next: null,
        },
        id,
      );
      if (!page) throw new Error("Missing progress");
      const output = seed({ kind: "page", page, incomplete: false }, view);
      expect(output.brief).toMatchObject({
        title: "Original title",
        body: "Original instructions",
        requirements: ["Keep the rows", "Use key ••••••"],
        acceptance: ["No row is lost"],
      });
      expect(output.history).toMatchObject({
        kind: "items",
        items: [{ text: "Progress", summary: expect.any(String) }, { evidence: "/api/files/f1" }],
      });
      expect(JSON.stringify(output)).not.toContain(SENTINELS[3]);
    },
  );

  it("only accepts exact public worker evidence references on attachment events", () => {
    const route = "/api/worker-evidence/" + "a1".repeat(32);
    const items = [
      route,
      route + "?key=secret",
      route + "#file",
      route + "/../other",
      route.slice(0, -1),
      route + "a",
      route.replace("a1", "%61"),
      "https://other.invalid" + route,
      "/" + route,
      route,
      route,
    ].map((evidence, index) =>
      feedItem(index + 1, {
        kind: index === 9 ? "checks" : "evidence-link",
        evidence,
        ...(index === 10 ? { visibility: "private" } : {}),
      }),
    );
    const page = parseTaskFeed({ task: "t-fixture", items, next: null }, "t-fixture");
    expect(
      page?.items.filter((item) => item.evidence).map((item) => [item.seq, item.evidence]),
    ).toEqual([[1, route]]);
  });

  it("withdraws and restores evidence at the same slot without changing the tail", () => {
    const route = "/api/worker-evidence/" + "ab".repeat(32);
    const page = (available: boolean, evidence?: string) =>
      parseTaskFeed(
        {
          task: "t-fixture",
          items: [feedItem(21, { kind: "evidence-link", available, evidence }), feedItem(90)],
          next: null,
        },
        "t-fixture",
      )!;
    const original = page(true, route);
    const withdrawn = correctProgress(original, page(false, route));
    expect(withdrawn.items[0]?.evidence).toBeUndefined();
    expect(withdrawn.lastSeq).toBe(90);
    expect(correctionWindow(withdrawn, 0)).toBe(20);
    expect(correctProgress(withdrawn, page(false))).toBe(withdrawn);
    expect(correctProgress(withdrawn, original)).toEqual(original);
  });

  it("checks existing verdicts without rewinding or advancing past unseen events", () => {
    const verdict = {
      kind: "review-verdict",
      id: "event:t-fixture:40:review-verdict",
      seq: 81,
      review: { verdict: "approve" },
      text: "Approved.",
    };
    const page = (items: unknown[]) =>
      parseTaskFeed({ task: "t-fixture", items, next: null }, "t-fixture")!;
    const applied = page([verdict, feedItem(200)]);
    expect(correctionWindow(applied, 0)).toBe(80);
    const corrected = correctProgress(
      applied,
      page([{ ...verdict, text: "Set aside." }, feedItem(300)]),
    );
    expect(corrected.lastSeq).toBe(200);
    expect(corrected.items.map((item) => item.text)).toEqual(["Set aside.", "Checks ran 200."]);
    const rescinded = correctProgress(
      applied,
      page([{ ...verdict, review: { verdict: "approve", stood: false } }]),
    );
    expect(rescinded.items[0]?.superseded).toBe(true);
    expect(correctionWindow(page([feedItem(3)]), 0)).toBeNull();
    expect(correctionWindow(corrected, 200)).toBe(80);
  });

  it("upserts a recovered verdict at its new slot and retains it through an empty tail", () => {
    const original = {
      id: "event:t-fixture:4:review-verdict",
      kind: "review-verdict",
      review: { verdict: "approve" },
    };
    const page = (items: unknown[]) =>
      parseTaskFeed({ task: "t-fixture", items, next: null }, "t-fixture")!;
    const merged = mergeProgress(
      page([{ ...original, seq: 9, text: "Old" }]),
      page([{ ...original, seq: 22, text: "Recovered" }]),
    );
    expect(mergeProgress(merged, page([])).lastSeq).toBe(22);
    expect(mergeProgress(merged, page([])).items).toMatchObject([{ seq: 22, text: "Recovered" }]);
  });

  it("asks for the first page of the feed", () => {
    expect(taskFeedPath("t-fixture")).toBe(
      "/api/tasks/t-fixture/feed?include=progress&since=0&limit=100",
    );
  });

  it("cuts the engine's instructions to the team out of public text", () => {
    expect(publicText(`Do it.\nHow to answer\n${SENTINELS[4]}`)).toBe("Do it.");
    expect(publicText("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBe(
      "••••••",
    );
  });
});
