// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BackendConfirm } from "../BackendConfirm";

describe("BackendConfirm", () => {
  it("shows the host prominently and joins only on an explicit click", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<BackendConfirm host="evil-1.convex.cloud" onConfirm={onConfirm} onCancel={onCancel} />);

    expect(screen.getByText("You are joining the backend at")).toBeInTheDocument();
    expect(screen.getByLabelText("Backend host")).toHaveTextContent("evil-1.convex.cloud");
    expect(onConfirm).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Join this backend" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancelling goes back without joining", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<BackendConfirm host="evil-1.convex.cloud" onConfirm={onConfirm} onCancel={onCancel} />);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
