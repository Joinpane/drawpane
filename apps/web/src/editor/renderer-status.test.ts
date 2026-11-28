import { describe, expect, it } from "vitest";
import {
  type ActiveRendererStatus,
  formatRendererReason,
  type RendererStatus,
  rendererChipLabel,
  showRendererChip,
} from "./renderer-status";
import type { RendererSelection } from "./renderer-switch";

const webGpu: ActiveRendererStatus = {
  switchOn: true,
  choice: "engine",
  active: "engine",
  backend: "WebGPU",
  adapter: " (Other, BrowserWebGpu)",
  compatibility: false,
  software: false,
};

describe("renderer status text", () => {
  it("omits the adapter when the browser hides its name", () => {
    expect(formatRendererReason(webGpu)).toBe("Drawing with WebGPU");
  });

  it("shows the adapter name without wgpu metadata", () => {
    expect(formatRendererReason({ ...webGpu, adapter: "Apple M4 (Other, BrowserWebGpu)" })).toBe(
      "Drawing with WebGPU (Apple M4)",
    );
  });

  it("marks a limited engine frame as reduced detail", () => {
    const reduced = { ...webGpu, limit: "The lens exceeds the raster budget." };
    expect(rendererChipLabel(reduced)).toBe("Engine · WebGPU · Reduced detail");
    expect(formatRendererReason(reduced)).toBe(
      "Drawing with WebGPU at reduced detail. The lens exceeds the raster budget.",
    );
  });

  it("says when compute is off for the session", () => {
    const off = { ...webGpu, computeFallback: "compute buffers still overflowed after growing" };
    expect(rendererChipLabel(off)).toBe("Engine · WebGPU · Compute off");
    expect(formatRendererReason(off)).toBe(
      "Drawing with WebGPU. Compute is off for this session, so Vello GPU draws instead: compute buffers still overflowed after growing",
    );
  });
});

describe("renderer chip visibility", () => {
  const policy = { defaultRenderer: "engine", forceCanvas: false } as const;
  const byDefault: RendererSelection = { choice: "engine", source: "instance-default" };
  const fallback = (reason: Extract<RendererStatus, { active: "canvas" }>["reason"]) =>
    ({ switchOn: true, choice: "engine", active: "canvas", reason }) as const;

  it("hides while the default engine draws", () => {
    expect(showRendererChip(webGpu, byDefault, policy)).toBe(false);
    expect(showRendererChip({ ...webGpu, limit: "too big" }, byDefault, policy)).toBe(false);
    expect(showRendererChip(fallback({ kind: "starting" }), byDefault, policy)).toBe(false);
    expect(showRendererChip(fallback({ kind: "recovering" }), byDefault, policy)).toBe(false);
  });

  it("shows when the URL, this tab or this browser picked an engine", () => {
    for (const source of ["url", "session", "local"] as const) {
      expect(showRendererChip(webGpu, { choice: "engine-webgl", source }, policy)).toBe(true);
      expect(
        showRendererChip(fallback({ kind: "starting" }), { choice: "engine", source }, policy),
      ).toBe(true);
    }
  });

  it("shows whenever the engine falls back to Canvas", () => {
    expect(showRendererChip(fallback({ kind: "no-webgpu" }), byDefault, policy)).toBe(true);
    expect(showRendererChip(fallback({ kind: "error", message: "lost" }), byDefault, policy)).toBe(
      true,
    );
    expect(
      showRendererChip(fallback({ kind: "unsupported", features: ["glass"] }), byDefault, policy),
    ).toBe(true);
  });

  it("keeps the Canvas rules when Canvas was chosen", () => {
    const off = { switchOn: false } as const;
    expect(showRendererChip(off, { choice: "canvas", source: "server" }, policy)).toBe(true);
    expect(showRendererChip(off, { choice: "canvas", source: "url" }, policy)).toBe(true);
    expect(
      showRendererChip(
        off,
        { choice: "canvas", source: "url" },
        { ...policy, defaultRenderer: null },
      ),
    ).toBe(false);
    expect(showRendererChip(off, { choice: "canvas", source: "settings-unavailable" }, null)).toBe(
      true,
    );
  });
});
