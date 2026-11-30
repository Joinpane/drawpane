/**
 * The engine's drawing between frames (decision 0040, phase 2) never swallows a change: an edit
 * that lands after the last moving frame, while a face is still loading and the time between
 * frames has nothing left to draw, is still sent to the engine. It failed before its fix (the
 * re-check of #224, N1): the camera came to rest, the last moving frame stayed on screen, and
 * the idle slice that found nothing to do ended the loop with the edit unsent.
 */
import type { Editor } from "@drawpane/editor";
import { expect, test } from "@playwright/test";
import type { EngineView } from "../src/editor/engine-view";
import type { FrameStats } from "../src/editor/frame-stats";
import { freshInstance } from "./fresh-instance";

test.use({
  launchOptions: {
    args: [
      "--enable-unsafe-webgpu",
      "--enable-unsafe-swiftshader",
      ...(process.env.ENGINE_CHROME_ARGS ?? "").split(/\s+/).filter(Boolean),
    ],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  },
});

type Draw = { drawn: boolean; exact: boolean; settled: boolean };
type Ahead = { progressed: boolean; tiles: number; queued: number; text: number };
type View = {
  ahead(pageId: string, background: string, budgetMs: number): Ahead | null;
  draw(...args: unknown[]): Draw;
  last: { tiles: { pending: number } };
  builder: { revision: number; waiting: number; pending: number };
};
type W = {
  drawpane: {
    s: { pageId: string; camera: { pan(dx: number, dy: number): unknown } };
    state: { set(patch: object): void };
    createLayer(type: string, box: object, page: string, props: object): string;
    setProp(ids: string[], name: string, value: unknown): void;
    zoomToFit(): void;
  };
  drawpaneEngineView?: View;
};

test("an edit after the last moving frame is sent while a face is still loading", async ({
  browser,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "Needs its own local instance.");
  test.setTimeout(120_000);
  const port = Number(process.env.ENGINE_IDLE_PORT ?? 8977);
  const instance = await freshInstance(browser, { port, inspectorPort: port + 540 });
  let release = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const { page } = instance;
    await page.evaluate(() => {
      localStorage.setItem("drawpane:debug", "1");
      localStorage.setItem("drawpane:renderer", "engine");
      localStorage.setItem("drawpane:engine-present", "readback");
      localStorage.setItem("drawpane:engine-software", "allow");
      // The face stays loading for the whole test, past the shaper's deadline.
      localStorage.setItem("drawpane:face-deadline-ms", "600000");
    });
    await page.reload();
    await page.getByRole("button", { name: "New file" }).first().click();
    await expect
      .poll(() => page.evaluate(() => Boolean((window as unknown as W).drawpaneEngineView)), {
        timeout: 30_000,
      })
      .toBe(true);
    // The text's face never arrives while the test runs (its record stays provisional), nor does
    // the page's CSS face for it: nothing but the edit wakes the editor.
    await page.route(
      (url) => url.pathname.endsWith("/google.css"),
      async (route) => {
        await hold;
        await route.abort().catch(() => {});
      },
    );
    const rect = await page.evaluate(() => {
      const e = (window as unknown as W).drawpane;
      const id = e.createLayer("rect", { x: 0, y: 0, width: 256, height: 256 }, e.s.pageId, {
        fills: [{ type: "solid", color: "#ff0000" }],
      });
      e.createLayer("text", { x: 24, y: 24, width: 180, height: 32 }, e.s.pageId, {
        characters: "Pending face",
        fontFamily: "Inter",
        fontSize: 24,
      });
      e.zoomToFit();
      return id;
    });
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const v = (window as unknown as W).drawpaneEngineView;
            return (
              !!v && v.builder.waiting > 0 && v.builder.pending === 0 && v.last.tiles.pending === 0
            );
          }),
        { timeout: 30_000 },
      )
      .toBe(true);
    const out = await page.evaluate(async (rect) => {
      const w = window as unknown as W;
      const view = w.drawpaneEngineView as View;
      const e = w.drawpane;
      const next = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      for (let i = 0; i < 12; i++) await next();
      const start = view.builder.revision;
      const draw = view.draw.bind(view);
      let warm: Ahead | null = null;
      let moving: Draw | undefined;
      view.draw = (...args) => {
        const result = draw(...args);
        if (!moving && args[7] === false) {
          moving = result;
          // Nothing left for the time between frames: every optional tile drawn now.
          for (let i = 0; i < 20; i++) {
            warm = view.ahead(e.s.pageId, args[5] as string, 0);
            if (!warm?.progressed) break;
          }
          // The edit lands after the moving frame, before the next animation frame.
          queueMicrotask(() => e.setProp([rect], "fills", [{ type: "solid", color: "#00ff00" }]));
        }
        return result;
      };
      e.state.set({ camera: e.s.camera.pan(1, 0) });
      for (let i = 0; i < 15; i++) await next();
      view.draw = draw;
      return { start, end: view.builder.revision, moving, warm, waiting: view.builder.waiting };
    }, rect);
    expect(out.warm).toMatchObject({ progressed: false, tiles: 0 });
    expect(out.moving).toMatchObject({ drawn: true, exact: false, settled: true });
    expect(out.waiting).toBeGreaterThan(0);
    expect(out.end, JSON.stringify(out)).toBeGreaterThan(out.start);
  } finally {
    release();
    await instance.stop();
  }
});

