// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeDevice } from "../../test/actionFixtures";
import { makePreview } from "../../test/directoryFixtures";
import { buildPreviewCards } from "@/lib/views/previews";
import { PreviewCards } from "../PreviewCards";

const NOW = 1_800_000_000_000;
const devices = [{ device: makeDevice("dev_host", { name: "goodspeed" }) }];
const presence = [{ deviceId: "dev_host", online: true, lastDisconnected: 0 }];

const cardsFor = (previews: ReturnType<typeof makePreview>[]) =>
  buildPreviewCards({ previews, devices, presence, now: NOW + 1000 });

describe("PreviewCards", () => {
  it("shows port, label, project tag, host and last seen, linking in a new tab safely", () => {
    render(<PreviewCards cards={cardsFor([makePreview({ updatedAt: NOW })])} />);
    const card = screen.getByRole("article", { name: "Preview Vite dev server" });
    expect(card).toHaveTextContent("port 5173");
    expect(card).toHaveTextContent("dev-mesh");
    expect(card).toHaveTextContent("goodspeed");
    expect(card).toHaveTextContent("seen");
    const link = screen.getByRole("link", { name: "Open preview" });
    expect(link).toHaveAttribute("href", "https://goodspeed.tail1234.ts.net");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it.each([
    [
      "tailscale_serve",
      "https://goodspeed.tail1234.ts.net:8443/app",
      "goodspeed.tail1234.ts.net:8443",
    ],
    ["e2ee_relay", "https://preview.example.com/app", "preview.example.com"],
  ] as const)(
    "shows the full host of a %s link and an external-link hint",
    (transport, url, host) => {
      render(
        <PreviewCards
          cards={cardsFor([makePreview({ transport, httpsUrl: url, updatedAt: NOW })])}
        />,
      );
      expect(screen.getByTestId("preview-host")).toHaveTextContent(host);
      expect(
        screen.getByText(`External link — opens a page served by ${host}`),
      ).toBeInTheDocument();
    },
  );

  it("shows no host line or hint when the card has no link", () => {
    render(
      <PreviewCards
        cards={cardsFor([makePreview({ httpsUrl: "http://evil.example.com", updatedAt: NOW })])}
      />,
    );
    expect(screen.queryByTestId("preview-host")).not.toBeInTheDocument();
    expect(screen.queryByText(/External link/)).not.toBeInTheDocument();
  });

  it("renders a card without any link when the published URL is not https", () => {
    render(
      <PreviewCards
        cards={cardsFor([makePreview({ httpsUrl: "javascript:alert(1)", updatedAt: NOW })])}
      />,
    );
    expect(screen.getByText("Vite dev server")).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(document.querySelector("a[href^='javascript']")).toBeNull();
  });

  it("shows an empty state and an error", () => {
    const { rerender } = render(<PreviewCards cards={[]} />);
    expect(screen.getByText("No live previews")).toBeInTheDocument();
    rerender(<PreviewCards cards={[]} error="offline" />);
    expect(screen.getByText("offline")).toBeInTheDocument();
  });
});
