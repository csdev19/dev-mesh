import { useMemo } from "react";
import * as stylex from "@stylexjs/stylex";
import { encode } from "uqr";

const styles = stylex.create({
  frame: {
    display: "inline-block",
    padding: "12px",
    borderRadius: "8px",
    // Scanners need dark modules on a light field in every theme.
    backgroundColor: "#ffffff",
    lineHeight: 0,
  },
  svg: { display: "block", width: "min(70vw, 240px)", height: "auto" },
});

/** Renders `value` as a QR code, locally, with no network round trip. */
export function QrCode({ value, label }: { readonly value: string; readonly label: string }) {
  const modules = useMemo(() => encode(value, { ecc: "M", border: 0 }), [value]);
  const path = useMemo(() => {
    const parts: string[] = [];
    modules.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) parts.push(`M${x} ${y}h1v1h-1z`);
      }),
    );
    return parts.join("");
  }, [modules]);
  return (
    <div {...stylex.props(styles.frame)}>
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${modules.size} ${modules.size}`}
        shapeRendering="crispEdges"
        {...stylex.props(styles.svg)}
      >
        <path d={path} fill="#000000" />
      </svg>
    </div>
  );
}
