import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, screen, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { StatusPopover, type StatusPopoverMode } from "../src/shell/StatusPopover";
import { StatusDetails, SystemStatusPanel } from "../src/sidebar/SystemStatusPanel";
import type { SystemStatus } from "../src/state/types";

const NOW = 1_800_000_000_000;
const BASE_SEC = Math.floor(NOW / 1000);
const GiB = 1024 ** 3;

const STATUS: SystemStatus = {
  osName: "Linux",
  osArch: "x64",
  cpuModel: "AMD",
  cpuCores: 16,
  cpuUsage: 4,
  memUsed: 12 * GiB,
  memTotal: 32 * GiB,
  uptime: 3 * 86400 + 2 * 3600,
  hostname: "box",
  quota: [
    {
      label: "local",
      source: "claude",
      fiveHour: { utilization: 0.36, resetsAt: BASE_SEC + 2 * 3600 + 10 * 60 },
      sevenDay: null,
      fetchedAt: NOW - 2 * 60_000,
    },
    {
      label: "work",
      source: "claude",
      fiveHour: { utilization: 0.92, resetsAt: BASE_SEC + 48 * 60 },
      sevenDay: null,
      fetchedAt: NOW - 2 * 60_000,
    },
  ],
};

function Harness({
  accounts = ["work"],
  defaultAccount = null as string | null,
  connected = true,
  previewCount = 0,
  onSetDefault = vi.fn(),
}: {
  accounts?: string[];
  defaultAccount?: string | null;
  connected?: boolean;
  previewCount?: number;
  onSetDefault?: (account: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<StatusPopoverMode>("status");
  const statusRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  return (
    <div>
      <button type="button" data-testid="outside">
        Outside
      </button>
      <SystemStatusPanel
        status={STATUS}
        connected={connected}
        accounts={accounts}
        defaultAccount={defaultAccount}
        now={NOW}
        statusOpen={open && mode === "status"}
        statusButtonRef={statusRef}
        onOpenStatus={() => {
          setAnchor(statusRef.current);
          setMode("status");
          setOpen((v) => !(v && mode === "status"));
        }}
        previewCount={previewCount}
        previewsOpen={open && mode === "previews"}
        previewButtonRef={previewRef}
        onOpenPreviews={
          previewCount > 0
            ? () => {
                setAnchor(previewRef.current);
                setMode("previews");
                setOpen((v) => !(v && mode === "previews"));
              }
            : undefined
        }
      />
      <StatusPopover
        open={open}
        mode={mode}
        anchor={anchor}
        placement="sidebar"
        onClose={() => setOpen(false)}
      >
        {mode === "previews" ? (
          <div data-testid="previews-body">Preview targets</div>
        ) : (
          <StatusDetails
            status={STATUS}
            connected={connected}
            accounts={accounts}
            defaultAccount={defaultAccount}
            onSetDefault={onSetDefault}
            now={NOW}
          />
        )}
      </StatusPopover>
    </div>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("StatusPopover", () => {
  it("opens Status-only popover from footer, switches accounts, and restores focus on Escape", () => {
    const onSetDefault = vi.fn();
    render(<Harness previewCount={2} onSetDefault={onSetDefault} />);

    const trigger = screen.getByRole("button", { name: /System status/i });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", { name: "System status" });
    expect(dialog).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByTestId("previews-body")).toBeNull();
    expect(within(dialog).getByText("Claude · local")).toBeTruthy();
    expect(within(dialog).getByText("Claude · work")).toBeTruthy();
    expect(within(dialog).getByText("12 / 32 GB")).toBeTruthy();
    expect(within(dialog).getByText("16 cores · Up 3d 2h")).toBeTruthy();

    const select = screen.getByLabelText<HTMLSelectElement>("Default account");
    expect(select.value).toBe("");
    fireEvent.change(select, { target: { value: "work" } });
    expect(onSetDefault).toHaveBeenLastCalledWith("work");
    fireEvent.change(select, { target: { value: "" } });
    expect(onSetDefault).toHaveBeenLastCalledWith(null);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens Previews-only popover from footer badge without Status tabs and dismisses on outside pointerdown", () => {
    render(<Harness previewCount={2} accounts={[]} />);

    const previewBtn = screen.getByRole("button", { name: "UI Previews (2)" });
    fireEvent.click(previewBtn);

    expect(screen.getByRole("dialog", { name: "UI Previews" })).toBeTruthy();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByTestId("previews-body")).toBeTruthy();
    expect(screen.queryByLabelText("Default account")).toBeNull();

    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("disables the default account selector while disconnected", () => {
    render(<Harness connected={false} />);
    fireEvent.click(screen.getByRole("button", { name: /System status/i }));
    const select = screen.getByLabelText<HTMLSelectElement>("Default account");
    expect(select.disabled).toBe(true);
  });

  it("consumes Escape without leaking to window listeners such as highlighter pick mode", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: /System status/i }));
      expect(screen.getByRole("dialog", { name: "System status" })).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(windowEscape).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });
});
