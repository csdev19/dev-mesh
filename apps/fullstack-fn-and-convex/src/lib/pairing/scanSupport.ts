/** The part of the `BarcodeDetector` API the scanner uses. */
export interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<readonly { readonly rawValue: string }[]>;
}

export interface BarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}

export interface ScanEnvironment {
  readonly BarcodeDetector?: BarcodeDetectorConstructor | undefined;
  readonly mediaDevices?: Pick<MediaDevices, "getUserMedia"> | undefined;
  readonly isSecureContext?: boolean | undefined;
}

/** What the browser actually offers, read once; a parameter so tests can fake it. */
export function readScanEnvironment(): ScanEnvironment {
  if (typeof window === "undefined") return {};
  return {
    BarcodeDetector: (window as unknown as { BarcodeDetector?: BarcodeDetectorConstructor })
      .BarcodeDetector,
    mediaDevices: navigator.mediaDevices,
    isSecureContext: window.isSecureContext,
  };
}

/**
 * Whether the camera scanner can work: a barcode detector, a camera API and a
 * secure context (cameras are refused on plain http). Without all three the
 * pairing screen offers only the typed code, which always works.
 */
export function canScanQr(env: ScanEnvironment = readScanEnvironment()): boolean {
  return (
    env.BarcodeDetector !== undefined &&
    typeof env.mediaDevices?.getUserMedia === "function" &&
    env.isSecureContext !== false
  );
}
