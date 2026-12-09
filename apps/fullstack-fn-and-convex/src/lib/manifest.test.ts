import { describe, expect, it } from "vitest";
import { z } from "zod";
import raw from "../../public/manifest.webmanifest?raw";

const IconSchema = z.object({
  src: z.string().startsWith("/"),
  sizes: z.string().min(1),
  type: z.string().min(1),
  purpose: z.string().optional(),
});

const ManifestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  short_name: z.string().min(1).max(12),
  start_url: z.string().min(1),
  scope: z.string().min(1),
  display: z.enum(["standalone", "fullscreen", "minimal-ui"]),
  background_color: z.string().min(1),
  theme_color: z.string().min(1),
  icons: z.array(IconSchema).min(1),
  share_target: z.object({
    action: z.string(),
    method: z.literal("GET"),
    params: z.object({ title: z.string(), text: z.string(), url: z.string() }).strict(),
  }),
});

const manifest = ManifestSchema.parse(JSON.parse(raw));

describe("manifest.webmanifest", () => {
  it("validates against the installable PWA schema", () => {
    expect(manifest.display).toBe("standalone");
  });

  it("declares a GET share target that sends title, text and url to /share-target", () => {
    expect(manifest.share_target).toEqual({
      action: "/share-target",
      method: "GET",
      params: { title: "title", text: "text", url: "url" },
    });
  });

  it("keeps the share target inside the app scope", () => {
    expect(manifest.share_target.action.startsWith(manifest.scope)).toBe(true);
    expect(manifest.start_url.startsWith(manifest.scope)).toBe(true);
  });

  it("ships the 192 and 512 px PNG icons Chrome requires, plus a maskable one", () => {
    const sizes = (purpose: string) =>
      manifest.icons
        .filter((icon) => icon.type === "image/png" && (icon.purpose ?? "any") === purpose)
        .map((icon) => icon.sizes);
    expect(sizes("any")).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    expect(sizes("maskable")).toEqual(expect.arrayContaining(["192x192", "512x512"]));
  });

  it("points every icon at a file that exists in public/", () => {
    const published = Object.keys(import.meta.glob("../../public/*", { query: "?url" })).map(
      (path) => `/${path.split("/").pop()}`,
    );
    for (const icon of manifest.icons) expect(published).toContain(icon.src);
  });
});