test("reader motion waits for input and refines when drag, wheel or touch ends", async ({
  browser,
  browserName,
}) => {
  test.skip(!!process.env.E2E_BASE_URL, "Needs its own local instance.");
  test.setTimeout(120_000);
  const port = Number(process.env.ENGINE_MOTION_IDLE_PORT ?? 8969);
  const instance = await freshInstance(browser, { port, inspectorPort: port + 540 });
  type Debug = {
    drawpane: Editor;
    drawpaneEngineView: EngineView;
    drawpaneFrames: FrameStats;
    engineDrawCalls: number;
  };
  try {
    const { page } = instance;
    await page.setViewportSize({ width: 1000, height: 650 });
    await page.evaluate(() => {
      localStorage.setItem("drawpane:debug", "1");
      localStorage.setItem("drawpane:renderer", "engine");
      localStorage.setItem("drawpane:engine-present", "readback");
      localStorage.setItem("drawpane:engine-software", "allow");
    });
    await page.getByRole("button", { name: "New file" }).first().click();
    await page.waitForFunction(() => (window as unknown as Debug).drawpane?.s.status === "live");
    const point = await page.evaluate(() => {
      const e = (window as unknown as Debug).drawpane;
      const pageId = e.s.pageId;
      if (!pageId) throw new Error("file is missing its page");
      const id = e.createLayer("rect", { x: 30, y: 30, width: 140, height: 100 }, pageId, {
        effects: [{ type: "background-blur", radius: 14 }],
        fills: [{ type: "solid", color: "#ffffff", opacity: 0.4 }],
      });
      if (!id) throw new Error("reader was refused");
      e.select([]);
      e.zoomTo(1);
      e.centerOn({ x: 100, y: 80 });
      const overlay = document.querySelector("[data-canvas-role=overlay]")?.getBoundingClientRect();
      if (!overlay) throw new Error("missing overlay canvas");
      const point = e.s.camera.toScreen({ x: 100, y: 80 });
      return { x: overlay.left + point.x, y: overlay.top + point.y };
    });
    await page.waitForFunction(() => {
      const w = window as unknown as Debug;
      return w.drawpaneEngineView?.last.n > 0 && w.drawpaneFrames.exact;
    });
    await page.evaluate(() => {
      const w = window as unknown as Debug;
      w.engineDrawCalls = 0;
      const view = w.drawpaneEngineView;
      const draw = view.draw.bind(view);
      view.draw = (...args) => {
        w.engineDrawCalls++;
        return draw(...args);
      };
    });
    const startRevision = await page.evaluate(
      () => (window as unknown as Debug).drawpaneEngineView.last.revision,
    );
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + 30, point.y);
    const moving = await page.evaluate(async (startRevision) => {
      const w = window as unknown as Debug;
      const tick = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const until = performance.now() + 8000;
      const last = () => w.drawpaneEngineView.last;
      while (
        !w.drawpane.s.gesture ||
        last().revision <= startRevision ||
        last().plan !== "direct"
      ) {
        if (performance.now() >= until) throw new Error("reader did not start moving");
        await tick();
      }
      const { coarse, exact } = last();
      const before = w.engineDrawCalls;
      for (let i = 0; i < 8; i++) await tick();
      return { frames: w.engineDrawCalls - before, coarse, exact };
    }, startRevision);
    // The drag repairs the exact frame shown with settled readers, then waits for input.
    expect(moving).toEqual({ frames: 0, coarse: 0, exact: true });

    const frameNumber = () =>
      page.evaluate(() => (window as unknown as Debug).drawpaneEngineView.last.n);
    const waitForNewExact = (before: number) =>
      page.waitForFunction((before) => {
        const w = window as unknown as Debug;
        return (
          w.drawpaneEngineView.last.n > before &&
          w.drawpaneEngineView.last.exact &&
          w.drawpaneFrames.exact
        );
      }, before);
    const waitForIdle = () =>
      page.evaluate(async () => {
        const w = window as unknown as Debug;
        const before = w.engineDrawCalls;
        for (let i = 0; i < 8; i++)
          await new Promise<void>((done) => requestAnimationFrame(() => done()));
        return w.engineDrawCalls - before;
      });

    const beforeDragWheel = await frameNumber();
    await page.mouse.wheel(0, 100);
    await page.waitForFunction((before) => {
      const w = window as unknown as Debug;
      const { n, tiles } = w.drawpaneEngineView.last;
      return Boolean(w.drawpane.s.gesture) && n > before && tiles.pending === 0;
    }, beforeDragWheel);
    expect(await waitForIdle()).toBe(0);
    await page.mouse.up();
    await waitForNewExact(beforeDragWheel);

    const beforeWheel = await frameNumber();
    await page.mouse.move(point.x + 40, point.y + 120);
    await page.mouse.wheel(0, 100);
    await waitForNewExact(beforeWheel);
    expect(await waitForIdle()).toBe(0);

    if (browserName === "chromium") {
      const cdp = await page.context().newCDPSession(page);
      const fingers = (spread: number) => [
        { id: 1, x: point.x - spread, y: point.y },
        { id: 2, x: point.x + spread, y: point.y },
      ];
      const beforeTouch = await frameNumber();
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(36) });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(60) });
      await page.waitForFunction((before) => {
        const view = (window as unknown as Debug).drawpaneEngineView;
        return view.last.n > before && !view.last.exact;
      }, beforeTouch);
      expect(await waitForIdle()).toBe(0);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await waitForNewExact(beforeTouch);
      expect(await waitForIdle()).toBe(0);
    }
  } finally {
    await instance.stop();
  }
});

