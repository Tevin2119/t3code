import type {
  DeliveryCard,
  DeliveryLane,
  DeliveryWorker,
} from "@t3tools/client-runtime/delivery/delivery";
import { describe, expect, it } from "vite-plus/test";

import {
  boardLanesPath,
  cardSeatDriver,
  chosenBoardSet,
  deliveryBoardEnabled,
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
  const listed = [{ id: "unsorted" }, { id: "pilot" }];
  it.each([
    ["nothing remembered", {}, listed, "unsorted"],
    ["remembered and listed", { env: "pilot" }, listed, "pilot"],
    ["remembered before the first read", { env: "pilot" }, null, "pilot"],
    ["remembered but removed", { env: "gone" }, listed, "unsorted"],
    ["remembered for another environment", { other: "pilot" }, listed, "unsorted"],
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
