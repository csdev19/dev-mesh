import type { SurfaceLoader, TerminalSize, TerminalSurface } from "../lib/terminal/surface";

/** A terminal emulator stand-in: records what the host drew, lets a test type. */
export class FakeSurface implements TerminalSurface {
  written: string[] = [];
  pasted: string[] = [];
  resets = 0;
  focused = 0;
  disposed = false;
  appCursor = false;
  dims: TerminalSize = { cols: 80, rows: 24 };
  private input: (data: string) => void = () => undefined;
  private binary: (data: string) => void = () => undefined;
  private resize: (size: TerminalSize) => void = () => undefined;

  write(bytes: Uint8Array) {
    this.written.push(new TextDecoder().decode(bytes));
  }
  paste(text: string) {
    this.pasted.push(text);
  }
  focus() {
    this.focused += 1;
  }
  fit() {
    return this.dims;
  }
  size() {
    return this.dims;
  }
  reset() {
    this.resets += 1;
    this.written = [];
  }
  applicationCursorKeys() {
    return this.appCursor;
  }
  onInput(listener: (data: string) => void) {
    this.input = listener;
  }
  onBinary(listener: (data: string) => void) {
    this.binary = listener;
  }
  onResize(listener: (size: TerminalSize) => void) {
    this.resize = listener;
  }
  dispose() {
    this.disposed = true;
  }

  /** The user types on the soft keyboard. */
  type(data: string) {
    this.input(data);
  }
  typeBinary(data: string) {
    this.binary(data);
  }
  resizeTo(size: TerminalSize) {
    this.dims = size;
    this.resize(size);
  }
}

export function fakeSurfaceLoader(surface = new FakeSurface()) {
  const options: Array<{ reducedMotion: boolean }> = [];
  const load: SurfaceLoader = async (_container, opts) => {
    options.push({ ...opts });
    return surface;
  };
  return { surface, load, options };
}