test("a held pinch fills exposed glass coverage and then stops drawing", async ({
  browser,
  browserName,
}) => {
  test.skip(!!process.env.E2E_BASE_URL || browserName !== "chromium", "Needs local touch input.");
  test.setTimeout(120_000);
  const port = Number(process.env.ENGINE_HELD_PINCH_PORT ?? 8971);
  const instance = await freshInstance(browser, { port, inspectorPort: port + 540 });
  type Probe = {
    armed: boolean;
    calls: number;
    filled: number;
    first: Promise<Uint8Array> | undefined;
    held: Uint8Array | undefined;
  };
  type Debug = {
    drawpane: Editor;
    drawpaneEngineView: EngineView;
    drawpaneFrames: FrameStats;
    heldPinch: Probe;
  };
  try {
    const { page } = instance;
    await page.setViewportSize({ width: 1000, height: 650 });
    await page.evaluate(() => {
      localStorage.setItem("drawpane:debug", "1");
      localStorage.setItem("drawpane:renderer", "engine");
      localStorage.setItem("drawpane:engine-present", "readback");
      localStorage.setItem("drawpane:engine-software", "allow");
    });
    await page.getByRole("button", { name: "New file" }).first().click();
    await page.waitForFunction(() => {
      const w = window as unknown as Debug;
      return w.drawpane?.s.status === "live" && w.drawpaneEngineView?.last.n > 0;
    });
    const setup = await page.evaluate(() => {
      const w = window as unknown as Debug;
      const e = w.drawpane;
      const view = w.drawpaneEngineView;
      const probe: Probe = { armed: false, calls: 0, filled: 0, first: undefined, held: undefined };
      w.heldPinch = probe;
      const draw = view.draw.bind(view);
      const ahead = view.ahead.bind(view);
      // Prepare the exact anchor without baking an overview or prefetching newly exposed tiles.
      // From the first pinch frame onward, Canvas and the engine use their normal budgets.
      view.ahead = (...args) => (probe.first ? ahead(...args) : null);
      view.draw = (...args) => {
        probe.calls++;
        const before = view.last.n;
        if (!probe.armed) {
          args[7] = true;
          args[8] = 0;
        }
        const result = draw(...args);
        if (probe.armed && !args[7] && args[1].zoom < 0.5 && view.last.n > before) {
          if (probe.first) probe.filled += view.last.tiles.drawn;
          else {
            probe.first = view.pixels().then((pixels) => {
              if (!pixels.ok) throw new Error(pixels.message);
              return pixels.value;
            });
          }
        }
        return result;
      };
      const { pageId } = e.s;
      if (!pageId) throw new Error("file is missing its page");
      e.createLayer("rect", { x: -5000, y: -5000, width: 10_000, height: 10_000 }, pageId, {
        fills: [{ type: "solid", color: "#285aa2", opacity: 1 }],
      });
      for (let x = -3000; x <= 3000; x += 250) {
        e.createLayer("rect", { x, y: -5000, width: 100, height: 10_000 }, pageId, {
          fills: [{ type: "solid", color: "#d77d43", opacity: 1 }],
        });
      }
      e.createLayer("rect", { x: -70, y: -50, width: 140, height: 100 }, pageId, {
        effects: [
          { type: "background-blur", radius: 14 },
          {
            type: "glass",
            angle: -45,
            intensity: 40,
            refraction: 40,
            depth: 8,
            dispersion: 0,
            frost: 4,
            splay: 0,
          },
        ],
      });
      e.select([]);
      e.zoomTo(1);
      e.centerOn({ x: 0, y: 0 });
      const canvas = document.querySelector('[data-canvas-role="overlay"]');
      if (!canvas) throw new Error("missing overlay canvas");
      const rect = canvas.getBoundingClientRect();
      const center = e.s.camera.toScreen({ x: 0, y: 0 });
      return { x: rect.left + center.x, y: rect.top + center.y, before: view.last.n };
    });
    await page.waitForFunction((before) => {
      const w = window as unknown as Debug;
      return w.drawpaneEngineView.last.n > before && w.drawpaneFrames.exact;
    }, setup.before);
    await page.evaluate(() => {
      (window as unknown as Debug).heldPinch.armed = true;
    });
    const touch = await page.context().newCDPSession(page);
    const fingers = (spread: number) => [
      { id: 1, x: setup.x - spread, y: setup.y },
      { id: 2, x: setup.x + spread, y: setup.y },
    ];
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(160) });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(40) });
    await page.waitForFunction(() => !!(window as unknown as Debug).heldPinch.first);
    const held = await page.evaluate(async () => {
      const w = window as unknown as Debug;
      const probe = w.heldPinch;
      await probe.first;
      let calls = probe.calls;
      let quiet = 0;
      const tick = () => new Promise<void>((done) => requestAnimationFrame(() => done()));
      for (let i = 0; i < 160 && quiet < 12; i++) {
        await tick();
        quiet = probe.calls === calls ? quiet + 1 : 0;
        calls = probe.calls;
      }
      const pixels = await w.drawpaneEngineView.pixels();
      if (!pixels.ok) throw new Error(pixels.message);
      probe.held = pixels.value;
      const beforeRelease = w.drawpaneEngineView.last.n;
      for (let i = 0; i < 12; i++) await tick();
      return { beforeRelease, filled: probe.filled, quiet, extraCalls: probe.calls - calls };
    });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
    await page.waitForFunction((before) => {
      const w = window as unknown as Debug;
      return w.drawpaneEngineView.last.n > before && w.drawpaneFrames.exact;
    }, held.beforeRelease);
    const error = await page.evaluate(async () => {
      const w = window as unknown as Debug;
      const { held, first } = w.heldPinch;
      const initial = await first;
      const settled = await w.drawpaneEngineView.pixels();
      if (!settled.ok) throw new Error(settled.message);
      const expected = settled.value;
      if (initial?.length !== expected.length || held?.length !== expected.length) {
        throw new Error("pinch readbacks had different sizes");
      }
      let before = 0;
      let after = 0;
      for (let i = 0; i < expected.length; i += 4) {
        // The blue and orange stripes make missing or rough coverage visible in red.
        const red = expected[i] ?? 0;
        before += Number(Math.abs((initial[i] ?? 0) - red) > 24);
        after += Number(Math.abs((held[i] ?? 0) - red) > 24);
      }
      return { before, after };
    });
    const details = JSON.stringify({ ...error, ...held });
    expect(
      error.before,
      `setup must expose at least 10,000 visibly different pixels. ${details}`,
    ).toBeGreaterThanOrEqual(10_000);
    expect(
      error.after,
      `the held pinch must fill the exposed region. ${details}`,
    ).toBeLessThanOrEqual(1000);
    expect(held.filled).toBeGreaterThan(0);
    expect(held.quiet).toBe(12);
    expect(held.extraCalls).toBe(0);
  } finally {
    await instance.stop();
  }
});
