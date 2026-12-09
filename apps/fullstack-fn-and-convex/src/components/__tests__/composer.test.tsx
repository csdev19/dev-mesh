// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Composer, type ComposerSendResult } from "../Composer";

const ok: ComposerSendResult = { ok: true };
// Built at runtime so no secret-shaped literal sits in the repository.
const secret = `ghp_${"a1B2c3D4".repeat(5)}`;

describe("Composer", () => {
  it("sends plain text straight away, unconfirmed", async () => {
    const onSend = vi.fn(async () => ok);
    render(<Composer onSend={onSend} />);
    await userEvent.type(screen.getByLabelText("Text to send"), "hello there");
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith({
      text: "hello there",
      title: undefined,
      confirmed: false,
    });
  });

  it("warns about a secret and sends only after an explicit confirmation", async () => {
    const onSend = vi.fn(async () => ok);
    render(<Composer onSend={onSend} />);
    await userEvent.type(screen.getByLabelText("Text to send"), secret);
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));

    expect(screen.getByText("This looks like a secret")).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: /send anyway \(2 min\)/i }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ text: secret, confirmed: true }));
  });

  it("cancelling the warning sends nothing", async () => {
    const onSend = vi.fn(async () => ok);
    render(<Composer onSend={onSend} />);
    await userEvent.type(screen.getByLabelText("Text to send"), secret);
    await userEvent.click(screen.getByRole("button", { name: /^send$/i }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("This looks like a secret")).not.toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });
});
