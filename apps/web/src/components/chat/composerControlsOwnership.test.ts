import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  hasTeam: false,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });
  it("moves team controls into the overflow after the mode chip", () => {
    const result = resolveComposerControlsOwnership({
      ...base,
      hasTeam: true,
      matchesDefault: false,
      measuredHiddenBlockCount: 2,
    });
    expect(result.hiddenBlockIds).toEqual(["team", "mode"]);
  });
});
