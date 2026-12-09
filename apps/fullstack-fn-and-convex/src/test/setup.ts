// jest-dom matchers (toBeInTheDocument, toBeDisabled, ...) for the component tests, and
// cleanup between them. Both are harmless in the node environment of the `src/lib` tests.
import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

afterEach(() => {
  cleanup();
});
