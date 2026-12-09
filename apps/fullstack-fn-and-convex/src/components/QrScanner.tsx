import { useEffect, useRef, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Alert, AlertDescription, Button } from "@dev-mesh/web-ui";
import { readScanEnvironment, type BarcodeDetectorLike } from "@/lib/pairing/scanSupport";

const styles = stylex.create({
  box: { display: "flex", flexDirection: "column", gap: tokens.space2 },
  video: {
    width: "100%",
    maxHeight: "50svh",
    objectFit: "cover",
    borderRadius: tokens.radiusCard,
    backgroundColor: "#000000",
  },
});

const SCAN_INTERVAL_MS = 250;

/**
 * Camera QR scanner on `BarcodeDetector`. The camera opens only after a tap and
 * every track is stopped when a code is read, on cancel and on unmount, so the
 * camera light never outlives the screen. Render it only when `canScanQr()` is true.
 */
export function QrScanner({ onScan }: { readonly onScan: (rawValue: string) => void }) {
  const [active, setActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;

    const stop = () => {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };

    void (async () => {
      const env = readScanEnvironment();
      try {
        if (env.BarcodeDetector === undefined || env.mediaDevices === undefined) {
          throw new Error("This browser cannot scan QR codes.");
        }
        const detector: BarcodeDetectorLike = new env.BarcodeDetector({ formats: ["qr_code"] });
        stream = await env.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const video = videoRef.current;
        if (video === null) return;
        video.srcObject = stream;
        await video.play();
        let reading = false;
        timer = setInterval(() => {
          if (reading || stopped) return;
          reading = true;
          detector
            .detect(video)
            .then((codes) => {
              const hit = codes.find((code) => code.rawValue !== "");
              if (hit !== undefined && !stopped) {
                stop();
                setActive(false);
                onScan(hit.rawValue);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              reading = false;
            });
        }, SCAN_INTERVAL_MS);
      } catch (cause) {
        stop();
        setActive(false);
        setError(
          cause instanceof DOMException && cause.name === "NotAllowedError"
            ? "Camera access was denied. Type the code instead."
            : cause instanceof Error
              ? cause.message
              : "Could not open the camera.",
        );
      }
    })();

    return stop;
  }, [active, onScan]);

  return (
    <div {...stylex.props(styles.box)}>
      {active ? (
        <>
          <video
            ref={videoRef}
            playsInline
            muted
            aria-label="Camera preview"
            {...stylex.props(styles.video)}
          />
          <Button variant="outline" onClick={() => setActive(false)}>
            Stop camera
          </Button>
        </>
      ) : (
        <Button
          variant="outline"
          onClick={() => {
            setError(null);
            setActive(true);
          }}
        >
          Scan QR with camera
        </Button>
      )}
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
