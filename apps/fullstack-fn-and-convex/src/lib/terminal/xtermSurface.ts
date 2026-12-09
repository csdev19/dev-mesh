import type { SurfaceLoader, TerminalSize, TerminalSurface } from "./surface";

/**
 * The xterm.js binding. Imported only when a terminal opens, in the browser:
 * `@xterm/xterm` touches `window` at import time, so a static import would break
 * the Workers build and the server render.
 *
 * Terminal output is untrusted text from a remote machine. xterm renders it with
 * its own DOM/canvas layer (never `innerHTML`). On top of that:
 * - no web-links addon: a URL in the output is plain text, never a clickable link;
 * - OSC 8 hyperlinks are routed to a no-op `linkHandler`, so nothing opens on its own;
 * - OSC 52 (clipboard write) and OSC 0/1/2 (window title) are swallowed;
 * - xterm's `windowOptions` stay at their default (all disabled).
 */
export const loadXtermSurface: SurfaceLoader = async (container, options) => {
  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/xterm/css/xterm.css"),
  ]);
  const terminal = new Terminal({
    cursorBlink: !options.reducedMotion,
    smoothScrollDuration: options.reducedMotion ? 0 : 100,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: 14,
    scrollback: 5000,
    convertEol: false,
    allowProposedApi: false,
    allowTransparency: false,
    linkHandler: { activate: () => undefined, allowNonHttpProtocols: false },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  // OSC 52 writes the clipboard, OSC 0/1/2 retitle the window: report them handled and do nothing.
  for (const code of [0, 1, 2, 52]) terminal.parser.registerOscHandler(code, () => true);
  terminal.open(container);

  const size = (): TerminalSize => ({ cols: terminal.cols, rows: terminal.rows });
  return {
    write: (bytes) => terminal.write(bytes),
    paste: (text) => terminal.paste(text),
    focus: () => terminal.focus(),
    fit: () => {
      try {
        fit.fit();
      } catch {
        // The container is hidden or has no size yet.
      }
      return size();
    },
    size,
    reset: () => terminal.reset(),
    applicationCursorKeys: () => terminal.modes.applicationCursorKeysMode,
    onInput: (listener) => void terminal.onData(listener),
    onBinary: (listener) => void terminal.onBinary(listener),
    onResize: (listener) => void terminal.onResize(listener),
    dispose: () => terminal.dispose(),
  } satisfies TerminalSurface;
};
