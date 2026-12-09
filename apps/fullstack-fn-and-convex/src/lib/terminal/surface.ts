/**
 * What the terminal UI needs from a terminal emulator. The xterm.js binding is
 * loaded on demand in the browser only; tests and the server render never touch
 * it, and a fake implements this interface.
 */
export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalSurface {
  /** Screen bytes from the host. The emulator parses them; they are never put in the DOM as HTML. */
  write(bytes: Uint8Array): void;
  /** Pastes text, honouring the program's bracketed-paste mode. */
  paste(text: string): void;
  focus(): void;
  /** Re-fits to the container and returns the new size. */
  fit(): TerminalSize;
  size(): TerminalSize;
  /** Clears the screen and scrollback (a re-attach repaints it from tmux). */
  reset(): void;
  applicationCursorKeys(): boolean;
  /** Typed or pasted text (UTF-8 as a JS string). */
  onInput(listener: (data: string) => void): void;
  /** Binary reports (some mouse modes), one char per byte. */
  onBinary(listener: (data: string) => void): void;
  onResize(listener: (size: TerminalSize) => void): void;
  dispose(): void;
}

export interface SurfaceOptions {
  readonly reducedMotion: boolean;
}

export type SurfaceLoader = (
  container: HTMLElement,
  options: SurfaceOptions,
) => Promise<TerminalSurface>;
