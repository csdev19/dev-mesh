import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { SessionProvider } from "@/lib/session/SessionProvider";
import appCss from "../index.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Dev Mesh" },
      { name: "theme-color", content: "#6C2BFF" },
    ],
    links: [
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: "/icon-192.png" },
      { rel: "stylesheet", href: appCss },
    ],
  }),
  component: RootDocument,
});

function RootDocument() {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/* Paint the dark background before the stylesheet arrives, so a cold start does not flash white. */}
        <style
          dangerouslySetInnerHTML={{
            __html: "html,body{background:oklch(14.5% 0 0);color:oklch(98.5% 0 0);margin:0}",
          }}
        />
        <HeadContent />
      </head>
      <body suppressHydrationWarning>
        <SessionProvider>
          <Outlet />
        </SessionProvider>
        <Scripts />
      </body>
    </html>
  );
}
