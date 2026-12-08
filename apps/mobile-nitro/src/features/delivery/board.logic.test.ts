import type {
  DeliveryCard,
  DeliveryLane,
  DeliveryWorker,
} from "@t3tools/client-runtime/delivery/delivery";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  boardLanesPath,
  boardMenuItems,
  boardRefusedAsGone,
  cardAge,
  cardSeatDriver,
  cardStateLabel,
  chosenBoardSet,
  deliveryBoardEnabled,
  laneLabel,
  rememberedBoardGone,
  shownLane,
  withBoardChoice,
} from "./board.logic.ts";

const lane = (id: string, cards: number): DeliveryLane => ({
  lane: id,
  title: id,
  cards: Array.from({ length: cards }, (_, index) => ({ id: `${id}-${index}` }) as DeliveryCard),
});

const worker = (patch: Partial<DeliveryWorker>): DeliveryWorker => ({
  seat: "lead",
  harness: null,
  role: null,
  stage: "build",
  specialist: null,
  since: null,
  waiting: null,
  waitingWhy: null,
  ...patch,
});

describe("deliveryBoardEnabled", () => {
  it.each([
    [null, false],
    [{}, false],
    [{ delivery: { enabled: false } }, false],
    [{ delivery: {} }, false],
    [{ delivery: { enabled: true } }, true],
  ])("%j shows the board: %s", (settings, shown) => {
    expect(deliveryBoardEnabled(settings)).toBe(shown);
  });
});

describe("chosenBoardSet", () => {
  const listed = [{ id: "unsorted" }, { id: "launch" }];
  it.each([
    ["nothing remembered", {}, listed, "unsorted"],
    ["remembered and listed", { env: "launch" }, listed, "launch"],
    ["remembered before the first read", { env: "launch" }, null, "launch"],
    ["remembered but removed", { env: "gone" }, listed, "unsorted"],
    ["remembered for another environment", { other: "launch" }, listed, "unsorted"],
    ["web's retired pilot board", { env: "pilot" }, null, "unsorted"],
  ])("%s", (_case, saved, sets, expected) => {
    expect(chosenBoardSet(saved, "env", sets)).toBe(expected);
  });
});

describe("withBoardChoice", () => {
  it("replaces only this environment's board and does not store the default", () => {
    const saved = { env: "pilot", other: "ops" };
    expect(withBoardChoice(saved, "env", "launch")).toEqual({ env: "launch", other: "ops" });
    expect(withBoardChoice(saved, "env", "unsorted")).toEqual({ other: "ops" });
  });
});

describe("shownLane", () => {
  const lanes = [lane("draft", 0), lane("queue", 2), lane("completed", 1)];
  it.each([
    ["the picked lane, even when empty", "draft", "draft"],
    ["the first lane with cards when nothing is picked", null, "queue"],
    ["the first lane with cards when the picked one is gone", "paused", "queue"],
  ])("%s", (_case, picked, expected) => {
    expect(shownLane(lanes, picked)?.lane).toBe(expected);
  });

  it("falls back to the first lane on an empty board, and to nothing without lanes", () => {
    expect(shownLane([lane("draft", 0), lane("queue", 0)], null)?.lane).toBe("draft");
    expect(shownLane([], "queue")).toBeNull();
  });
});

describe("cardSeatDriver", () => {
  it.each([
    ["no seat", [], null],
    ["a working seat's harness as its driver", [worker({ harness: "claude" })], "claudeAgent"],
    [
      "the working seat before a held one",
      [worker({ seat: "qa", harness: "codex", waiting: "slot" }), worker({ harness: "dsh" })],
      "deepseek",
    ],
    ["a harness T3 has no driver for", [worker({ harness: "mystery" })], null],
  ])("%s", (_case, workers, driver) => {
    const seat = cardSeatDriver({ workers });
    expect(seat?.driver ?? null).toBe(driver);
    if (workers.length === 0) expect(seat).toBeNull();
  });
});

it("reads the chosen board on web's default view", () => {
  expect(boardLanesPath("pilot work")).toBe("/api/lanes?view=development&set=pilot%20work");
});

describe("a remembered board the engine no longer has", () => {
  it.each([
    ["the engine refuses the board", 'no board "launch"', "launch", true],
    ["the default board is never reset", 'no board "unsorted"', "unsorted", false],
    ["another refusal", "Delivery engine not reachable", "launch", false],
    ["no error", null, "launch", false],
  ])("%s", (_case, error, set, reset) => {
    expect(boardRefusedAsGone(error, set)).toBe(reset);
  });

  it("keeps the title menu while a remembered board is shown, listed or not", () => {
    expect(boardMenuItems(null, "launch")?.map((item) => item.id)).toEqual(["unsorted", "launch"]);
    expect(boardMenuItems([{ id: "unsorted", title: "Unsorted" }], "unsorted")).toBeNull();
    expect(
      boardMenuItems(
        [
          { id: "unsorted", title: "Unsorted" },
          { id: "pilot", title: "Pilot" },
        ],
        "unsorted",
      )?.map((item) => item.title),
    ).toEqual(["Unsorted", "Pilot"]);
  });
});

describe("cardStateLabel", () => {
  const card = (patch: Partial<Parameters<typeof cardStateLabel>[0]>) => ({
    workers: [],
    stage: null,
    waitingOn: null,
    state: "intake",
    ...patch,
  });
  it.each([
    ["a seat at work", card({ workers: [worker({})], stage: "build" }), "Working: build"],
    ["at a stage with the team", card({ waitingOn: "team", stage: "review" }), "At review"],
    ["with the team", card({ waitingOn: "team" }), "With the team"],
    ["waiting on a person", card({ waitingOn: "person" }), "Waiting on you"],
    ["waiting on the clock", card({ waitingOn: "clock" }), "Waiting to try again"],
    ["closed, waiting on nothing", card({ state: "completed" }), "completed"],
  ])("%s", (_case, input, label) => {
    expect(cardStateLabel(input, mFallback)).toBe(label);
  });
});

describe("malformed engine payloads", () => {
  it("shows no age for a card without a readable time", () => {
    expect(cardAge("", 0, mFallback)).toBeNull();
    expect(cardAge("yesterday", 0, mFallback)).toBeNull();
    expect(
      cardAge("2026-12-01T00:00:00.000Z", Date.parse("2026-12-01T00:05:00.000Z"), mFallback),
    ).toBe("5m");
  });

  it("names an unnamed lane", () => {
    expect(laneLabel(lane("", 1), mFallback)).toBe("Other");
    expect(laneLabel(lane("queue", 1), mFallback)).toBe("Queue");
  });
});

describe("rememberedBoardGone", () => {
  const listed = [{ id: "unsorted" }, { id: "launch" }];
  it.each([
    ["nothing remembered", {}, listed, false],
    ["remembered and listed", { env: "launch" }, listed, false],
    ["remembered before the first read", { env: "launch" }, null, false],
    ["remembered but dropped from a listing", { env: "gone" }, listed, true],
    ["dropped for another environment only", { other: "gone" }, listed, false],
  ])("%s", (_case, saved, sets, gone) => {
    expect(rememberedBoardGone(saved, "env", sets)).toBe(gone);
  });
});
