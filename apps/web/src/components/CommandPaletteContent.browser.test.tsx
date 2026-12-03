import { FolderIcon } from "lucide-react";
import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import type { CommandPaletteGroup } from "./CommandPalette.logic";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandPaletteResults } from "./CommandPaletteResults";
import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "./ui/combobox";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "./ui/select";

function LongPalette() {
  const items = Array.from({ length: 40 }, (_, index) => `Project ${index}`);
  return (
    <CommandDialog open>
      <CommandDialogPopup aria-label="Command palette">
        <CommandPaletteContent items={items} inputProps={{ placeholder: "Search projects" }}>
          <CommandList>
            {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
          </CommandList>
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function SubmenuPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            inputProps={{
              placeholder: "Search projects",
              startAddon: (
                <button type="button" aria-label="Back">
                  Back
                </button>
              ),
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

const MANY_FOLDERS: CommandPaletteGroup = {
  value: "directories",
  label: "Directories",
  items: Array.from({ length: 40 }, (_, index) => ({
    kind: "action" as const,
    value: `folder-${index}`,
    searchTerms: [`folder-${index}`],
    title: `folder-${index}`,
    icon: <FolderIcon />,
    run: async () => undefined,
  })),
};

function DisabledInputPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="File picker">
          <CommandPaletteContent
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function SwapToDisabledInputPalette() {
  const [mode, setMode] = useState<"command" | "files">("command");
  return (
    // Base UI's focusout restore only fires on DOM removal in Chromium, not Firefox/WebKit.
    <CommandDialog open disablePointerDismissal>
      <CommandDialogPopup aria-label={mode === "command" ? "Command palette" : "File picker"}>
        {mode === "command" ? (
          <CommandPaletteContent
            key="command"
            items={["Go to file"]}
            inputProps={{
              placeholder: "Search commands",
              onKeyDown: (event) => {
                if (event.key === "p" && event.ctrlKey) {
                  event.preventDefault();
                  setMode("files");
                }
              },
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        ) : (
          <CommandPaletteContent
            key="files"
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        )}
      </CommandDialogPopup>
    </CommandDialog>
  );
}

function PaletteOverOpenCombobox() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  return (
    <>
      <Combobox items={["main"]}>
        <ComboboxTrigger>Branch</ComboboxTrigger>
        <ComboboxPopup>
          <ComboboxSearchInput
            aria-label="Search refs"
            onKeyDown={(event) => {
              if (event.key === "k" && event.ctrlKey) setPaletteOpen(true);
            }}
          />
          <ComboboxList>
            {(item: string) => (
              <ComboboxItem key={item} value={item}>
                {item}
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
      <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={["Project A"]} inputProps={{ placeholder: "Search" }}>
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function PaletteOverOpenSelect() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  return (
    <>
      <Select defaultValue="off">
        <SelectTrigger aria-label="Thread notifications">
          <SelectValue />
        </SelectTrigger>
        <SelectPopup
          onKeyDown={(event) => {
            if (event.key === "k" && event.ctrlKey) setPaletteOpen(true);
          }}
        >
          <SelectItem value="off">Off</SelectItem>
          <SelectItem value="always">Always</SelectItem>
        </SelectPopup>
      </Select>
      <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent items={["Project A"]} inputProps={{ placeholder: "Search" }}>
            <CommandList>
              {(item: string) => (
                <CommandItem key={item} value={item}>
                  {item}
                </CommandItem>
              )}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

describe("CommandPaletteContent", () => {
  it("returns focus to the closed popup's trigger when the palette closes with Escape", async () => {
    await using _screen = await render(<PaletteOverOpenSelect />);
    const trigger = page.getByRole("combobox", { name: "Thread notifications" });
    await userEvent.click(trigger);
    await expect.element(page.getByRole("option", { name: "Off" })).toHaveFocus();

    await userEvent.keyboard("{Control>}k{/Control}");
    await expect.element(page.getByPlaceholder("Search")).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
  });

  it("closes a popup whose search field had focus when the palette opened from the keyboard", async () => {
    await using _screen = await render(<PaletteOverOpenCombobox />);
    await userEvent.click(page.getByText("Branch"));
    await expect.element(page.getByLabelText("Search refs")).toHaveFocus();
    await expect.element(page.getByRole("option", { name: "main" })).toBeVisible();

    await userEvent.keyboard("{Control>}k{/Control}");

    await expect.element(page.getByPlaceholder("Search")).toHaveFocus();
    // The modal palette hides the page from role queries, so look for the picker in the DOM.
    await expect.poll(() => document.querySelector('[data-slot="combobox-positioner"]')).toBeNull();
  });

  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByPlaceholder("Search projects")).toHaveFocus();
  });

  // The board's repository browse puts the palette's content in an ordinary dialog, where nothing
  // above it has a definite height. The list must still scroll inside the panel's bound.
  it("scrolls a long list inside its bound when nothing above it has a height", async () => {
    await using screen = await render(
      <div className="flex w-[32rem] flex-col gap-2 rounded-md border p-2">
        <CommandPaletteContent
          aria-label="Folder of the repository"
          autoHighlight={false}
          escapeLabel="Cancel"
          inputProps={{ "aria-label": "Folder of the repository" }}
          mode="none"
          onValueChange={() => undefined}
          panelSize="list"
          value=""
        >
          <CommandPaletteResults
            groups={[MANY_FOLDERS]}
            highlightedItemValue={null}
            isActionsOnly={false}
            keybindings={[]}
            onExecuteItem={() => undefined}
          />
        </CommandPaletteContent>
      </div>,
    );
    const viewport = screen.container
      .querySelector<HTMLElement>('[data-slot="command-list"]')!
      .closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const rows = screen.container.querySelectorAll('[data-slot="command-item"]');

    expect(rows.length).toBe(40);
    // 28rem is the panel's bound; the viewport stops there and the rest is reached by scrolling.
    expect(viewport.clientHeight).toBeLessThanOrEqual(28 * 16 + 1);
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    const last = rows[rows.length - 1]!;
    expect(last.getBoundingClientRect().top).toBeGreaterThan(
      viewport.getBoundingClientRect().bottom,
    );
    viewport.scrollTop = viewport.scrollHeight;
    expect(viewport.scrollTop).toBeGreaterThan(0);
    expect(last.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().bottom + 1,
    );
  });

  it("focuses the dialog popup when its search input is disabled", async () => {
    await using _screen = await render(<DisabledInputPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });

  it("focuses the dialog popup when an open palette swaps to a disabled search input", async () => {
    await using _screen = await render(<SwapToDisabledInputPalette />);
    await expect.element(page.getByPlaceholder("Search commands")).toHaveFocus();

    await userEvent.keyboard("{Control>}p{/Control}");

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });

  it.each([
    { height: 900, top: 225 },
    { height: 620, top: 138 },
  ])("sits low without shrinking in a $height px tall window", async ({ height, top }) => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1440, height);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using _screen = await render(<LongPalette />);

    const popup = page.getByRole("dialog", { name: "Command palette" });
    await expect.element(popup).toBeVisible();
    await expect
      .poll(() => {
        const bounds = popup.element().getBoundingClientRect();
        return { top: Math.round(bounds.top), height: Math.round(bounds.height) };
      })
      .toEqual({ top, height: 420 });
  });
});
