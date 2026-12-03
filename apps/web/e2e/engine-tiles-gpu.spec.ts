/**
 * The engine's tiles on the GPU (decision 0040, phase 2), driven through the browser glue alone:
 * frames the native tests can't reach, because the GPU's tile loop spends a time budget where
 * the CPU's counts jobs. Covers renderer regressions and presentation under memory limits.
 *
 * The page is served from an origin this spec answers itself (no server behind it), so it runs
 * beside the editor's suites on any port. It needs the browser build of the engine
 * (`pnpm --filter @drawpane/engine build`).
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { GPU_FLUSH_CAUSES, GPU_RENDER_KINDS } from "@drawpane/engine";
import {
  BLEND,
  CAP,
  FLAG,
  GLASS_KIND,
  JOIN,
  ListWriter,
  MASK,
  PathData,
  ROOT,
  type WireRecord,
} from "@drawpane/engine/wire";
import { expect, type Page, test } from "@playwright/test";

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

type GpuBuild = "browser" | "webgl";
const ROOTS: Record<GpuBuild, string> = {
  browser: fileURLToPath(new URL("../../../packages/engine/dist/browser/", import.meta.url)),
  webgl: fileURLToPath(new URL("../../../packages/engine/dist/webgl/", import.meta.url)),
};
/** Answered by `page.route`, never connected to. */
const origin = `http://localhost:${process.env.ENGINE_TILES_ORIGIN_PORT ?? "8893"}`;
const red = [255, 0, 0, 255];

type Frame = {
  camera: [zoom: number, x: number, y: number, dpr: number];
  size: [width: number, height: number];
  pixel: [x: number, y: number];
  moving: boolean;
  budget: number;
  editorViewport?: boolean;
  /** Applied before the frame. */
  patch?: number[];
  /** Idle tile slices (`renderGpuAhead`) run before the frame. */
  aheadBudget?: number;
  aheadSlices?: number;
  repeatUntilExact?: number;
  repeat?: number;
  comparePrevious?: boolean;
  freshReference?: boolean;
  compareRegions?: [left: number, top: number, width: number, height: number][];
};

/** A square of `size` page units filled with `color`, as a fresh list or a patch on `base`. */
function solid(
  size: number,
  color: readonly [number, number, number, number] = [1, 0, 0, 1],
  base = 0xffffffff,
): number[] {
  const list = new ListWriter(base, base === 0xffffffff ? 1 : base + 1);
  if (base === 0xffffffff) list.reset();
  list.set(1, ROOT, {
    flags: 0,
    transform: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    width: size,
    height: size,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w: size, h: size, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
    coarse: [],
  });
  return [...list.finish()];
}

/** A patch on `base`: 30 green 1,600 x 512 rectangles over the page, 150 path verbs in all. */
function denseGreen(base: number): number[] {
  const list = new ListWriter(base, base + 1);
  for (let id = 1; id <= 30; id++) {
    list.set(id, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 0, 0],
      opacity: 1,
      width: 1600,
      height: 512,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 1600, h: 512, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0, 1, 0, 1] } }],
      coarse: [],
    });
  }
  return [...list.finish()];
}

/** Two 128 x 32 rects at x 16 and 640, y 16, in `color`: a fresh list, or a patch on `base`. */
function spacedFills(
  color: readonly [number, number, number, number],
  base = 0xffffffff,
): number[] {
  const list = new ListWriter(base, base === 0xffffffff ? 1 : base + 1);
  if (base === 0xffffffff) list.reset();
  for (const [i, x] of [16, 640].entries()) {
    list.set(i + 1, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, x, 16],
      opacity: 1,
      width: 128,
      height: 32,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 128, h: 32, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
      coarse: [],
    });
  }
  return [...list.finish()];
}

/**
 * A 1,600 x 512 layer over the page: a red fill (`red`), a green one as a patch (`green`), red
 * again as the patch after that (`undo`), an image fill (`image`), provisional text with red bars
 * (`provisional`), or green glyphs replacing it (`glyph`).
 */
function wideLayer(
  kind: "red" | "green" | "undo" | "image" | "provisional" | "glyph",
  base = 0xffffffff,
): number[] {
  const list = new ListWriter(base, base === 0xffffffff ? 1 : base + 1);
  if (base === 0xffffffff) list.reset();
  if (kind === "glyph")
    list.glyph(
      1,
      new PathData().moveTo(0, 0).lineTo(1600, 0).lineTo(1600, 512).lineTo(0, 512).close(),
    );
  const color: [number, number, number, number] =
    kind === "green" || kind === "glyph" ? [0, 1, 0, 1] : [1, 0, 0, 1];
  const fill: WireRecord["ops"][number] =
    kind === "image"
      ? {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: {
            kind: "image",
            image: 1,
            matrix: [1600, 0, 0, 512, 0, 0],
            tile: false,
            opacity: 1,
          },
        }
      : { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } };
  list.set(1, ROOT, {
    flags: kind === "provisional" ? FLAG.provisional : 0,
    transform: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    width: 1600,
    height: 512,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths:
      kind === "glyph"
        ? [{ kind: "glyphs", scale: 1, glyphs: [1, 0, 512] }]
        : [{ kind: "rect", w: 1600, h: 512, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops: kind === "provisional" ? [] : [fill],
    coarse: kind === "provisional" ? [fill] : [],
  });
  return [...list.finish()];
}

/** A step of `presented`: an edit, an image level, or a frame drawn and read back. */
type Step =
  | { apply: number[] }
  | { image: { id: number; side: number; color: string } }
  /**
   * Rows `from` to `to` of a level in strips of `strip` (`putGpuImageRows`), in bands of
   * `colors`, from one bitmap per upload (steps with the same `id`, `side` and `colors` share
   * it, as the editor's strips do). `refused`: the first strip must be refused.
   */
  | {
      rows: {
        id: number;
        side: number;
        colors: string[];
        from: number;
        to: number;
        strip: number;
        refused?: boolean;
      };
    }
  /** Lets go of a level part uploaded in strips (`cancelGpuImageRows`). */
  | { cancel: { id: number; width: number } }
  /** `times` slices of the time between frames (`renderGpuAhead`), `budget` ms each. */
  | { ahead: { times: number; budget: number } }
  /** Waits `ms` (the camera still): the overview's refined tiles wait for a still camera. */
  | { wait: number }
  | {
      name: string;
      size: [number, number];
      scale: number;
      x?: number;
      moving: boolean;
      budget: number;
      /** Device pixels read once the frame is drawn. */
      samples: [number, number][];
    };

/**
 * Runs `steps` on one GPU engine given `list` and reads every frame back: what each presented,
 * in order, to check that what's shown never goes back to something older.
 */
async function presented(
  page: Page,
  build: GpuBuild,
  list: number[],
  steps: Step[],
  options: { tileBytes?: number; viewImages?: boolean } = {},
) {
  await openEngine(page, build);
  return page.evaluate(
    async ({ list, steps, options }) => {
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      const engine = new glue.Engine(0, 0);
      /** Bitmaps of strip uploads (`rows` steps), one per upload. */
      const uploads = new Map<string, ImageBitmap>();
      const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
        const { ok, message } = out;
        out.free();
        if (!ok) throw new Error(message);
      };
      try {
        if (options.tileBytes !== undefined)
          requireOk(engine.setLimit("tile_bytes", options.tileBytes));
        const gpu = await glue.createGpu(null, 0);
        const attached = engine.attachGpu?.(gpu);
        gpu.free();
        if (!attached) throw new Error("no GPU entry points");
        requireOk(attached);
        if (options.viewImages) engine.enableViewImages();
        requireOk(engine.apply(new Uint8Array(list)));
        const bg = new Float32Array([0, 0, 0, 1]);
        const rows = [];
        for (const step of steps) {
          if ("apply" in step) {
            requireOk(engine.apply(new Uint8Array(step.apply)));
            continue;
          }
          if ("image" in step) {
            const canvas = new OffscreenCanvas(step.image.side, step.image.side);
            const ctx = canvas.getContext("2d");
            if (!ctx) throw new Error("no 2D context");
            ctx.fillStyle = step.image.color;
            ctx.fillRect(0, 0, step.image.side, step.image.side);
            const bitmap = await createImageBitmap(canvas);
            try {
              const put = engine.putGpuImageLevel?.(step.image.id, bitmap);
              if (!put) throw new Error("no putGpuImageLevel");
              requireOk(put);
            } finally {
              bitmap.close();
            }
            continue;
          }
          if ("rows" in step) {
            const { id, side, colors, from, to, strip, refused } = step.rows;
            const key = `${id}/${side}/${colors.join()}`;
            let bitmap = uploads.get(key);
            if (!bitmap) {
              const canvas = new OffscreenCanvas(side, side);
              const ctx = canvas.getContext("2d");
              if (!ctx) throw new Error("no 2D context");
              const band = side / colors.length;
              colors.forEach((c, k) => {
                ctx.fillStyle = c;
                ctx.fillRect(0, k * band, side, band);
              });
              bitmap = await createImageBitmap(canvas);
              uploads.set(key, bitmap);
            }
            for (let y = from; y < to; y += strip) {
              const put = engine.putGpuImageRows?.(id, bitmap, y, Math.min(strip, to - y));
              if (!put) throw new Error("no putGpuImageRows");
              if (refused) {
                const { ok } = put;
                put.free();
                if (ok) throw new Error(`rows ${y} of ${key} were taken`);
                break;
              }
              requireOk(put);
            }
            continue;
          }
          if ("ahead" in step) {
            for (let k = 0; k < step.ahead.times; k++) {
              const a = engine.renderGpuAhead?.(bg, step.ahead.budget);
              if (!a) throw new Error("no renderGpuAhead");
              a.free();
            }
            continue;
          }
          if ("wait" in step) {
            await new Promise((done) => setTimeout(done, step.wait));
            continue;
          }
          if ("cancel" in step) {
            const out = engine.cancelGpuImageRows?.(step.cancel.id, step.cancel.width);
            if (!out) throw new Error("no cancelGpuImageRows");
            requireOk(out);
            continue;
          }
          const out = engine.renderGpu?.(
            step.size[0],
            step.size[1],
            step.scale,
            step.x ?? 0,
            0,
            1,
            bg,
            step.moving,
            step.budget,
          );
          if (!out) throw new Error("no renderGpu");
          const row = {
            ok: out.ok,
            message: out.message,
            exact: out.exact,
            pending: out.pending,
            drawn: out.tiles_drawn,
          };
          out.free();
          if (!row.ok) throw new Error(row.message);
          const pixels = await engine.gpuPixels?.();
          if (!(pixels instanceof Uint8Array))
            throw new Error(
              `no read-back after ${step.name}: ${pixels?.message ?? "no entry point"}`,
            );
          const samples = step.samples.map(([x, y]) => {
            const at = (y * step.size[0] + x) * 4;
            return [...pixels.subarray(at, at + 4)];
          });
          rows.push({
            name: step.name,
            exact: row.exact,
            pending: row.pending,
            drawn: row.drawn,
            samples,
          });
        }
        return rows;
      } finally {
        for (const bitmap of uploads.values()) bitmap.close();
        engine.free();
      }
    },
    { list, steps, options },
  );
}

/**
 * Display never goes back: at each sample, once `colour` (an image's, say) was shown, nothing
 * else is shown there again, whatever shade a placeholder would come back in.
 */
function stays(rows: { name: string; samples: number[][] }[], colour: number[]) {
  const count = Math.max(...rows.map((r) => r.samples.length));
  for (let k = 0; k < count; k++) {
    let seen = false;
    for (const row of rows) {
      const sample = row.samples[k];
      if (!sample) continue;
      if (seen) expect(sample, `${row.name} sample ${k} went back`).toEqual(colour);
      if (sample.join() === colour.join()) seen = true;
    }
  }
}

/**
 * Display never goes back: at each sample (one region of the page across `rows`), once `fresh`
 * was shown, `old` never is again.
 */
function neverBack(rows: { name: string; samples: number[][] }[], old: number[], fresh: number[]) {
  const count = Math.max(...rows.map((r) => r.samples.length));
  for (let k = 0; k < count; k++) {
    let seen = false;
    for (const row of rows) {
      const sample = row.samples[k];
      if (!sample) continue;
      if (seen)
        expect(sample, `${row.name} sample ${k} went back to what was shown before`).not.toEqual(
          old,
        );
      if (sample.join() === fresh.join()) seen = true;
    }
  }
}

/**
 * A `color` board of 1,024 x 256 under a dark square every 8 px (4,096 of them, so a tile takes
 * longer than a 1 ms slice): a fresh list, or (with `base`) a patch recolouring the board only.
 * "placeholder" fills the board with image 1's placeholder, and "loaded" with image 1 clipped to
 * the board, as the editor does once the image is there.
 */
function slowBoard(
  color: readonly [number, number, number, number] | "image" | "placeholder" | "loaded",
  base = 0xffffffff,
): number[] {
  const list = new ListWriter(base, base === 0xffffffff ? 1 : base + 1);
  if (base === 0xffffffff) list.reset();
  const rect = (
    id: number,
    x: number,
    y: number,
    w: number,
    h: number,
    c: readonly number[] | "image" | "placeholder" | "loaded",
  ) => {
    const image = {
      kind: "image",
      image: 1,
      matrix: [w, 0, 0, h, 0, 0],
      tile: false,
      opacity: 1,
    } as const;
    const fill = {
      op: "fill",
      path: 0,
      evenOdd: false,
      paint:
        c === "image" || c === "loaded"
          ? image
          : c === "placeholder"
            ? ({ kind: "placeholder", opacity: 1 } as const)
            : ({ kind: "solid", color: c as [number, number, number, number] } as const),
    } as const;
    list.set(id, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, x, y],
      opacity: 1,
      width: w,
      height: h,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops:
        c === "loaded" ? [{ op: "clip", path: 0, evenOdd: false }, fill, { op: "unclip" }] : [fill],
      coarse: [],
    });
  };
  rect(1, 0, 0, 1024, 256, color);
  if (base === 0xffffffff) {
    let id = 2;
    for (let y = 0; y < 256; y += 8) {
      for (let x = 0; x < 1024; x += 8) rect(id++, x + 1, y + 1, 5, 5, [0.2, 0.2, 0.2, 1]);
    }
  }
  return [...list.finish()];
}

/**
 * A 1,024 x 256 board filled with image 1's placeholder, or with the image once loaded, and (in
 * a fresh list) a speck far to the right, so the page is wide and its overview coarse.
 */
function farBoard(kind: "placeholder" | "loaded", base = 0xffffffff): number[] {
  const list = new ListWriter(base, base === 0xffffffff ? 1 : base + 1);
  if (base === 0xffffffff) list.reset();
  const fill = {
    op: "fill",
    path: 0,
    evenOdd: false,
    paint:
      kind === "loaded"
        ? ({
            kind: "image",
            image: 1,
            matrix: [1024, 0, 0, 256, 0, 0],
            tile: false,
            opacity: 1,
          } as const)
        : ({ kind: "placeholder", opacity: 1 } as const),
  } as const;
  list.set(1, ROOT, {
    flags: 0,
    transform: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    width: 1024,
    height: 256,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w: 1024, h: 256, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops:
      kind === "loaded"
        ? [{ op: "clip", path: 0, evenOdd: false }, fill, { op: "unclip" }]
        : [fill],
    coarse: [],
  });
  if (base === 0xffffffff)
    list.set(2, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 16000, 0],
      opacity: 1,
      width: 8,
      height: 8,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 8, h: 8, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0, 0, 1, 1] } }],
      coarse: [],
    });
  return [...list.finish()];
}

/** Image 1 stretched over a 1,024 x 256 board. */
function imageBoard(): number[] {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  list.set(1, ROOT, {
    flags: 0,
    transform: [1, 0, 0, 1, 0, 0],
    opacity: 1,
    width: 1024,
    height: 256,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w: 1024, h: 256, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops: [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: {
          kind: "image",
          image: 1,
          matrix: [1024, 0, 0, 256, 0, 0],
          tile: false,
          opacity: 1,
        },
      },
    ],
    coarse: [],
  });
  return [...list.finish()];
}

type HeldFrame = {
  name: string;
  size: [number, number];
  scale: number;
  moving: boolean;
  budget: number;
  /** Device pixels sampled once the frame is drawn. */
  samples: [number, number][];
};

/**
 * Draws `frames` in turn with GPU completions held back (nothing is drawn while moving), the
 * list edited by `patch` before the second. Each frame's pixels are read in an engine of its own
 * that drew the frames before it the same way (a read-back waits for the GPU).
 */
async function heldFrames(
  page: Page,
  build: GpuBuild,
  before: number[],
  patch: number[],
  frames: HeldFrame[],
) {
  await openEngine(page, build);
  return page.evaluate(
    async ({ build, before, patch, frames }) => {
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      let hold = false;
      if (build === "browser") {
        const proto = (window as unknown as { GPUQueue: { prototype: GPUQueue } }).GPUQueue
          .prototype;
        const done = proto.onSubmittedWorkDone;
        proto.onSubmittedWorkDone = function (this: GPUQueue) {
          return hold ? new Promise<undefined>(() => {}) : done.call(this);
        };
      } else {
        const proto = WebGL2RenderingContext.prototype;
        const status = proto.getSyncParameter;
        const wait = proto.clientWaitSync;
        proto.getSyncParameter = function (
          this: WebGL2RenderingContext,
          sync: WebGLSync,
          pname: GLenum,
        ) {
          return hold && pname === this.SYNC_STATUS
            ? this.UNSIGNALED
            : status.call(this, sync, pname);
        };
        proto.clientWaitSync = function (
          this: WebGL2RenderingContext,
          sync: WebGLSync,
          flags: GLbitfield,
          timeout: GLuint64,
        ) {
          return hold ? this.TIMEOUT_EXPIRED : wait.call(this, sync, flags, timeout);
        };
      }
      const bg = new Float32Array([0, 0, 0, 1]);
      const rows = [];
      for (let through = 0; through < frames.length; through++) {
        const engine = new glue.Engine(0, 0);
        const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
          const { ok, message } = out;
          out.free();
          if (!ok) throw new Error(message);
        };
        try {
          const gpu = await glue.createGpu(null, 0);
          const attached = engine.attachGpu?.(gpu);
          gpu.free();
          if (!attached) throw new Error("no GPU entry points");
          requireOk(attached);
          requireOk(engine.apply(new Uint8Array(before)));
          hold = true;
          let last = { exact: false, pending: 0, drawn: 0 };
          for (const [i, f] of frames.slice(0, through + 1).entries()) {
            if (i === 1) requireOk(engine.apply(new Uint8Array(patch)));
            const out = engine.renderGpu?.(
              f.size[0],
              f.size[1],
              f.scale,
              0,
              0,
              1,
              bg,
              f.moving,
              f.budget,
            );
            if (!out) throw new Error("no renderGpu");
            const row = {
              ok: out.ok,
              message: out.message,
              exact: out.exact,
              pending: out.pending,
              drawn: out.tiles_drawn,
            };
            out.free();
            if (!row.ok) throw new Error(row.message);
            last = { exact: row.exact, pending: row.pending, drawn: row.drawn };
          }
          hold = false;
          const f = frames[through];
          if (!f) throw new Error("no frame");
          const pixels = await engine.gpuPixels?.();
          if (!(pixels instanceof Uint8Array)) throw new Error("no read-back");
          const samples = f.samples.map(([x, y]) => {
            const at = (y * f.size[0] + x) * 4;
            return [...pixels.subarray(at, at + 4)];
          });
          rows.push({ name: f.name, ...last, samples });
        } finally {
          hold = false;
          engine.free();
        }
      }
      return rows;
    },
    { build, before, patch, frames },
  );
}

function directStripes(count = 12): number[] {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  for (let i = 0; i < count; i++) {
    list.set(i + 1, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 20 + i * 6, 24],
      opacity: 1,
      width: 2,
      height: 48,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 2, h: 48, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [1, 0, 0, 1] } }],
      coarse: [],
    });
  }
  return [...list.finish()];
}

/**
 * A grid of small squares every 8 px over `width` x `height`: tiles that take a while each. A
 * fresh list at `revision`.
 */
function denseSquares(width: number, height: number, revision = 1): number[] {
  const list = new ListWriter(0xffffffff, revision);
  list.reset();
  let id = 1;
  for (let y = 0; y < height; y += 8) {
    for (let x = 0; x < width; x += 8) {
      list.set(id++, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, x + 1, y + 1],
        opacity: 1,
        width: 5,
        height: 5,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 5, h: 5, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops: [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [((x / 8) % 5) / 4, ((y / 8) % 3) / 2, 0.5, 1] },
          },
        ],
        coarse: [],
      });
    }
  }
  return [...list.finish()];
}

/** A `width` x `height` fill over the page at revision `base`, record `id`: a patch. */
function cover(
  base: number,
  id: number,
  color: [number, number, number, number],
  width = 2048,
  height = 1024,
  at: [number, number] = [0, 0],
): number[] {
  const list = new ListWriter(base, base + 1);
  list.set(id, ROOT, {
    flags: 0,
    transform: [1, 0, 0, 1, at[0], at[1]],
    opacity: 1,
    width,
    height,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w: width, h: height, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
    coarse: [],
  });
  return [...list.finish()];
}

function checkpointScene(neighbour: "green" | "empty" | "none" | "clipped"): number[] {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  // "clipped": the overlapping stars under a rounded clip at a fractional place, so a slice
  // pauses with the clip open and resumes under it.
  const clipped = neighbour === "clipped";
  const parent = clipped ? 1000 : ROOT;
  if (clipped)
    list.set(parent, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 3.5, 2.25],
      opacity: 1,
      width: 230,
      height: 58,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 230, h: 58, radii: [17, 17, 17, 17], smoothing: 0 }],
      ops: [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
      coarse: [],
    });
  const add = (id: number, path: PathData, color: [number, number, number, number]) =>
    list.set(id, parent, {
      flags: 0,
      transform: [1, 0, 0, 1, 0, 0],
      opacity: 1,
      width: 1024,
      height: 1024,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "path", path }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
      coarse: [],
    });
  const overlap = neighbour === "none" || clipped;
  const count = overlap ? 48 : 120;
  for (let i = 0; i < count; i++) {
    const cx = overlap ? 40 + (i % 20) * 9 : 8 + (i % 30) * 16;
    const cy = overlap ? 30 + ((i * 7) % 11) * 2 : 10 + Math.floor(i / 30) * 14;
    const radius = overlap ? 30 : 6;
    const vertices = overlap ? 3000 : i < 16 ? 4000 : 64;
    const path = new PathData();
    for (let vertex = 0; vertex < vertices; vertex++) {
      const angle = (vertex / vertices) * Math.PI * 2;
      const r = vertex % 2 ? radius * 0.82 : radius;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      if (vertex === 0) path.moveTo(x, y);
      else path.lineTo(x, y);
    }
    add(
      i + 1,
      path.close(),
      overlap
        ? [(i % 3) / 2, ((i + 1) % 4) / 3, ((i + 2) % 5) / 4, 0.23 + (i % 7) * 0.05]
        : [1, 0, 0, 1],
    );
  }
  if (neighbour === "green") {
    const path = new PathData()
      .moveTo(520, 0)
      .lineTo(1000, 0)
      .lineTo(1000, 64)
      .lineTo(520, 64)
      .close();
    add(count + 1, path, [0, 0.8, 0, 1]);
  }
  return [...list.finish()];
}

async function openEngine(page: Page, build: GpuBuild) {
  const root = ROOTS[build];
  await page.route(`${origin}/**`, async (route) => {
    const filename = new URL(route.request().url()).pathname.slice(1);
    if (filename === "engine.js" || filename === "engine_bg.wasm") {
      await route.fulfill({
        body: await readFile(root + filename),
        contentType: filename.endsWith(".js") ? "text/javascript" : "application/wasm",
      });
    } else {
      await route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
    }
  });
  await page.goto(origin);
}

/** Draws `frames` in turn on a GPU engine given `list`; answers each one's stats and pixel. */
async function sample(
  page: Page,
  list: number[],
  frames: Frame[],
  tileBytes?: number,
  build: GpuBuild = "browser",
  background = [0, 0, 0, 0],
) {
  await openEngine(page, build);
  const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
  return page.evaluate(
    async ({ list, frames, tileBytes, expectedBackend, background }) => {
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
        const { ok, message } = out;
        out.free();
        if (!ok) throw new Error(message);
      };
      const makeEngine = async () => {
        const engine = new glue.Engine(0, 0);
        try {
          if (tileBytes !== undefined) requireOk(engine.setLimit("tile_bytes", tileBytes));
          const device = await glue.createGpu(null, 0);
          try {
            if (!device.ok) throw new Error(device.message);
            if (device.backend !== expectedBackend)
              throw new Error(`expected backend ${expectedBackend}, got ${device.backend}`);
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels)
              throw new Error("the browser glue has no GPU entry points");
            requireOk(engine.attachGpu(device));
          } finally {
            device.free();
          }
          requireOk(engine.apply(new Uint8Array(list)));
          return engine;
        } catch (error) {
          engine.free();
          throw error;
        }
      };
      let engine = await makeEngine();
      const bg = new Float32Array(background);
      let previousPixels: Uint8Array | undefined;
      try {
        const sampled = [];
        for (const frame of frames) {
          if (frame.freshReference) {
            const fresh = await makeEngine();
            engine.free();
            engine = fresh;
          }
          if (frame.patch) requireOk(engine.apply(new Uint8Array(frame.patch)));
          let aheadDrawn = 0;
          if (frame.aheadBudget !== undefined && engine.renderGpuAhead) {
            for (let i = 0; i < (frame.aheadSlices ?? 1); i++) {
              const ahead = engine.renderGpuAhead(bg, frame.aheadBudget);
              aheadDrawn += ahead.tiles_drawn;
              requireOk(ahead);
              if (frame.aheadSlices) await engine.gpuFinished?.();
            }
          }
          const [width, height] = frame.size;
          let sawPause = false;
          let attempts = 0;
          let maxMs = 0;
          let presentations = 0;
          let glassOps = 0;
          let stats: {
            exact: boolean;
            presented: boolean;
            drawn: number;
            pending: number;
            plan: number;
            coarse: number;
          };
          do {
            const started = performance.now();
            const outcome = engine.renderGpu?.(
              width,
              height,
              ...frame.camera,
              bg,
              frame.moving,
              frame.budget,
              frame.editorViewport,
            );
            maxMs = Math.max(maxMs, performance.now() - started);
            if (!outcome) throw new Error("no GPU renderer");
            stats = {
              exact: outcome.exact,
              presented: outcome.presented,
              drawn: outcome.tiles_drawn,
              pending: outcome.pending,
              plan: outcome.plan,
              coarse: outcome.coarse,
            };
            presentations += Number(outcome.presented);
            glassOps += outcome.glass_ops;
            sawPause ||= outcome.in_progress;
            attempts++;
            requireOk(outcome);
            if ((frame.repeatUntilExact || frame.repeat) && engine.gpuFinished) {
              const finished = await engine.gpuFinished();
              if (finished && typeof finished === "object" && "ok" in finished)
                requireOk(finished as never);
            }
          } while (
            (!stats.exact && attempts < (frame.repeatUntilExact ?? 1)) ||
            attempts < (frame.repeat ?? 1)
          );
          const pixels = await engine.gpuPixels?.();
          if (!(pixels instanceof Uint8Array))
            throw new Error(pixels?.message ?? "no GPU readback");
          const reference =
            frame.freshReference || frame.comparePrevious ? previousPixels : undefined;
          const differingBytes = reference
            ? pixels.reduce(
                (count, byte, at) => count + Number(byte !== reference[at]),
                Math.abs(pixels.length - reference.length),
              )
            : null;
          const regionErrors =
            reference &&
            frame.compareRegions?.map(([left, top, w, h]) => {
              let error = 0;
              for (let y = top; y < top + h; y++) {
                for (let x = left; x < left + w; x++) {
                  const at = (y * width + x) * 4;
                  error += Math.max(
                    Math.abs((pixels[at] ?? 0) - (reference[at] ?? 0)),
                    Math.abs((pixels[at + 1] ?? 0) - (reference[at + 1] ?? 0)),
                    Math.abs((pixels[at + 2] ?? 0) - (reference[at + 2] ?? 0)),
                  );
                }
              }
              return error / (w * h);
            });
          previousPixels = pixels;
          const at = (frame.pixel[1] * width + frame.pixel[0]) * 4;
          sampled.push({
            ...stats,
            aheadDrawn,
            sawPause,
            presentations,
            glassOps,
            attempts,
            maxMs: Math.round(maxMs * 10) / 10,
            differingBytes,
            regionErrors,
            bytes: pixels.length,
            pixel: [...pixels.subarray(at, at + 4)],
          });
        }
        return sampled;
      } finally {
        // After a trap the engine is still borrowed and can't be freed: keep the trap's error.
        try {
          engine.free();
        } catch {}
      }
    },
    { list, frames, tileBytes, expectedBackend, background },
  );
}

/** A glass card (background blur and refraction) over crossed stripes, with a rectangle under it. */
function glassCardPage(): { list: number[]; card: WireRecord; under: WireRecord } {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  const record = (
    x: number,
    y: number,
    w: number,
    h: number,
    ops: WireRecord["ops"],
  ): WireRecord => ({
    flags: 0,
    transform: [1, 0, 0, 1, x, y],
    opacity: 1,
    width: w,
    height: h,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w, h, radii: [18, 18, 18, 18], smoothing: 0 }],
    ops,
    coarse: [],
  });
  const fill = (color: [number, number, number, number]): WireRecord["ops"] => [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
  ];
  let id = 1;
  list.set(id++, ROOT, record(0, 0, 480, 320, fill([0.92, 0.9, 0.96, 1])));
  for (let i = 0; i < 24; i++) {
    const color: [number, number, number, number] =
      i % 3 === 0 ? [1, 0.2, 0.2, 1] : i % 3 === 1 ? [0.2, 0.6, 1, 1] : [0.1, 0.7, 0.2, 1];
    list.set(id++, ROOT, record(i * 20, 0, 8, 320, fill(color)));
    list.set(id++, ROOT, record(0, i * 14, 480, 4, fill([0.1, 0.1, 0.2, 0.5])));
  }
  const under = record(70, 90, 60, 40, fill([0.95, 0.75, 0.1, 1]));
  list.set(100, ROOT, under);
  const glass = (x: number, y: number, w: number, h: number) =>
    record(x, y, w, h, [
      { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 10 },
      {
        op: "glass",
        paths: [0],
        evenOdd: false,
        kind: GLASS_KIND.box,
        inradius: 18,
        angle: -45,
        intensity: 40,
        refraction: 40,
        depth: 8,
        dispersion: 10,
        frost: 2,
        splay: 0,
        boxRadii: [18, 18, 18, 18],
        boxSmoothing: [0, 0, 0, 0],
      },
    ]);
  const card = glass(60, 50, 120, 90);
  list.set(101, ROOT, card);
  // A second glass card the drag never reaches: a repair's crop leaves it out.
  list.set(102, ROOT, glass(380, 230, 80, 70));
  return { list: [...list.finish()], card, under };
}

/**
 * A design shaped like the one a user dragged on (a frame, not the page root): a clipping frame
 * holding a photo, a glass card dragged over it, a glass pill over a vector globe the drag never
 * reaches, and a group with glass over text-like strokes.
 */
function nestedGlassPage() {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  const rect = (
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
    ops: WireRecord["ops"],
    flags = 0,
  ): WireRecord => ({
    flags,
    transform: [1, 0, 0, 1, x, y],
    opacity: 1,
    width: w,
    height: h,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w, h, radii: [radius, radius, radius, radius], smoothing: 0 }],
    ops,
    coarse: [],
  });
  const fill = (color: [number, number, number, number]): WireRecord["ops"][number] => ({
    op: "fill",
    path: 0,
    evenOdd: false,
    paint: { kind: "solid", color },
  });
  const glass = (refraction: number, depth: number, radius: number): WireRecord["ops"] => [
    fill([1, 1, 1, 0.23]),
    {
      op: "glass",
      paths: [0],
      evenOdd: false,
      kind: GLASS_KIND.box,
      inradius: radius,
      angle: -45,
      intensity: 71,
      refraction,
      depth,
      dispersion: 12,
      frost: 2,
      splay: 0,
      boxRadii: [radius, radius, radius, radius],
      boxSmoothing: [0, 0, 0, 0],
    },
  ];
  // Laid out to sit inside a 480 x 320 view at 155% (page x 8..318, y 4..210).
  const frame = 200;
  list.set(
    frame,
    ROOT,
    rect(12, 8, 300, 196, 12, [
      fill([0.95, 0.94, 0.9, 1]),
      { op: "clip", path: 0, evenOdd: false },
      { op: "children" },
      { op: "unclip" },
    ]),
  );
  list.set(
    201,
    frame,
    rect(6, 6, 200, 150, 0, [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "image", image: 1, matrix: [200, 0, 0, 150, 0, 0], tile: false, opacity: 1 },
      },
    ]),
  );
  // The globe: rings and meridians under the pill, which the drags never reach.
  for (let k = 0; k < 6; k++) {
    const side = 70 - k * 6;
    const color: [number, number, number, number] = k % 2 ? [0.1, 0.4, 0.8, 1] : [0.95, 0.95, 1, 1];
    list.set(210 + k, frame, rect(222 + k * 3, 96 + k * 3, side, side, side / 2, [fill(color)]));
  }
  for (let k = 0; k < 4; k++) {
    list.set(220 + k, frame, rect(229 + k * 16, 94, 3, 74, 1, [fill([0.05, 0.2, 0.5, 1])]));
  }
  list.set(230, frame, rect(212, 118, 84, 34, 17, glass(81, 16, 17)));
  // Group 1: text-like strokes with glass over them.
  const group = 240;
  const groupRecord = (w: number, h: number) =>
    rect(8, 158, w, h, 0, [{ op: "children" }], FLAG.group);
  list.set(group, frame, groupRecord(110, 34));
  for (let k = 0; k < 7; k++) {
    list.set(241 + k, group, rect(k * 15, 4, 8, 26, 2, [fill([0.12, 0.1, 0.2, 1])]));
  }
  list.set(250, group, rect(50, 0, 60, 34, 12, glass(60, 12, 12)));
  // Rectangle 3: the card dragged over the photo.
  list.set(260, frame, rect(20, 16, 80, 84, 24, glass(81, 20, 24)));
  return { list: [...list.finish()], frame, group, groupRecord, card: 260, groupGlass: 250 };
}

/**
 * Drags record `id` through `moves` (page-unit positions) on one engine as the editor does: an
 * exact frame at rest, moving frames with a budget, then rest again. A second engine replays
 * every state with exact whole frames. Answers each moving frame's stats and its largest channel
 * difference from the replay, and for the release the difference of its first frame from the
 * last moving one (a settle correction) and of its exact frame from the replay.
 */
async function dragReplay(
  page: Page,
  build: GpuBuild,
  list: number[],
  id: number,
  moves: [number, number][],
  dpr = 1,
) {
  const patches = moves.map(([x, y], k) => {
    const patch = new ListWriter(k + 1, k + 2);
    patch.transform(id, [1, 0, 0, 1, x, y]);
    return [...patch.finish()];
  });
  return replayEdits(page, build, list, patches, { size: [480, 320], zoom: 1, x: 0, y: 0, dpr });
}

type ReplayView = { size: [number, number]; zoom: number; x: number; y: number; dpr: number };

/**
 * `dragReplay` with the edits given as patches, at `view` (CSS pixels, as the editor's camera),
 * with an optional photo (`image`, a striped gradient) put on both engines first.
 */
async function replayEdits(
  page: Page,
  build: GpuBuild,
  list: number[],
  patches: number[][],
  view: ReplayView,
  image?: { id: number; width: number; height: number },
  far: [x: number, y: number, w: number, h: number] = [0, 0, 0, 0],
  lens: [x: number, y: number, w: number, h: number] = [0, 0, 0, 0],
  band: [x: number, y: number, w: number, h: number] = [0, 0, 0, 0],
  warp: [frame: number, read: number] = [-1, 0],
) {
  await openEngine(page, build);
  const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
  return page.evaluate(
    async ({ list, patches, expectedBackend, view, image, far, lens, band, warp }) => {
      const { dpr } = view;
      // While the drag draws patch `warp[0]`, the clock jumps 12 ms at its `warp[1]`th read and
      // stays ahead after: one stall, as on a busy main thread, at a chosen point of the call.
      let [warping, reads, ahead] = [false, 0, 0];
      if (warp[0] >= 0) {
        const rawNow = performance.now.bind(performance);
        Object.defineProperty(Performance.prototype, "now", {
          configurable: true,
          value: () => {
            if (warping && ++reads === warp[1]) ahead = 12;
            return rawNow() + ahead;
          },
        });
      }
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
        const { ok, message } = out;
        out.free();
        if (!ok) throw new Error(message);
      };
      const makeEngine = async () => {
        const engine = new glue.Engine(0, 0);
        const device = await glue.createGpu(null, 0);
        try {
          if (!device.ok) throw new Error(device.message);
          if (device.backend !== expectedBackend)
            throw new Error(`expected backend ${expectedBackend}, got ${device.backend}`);
          if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels)
            throw new Error("the browser glue has no GPU entry points");
          requireOk(engine.attachGpu(device));
        } finally {
          device.free();
        }
        requireOk(engine.apply(new Uint8Array(list)));
        if (image) {
          const rgba = new Uint8Array(image.width * image.height * 4);
          for (let y = 0; y < image.height; y++) {
            for (let x = 0; x < image.width; x++) {
              const at = (y * image.width + x) * 4;
              const band = ((x >> 3) + (y >> 4)) % 3;
              rgba[at] = band === 0 ? 230 : (x * 255) / image.width;
              rgba[at + 1] = band === 1 ? 210 : (y * 255) / image.height;
              rgba[at + 2] = band === 2 ? 240 : 90;
              rgba[at + 3] = 255;
            }
          }
          requireOk(engine.putImage(image.id, image.width, image.height, rgba, false));
        }
        return engine;
      };
      type Engine = Awaited<ReturnType<typeof makeEngine>>;
      const bg = new Float32Array([1, 1, 1, 1]);
      const [cssW, cssH] = view.size;
      const draw = async (engine: Engine, moving: boolean, budget: number) => {
        const out = engine.renderGpu?.(
          cssW * dpr,
          cssH * dpr,
          view.zoom,
          view.x,
          view.y,
          dpr,
          bg,
          moving,
          budget,
          true,
        );
        if (!out) throw new Error("no GPU renderer");
        const stats = {
          exact: out.exact,
          plan: out.plan,
          coarse: out.coarse,
          pending: out.pending,
          glassOps: out.glass_ops,
          submits: out.submits,
        };
        requireOk(out);
        await engine.gpuFinished?.();
        return stats;
      };
      const pixels = async (engine: Engine) => {
        const out = await engine.gpuPixels?.();
        if (!(out instanceof Uint8Array)) throw new Error(out?.message ?? "no GPU readback");
        return out;
      };
      const width = cssW * dpr;
      // The largest channel difference in `region` (device pixels).
      const regionDiff = (a: Uint8Array, b: Uint8Array, region = far) => {
        let max = 0;
        for (let y = region[1]; y < region[1] + region[3]; y++) {
          for (let x = region[0]; x < region[0] + region[2]; x++) {
            const i = (y * width + x) * 4;
            for (let c = 0; c < 3; c++)
              max = Math.max(max, Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0)));
          }
        }
        return max;
      };
      // The columns of `lens` (device pixels) that match within 2/255, and the ones that don't.
      const lensColumns = (a: Uint8Array, b: Uint8Array) => {
        let [same, differ] = [0, 0];
        for (let x = lens[0]; x < lens[0] + lens[2]; x++) {
          let max = 0;
          for (let y = lens[1]; y < lens[1] + lens[3]; y++) {
            const i = (y * width + x) * 4;
            for (let c = 0; c < 3; c++)
              max = Math.max(max, Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0)));
          }
          if (max <= 2) same++;
          else differ++;
        }
        return [same, differ];
      };
      const diff = (a: Uint8Array, b: Uint8Array) => {
        let max = 0;
        for (let i = 0; i < a.length; i += 4) {
          for (let c = 0; c < 3; c++)
            max = Math.max(max, Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0)));
        }
        return max;
      };
      const settle = async (engine: Engine) => {
        let stats = await draw(engine, false, 8);
        const first = await pixels(engine);
        for (let i = 0; i < 60 && !stats.exact; i++) stats = await draw(engine, false, 8);
        return { stats, first, last: await pixels(engine) };
      };
      const dragged = await makeEngine();
      const replay = await makeEngine();
      try {
        const start = await settle(dragged);
        if (!start.stats.exact) throw new Error("the drag must start exact");
        const frames = [];
        let moved: Uint8Array = start.last;
        for (const patch of patches) {
          requireOk(dragged.apply(new Uint8Array(patch)));
          requireOk(replay.apply(new Uint8Array(patch)));
          warping = frames.length === warp[0];
          const stats = await draw(dragged, true, 4);
          warping = false;
          const before = moved;
          moved = await pixels(dragged);
          await draw(replay, false, 0);
          const exact = await pixels(replay);
          // `held`: the picture on screen stayed byte for byte.
          frames.push({
            ...stats,
            error: diff(moved, exact),
            farError: regionDiff(moved, exact),
            lens: lensColumns(moved, exact),
            // How much `lens` and `band` changed from the frame before.
            lensDelta: regionDiff(moved, before, lens),
            bandDelta: regionDiff(moved, before, band),
            held: diff(moved, before) === 0,
          });
        }
        const release = await settle(dragged);
        return {
          frames,
          release: {
            exact: release.stats.exact,
            correction: diff(release.first, moved),
            error: diff(release.last, await pixels(replay)),
          },
        };
      } finally {
        dragged.free();
        replay.free();
      }
    },
    { list, patches, expectedBackend, view, image, far, lens, band, warp },
  );
}

/** A step `driveEngine` takes: an edit, a moving frame, a frame at rest (drawn until exact), one
 * whole frame without a budget, or dropping the view's caches (reported as plan -2). */
type EngineStep = { apply: number[] } | { draw: "move" | "rest" | "whole" } | { clear: true };

/**
 * Runs `steps` on one engine at `size` (DPR 1), with `gpuBytes` as its GPU memory limit when
 * given, and reports each frame's time in the render call, plan, exactness and pending work, and
 * after every step the GPU memory the engine has booked (`gpuCounters`' last entry).
 */
async function driveEngine(
  page: Page,
  build: GpuBuild,
  list: number[],
  steps: EngineStep[],
  size: [number, number] = [480, 320],
  gpuBytes = 0,
) {
  await openEngine(page, build);
  return page.evaluate(
    async ({ list, steps, size, gpuBytes }) => {
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
        const { ok, message } = out;
        out.free();
        if (!ok) throw new Error(message);
      };
      const engine = new glue.Engine(0, 0);
      const device = await glue.createGpu(null, 0);
      try {
        if (gpuBytes) requireOk(engine.setLimit("gpu_bytes", gpuBytes));
        if (!engine.attachGpu || !engine.renderGpu || !engine.gpuCounters)
          throw new Error("the browser glue has no GPU entry points");
        requireOk(engine.attachGpu(device));
        requireOk(engine.apply(new Uint8Array(list)));
        const bg = new Float32Array([1, 1, 1, 1]);
        const draw = async (moving: boolean, budget = moving ? 4 : 8) => {
          const t0 = performance.now();
          const out = engine.renderGpu?.(size[0], size[1], 1, 0, 0, 1, bg, moving, budget, true);
          const ms = performance.now() - t0;
          if (!out) throw new Error("no GPU renderer");
          const stats = { ms, plan: out.plan, exact: out.exact, pending: out.pending };
          requireOk(out);
          await engine.gpuFinished?.();
          return stats;
        };
        const booked = () => engine.gpuCounters?.().at(-1) ?? -1;
        const rows = [];
        for (const step of steps) {
          if ("apply" in step) requireOk(engine.apply(new Uint8Array(step.apply)));
          else if ("clear" in step) engine.clearViewCaches();
          else if (step.draw === "move") rows.push({ ...(await draw(true)), booked: booked() });
          else if (step.draw === "whole")
            rows.push({ ...(await draw(false, 0)), booked: booked() });
          else {
            let stats = await draw(false);
            for (let i = 0; i < 60 && !stats.exact; i++) stats = await draw(false);
            rows.push({ ...stats, booked: booked() });
          }
          if ("clear" in step)
            rows.push({ ms: 0, plan: -2, exact: false, pending: 0, booked: booked() });
        }
        return rows;
      } finally {
        engine.free();
        device.free();
      }
    },
    { list, steps, size, gpuBytes },
  );
}

/** A rectangle record at (x, y) in its parent, with `more` over the defaults. */
function wireRect(
  x: number,
  y: number,
  w: number,
  h: number,
  ops: WireRecord["ops"],
  more: Partial<WireRecord> = {},
): WireRecord {
  return {
    flags: 0,
    transform: [1, 0, 0, 1, x, y],
    opacity: 1,
    width: w,
    height: h,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
    ops,
    coarse: [],
    ...more,
  };
}

function solidFill(color: [number, number, number, number]): WireRecord["ops"][number] {
  return { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } };
}

/** A square-cornered glass lens as the re-checks of #394 drew them (no fill). */
function boxGlass(x: number, y: number, w: number, h: number): WireRecord {
  return wireRect(x, y, w, h, [
    {
      op: "glass",
      paths: [0],
      evenOdd: false,
      kind: GLASS_KIND.box,
      inradius: Math.min(18, w / 2),
      angle: -45,
      intensity: 40,
      refraction: 40,
      depth: 8,
      dispersion: 10,
      frost: 2,
      splay: 0,
      boxRadii: [0, 0, 0, 0],
      boxSmoothing: [0, 0, 0, 0],
    },
  ]);
}

/** A small rounded glass lens, frosted. */
function smallGlass(x: number, y: number, w: number, h: number): WireRecord {
  const glass = glassCardPage().card.ops.find((op) => op.op === "glass");
  if (!glass) throw new Error("the card has no glass");
  return wireRect(
    x,
    y,
    w,
    h,
    [solidFill([1, 1, 1, 0.23]), { ...glass, refraction: 81, intensity: 71, depth: 4 }],
    { paths: [{ kind: "rect", w, h, radii: [14, 14, 14, 14], smoothing: 0 }] },
  );
}

function blurOp(radius: number): WireRecord["ops"][number] {
  return { op: "backgroundBlur", paths: [0], evenOdd: false, radius };
}

/** The same move of `id`, to each of `xs` at `y`, one revision each from `from`. */
function movesOf(id: number, xs: number[], y: number, from = 1): number[][] {
  return xs.map((x, k) => {
    const patch = new ListWriter(from + k, from + k + 1);
    patch.transform(id, [1, 0, 0, 1, x, y]);
    return [...patch.finish()];
  });
}

/** A `w` x `h` box outline drawn with `n` vertices: a long path that bounds like a short one. */
function longOutline(w: number, h: number, n: number): PathData {
  const path = new PathData();
  for (let i = 0; i < n; i++) {
    const side = Math.floor((i / n) * 4);
    const t = (i / n) * 4 - side;
    const x = side === 0 ? t * w : side === 1 ? w : side === 2 ? (1 - t) * w : 0;
    const y = side === 0 ? 0 : side === 1 ? t * h : side === 2 ? h : (1 - t) * h;
    if (i === 0) path.moveTo(x, y);
    else path.lineTo(x, y);
  }
  return path.close();
}

/** A seeded pseudo-random generator (mulberry32): numbers in [0, 1). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Box = [x: number, y: number, w: number, h: number];
type DeviceBox = [x0: number, y0: number, x1: number, y1: number];

/** The paper and stripes the drag repair's tests draw over (ids 1 and 10-33). */
function stripes(set: (id: number, record: WireRecord) => void) {
  set(1, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
  for (let i = 0; i < 24; i++) {
    const color: [number, number, number, number] = i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1];
    set(10 + i, wireRect(20 * i, 0, 8, 320, [solidFill(color)]));
  }
}

/**
 * Where edits that change `changes` (page boxes; a drag's sweep is one) may change pixels in a
 * view of `size` at zoom 1, as device boxes, box by box as the repair keeps them (never a box
 * round several): each change and, until none is left, every reader within its reach of a box,
 * a box of its own (taken in whole, as coarse readers are). Generous: readers' boxes unclipped,
 * reach to spare, a margin past anti-aliasing. A repair's exact region stays inside them.
 */
function damageOf(
  changes: Box[],
  readers: { box: Box; reach: number }[],
  size: [number, number] = [480, 320],
): DeviceBox[] {
  const m = 6;
  const grow = ([x, y, w, h]: Box): DeviceBox => [x - m, y - m, x + w + m, y + h + m];
  const boxes = changes.map(grow);
  const taken = new Set<number>();
  for (let grown = true; grown; ) {
    grown = false;
    for (const [i, { box, reach }] of readers.entries()) {
      const r = grow(box);
      const near = (d: DeviceBox) =>
        r[0] - reach < d[2] && d[0] < r[2] + reach && r[1] - reach < d[3] && d[1] < r[3] + reach;
      if (taken.has(i) || !boxes.some(near)) continue;
      boxes.push(r);
      taken.add(i);
      grown = true;
    }
  }
  return boxes.map((d) => [
    Math.max(0, Math.floor(d[0])),
    Math.max(0, Math.floor(d[1])),
    Math.min(size[0], Math.ceil(d[2])),
    Math.min(size[1], Math.ceil(d[3])),
  ]);
}

/** Device boxes covering a view of `size` but `holes` (page boxes at zoom 1). */
function allBut([w, h]: [number, number], holes: Box[]): DeviceBox[] {
  const edges = [0, h, ...holes.flatMap(([, y, , hh]) => [y, y + hh])].filter(
    (y) => y >= 0 && y <= h,
  );
  const ys = [...new Set(edges)].sort((a, b) => a - b);
  const out: DeviceBox[] = [];
  for (let i = 0; i + 1 < ys.length; i++) {
    const [y0, y1] = [ys[i] ?? 0, ys[i + 1] ?? h];
    let x = 0;
    const across = holes
      .filter(([, hy, , hh]) => hy <= y0 && hy + hh >= y1)
      .sort((a, b) => a[0] - b[0]);
    for (const [hx, , hw] of across) {
      if (hx > x) out.push([x, y0, hx, y1]);
      x = Math.max(x, hx + hw);
    }
    if (x < w) out.push([x, y0, w, y1]);
  }
  return out;
}

/** Whether `box` (page units, zoom 1) is within `reach` of none of `damage`. */
function untouchedBy(damage: DeviceBox[], [x, y, w, h]: Box, reach: number): boolean {
  const k = reach + 6;
  return damage.every(
    (d) => x - k >= d[2] || d[0] >= x + w + k || y - k >= d[3] || d[1] >= y + h + k,
  );
}

/** How far a small glass lens's backdrop reads reach, with room to spare. */
const GLASS_REACH = 64;

/**
 * Drags on one engine through `gestures` as the editor does (exact at rest, moving frames with a
 * 4 ms budget, each gesture released until exact), and on a twin engine given the same patches.
 * The scene and its twin are served to the page (they can be tens of megabytes). On the drag's
 * engine, the clock jumps 12 ms at the `warps[k]`th read of move `k`'s frame and stays ahead: a
 * stall at a chosen point of the call. Answers for every frame its stats, its render-call time
 * and the twin's, whether it held the picture, and its largest channel difference outside the
 * `damage` boxes from the frame the gesture started at; and for every release whether it settled
 * exact (both engines), that difference over its frames, and its difference from the twin's.
 * The drag must start exact unless `inexact` (a scene the rest pipeline can't settle), or `cold`:
 * both engines start from one moving frame of the cold page (tiles pending), as a page opened
 * mid-gesture does.
 */
async function probeDrag(
  page: Page,
  build: GpuBuild,
  probe: {
    scene: Uint8Array | number[];
    twin: Uint8Array | number[];
    /** Each move's patch, or patches applied in turn before its frame. */
    gestures: { patches: (number[] | number[][])[]; warps?: Record<number, number> }[];
    damage: DeviceBox[];
    inexact?: boolean;
    cold?: boolean;
    /**
     * A box each frame counts the background's white pixels in (`white`): a pending tile shows
     * it, page content over it never does.
     */
    blank?: Box;
    /** The camera's pan (page units at zoom 1). */
    pan?: [number, number];
    size?: [number, number];
  },
) {
  await openEngine(page, build);
  for (const [path, list] of [
    ["probe-scene", probe.scene],
    ["probe-twin", probe.twin],
  ] as const) {
    const body = Buffer.from(list instanceof Uint8Array ? list : Uint8Array.from(list));
    await page.route(`${origin}/${path}`, (route) =>
      route.fulfill({ body, contentType: "application/octet-stream" }),
    );
  }
  const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
  return page.evaluate(
    async ({ gestures, damage, inexact, cold, blank, pan, expectedBackend, size: [vw, vh] }) => {
      const rawNow = performance.now.bind(performance);
      let [warpAt, reads, ahead] = [0, 0, 0];
      Object.defineProperty(Performance.prototype, "now", {
        configurable: true,
        value: () => {
          if (warpAt && ++reads === warpAt) ahead += 12;
          return rawNow() + ahead;
        },
      });
      const name = "/engine.js";
      const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
      await glue.default({ module_or_path: "/engine_bg.wasm" });
      const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
        const { ok, message } = out;
        out.free();
        if (!ok) throw new Error(message);
      };
      const makeEngine = async (path: string) => {
        const list = new Uint8Array(await (await fetch(path)).arrayBuffer());
        const engine = new glue.Engine(0, 0);
        const device = await glue.createGpu(null, 0);
        try {
          if (!device.ok) throw new Error(device.message);
          if (device.backend !== expectedBackend)
            throw new Error(`expected backend ${expectedBackend}, got ${device.backend}`);
          if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels)
            throw new Error("the browser glue has no GPU entry points");
          requireOk(engine.attachGpu(device));
        } finally {
          device.free();
        }
        requireOk(engine.apply(list));
        return engine;
      };
      type Engine = Awaited<ReturnType<typeof makeEngine>>;
      const bg = new Float32Array([1, 1, 1, 1]);
      const draw = async (engine: Engine, moving: boolean, warp = 0) => {
        [warpAt, reads] = [warp, 0];
        const t0 = rawNow();
        const out = engine.renderGpu?.(
          vw,
          vh,
          1,
          pan[0],
          pan[1],
          1,
          bg,
          moving,
          moving ? 4 : 8,
          true,
        );
        const ms = rawNow() - t0;
        warpAt = 0;
        if (!out) throw new Error("no GPU renderer");
        const stats = { ms, plan: out.plan, exact: out.exact };
        requireOk(out);
        await engine.gpuFinished?.();
        return stats;
      };
      const pixels = async (engine: Engine) => {
        const out = await engine.gpuPixels?.();
        if (!(out instanceof Uint8Array)) throw new Error(out?.message ?? "no GPU readback");
        return out;
      };
      const diff = (a: Uint8Array, b: Uint8Array, outside = false) => {
        let max = 0;
        for (let y = 0; y < vh; y++) {
          for (let x = 0; x < vw; x++) {
            if (outside && damage.some((d) => x >= d[0] && x < d[2] && y >= d[1] && y < d[3]))
              continue;
            const i = (y * vw + x) * 4;
            for (let c = 0; c < 4; c++)
              max = Math.max(max, Math.abs((a[i + c] ?? 0) - (b[i + c] ?? 0)));
          }
        }
        return max;
      };
      // Rest frames until exact; the largest difference outside the damage from `from` on the way.
      const settle = async (engine: Engine, from?: Uint8Array) => {
        let [stats, calls, outside] = [await draw(engine, false), 1, 0];
        for (;;) {
          const shown = await pixels(engine);
          if (from) outside = Math.max(outside, diff(shown, from, true));
          if (stats.exact || calls >= 60) return { exact: stats.exact, calls, outside, shown };
          [stats, calls] = [await draw(engine, false), calls + 1];
        }
      };
      const dragged = await makeEngine("/probe-scene");
      const twin = await makeEngine("/probe-twin");
      try {
        const begin = async (engine: Engine) => {
          if (!cold) return settle(engine);
          const stats = await draw(engine, true);
          return { exact: stats.exact, calls: 1, outside: 0, shown: await pixels(engine) };
        };
        let [start, twinStart] = [await begin(dragged), await begin(twin)];
        if (cold && start.exact) throw new Error("the cold frame came out complete");
        if (!inexact && !cold && (!start.exact || !twinStart.exact))
          throw new Error("the drag must start exact");
        const out = [];
        for (const gesture of gestures) {
          const frames = [];
          let before = start.shown;
          for (const [k, move] of gesture.patches.entries()) {
            for (const patch of Array.isArray(move[0])
              ? (move as number[][])
              : [move as number[]]) {
              requireOk(dragged.apply(new Uint8Array(patch)));
              requireOk(twin.apply(new Uint8Array(patch)));
            }
            const stats = await draw(dragged, true, gesture.warps?.[k] ?? 0);
            const shown = await pixels(dragged);
            const twinMs = (await draw(twin, true)).ms;
            let white = 0;
            for (let y = blank[1]; y < blank[1] + blank[3]; y++) {
              for (let x = blank[0]; x < blank[0] + blank[2]; x++) {
                const i = (y * vw + x) * 4;
                white += Number(shown[i] === 255 && shown[i + 1] === 255 && shown[i + 2] === 255);
              }
            }
            frames.push({
              ...stats,
              white,
              twinMs,
              held: diff(shown, before) === 0,
              outside: diff(shown, start.shown, true),
            });
            before = shown;
          }
          const release = await settle(dragged, start.shown);
          const twinRelease = await settle(twin);
          out.push({
            frames,
            release: {
              exact: release.exact && twinRelease.exact,
              calls: release.calls,
              outside: release.outside,
              error: diff(release.shown, twinRelease.shown),
            },
          });
          [start, twinStart] = [release, twinRelease];
        }
        return out;
      } finally {
        dragged.free();
        twin.free();
      }
    },
    {
      gestures: probe.gestures,
      damage: probe.damage,
      inexact: probe.inexact,
      cold: probe.cold,
      blank: probe.blank ?? [0, 0, 0, 0],
      pan: probe.pan ?? [0, 0],
      expectedBackend,
      size: probe.size ?? [480, 320],
    },
  );
}

/** The middle of `values`. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
}

/**
 * A small random drag scene (seeded) for the drag repair's generated test, over the stripes: a
 * bar dragged among lenses and backdrop blurs, sometimes in a layer-blurred group; a lens in a
 * frame clipped by a long path, one under an outline mask drawn with a long path, one in nested
 * layer blurs; glass far from the drag; outline masks with long paths that mask nothing; and,
 * in the scene only (not its twin), 40 hidden layers clipped by 100,000-vertex paths, some with
 * lenses inside, and hidden masks: 4.4 million vertices a drag must never scan. Sometimes thirty
 * backdrop blurs over the drag make its repairs coarse. A peer's layer in a right-hand corner is
 * edited with one move each way, and glass sits between its damage and the drag's. Answers
 * both lists, the drag there and back (the way back with clock jumps at random reads of random
 * moves, three moves in a row at least), and the device boxes every change and every reader it
 * reaches stay in (`damageOf`).
 */
function randomDragScene(
  seed: number,
  mode: "plain" | "row" | "growth" | "cold" | "overflow" = "plain",
) {
  const random = seeded(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(random() * (hi - lo + 1));
  const children: WireRecord["ops"] = [{ op: "children" }];
  const clip: WireRecord["ops"] = [
    { op: "clip", path: 0, evenOdd: false },
    { op: "children" },
    { op: "unclip" },
  ];
  const blurred = (radius: number, ops = children) =>
    wireRect(0, 0, 0, 0, ops, { flags: FLAG.post, postEffects: [{ kind: "layerBlur", radius }] });
  // Layer-blur spread past what's blurred (2.25 radius + 6), to spare.
  const spread = (radius: number) => 2.5 * radius + 8;
  // Visible long paths are drawn every frame (as on main): long enough to cost a scan, short
  // enough that drawing them doesn't swamp the timing. Hidden ones are never drawn.
  const outline = { kind: "path" as const, path: longOutline(100, 36, 20_000) };
  const hiddenClip = { kind: "path" as const, path: longOutline(100, 36, 100_000) };
  for (;;) {
    const scene = new ListWriter(0xffffffff, 1);
    const twin = new ListWriter(0xffffffff, 1);
    scene.reset();
    twin.reset();
    const both = (id: number, parent: number, record: WireRecord) => {
      scene.set(id, parent, record);
      twin.set(id, parent, record);
    };
    stripes((id, record) => both(id, ROOT, record));
    const readers: { box: Box; reach: number }[] = [];
    let id = 100;
    // A lens (or a backdrop blur) of `w` x `h` at page (x, y), in `parent` placed at page
    // `at`, spread `pad` by layer blurs around it.
    const reader = (parent: number, at: [number, number], box: Box, pad = 0) => {
      const [x, y, w, h] = box;
      const radius = int(4, 10);
      const blur = random() < 0.3;
      both(
        id++,
        parent,
        blur
          ? wireRect(x - at[0], y - at[1], w, h, [blurOp(radius), solidFill([1, 1, 1, 0.05])])
          : smallGlass(x - at[0], y - at[1], w, h),
      );
      readers.push({
        box: [x - pad, y - pad, w + 2 * pad, h + 2 * pad],
        reach: blur ? 3 * radius + 16 : GLASS_REACH,
      });
    };
    // Near the drag: x 20-230.
    const near = (w: number, h: number, cy: number): Box => [
      int(20, 230 - w),
      Math.max(10, Math.min(310 - h, cy + int(-70, 40))),
      w,
      h,
    ];
    const [x0, y0] = mode === "growth" ? [int(30, 50), int(40, 50)] : [int(40, 90), int(60, 200)];
    const xs = [x0];
    const ys = [y0];
    for (let k = 0; k < 8; k++) {
      xs.push((xs.at(-1) ?? x0) + int(4, 9));
      ys.push(Math.max(10, Math.min(270, (ys.at(-1) ?? y0) + int(-3, 3))));
    }
    const bar = () => wireRect(x0, y0, 14, 36, [solidFill([0.99, 0.8, 0.07, 1])]);
    let barPad = 0;
    const placeBar = () => {
      if (random() < 0.4) {
        const radius = int(3, 8);
        both(99, ROOT, blurred(radius));
        both(2, 99, bar());
        barPad = spread(radius);
      } else both(2, ROOT, bar());
    };
    const barFirst = random() < 0.5;
    if (barFirst) placeBar();
    let corner: Box | undefined;
    if (mode === "growth") {
      // An L of two lenses that touch, one over the bar: coarse readers take in both, and glass
      // in the corner between them is in neither, nor in reach of anything that changed.
      const wide = int(220, 240);
      const tall = int(220, 240);
      const glass = (box: Box) => {
        both(id++, ROOT, smallGlass(...box));
        readers.push({ box, reach: GLASS_REACH });
      };
      glass([x0 - 10, y0 - 20, wide, 24]);
      glass([x0 - 12 + wide, y0 + 2, 30, Math.min(tall, 310 - y0)]);
      corner = [x0 + int(50, 70), y0 + int(150, 170), 50, 50];
      glass(corner);
    }
    for (let n = mode === "growth" ? 0 : int(1, 3); n > 0; n--)
      reader(ROOT, [0, 0], near(int(36, 80), int(36, 80), y0));
    if (mode !== "growth" && random() < 0.7) {
      // A frame clipped by a long path, a lens in it.
      const [fx, fy, fw, fh] = near(int(60, 100), int(50, 90), y0);
      const frame = id++;
      both(
        frame,
        ROOT,
        wireRect(fx, fy, fw, fh, clip, {
          paths: [{ kind: "path", path: longOutline(fw, fh, 20_000) }],
        }),
      );
      reader(frame, [fx, fy], [fx + int(-20, 20), fy + int(-10, 20), int(36, 70), int(36, 60)]);
    }
    if (mode !== "growth" && random() < 0.7) {
      // An outline mask drawn with a long path, a lens under it.
      const [mx, my] = near(100, 36, y0);
      both(
        id++,
        ROOT,
        wireRect(mx, my, 100, 36, [], {
          flags: FLAG.mask,
          mask: MASK.outlineShapeNonZero,
          paths: [outline],
        }),
      );
      reader(ROOT, [0, 0], [mx + int(-10, 60), my + int(-20, 10), int(36, 60), int(36, 60)]);
      both(id++, ROOT, wireRect(0, 0, 1, 1, [], { flags: FLAG.endsMask }));
    }
    if (mode !== "growth" && random() < 0.7) {
      // A lens in nested layer blurs, the outer one clipped.
      const [r1, r2] = [int(4, 12), int(4, 12)];
      const box = near(int(36, 70), int(36, 70), y0);
      const [outer, inner] = [id++, id++];
      both(
        outer,
        ROOT,
        wireRect(box[0] - 30, box[1] - 30, box[2] + 60, box[3] + 60, clip, {
          flags: FLAG.post,
          postEffects: [{ kind: "layerBlur", radius: r1 }],
        }),
      );
      both(
        inner,
        outer,
        wireRect(30 - box[0], 30 - box[1], 0, 0, children, {
          flags: FLAG.post,
          postEffects: [{ kind: "layerBlur", radius: r2 }],
        }),
      );
      reader(inner, [0, 0], box, spread(r1) + spread(r2));
    }
    if (!barFirst) placeBar();
    if (mode !== "plain" || random() < 0.5) {
      // Thirty backdrop blurs over the drag: too costly to repair exactly, so coarse.
      const box: Box = [x0 - 7, y0 + 6, 30, 25];
      both(
        id++,
        ROOT,
        wireRect(
          box[0],
          box[1],
          30,
          25,
          Array.from({ length: 30 }, () => blurOp(4)),
        ),
      );
      readers.push({ box, reach: 3 * 4 + 16 });
    }
    // A peer's layer in a corner on the right, edited while the bar moves, and glass in the
    // other corner: between the drag's damage and the peer's, never in either.
    const top = random() < 0.5;
    const peerBox: Box = [int(420, 440), top ? int(8, 30) : int(262, 280), 30, 30];
    const peer = (color: [number, number, number, number]) =>
      wireRect(peerBox[0], peerBox[1], 30, 30, [solidFill(color)]);
    both(98, ROOT, peer([0.55, 0.2, 0.85, 1]));
    const far: Box[] = [
      [int(340, 400), top ? int(200, 250) : int(20, 60), int(50, 64), int(50, 64)],
    ];
    if (random() < 0.5) far.push([int(340, 410), int(20, 250), int(50, 64), int(50, 64)]);
    for (const box of far) reader(ROOT, [0, 0], box);
    if (corner) far.push(corner);
    // More separate edits than the repair once kept apart: a row of nine along the bottom; or
    // specks there, more than the repair keeps apart: forty (`cold`), seventy (`overflow`).
    const row: Box[] =
      mode === "row"
        ? Array.from({ length: 9 }, (_, k) => [20 + 52 * k, 296, 16, 12])
        : mode === "overflow" || mode === "cold"
          ? Array.from({ length: mode === "cold" ? 40 : 70 }, (_, k) => [
              16 + 20 * (k % 14),
              276 + 8 * Math.floor(k / 14),
              4,
              4,
            ])
          : [];
    const rowRecord = (box: Box, color: [number, number, number, number]) =>
      wireRect(box[0], box[1], box[2], box[3], [solidFill(color)]);
    for (const [k, box] of row.entries()) both(300 + k, ROOT, rowRecord(box, [0.2, 0.3, 0.9, 1]));
    // Masks that mask nothing, far off the page.
    for (let n = 0; n < 6; n++) {
      both(
        id++,
        ROOT,
        wireRect(1500, 85, 100, 36, [], {
          flags: FLAG.mask,
          mask: MASK.outlineShapeNonZero,
          paths: [outline],
        }),
      );
    }
    // In the scene only: hidden layers clipped by long paths, in view and out of it.
    for (let n = 0; n < 40; n++) {
      const group = 2000 + 2 * n;
      const [hx, hy] = n % 2 ? [int(0, 380), int(0, 280)] : [1500 + n, 85];
      scene.set(
        group,
        ROOT,
        wireRect(hx, hy, 100, 36, clip, { flags: FLAG.hidden, paths: [hiddenClip] }),
      );
      if (n % 4 === 1) scene.set(group + 1, group, smallGlass(10, 0, 50, 36));
    }
    for (let n = 0; n < 4; n++) {
      scene.set(
        2100 + n,
        ROOT,
        wireRect(int(0, 380), int(0, 280), 100, 36, [], {
          flags: FLAG.hidden | FLAG.mask,
          mask: MASK.outlineShapeNonZero,
          paths: [hiddenClip],
        }),
      );
    }
    const sweep: Box = [
      Math.min(...xs) - barPad,
      Math.min(...ys) - barPad,
      Math.max(...xs) - Math.min(...xs) + 14 + 2 * barPad,
      Math.max(...ys) - Math.min(...ys) + 36 + 2 * barPad,
    ];
    const damage = damageOf([sweep, peerBox, ...row], readers);
    // Glass wholly out of the damage's reach, inside the box round all of it (between the
    // drag's and the peer's), must exist, or nothing could show a flash there.
    const round = damage.reduce((a, b) => [
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[2], b[2]),
      Math.max(a[3], b[3]),
    ]);
    const untouched = far.filter(
      (box) =>
        untouchedBy(damage, box, GLASS_REACH) &&
        box[0] < round[2] &&
        round[0] < box[0] + box[2] &&
        box[1] < round[3] &&
        round[1] < box[1] + box[3],
    );
    if (damage.length < 2 || untouched.length === 0) continue;
    // The peer's edit lands with one move each way.
    const [peerThere, peerBack] = [int(1, 6), int(0, 6)];
    const patch = (k: number, x: number, y: number, color?: [number, number, number, number]) => {
      const p = new ListWriter(k, k + 1);
      p.transform(2, [1, 0, 0, 1, x, y]);
      if (color) {
        for (const [n, box] of row.entries()) p.set(300 + n, ROOT, rowRecord(box, color));
        p.set(98, ROOT, peer(color));
      }
      return [...p.finish()];
    };
    // With `overflow`, the peers recolor everything on every other move: the way there from
    // its second move, the way back from its first.
    const tint = (k: number): [number, number, number, number] =>
      k % 4 < 2 ? [0.3, 0.8, 0.2, 1] : [0.95, 0.6, 0.1, 1];
    const there = xs
      .slice(1)
      .map((x, k) =>
        patch(
          k + 1,
          x,
          ys[k + 1] ?? y0,
          k === peerThere || (mode === "overflow" && k % 2 === 1) ? tint(k) : undefined,
        ),
      );
    const back = xs
      .slice(0, -1)
      .reverse()
      .map((x, k) =>
        patch(
          k + 9,
          x,
          ys[xs.length - 2 - k] ?? y0,
          k === peerBack || (mode === "overflow" && k % 2 === 0) ? tint(k + 1) : undefined,
        ),
      );
    const warps: Record<number, number> = {};
    const run = int(0, back.length - 3);
    for (let k = 0; k < back.length; k++) {
      if (random() < 0.5 || (k >= run && k < run + 3)) warps[k] = int(1, 12);
    }
    // Where each gesture leaves the repair for the moving path: from the cold frame, at the
    // peer's edit of the forty specks (more boxes than a repair keeps apart), or at the first
    // move with seventy specks.
    const leaves =
      mode === "cold" ? [0, peerBack] : mode === "overflow" ? [1, 0] : [there.length, back.length];
    return {
      scene: scene.finish(),
      twin: twin.finish(),
      gestures: [
        { patches: there, leaves: leaves[0] ?? there.length },
        { patches: back, warps, leaves: leaves[1] ?? back.length },
      ],
      damage,
      untouched,
      cold: mode === "cold",
    };
  }
}

/** A patterned backdrop with glass cards extending beyond the initial camera. */
function stripedGlassPage(): number[] {
  const list = new ListWriter(0xffffffff, 1);
  list.reset();
  let id = 1;
  const rect = (x: number, y: number, w: number, h: number, ops: WireRecord["ops"]) => {
    list.set(id++, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, x, y],
      opacity: 1,
      width: w,
      height: h,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops,
      coarse: [],
    });
  };
  const fill = (color: [number, number, number, number]): WireRecord["ops"] => [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
  ];
  rect(0, 0, 4000, 2000, fill([0.9, 0.9, 0.95, 1]));
  for (let i = 0; i < 100; i++) {
    const color: [number, number, number, number] =
      i % 3 === 0 ? [1, 0.2, 0.2, 1] : i % 3 === 1 ? [0.2, 0.6, 1, 1] : [0.1, 0.7, 0.2, 1];
    rect(i * 40, 0, 20, 2000, fill(color));
  }
  for (let x = 100; x < 4000; x += 600) {
    for (let y = 60; y < 2000; y += 400) {
      rect(x, y, 140, 100, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 },
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: GLASS_KIND.box,
          inradius: 24,
          angle: -45,
          intensity: 40,
          refraction: 40,
          depth: 8,
          dispersion: 10,
          frost: 2,
          splay: 0,
          boxRadii: [0, 0, 0, 0],
          boxSmoothing: [0, 0, 0, 0],
        },
      ]);
    }
  }
  return [...list.finish()];
}

for (const build of ["browser", "webgl"] as const) {
  test.describe(`GPU tiles (${build})`, () => {
    test("a cold camera exposure presents while its glass pixels are prepared", async ({
      page,
    }) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const box = (id: number, x: number, w: number, ops: WireRecord["ops"]) => {
        list.set(id, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, x, 0],
          opacity: 1,
          width: w,
          height: 160,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h: 160, radii: [0, 0, 0, 0], smoothing: 0 }],
          ops,
          coarse: [],
        });
      };
      const cardX = 2200;
      box(1, 0, cardX + 100, [
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [1, 0, 0, 1] } },
      ]);
      box(2, cardX, 100, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 },
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: 0,
          inradius: 24,
          angle: -45,
          intensity: 40,
          refraction: 40,
          depth: 8,
          dispersion: 10,
          frost: 2,
          splay: 0,
          boxRadii: [0, 0, 0, 0],
          boxSmoothing: [0, 0, 0, 0],
        },
      ]);
      const target = {
        camera: [1, 48 - cardX, 0, 1],
        size: [256, 160],
        pixel: [49, 70],
        editorViewport: true,
      } satisfies Partial<Frame>;
      const [anchor, zoomed, returned, first, moving, refining, settled, reference] = await sample(
        page,
        [...list.finish()],
        [
          { ...target, camera: [1, 0, 0, 1], budget: 0, moving: false },
          { ...target, camera: [1.5, 0, 0, 1], budget: 4, moving: true },
          { ...target, camera: [1, 0, 0, 1], budget: 4, moving: true },
          { ...target, budget: -1, moving: true, comparePrevious: true },
          { ...target, budget: 8, moving: true, repeat: 12 },
          {
            ...target,
            budget: -1,
            moving: false,
            comparePrevious: true,
          },
          {
            ...target,
            budget: 8,
            moving: false,
            repeatUntilExact: 30,
          },
          {
            ...target,
            budget: 0,
            moving: false,
            freshReference: true,
          },
        ],
        undefined,
        build,
      );
      if (
        !anchor ||
        !zoomed ||
        !returned ||
        !first ||
        !moving ||
        !refining ||
        !settled ||
        !reference
      )
        throw new Error("Expected frames for the entire camera change");
      expect(anchor.exact).toBe(true);
      expect(zoomed).toMatchObject({ exact: false, pending: 0, drawn: 0 });
      expect(returned).toMatchObject({ exact: true, plan: 3, pending: 0, drawn: 0 });
      expect(returned.pixel).toEqual(anchor.pixel);
      expect(first).toMatchObject({ exact: false, presented: true, pending: 0 });
      expect(first.differingBytes).toBeGreaterThan(0);
      expect(moving.presentations).toBe(12);
      expect(moving.glassOps).toBeGreaterThan(0);
      expect(moving.presented).toBe(true);
      expect(moving.exact).toBe(false);
      expect(moving.pending).toBe(0);
      expect(moving.pixel[3]).toBe(255);
      expect(refining.exact).toBe(false);
      expect(refining.pending).toBeGreaterThan(0);
      expect(refining.differingBytes).toBe(0);
      expect(settled.exact).toBe(true);
      expect(reference.exact).toBe(true);
      expect(reference.differingBytes).toBe(0);
    });

    test("a still camera jump does not repeat a retained pan frame", async ({ page }) => {
      const rest: Frame = {
        camera: [1, 0, 0, 1],
        size: [512, 320],
        pixel: [100, 100],
        moving: false,
        budget: 0,
        editorViewport: true,
      };
      const jump: Frame = { ...rest, camera: [1, -2400, -600, 1] };
      const [anchor, pan, first, settled, reference] = await sample(
        page,
        stripedGlassPage(),
        [
          rest,
          { ...rest, camera: [1, -120, 0, 1], moving: true, budget: -1 },
          { ...jump, budget: -1, comparePrevious: true },
          jump,
          { ...jump, freshReference: true },
        ],
        undefined,
        build,
        [1, 1, 1, 1],
      );
      expect(anchor?.exact).toBe(true);
      expect(pan).toMatchObject({ exact: false, presented: true, plan: 1 });
      expect(first).toMatchObject({ exact: false, presented: true });
      expect(first?.differingBytes).toBeGreaterThan(0);
      expect(settled?.exact).toBe(true);
      expect(reference).toMatchObject({ exact: true, differingBytes: 0 });
    });

    test("zooming out keeps exposed glass after visiting a finer tile level", async ({ page }) => {
      test.setTimeout(120_000);
      const cameraAt = (scale: number): Frame["camera"] => [
        scale,
        512 - 900 * scale,
        320 - 500 * scale,
        1,
      ];
      const rest: Frame = {
        camera: cameraAt(1),
        size: [1024, 640],
        pixel: [100, 100],
        moving: false,
        budget: 8,
        editorViewport: true,
      };
      const settle = { ...rest, repeatUntilExact: 60 };
      const motion: Frame[] = Array.from({ length: 9 }, (_, i) => ({
        ...rest,
        camera: cameraAt(1 - (i + 1) * 0.05),
        moving: true,
        // Keep the test on the warmed cache, independent of cold-tile timing.
        budget: -1,
      }));
      const zoomed = { ...rest, camera: cameraAt(0.55) };
      const cardRegions: NonNullable<Frame["compareRegions"]> = [];
      for (const x of [100, 700, 1300]) {
        for (const y of [60, 460, 860]) {
          cardRegions.push([
            Math.round(x * 0.55 + zoomed.camera[1]) + 8,
            Math.round(y * 0.55 + zoomed.camera[2]) + 8,
            61,
            39,
          ]);
        }
      }
      const results = await sample(
        page,
        stripedGlassPage(),
        [
          { ...settle, camera: cameraAt(2) },
          settle,
          { ...settle, aheadBudget: 16, aheadSlices: 40 },
          ...motion,
          { ...zoomed, budget: 0, freshReference: true, compareRegions: cardRegions },
        ],
        undefined,
        build,
        [1, 1, 1, 1],
      );
      const reference = results.at(-1);
      expect(results[0]?.exact).toBe(true);
      expect(results[1]?.exact).toBe(true);
      expect(results[2]?.aheadDrawn).toBeGreaterThan(0);
      expect(results.at(-2)).toMatchObject({ exact: false, presented: true, plan: 1 });
      expect(reference?.exact).toBe(true);
      expect(reference?.regionErrors).toHaveLength(9);
      for (const error of reference?.regionErrors ?? []) {
        expect(error, `card RGB errors: ${reference?.regionErrors?.join(", ")}`).toBeLessThan(12);
      }
    });

    test("zooming out keeps dense cached glass coverage on a Retina-sized viewport", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      const cameraAt = (zoom: number, x = 2000, y = 1000): Frame["camera"] => [
        zoom,
        512 - x * zoom,
        320 - y * zoom,
        2,
      ];
      const rest: Frame = {
        camera: cameraAt(0.5),
        size: [2048, 1280],
        pixel: [100, 100],
        moving: false,
        budget: 8,
        editorViewport: true,
      };
      const settle = { ...rest, repeatUntilExact: 100 };
      // Warm the finer level over the page before settling on the middle at half its scale.
      const warm: Frame[] = [];
      const ring = { aheadBudget: 16, aheadSlices: 40 };
      for (const y of [576, 1600]) {
        for (const x of [768, 1792, 2816, 3584]) {
          warm.push({
            ...settle,
            ...(warm.length > 0 ? ring : {}),
            camera: cameraAt(1, x, y),
          });
        }
      }
      const motion: Frame[] = Array.from({ length: 10 }, (_, i) => ({
        ...rest,
        camera: cameraAt((1 - (i + 1) * 0.05) / 2),
        moving: true,
        budget: -1,
      }));
      const results = await sample(
        page,
        stripedGlassPage(),
        [
          ...warm,
          { ...settle, ...ring },
          ...motion,
          {
            ...rest,
            camera: cameraAt(0.25),
            budget: 0,
            freshReference: true,
            compareRegions: [[0, 0, ...rest.size]],
          },
        ],
        undefined,
        build,
        [1, 1, 1, 1],
      );
      for (const frame of results.slice(0, warm.length + 1)) expect(frame.exact).toBe(true);
      for (const frame of results.slice(warm.length + 1, -1)) {
        expect(frame).toMatchObject({ exact: false, presented: true, plan: 1 });
      }
      const reference = results.at(-1);
      expect(reference?.exact).toBe(true);
      expect(
        reference?.regionErrors?.[0],
        "mean RGB error from the exact zoomed-out frame",
      ).toBeLessThan(3);
    });

    test("presentation guard: camera motion under cache pressure", async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== "chromium", "Requires both Chromium GPU builds.");
      test.setTimeout(120_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const width = 3000;
      const add = (id: number, x: number, w: number, ops: WireRecord["ops"]) => {
        list.set(id, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, x, 0],
          opacity: 1,
          width: w,
          height: 512,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h: 512, radii: [0, 0, 0, 0], smoothing: 0 }],
          ops,
          coarse: [],
        });
      };
      for (let x = 0; x < width; x += 5) {
        add(1 + x / 5, x, 4, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.8, 0.1, 0.1, 1] },
          },
        ]);
      }
      add(1000, 1100, 1000, [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 }]);
      const rest: Frame = {
        size: [512, 320],
        pixel: [100, 100],
        camera: [1, 0, 0, 1],
        budget: 0,
        moving: false,
        editorViewport: true,
      };
      const cameras: Frame["camera"][] = [
        [0.9, 0, 0, 1],
        [0.5, 0, 0, 1],
        [1, -600, 0, 1],
        [1, -1200, 0, 1],
        [1, -1800, 0, 1],
      ];
      const [high, anchor, ...motion] = await sample(
        page,
        [...list.finish()],
        [
          { ...rest, camera: [16, 0, 0, 1] },
          rest,
          ...cameras.map((camera) => ({ ...rest, camera, budget: 4, moving: true })),
        ],
        4 << 20,
        build,
      );
      expect(high?.exact).toBe(true);
      expect(anchor?.exact).toBe(true);
      expect(motion).toHaveLength(cameras.length);
      for (const frame of motion) {
        expect(frame).toMatchObject({ exact: false, presented: true, presentations: 1 });
      }
    });

    test("a rejected hardware-budget resize preserves the directly presented front buffer", async ({
      page,
      browserName,
    }) => {
      test.skip(browserName !== "chromium", "Requires the Chromium GPU canvas");
      test.skip(
        build === "browser" && process.env.GPU_BENCH_XVFB !== "1",
        "Headless Chromium loses its WebGPU device when a canvas presents.",
      );
      await openEngine(page, build);
      const state = await page.evaluate(
        async ({ list, expectedBackend }) => {
          const url = "/engine.js";
          const glue = (await import(url)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const engine = new glue.Engine(0, 0);
          const requireOk = (result: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = result;
            result.free();
            if (!ok) throw new Error(message);
          };
          try {
            requireOk(engine.setLimit("gpu_bytes", 22 << 20));
            const canvas = document.createElement("canvas");
            document.body.append(canvas);
            const gpu = await glue.createGpu(canvas, 0);
            if (
              !gpu.ok ||
              gpu.backend !== expectedBackend ||
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.gpuPixels
            )
              throw new Error(gpu.message || `expected ${expectedBackend}, got ${gpu.backend}`);
            try {
              requireOk(engine.attachGpu(gpu));
            } finally {
              gpu.free();
            }
            requireOk(engine.apply(new Uint8Array(list)));
            const bg = new Float32Array([0, 0, 0, 1]);
            const first = engine.renderGpu(160, 96, 1, 0, 0, 1, bg, false, 0, true);
            const presented = first.presented;
            requireOk(first);
            // Large window with no padded readers, so this uses the actual GPU byte
            // budget even on SwiftShader. The failed draw must leave the surface alone.
            const rejected = engine.renderGpu(1024, 1024, 1, 0, 0, 1, bg, false, 0, true);
            const error = { code: rejected.code, message: rejected.message };
            rejected.free();
            const pixels = await engine.gpuPixels();
            if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
            const at = (48 * 160 + 80) * 4;
            return {
              presented,
              error,
              size: [canvas.width, canvas.height],
              bytes: pixels.length,
              stripe: [...pixels.subarray(at, at + 4)],
              background: [...pixels.subarray(0, 4)],
            };
          } finally {
            engine.free();
          }
        },
        { list: directStripes(), expectedBackend: build === "browser" ? "webgpu" : "webgl2" },
      );
      expect(state.presented).toBe(true);
      expect(state.error).toMatchObject({
        code: 4,
        message: expect.stringContaining("GPU memory"),
      });
      expect(state.size).toEqual([160, 96]);
      expect(state.bytes).toBe(160 * 96 * 4);
      expect(state.stripe).toEqual(red);
      expect(state.background).toEqual([0, 0, 0, 255]);
    });

    test("a zoom with one GPU page of tile slots still covers the view", async ({ page }) => {
      // 16 slots, 16 tiles in view: the coarse tiles the zoom draws must fit, or the view's own
      // tiles are drawn straight into the frame; the far corner is never left blank.
      const [, frame] = await sample(
        page,
        solid(3500),
        [
          {
            size: [1536, 1536],
            pixel: [32, 32],
            camera: [1, 4000, 4000, 1],
            moving: false,
            budget: 0,
          },
          {
            size: [1536, 1536],
            pixel: [1200, 1200],
            camera: [2, -0.25, -0.25, 1],
            moving: true,
            budget: 4,
          },
        ],
        16 << 20,
        build,
      );
      expect(frame?.pixel).toEqual(red);
    });

    test("a spent time budget still draws what nothing stands in for", async ({ page }) => {
      // A pan with an edit: the tile nearest the centre is only stale (it stands in for itself),
      // the one entering on the right has nothing. Past the budget, the first waits; the second
      // never.
      const [, frame] = await sample(
        page,
        solid(6000),
        [
          { size: [2560, 512], pixel: [32, 32], camera: [1, 0, 0, 1], moving: false, budget: 0 },
          {
            size: [2560, 512],
            pixel: [2480, 256],
            camera: [1, -1024, 0, 1],
            moving: false,
            budget: 0.000001,
            patch: solid(6000, [0, 1, 0, 1], 1),
          },
        ],
        16 << 20,
        build,
      );
      expect(frame?.pixel).toEqual([0, 255, 0, 255]);
    });

    test("a drag of a selection over more than 4,096 tiles keeps the view drawn", async ({
      page,
    }) => {
      // A 34,000 px square moved, with no frame before at this place: the tiles under it are left
      // to the drag's composite, which must cover every one on screen.
      const patch = new ListWriter(1, 2);
      patch.transform(1, [1, 0, 0, 1, 1, 0]);
      const [, frame] = await sample(
        page,
        solid(34_000),
        [
          { size: [64, 64], pixel: [32, 32], camera: [1, 6000, 0, 1], moving: false, budget: 0 },
          {
            size: [64, 64],
            pixel: [32, 32],
            camera: [1, 0, 0, 1],
            moving: false,
            budget: 0.000001,
            patch: [...patch.finish()],
          },
        ],
        undefined,
        build,
      );
      expect(frame?.pixel).toEqual(red);
    });

    test("camera motion after moving a reader returns to the tiled path", async ({ page }) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const reader: WireRecord = {
        flags: 0,
        transform: [1, 0, 0, 1, 24, 24],
        opacity: 1,
        width: 64,
        height: 64,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 64, h: 64, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops: [
          { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 },
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.2, 0.6, 0.8, 0.6] },
          },
        ],
        coarse: [],
      };
      list.set(1, ROOT, reader);
      const patch = new ListWriter(1, 2);
      const moved = [1, 0, 0, 1, 28, 24] as const;
      patch.transform(1, moved);
      const reset = new ListWriter(1, 2);
      reset.reset();
      reset.set(1, ROOT, { ...reader, transform: moved });
      const motion = {
        size: [160, 128],
        pixel: [32, 32],
        moving: true,
        budget: 4,
        editorViewport: true,
      } satisfies Omit<Frame, "camera">;
      const rest: Frame = { ...motion, camera: [1.2, 4, 0, 1], moving: false, budget: 0 };
      const [, dragged, panned, zoomed, settled, reference] = await sample(
        page,
        [...list.finish()],
        [
          { ...motion, camera: [1, 0, 0, 1], moving: false, budget: 0 },
          { ...motion, camera: [1, 0, 0, 1], patch: [...patch.finish()] },
          { ...motion, camera: [1, 4, 0, 1] },
          { ...motion, camera: [1.2, 4, 0, 1] },
          rest,
          { ...rest, freshReference: true, patch: [...reset.finish()] },
        ],
        undefined,
        build,
      );
      // The drag repairs the exact frame shown with settled readers (`Gpu::repair_drag`).
      expect(dragged).toMatchObject({ plan: 2, drawn: 0, coarse: 0, exact: true });
      expect([0, 1]).toContain(panned?.plan);
      expect([0, 1]).toContain(zoomed?.plan);
      expect(settled?.exact).toBe(true);
      expect(reference).toMatchObject({ exact: true, differingBytes: 0 });
    });

    for (const [what, id, at, dpr] of [
      ["a glass card", 101, [60, 50], 1],
      ["a glass card at 2x", 101, [60, 50], 2],
      ["the layer under a glass card", 100, [70, 90], 1],
    ] as const) {
      test(`dragging ${what} shows settled glass in every frame and settles without a correction`, async ({
        page,
      }) => {
        const { list } = glassCardPage();
        const moves: [number, number][] = [];
        for (let k = 1; k <= 8; k++) moves.push([at[0] + 7 * k, at[1] + 3 * k]);
        const { frames, release } = await dragReplay(page, build, list, id, moves, dpr);
        const details = JSON.stringify({ frames, release });
        for (const frame of frames) {
          // Only the moved card's glass is drawn again: the far card stays out of the crop.
          expect(frame, details).toMatchObject({ exact: true, coarse: 0, pending: 0, glassOps: 1 });
          expect(frame.error, details).toBeLessThanOrEqual(2);
        }
        expect(release.exact, details).toBe(true);
        expect(release.correction, details).toBeLessThanOrEqual(2);
        expect(release.error, details).toBeLessThanOrEqual(2);
      });
    }

    test("a glass card that jumps far mid-drag keeps repairing exactly", async ({ page }) => {
      // One move's damage is over 3 Mpx on a 2880 x 1800 view, past the cap #394 first had: it
      // must not leave the rest of the drag on cheaper glass (review of #394, P1a).
      test.setTimeout(240_000);
      const { list } = glassCardPage();
      const patches = (
        [
          [67, 53],
          [1100, 690],
          [1107, 693],
          [1114, 696],
        ] as const
      ).map(([x, y], k) => {
        const patch = new ListWriter(k + 1, k + 2);
        patch.transform(101, [1, 0, 0, 1, x, y]);
        return [...patch.finish()];
      });
      const view: ReplayView = { size: [1440, 900], zoom: 1, x: 0, y: 0, dpr: 2 };
      const { frames, release } = await replayEdits(page, build, list, patches, view);
      const details = JSON.stringify({ frames, release });
      for (const frame of frames) {
        expect(frame, details).toMatchObject({ exact: true, coarse: 0, pending: 0 });
        expect(frame.error, details).toBeLessThanOrEqual(2);
      }
      expect(release.exact, details).toBe(true);
      expect(release.correction, details).toBeLessThanOrEqual(2);
    });

    test("a reader under a non-uniform scale is repaired where its kernel samples", async ({
      page,
    }) => {
      // The blur's kernel is isotropic on the device, while its local halo mapped through
      // [0.1, 0, 0, 10] shrinks along x: an edit between the two reaches it (review of #394, P1).
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const rect = (w: number, h: number, ops: WireRecord["ops"]): WireRecord => ({
        flags: 0,
        transform: [1, 0, 0, 1, 0, 0],
        opacity: 1,
        width: w,
        height: h,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops,
        coarse: [],
      });
      const fill = (color: [number, number, number, number]): WireRecord["ops"] => [
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
      ];
      list.set(1, ROOT, rect(365, 235, fill([0, 0, 0, 1])));
      const source = rect(16, 54, fill([1, 1, 1, 1]));
      list.set(2, ROOT, { ...source, transform: [1, 0, 0, 1, 157, 87] });
      list.set(3, ROOT, {
        ...rect(530, 7, [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 32 }]),
        transform: [0.1, 0, 0, 10, 185, 80],
      });
      const patches = [130, 147, 157].map((x, k) => {
        const patch = new ListWriter(k + 1, k + 2);
        patch.set(2, ROOT, {
          ...source,
          transform: [1, 0, 0, 1, x, 87],
          ops: fill([1, k === 2 ? 0 : 1, 1, 1]),
        });
        return [...patch.finish()];
      });
      const view: ReplayView = { size: [365, 235], zoom: 1, x: 0, y: 0, dpr: 1 };
      const { frames, release } = await replayEdits(page, build, [...list.finish()], patches, view);
      const details = JSON.stringify({ frames, release });
      for (const frame of frames) {
        if (frame.exact) expect(frame.error, details).toBeLessThanOrEqual(2);
        expect(frame.coarse, details).toBe(0);
      }
      expect(
        frames.every((f) => f.exact),
        details,
      ).toBe(true);
      expect(release.exact, details).toBe(true);
      expect(release.error, details).toBeLessThanOrEqual(2);
    });

    const overReaders = {
      dense: "readers too costly to repair exactly",
      hidden: "hidden readers",
      clipped: "readers clipped away",
      transparent: "readers in a transparent group",
      masked: "readers outside their mask",
    } as const;
    for (const kind of ["dense", "hidden", "clipped", "transparent", "masked"] as const) {
      test(`a drag over ${overReaders[kind]} moves on every input`, async ({ page }) => {
        // The review of #394 (P1): a costly repair must not freeze the dragged object until
        // release. Past the bound the gesture's repairs draw readers coarsely: the object moves
        // on every input, nothing is marked exact unless it is, what's far from the drag stays
        // exact, and release settles exact. Readers that draw nothing (hidden, in a transparent
        // group, wholly outside their frame's clip or their mask) cost nothing.
        test.setTimeout(240_000);
        const list = new ListWriter(0xffffffff, 1);
        list.reset();
        const blur = blurOp(6);
        list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.96, 0.92, 0.89, 1])]));
        for (let i = 0; i < 12; i++)
          list.set(10 + i, ROOT, wireRect(31 * i, 0, 8, 320, [solidFill([0.08, 0.31, 0.77, 0.8])]));
        list.set(2, ROOT, wireRect(14, 70, 21, 48, [solidFill([0.94, 0.19, 0.2, 1])]));
        if (kind === "dense") {
          for (let i = 0; i < 36; i++) {
            list.set(
              100 + i,
              ROOT,
              wireRect(142 + (i % 6) * 16, 54 + Math.floor(i / 6) * 12, 23, 19, [
                blur,
                solidFill([1, 1, 1, 0.05]),
              ]),
            );
          }
          list.set(140, ROOT, smallGlass(151, 62, 68, 61));
          list.set(141, ROOT, smallGlass(221, 56, 65, 62));
        } else {
          list.set(140, ROOT, smallGlass(103, 58, 87, 72));
          // Each puts the readers' own extents over the drag. A clip or a mask sits far away.
          const [x, y] = kind === "clipped" ? [400, 20] : [70, 35];
          const children: WireRecord["ops"] = [{ op: "children" }];
          list.set(
            99,
            ROOT,
            kind === "clipped"
              ? wireRect(x, y, 60, 40, [
                  { op: "clip", path: 0, evenOdd: false },
                  ...children,
                  { op: "unclip" },
                ])
              : wireRect(x, y, 200, 160, children, {
                  flags: kind === "hidden" ? FLAG.hidden : 0,
                  opacity: kind === "transparent" ? 0 : 1,
                }),
          );
          if (kind === "masked")
            list.set(
              98,
              99,
              wireRect(150, 0, 15, 16, [solidFill([1, 1, 1, 1])], {
                flags: FLAG.mask,
                mask: MASK.alpha,
              }),
            );
          for (let i = 0; i < 36; i++) {
            list.set(
              100 + i,
              99,
              wireRect(94 - x + (i % 6) * 9, 65 - y + Math.floor(i / 6) * 5, 36, 24, [blur]),
            );
          }
        }
        const positions =
          kind === "dense"
            ? [
                25,
                33,
                148,
                ...Array.from({ length: 12 }, (_, i) => (i < 8 ? 149 + 5 * i : 85 - 6 * (i - 8))),
              ]
            : Array.from({ length: 12 }, (_, i) => 84 + 5 * i);
        const view: ReplayView = { size: [480, 320], zoom: 1, x: 0, y: 0, dpr: 1 };
        // Stripes far below and right of the drag and its readers.
        const far: [number, number, number, number] = [300, 200, 45, 100];
        const { frames, release } = await replayEdits(
          page,
          build,
          [...list.finish()],
          movesOf(2, positions, 70),
          view,
          undefined,
          far,
        );
        const details = JSON.stringify({ frames, release });
        for (const frame of frames) {
          expect(frame.held, details).toBe(false);
          expect(frame.farError, details).toBe(0);
          if (frame.exact) expect(frame.error, details).toBeLessThanOrEqual(2);
        }
        if (kind !== "dense") {
          for (const frame of frames)
            expect(frame, details).toMatchObject({ exact: true, plan: 2 });
        }
        expect(release.exact, details).toBe(true);
        expect(release.error, details).toBeLessThanOrEqual(2);
      });
    }

    const besideLenses = {
      plain: "",
      outline: " under an outline mask painted elsewhere",
      blurred: " in a layer-blurred group",
      nested: " whose blur reaches into an outer clipped blur",
    } as const;
    for (const kind of ["plain", "outline", "blurred", "nested"] as const) {
      test(`coarse readers never cut a neighbouring lens${besideLenses[kind]}`, async ({
        page,
      }) => {
        // The reviews of #394 (re-checks 3 and 4, P1 and P2): widening the coarse copy once, to
        // the readers the damage touched, cut lens B where lens A ends (x 274/275), part coarse,
        // part exact. So did an outline mask over B that paints elsewhere: B was judged by the
        // mask's paint, not its outline. And a layer blur around B left its blurred fringe out
        // of the copy, even past an outer clip it only reaches blurred (re-check 5). The copy
        // now takes in each reader's whole footprint, as the paint walk composites it, until
        // none is cut.
        test.setTimeout(240_000);
        const list = new ListWriter(0xffffffff, 1);
        list.reset();
        list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
        for (let i = 0; i < 24; i++) {
          list.set(
            10 + i,
            ROOT,
            wireRect(20 * i, 0, 8, 320, [
              solidFill(i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1]),
            ]),
          );
        }
        list.set(
          100,
          ROOT,
          wireRect(
            162,
            82,
            72,
            52,
            Array.from({ length: 24 }, () => blurOp(8)),
          ),
        );
        list.set(101, ROOT, smallGlass(182, 65, 93, 92));
        if (kind === "outline") {
          // An outline mask over B whose only paint is a small child away from B.
          list.set(
            104,
            ROOT,
            wireRect(245, 60, 125, 130, [{ op: "children" }], {
              flags: FLAG.mask,
              mask: MASK.outlineShapeNonZero,
            }),
          );
          list.set(105, 104, wireRect(105, 112, 10, 8, [solidFill([1, 1, 1, 1])]));
          list.set(102, ROOT, smallGlass(257, 81, 100, 83));
          list.set(106, ROOT, wireRect(0, 0, 1, 1, [], { flags: FLAG.endsMask }));
        } else if (kind === "blurred") {
          list.set(
            104,
            ROOT,
            wireRect(0, 0, 0, 0, [{ op: "children" }], {
              flags: FLAG.post,
              postEffects: [{ kind: "layerBlur", radius: 25 }],
            }),
          );
          list.set(102, 104, smallGlass(257, 81, 100, 83));
        } else if (kind === "nested") {
          // B overlaps a lens whose blur shows only past an outer clip from x 360, blurred again.
          list.set(102, ROOT, smallGlass(259, 67, 110, 93));
          list.set(
            104,
            ROOT,
            wireRect(
              360,
              70,
              75,
              100,
              [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
              { flags: FLAG.post, postEffects: [{ kind: "layerBlur", radius: 8 }] },
            ),
          );
          list.set(
            105,
            104,
            wireRect(-360, -70, 0, 0, [{ op: "children" }], {
              flags: FLAG.post,
              postEffects: [{ kind: "layerBlur", radius: 25 }],
            }),
          );
          list.set(106, 105, smallGlass(257, 81, 100, 83));
        } else {
          list.set(102, ROOT, smallGlass(257, 81, 100, 83));
        }
        // Out of reach: below B's blurred footprint (62 page units past B) when B is blurred.
        const farY = kind === "blurred" ? 240 : 200;
        list.set(103, ROOT, smallGlass(390, farY, 64, 64));
        list.set(2, ROOT, wireRect(18, 89, 21, 42, [solidFill([0.99, 0.8, 0.07, 1])]));
        const view: ReplayView = { size: [480, 320], zoom: 1, x: 0, y: 0, dpr: 1 };
        // Inside lens B, its blurred fringe (past the clip when nested), and inside the lens out
        // of reach.
        const lensB: [number, number, number, number] =
          kind === "nested" ? [264, 72, 90, 80] : [262, 86, 90, 73];
        const fringe: [number, number, number, number] =
          kind === "nested" ? [371, 95, 48, 60] : [358, 90, 30, 70];
        const far: [number, number, number, number] = [395, farY + 5, 54, 54];
        const { frames, release } = await replayEdits(
          page,
          build,
          [...list.finish()],
          movesOf(2, [21, 27, 182, 186, 191, 29, 37], 89),
          view,
          undefined,
          far,
          lensB,
          fringe,
        );
        const details = JSON.stringify({ frames, release });
        for (const frame of frames) {
          expect(frame.held, details).toBe(false);
          expect(frame.farError, details).toBe(0);
          if (frame.exact) expect(frame.error, details).toBeLessThanOrEqual(2);
          if (kind === "blurred" || kind === "nested") {
            // The blur spreads what B shows over its fringe: one never changes alone.
            if (frame.lensDelta > 0) expect(frame.bandDelta, details).toBeGreaterThan(0);
          } else {
            // No seam: lens B's columns all match the exact picture, or none does.
            expect(Math.min(...frame.lens), details).toBeLessThanOrEqual(3);
          }
        }
        expect(
          frames.some((frame) => !frame.exact),
          details,
        ).toBe(true);
        expect(release.exact, details).toBe(true);
        expect(release.error, details).toBeLessThanOrEqual(2);
      });
    }

    test("a complex outline mask over offscreen lenses plans each drag frame quickly", async ({
      page,
    }) => {
      // The review of #394 (re-check 5, P1): the planner bounded the same 120,000-vertex outline
      // once per lens under it, about 290 ms a frame for 475 offscreen lenses, and a frame then
      // flickered between retained tiles and a whole frame. A mask's and a clip's bounds are
      // worked out once a repair now, and a path keeps its bounds (re-check 6).
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
      for (let i = 0; i < 24; i++) {
        list.set(
          10 + i,
          ROOT,
          wireRect(20 * i, 0, 8, 320, [solidFill(i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1])]),
        );
      }
      list.set(2, ROOT, wireRect(18, 89, 10, 11, [solidFill([0.99, 0.8, 0.07, 1])]));
      list.set(101, ROOT, smallGlass(27, 83, 24, 24));
      // A 100 x 36 outline drawn with 120,000 vertices, far to the right.
      const outline = longOutline(100, 36, 120_000);
      list.set(
        102,
        ROOT,
        wireRect(1500, 85, 100, 36, [], {
          flags: FLAG.mask,
          mask: MASK.outlineShapeNonZero,
          paths: [{ kind: "path", path: outline }],
        }),
      );
      for (let i = 0; i < 475; i++)
        list.set(1000 + i, ROOT, smallGlass(1502 + 0.1 * i, 88, 1.15, 32));
      const rows = await driveEngine(
        page,
        build,
        [...list.finish()],
        [
          { draw: "rest" },
          ...movesOf(2, [24, 26, 24], 89).flatMap((apply) => [
            { apply },
            { draw: "move" as const },
          ]),
        ],
      );
      const details = JSON.stringify(rows);
      const moving = rows.filter((row) => row.plan >= 0).slice(1);
      expect(moving.length, details).toBe(3);
      // 3a658c87 took about 300 ms a call (main 7-9 ms), alternating retained tiles and whole.
      for (const row of moving) expect(row, details).toMatchObject({ plan: 2, exact: true });
      for (const row of moving) expect(row.ms, details).toBeLessThan(100);
    });

    test("a planning overrun keeps the picture outside the change", async ({ page }) => {
      // The review of #394 (re-check 5, P2): when planning overran its time, the drag went to the
      // retained tiles, which redrew whole tiles: an untouched lens far from the drag flashed
      // coarse for a frame (3,961 px, up to 197/255). The frame on screen now stays, and what
      // changed is repaired next call.
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
      for (let i = 0; i < 24; i++) {
        list.set(
          10 + i,
          ROOT,
          wireRect(20 * i, 0, 8, 320, [solidFill(i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1])]),
        );
      }
      list.set(101, ROOT, smallGlass(105, 80, 66, 64));
      list.set(103, ROOT, smallGlass(390, 200, 64, 64));
      list.set(2, ROOT, wireRect(95, 91, 18, 35, [solidFill([0.99, 0.8, 0.07, 1])]));
      const view: ReplayView = { size: [480, 320], zoom: 1, x: 0, y: 0, dpr: 1 };
      const farLens: [number, number, number, number] = [395, 205, 54, 54];
      const { frames, release } = await replayEdits(
        page,
        build,
        [...list.finish()],
        movesOf(2, [100, 105, 110, 115, 120], 91),
        view,
        undefined,
        farLens,
        [0, 0, 0, 0],
        farLens,
        // The second move's fifth clock read is the planning cutoff's (calibrated on both
        // backends): the clock jumps 12 ms there and stays ahead.
        [1, 5],
      );
      const details = JSON.stringify({ frames, release });
      for (const [i, frame] of frames.entries()) {
        // The far lens never changes while the drag is elsewhere.
        expect(frame.bandDelta, details).toBe(0);
        expect(frame.farError, details).toBe(0);
        // The overrun holds its frame (if not, the step missed the cutoff: recalibrate it);
        // every other one is an exact repair.
        if (i === 1) expect(frame, details).toMatchObject({ held: true, plan: 1 });
        else expect(frame, details).toMatchObject({ exact: true, plan: 2 });
      }
      expect(release.exact, details).toBe(true);
      expect(release.error, details).toBeLessThanOrEqual(2);
    });

    // Two lenses over the stripes, a bar dragged under the near one; the far one is never in
    // reach. `extra` adds the scene's own records (ids from 1000).
    const twoLenses = (extra?: (list: ListWriter) => void) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      stripes((id, record) => list.set(id, ROOT, record));
      list.set(101, ROOT, smallGlass(105, 80, 66, 64));
      list.set(103, ROOT, smallGlass(390, 200, 64, 64));
      list.set(2, ROOT, wireRect(95, 105, 18, 52, [solidFill([0.99, 0.8, 0.07, 1])]));
      extra?.(list);
      return [...list.finish()];
    };
    const twoLensDamage = (xs: number[], more: { box: Box; reach: number }[] = []) =>
      damageOf(
        [[Math.min(95, ...xs), 105, Math.max(95, ...xs) - Math.min(95, ...xs) + 18, 52]],
        [
          { box: [105, 80, 66, 64], reach: GLASS_REACH },
          { box: [390, 200, 64, 64], reach: GLASS_REACH },
          ...more,
        ],
      );

    test("hidden layers clipped by long paths cost a drag nothing", async ({ page }) => {
      // The review of #394 (re-check 6, P1): the planner bounded every record's clip, hidden
      // ones included, on every move: 40 hidden layers clipped by 120,000-vertex paths took
      // 24-43 ms a call (main 1-4 ms), and the first moves held the bar where it was. A clip is
      // looked at only when a visible effect's walk reaches it now, and a path keeps its bounds.
      test.setTimeout(240_000);
      const clip: WireRecord["ops"] = [
        { op: "clip", path: 0, evenOdd: false },
        { op: "children" },
        { op: "unclip" },
      ];
      const path = longOutline(100, 36, 120_000);
      const xs = [100, 105, 110, 115];
      const [result] = await probeDrag(page, build, {
        scene: twoLenses((list) => {
          for (let i = 0; i < 40; i++) {
            list.set(
              1000 + i,
              ROOT,
              wireRect(1500, 85, 100, 36, clip, {
                flags: FLAG.hidden,
                paths: [{ kind: "path", path }],
              }),
            );
          }
        }),
        twin: twoLenses(),
        gestures: [{ patches: movesOf(2, xs, 105) }],
        damage: twoLensDamage(xs),
      });
      const details = JSON.stringify(result);
      for (const frame of result?.frames ?? []) {
        expect(frame, details).toMatchObject({ plan: 2, exact: true, held: false });
        expect(frame.outside, details).toBeLessThanOrEqual(1);
      }
      const frames = result?.frames ?? [];
      expect(frames.length, details).toBe(4);
      expect(median(frames.map((f) => f.ms)), details).toBeLessThanOrEqual(
        1.5 * median(frames.map((f) => f.twinMs)) + 4,
      );
      expect(result?.release.exact, details).toBe(true);
      expect(result?.release.outside, details).toBeLessThanOrEqual(1);
      expect(result?.release.error, details).toBeLessThanOrEqual(2);
    });

    const untouchedGlass = {
      natural: "offscreen outline masks",
      mixed: "overruns after holds and whole frames",
      reset: "a hold carried past release",
      apron: "a drag from a frame that isn't exact keeps to the moving path",
    } as const;
    for (const kind of ["natural", "mixed", "reset", "apron"] as const) {
      test(`untouched glass never flashes: ${untouchedGlass[kind]}`, async ({ page }) => {
        // The review of #394 (re-check 6, P2): after two held calls the drag fell back to the
        // retained tiles, which redrew whole tiles: the far lens flashed coarse (3,961 px, up to
        // 197/255). So did 24 offscreen outline masks drawn with 120,000-vertex paths (every
        // call overran bounding them), an overrun after an exact whole frame (the held count
        // survived it), and the first overrun of a gesture after one that only held. Now the
        // frame on screen stays outside the damage whichever way a frame is drawn, the count
        // starts over on every shown frame and at release, and the third call plans in full.
        // A small backdrop blur reaching past the largest apron, which SwiftShader's software
        // adapter never settles exact: the drag starts from an inexact frame, so no repair runs
        // and the moving path draws every move as main does (re-check 9).
        test.setTimeout(240_000);
        const wide = (list: ListWriter) =>
          list.set(1000, ROOT, wireRect(200, 40, 40, 40, [blurOp(1500)]));
        const xs = Array.from({ length: 9 }, (_, i) => 100 + 5 * i);
        const path = longOutline(100, 36, 120_000);
        const masks = (list: ListWriter) => {
          for (let i = 0; i < 24; i++) {
            list.set(
              1000 + i,
              ROOT,
              wireRect(1500, 85, 100, 36, [], {
                flags: FLAG.mask,
                mask: MASK.outlineShapeNonZero,
                paths: [{ kind: "path", path }],
              }),
            );
          }
        };
        // The clock jumps 12 ms at the fifth read of a call, where 3a658c87 and b28ed08e read
        // the planning cutoff.
        const gestures =
          kind === "natural" || kind === "apron"
            ? [{ patches: movesOf(2, xs, 105) }]
            : kind === "mixed"
              ? [{ patches: movesOf(2, xs, 105), warps: { 0: 5, 1: 5, 2: 5, 4: 5, 6: 5, 8: 5 } }]
              : [
                  // Released after two held moves, then a jump on the next gesture's first.
                  { patches: movesOf(2, [100, 105], 105), warps: { 0: 5, 1: 5 } },
                  { patches: movesOf(2, [110, 115, 120], 105, 3), warps: { 0: 5 } },
                ];
        const results = await probeDrag(page, build, {
          scene: twoLenses(kind === "natural" ? masks : kind === "apron" ? wide : undefined),
          twin: twoLenses(kind === "apron" ? wide : undefined),
          gestures,
          damage: twoLensDamage(
            xs,
            kind === "apron" ? [{ box: [200, 40, 40, 40], reach: 4000 }] : [],
          ),
          inexact: kind === "apron",
        });
        const details = JSON.stringify(results);
        for (const { frames, release } of results) {
          if (kind !== "apron")
            for (const frame of frames) expect(frame.outside, details).toBeLessThanOrEqual(1);
          // Never held three calls in a row.
          const held = frames.map((frame) => (frame.plan === 1 ? "h" : "-")).join("");
          expect(held, details).not.toContain("hhh");
          // Planning is quick: no call holds (drawing those masks is slow on main too, #396).
          if (kind === "natural") for (const frame of frames) expect(frame.plan, details).toBe(2);
          // No repair's crop, no held call.
          if (kind === "apron")
            for (const frame of frames) expect([1, 2], details).not.toContain(frame.plan);
          expect(release.outside, details).toBeLessThanOrEqual(1);
          if (kind === "apron") continue;
          expect(release.exact, details).toBe(true);
          expect(release.error, details).toBeLessThanOrEqual(2);
        }
        // The jumps landed in planning (if not, recalibrate the read).
        if (kind === "mixed" || kind === "reset")
          expect(
            results.flatMap((g) => g.frames).some((f) => f.plan === 1),
            details,
          ).toBe(true);
      });
    }

    // Re-check 7's scene: a bar dragged under a lens beside thirty backdrop blurs (`dense`),
    // glass in the middle, and a peer's layer far to the right that turns green with the third
    // move (in the same patch, so both land in one frame).
    const twoIslands = (dense: boolean) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const glass = boxGlass;
      list.set(1, ROOT, wireRect(0, 0, 600, 440, [solidFill([0.92, 0.9, 0.96, 1])]));
      for (let i = 0; i < 27; i++) {
        const color: [number, number, number, number] =
          i % 2 ? [0.1, 0.4, 0.8, 1] : [0.95, 0.3, 0.2, 1];
        list.set(10 + i, ROOT, wireRect(i * 20, 0, 8, 440, [solidFill(color)]));
      }
      list.set(2, ROOT, wireRect(95, 105, 18, 52, [solidFill([0.99, 0.8, 0.07, 1])]));
      list.set(3, ROOT, wireRect(382, 181, 36, 45, [solidFill([0.2, 0.9, 0.1, 1])]));
      list.set(101, ROOT, glass(105, 80, 66, 64));
      list.set(103, ROOT, glass(387, 200, 64, 64));
      if (dense)
        list.set(
          180,
          ROOT,
          wireRect(
            88,
            105,
            30,
            25,
            Array.from({ length: 30 }, () => blurOp(4)),
          ),
        );
      list.set(181, ROOT, glass(234, 82, 68, 62));
      list.set(182, ROOT, wireRect(425, 103, 23, 40, [solidFill([0.8, 0.2, 0.9, 1])]));
      const patches = [117, 123, 129, 135].map((x, k) => {
        const p = new ListWriter(k + 1, k + 2);
        p.transform(2, [1, 0, 0, 1, x, 105]);
        if (k === 2) p.set(182, ROOT, wireRect(425, 103, 23, 40, [solidFill([0.4, 0.8, 0.1, 1])]));
        return [...p.finish()];
      });
      return { list: [...list.finish()], patches };
    };

    test("a peer edit far from a coarse drag never redraws the glass between them", async ({
      page,
    }) => {
      // The review of #394 (re-check 7, P2): the repair ledger kept one box round every change,
      // so a peer's edit far from the drag stretched it over the glass between them, and the
      // coarse repair drew that glass coarsely (3,973 px, up to 166/255) until release. The
      // ledger keeps separate boxes now, each repaired by its own crop, and the frame on screen
      // stays outside all of them.
      test.setTimeout(240_000);
      const { list, patches } = twoIslands(true);
      // Everything left of the middle glass and everything right of it; the strip between
      // (x 225-310, the glass at 234-302 over stripes) never changes.
      const [result] = await probeDrag(page, build, {
        scene: list,
        twin: list,
        gestures: [{ patches }],
        damage: [
          [0, 0, 225, 320],
          [310, 0, 480, 320],
        ],
      });
      const details = JSON.stringify(result);
      const frames = result?.frames ?? [];
      expect(frames.length, details).toBe(4);
      for (const frame of frames) {
        expect(frame.outside, details).toBeLessThanOrEqual(1);
        expect(frame.held, details).toBe(false);
      }
      // Coarse, as the thirty blurs make it (if not, the case is vacuous).
      expect(
        frames.some((frame) => !frame.exact),
        details,
      ).toBe(true);
      expect(result?.release.exact, details).toBe(true);
      expect(result?.release.outside, details).toBeLessThanOrEqual(1);
      expect(result?.release.error, details).toBeLessThanOrEqual(2);
    });

    test("separate changes in one frame repair exactly, each in its own crop", async ({ page }) => {
      // The same drag and peer edit without the blurs: both boxes are exact crops, and every
      // frame matches an exact whole frame of the same state; the middle glass never changes.
      test.setTimeout(240_000);
      const { list, patches } = twoIslands(false);
      const middle: [number, number, number, number] = [234, 82, 68, 62];
      const { frames, release } = await replayEdits(
        page,
        build,
        list,
        patches,
        { size: [480, 320], zoom: 1, x: 0, y: 0, dpr: 1 },
        undefined,
        middle,
        middle,
        middle,
      );
      const details = JSON.stringify({ frames, release });
      for (const frame of frames) {
        expect(frame, details).toMatchObject({ exact: true, plan: 2, held: false });
        expect(frame.error, details).toBeLessThanOrEqual(2);
        expect(frame.lensDelta, details).toBe(0);
      }
      expect(release.exact, details).toBe(true);
      expect(release.error, details).toBeLessThanOrEqual(2);
    });

    // The page of re-checks 7 and 8: paper and stripes over `size`, a bar (id 2) dragged by
    // `moves` (x at y 105 unless given), each move's own patch then `more` of them.
    const reviewPage = (size: [number, number], build: (list: ListWriter) => void) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, size[0], size[1], [solidFill([0.92, 0.9, 0.96, 1])]));
      for (let i = 0; i < 36; i++) {
        const color: [number, number, number, number] =
          i % 2 ? [0.1, 0.4, 0.8, 1] : [0.95, 0.3, 0.2, 1];
        list.set(10 + i, ROOT, wireRect(i * 20, 0, 8, size[1], [solidFill(color)]));
      }
      build(list);
      return [...list.finish()];
    };
    const filled = ([x, y, w, h]: Box, color: Color) => wireRect(x, y, w, h, [solidFill(color)]);
    type Color = [number, number, number, number];
    const gold: Color = [0.99, 0.8, 0.07, 1];
    const purple: Color = [0.8, 0.2, 0.9, 1];
    const green: Color = [0.4, 0.8, 0.1, 1];

    test("nine separate edits beside a coarse drag never redraw the glass between them", async ({
      page,
    }) => {
      // The review of #394 (re-check 8, P2): the ledger kept eight boxes and merged a ninth into
      // the one whose union with it was smallest: the drag's, across the glass between them,
      // which the coarse repair drew coarsely (3,973 px, up to 166/255) until release. The
      // ledger keeps every box now; crops may group boxes, but only the boxes themselves change
      // on screen.
      test.setTimeout(240_000);
      const size: [number, number] = [721, 481];
      const bottom = Array.from({ length: 7 }, (_, i): Box => [11 + i * 98, 346, 66, 43]);
      const right: Box = [325, 103, 17, 42];
      const scene = reviewPage(size, (list) => {
        list.set(2, ROOT, filled([95, 105, 18, 52], gold));
        list.set(101, ROOT, boxGlass(105, 80, 66, 64));
        list.set(103, ROOT, boxGlass(234, 82, 68, 62));
        list.set(
          180,
          ROOT,
          wireRect(
            88,
            105,
            30,
            25,
            Array.from({ length: 30 }, () => blurOp(4)),
          ),
        );
        list.set(182, ROOT, filled(right, purple));
        for (const [i, box] of bottom.entries()) list.set(200 + i, ROOT, filled(box, purple));
      });
      let revision = 1;
      const edit = (change: (p: ListWriter) => void) => {
        const p = new ListWriter(revision, ++revision);
        change(p);
        return [...p.finish()];
      };
      const patches = [117, 123, 129, 135].map((x) => {
        const move = [edit((p) => p.transform(2, [1, 0, 0, 1, x, 105]))];
        if (x === 129) {
          // Separate patches, as separate peers' edits arrive.
          for (const [i, box] of bottom.entries())
            move.push(edit((p) => p.set(200 + i, ROOT, filled(box, green))));
          move.push(edit((p) => p.set(182, ROOT, filled(right, green))));
        }
        return move;
      });
      const [result] = await probeDrag(page, build, {
        scene,
        twin: scene,
        gestures: [{ patches }],
        damage: allBut(size, [[230, 78, 76, 70]]),
        size,
      });
      const details = JSON.stringify(result);
      const frames = result?.frames ?? [];
      expect(frames.length, details).toBe(4);
      for (const frame of frames) expect(frame.outside, details).toBeLessThanOrEqual(1);
      expect(
        frames.some((frame) => !frame.exact),
        details,
      ).toBe(true);
      expect(result?.release.exact, details).toBe(true);
      expect(result?.release.outside, details).toBeLessThanOrEqual(1);
      expect(result?.release.error, details).toBeLessThanOrEqual(2);
    });

    test("readers grown to meet never take in the glass in their corner", async ({ page }) => {
      // The review of #394 (re-check 8, P2): coarse widening grew each box round the readers it
      // met; two boxes grew until they met, merged, and their bounding box took in a third lens
      // that nothing reached (1,668 px, up to 169/255). Each reader is a box of its own now.
      test.setTimeout(240_000);
      const scene = reviewPage([480, 320], (list) => {
        list.set(
          100,
          ROOT,
          wireRect(
            25,
            93,
            40,
            34,
            Array.from({ length: 28 }, () => blurOp(4)),
          ),
        );
        list.set(101, ROOT, boxGlass(46, 55, 88, 55));
        list.set(102, ROOT, boxGlass(138, 120, 65, 67));
        list.set(103, ROOT, boxGlass(184, 60, 51, 34));
        list.set(104, ROOT, boxGlass(322, 87, 66, 64));
        list.set(2, ROOT, filled([34, 103, 12, 16], gold));
        list.set(3, ROOT, filled([121, 116, 24, 16], purple));
      });
      let revision = 1;
      const edit = (change: (p: ListWriter) => void) => {
        const p = new ListWriter(revision, ++revision);
        change(p);
        return [...p.finish()];
      };
      const patches = [39, 44, 49, 54].map((x) => {
        const move = [edit((p) => p.transform(2, [1, 0, 0, 1, x, 103]))];
        if (x === 49) move.push(edit((p) => p.set(3, ROOT, filled([121, 116, 24, 16], green))));
        return move;
      });
      const [result] = await probeDrag(page, build, {
        scene,
        twin: scene,
        gestures: [{ patches }],
        // The lens in the corner and the far one.
        damage: allBut(
          [480, 320],
          [
            [180, 56, 59, 42],
            [318, 83, 74, 72],
          ],
        ),
      });
      const details = JSON.stringify(result);
      const frames = result?.frames ?? [];
      expect(frames.length, details).toBe(4);
      for (const frame of frames) expect(frame.outside, details).toBeLessThanOrEqual(1);
      expect(
        frames.some((frame) => !frame.exact),
        details,
      ).toBe(true);
      expect(result?.release.exact, details).toBe(true);
      expect(result?.release.outside, details).toBeLessThanOrEqual(1);
      expect(result?.release.error, details).toBeLessThanOrEqual(2);
    });

    // Re-check 9's pages: paper and 40 stripes over `size`, a dark bar (id 2) dragged right by
    // three a move, and peers' boxes (ids from 1000) recoloured by patches of their own.
    const ink: Color = [0.09, 0.11, 0.2, 1];
    const snow: Color = [0.94, 0.95, 0.98, 1];
    const tints: [Color, Color] = [
      [0.19, 0.5, 0.93, 1],
      [0.93, 0.28, 0.23, 1],
    ];
    const card = ([x, y, w, h]: Box, frost = 3) =>
      wireRect(x, y, w, h, [
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: GLASS_KIND.box,
          inradius: 18,
          angle: -45,
          intensity: 40,
          refraction: 45,
          depth: 8,
          dispersion: 10,
          frost,
          splay: 0,
          boxRadii: [0, 0, 0, 0],
          boxSmoothing: [0, 0, 0, 0],
        },
      ]);
    const peersPage = (size: [number, number], build: (list: ListWriter) => Box[]) => {
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, filled([0, 0, size[0], size[1]], snow));
      for (let i = 0; i < 40; i++)
        list.set(10 + i, ROOT, filled([i * 24, 0, 10, size[1]], tints[i % 2 ? 0 : 1]));
      list.set(2, ROOT, filled([67, 55, 17, 62], ink));
      const boxes = build(list);
      for (const [i, box] of boxes.entries()) list.set(1000 + i, ROOT, filled(box, tints[0]));
      return { scene: [...list.finish()], boxes };
    };
    // Each move: the bar's patch, then (where `recolour` says) one recolouring every box.
    const peerMoves = (boxes: Box[], count: number, recolour: (i: number) => Color | undefined) => {
      let revision = 1;
      return Array.from({ length: count }, (_, i) => {
        const move = new ListWriter(revision, ++revision);
        move.transform(2, [1, 0, 0, 1, 70 + i * 3, 55]);
        const peers = new ListWriter(revision, ++revision);
        const color = recolour(i);
        if (color)
          for (const [n, box] of boxes.entries()) peers.set(1000 + n, ROOT, filled(box, color));
        return [[...move.finish()], [...peers.finish()]];
      });
    };
    // A dashboard of 36 glass cards over labels, a stack of backdrop blurs by the bar (repairs
    // there are coarse), and 65 peers' boxes along the bottom.
    const dashboard = () =>
      peersPage([961, 641], (list) => {
        for (let n = 0; n < 36; n++) {
          const [x, y] = [(n % 6) * 151 + 23, Math.floor(n / 6) * 84 + 22];
          for (let i = 0; i < 4; i++)
            list.set(500 + n * 4 + i, ROOT, filled([x + 13, y + 9 + i * 13, 70 - i * 9, 4], ink));
          list.set(100 + n, ROOT, card([x, y, 123, 72], n % 2 ? 3 : 0));
        }
        list.set(
          950,
          ROOT,
          wireRect(
            75,
            55,
            25,
            22,
            Array.from({ length: 25 }, () => blurOp(4)),
          ),
        );
        return Array.from(
          { length: 65 },
          (_, i): Box => [14 + (i % 13) * 72, 513 + Math.floor(i / 13) * 23, 10, 8],
        );
      });

    test("a drag from a cold frame with pending tiles keeps to the moving path", async ({
      page,
    }) => {
      // The review of #394 (re-check 9, P2): a coarse repair ran over a cold frame still missing
      // two tiles (white), and with 33 peers' edits the old merge past 32 boxes joined the two
      // beside an untouched dark panel, so the crop pasted a strip of the page, panel and all,
      // into the white stand-in (up to 232/255). A repair starts only from an exact frame now:
      // this gesture keeps to the moving path, as main, which shows the page whole or not yet.
      test.setTimeout(240_000);
      const { scene, boxes } = peersPage([721, 481], (list) => {
        list.set(100, ROOT, card([60, 46, 75, 59]));
        list.set(
          102,
          ROOT,
          wireRect(
            74,
            57,
            17,
            26,
            Array.from({ length: 26 }, () => blurOp(4)),
          ),
        );
        list.set(300, ROOT, filled([87, 135, 20, 29], ink));
        return [
          [74, 139, 11, 20],
          [108, 139, 11, 20],
          ...Array.from(
            { length: 31 },
            (_, i): Box => [13 + ((i + 2) % 11) * 60, 230 + Math.floor((i + 2) / 11) * 60, 9, 4],
          ),
        ];
      });
      const [result] = await probeDrag(page, build, {
        scene,
        twin: scene,
        gestures: [{ patches: peerMoves(boxes, 3, (i) => tints[1 - (i % 2)]) }],
        damage: [[0, 0, 721, 481]],
        size: [721, 481],
        cold: true,
        // The panel, the two edits beside it and the stripes round them: all white while their
        // tile is pending, none once drawn, never a strip of the page in the white.
        blank: [60, 120, 70, 60],
        pan: [-0.375, 0.25],
      });
      const details = JSON.stringify(result);
      expect(result?.frames.length, details).toBe(3);
      for (const frame of result?.frames ?? [])
        expect([0, 70 * 60], details).toContain(frame.white);
      expect(result?.release.exact, details).toBe(true);
    });

    test("peers' edits past what a repair keeps apart never switch glass quality mid-drag", async ({
      page,
    }) => {
      // The review of #394 (re-check 9, P2): 65 peers' edits on every other move sent those
      // frames to an exact whole frame and the others to a coarse repair, so a still part of
      // the first card flipped up to 87/255 on every move. Past what a repair keeps apart the
      // gesture keeps to the moving path until release, as main does.
      test.setTimeout(240_000);
      const { scene, boxes } = dashboard();
      const still: Box = [109, 29, 28, 18];
      const [result] = await probeDrag(page, build, {
        scene,
        twin: scene,
        gestures: [
          { patches: peerMoves(boxes, 7, (i) => (i % 2 ? tints[1 - ((i >> 1) % 2)] : undefined)) },
        ],
        damage: allBut([961, 641], [still]),
        size: [961, 641],
      });
      const details = JSON.stringify(result);
      const frames = result?.frames ?? [];
      expect(frames.length, details).toBe(7);
      // The bar moves on every call.
      for (const frame of frames) expect(frame.held, details).toBe(false);
      // Once coarse, the card's still part never goes back, and no later frame is exact.
      const coarse = frames.findIndex((frame) => !frame.exact);
      expect(coarse, details).toBeGreaterThanOrEqual(0);
      for (const frame of frames.slice(coarse)) expect(frame.exact, details).toBe(false);
      const changed = frames.findIndex((frame) => frame.outside > 1);
      if (changed >= 0)
        for (const frame of frames.slice(changed))
          expect(frame.outside, details).toBeGreaterThan(1);
      expect(result?.release.exact, details).toBe(true);
      expect(result?.release.error, details).toBeLessThanOrEqual(2);
    });

    test("peers' edits past what a repair keeps apart keep main's cadence", async ({ page }) => {
      // The review of #394 (re-check 9, P2): with 65 peers' edits on every animation frame each
      // call drew an exact whole frame, and unfenced the drag held for 14 of 20 callbacks
      // (222-229 ms) while main updated on every one. The moving path draws them now.
      test.setTimeout(240_000);
      const { scene, boxes } = dashboard();
      const moves = peerMoves(boxes, 20, (i) => tints[i % 2 ? 0 : 1]);
      await openEngine(page, build);
      const body = Buffer.from(Uint8Array.from(scene));
      await page.route(`${origin}/probe-scene`, (route) =>
        route.fulfill({ body, contentType: "application/octet-stream" }),
      );
      const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
      const result = await page.evaluate(
        async ({ moves, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const engine = new glue.Engine(0, 0);
          const device = await glue.createGpu(null, 0);
          try {
            if (device.backend !== expectedBackend) throw new Error(`got ${device.backend}`);
            if (!engine.attachGpu || !engine.renderGpu) throw new Error("no GPU entry points");
            requireOk(engine.attachGpu(device));
          } finally {
            device.free();
          }
          const list = new Uint8Array(await (await fetch("/probe-scene")).arrayBuffer());
          requireOk(engine.apply(list));
          const bg = new Float32Array([1, 1, 1, 1]);
          const draw = (moving: boolean) => {
            const out = engine.renderGpu?.(961, 641, 1, 0, 0, 1, bg, moving, moving ? 4 : 8, true);
            if (!out) throw new Error("no GPU renderer");
            const row = { plan: out.plan, exact: out.exact, submits: out.submits };
            requireOk(out);
            return row;
          };
          const settle = async () => {
            let stats = draw(false);
            for (let i = 0; i < 60 && !stats.exact; i++) {
              await engine.gpuFinished?.();
              await new Promise(requestAnimationFrame);
              stats = draw(false);
            }
            await engine.gpuFinished?.();
            return stats.exact;
          };
          try {
            if (!(await settle())) throw new Error("the drag must start exact");
            const rows = [];
            for (const patches of moves) {
              await new Promise(requestAnimationFrame);
              for (const patch of patches) requireOk(engine.apply(new Uint8Array(patch)));
              rows.push(draw(true));
            }
            return { rows, release: await settle() };
          } finally {
            engine.free();
          }
        },
        { moves, expectedBackend },
      );
      const details = JSON.stringify(result);
      const updates = result.rows.filter((row) => row.submits > 0 && row.plan !== 1).length;
      expect(updates, details).toBeGreaterThanOrEqual(18);
      expect(result.release, details).toBe(true);
    });

    // Draws `scene` whole at rest, then in each animation frame a move's patches and a moving
    // frame, then a whole frame at rest. Answers each frame's plan, exactness and submissions,
    // and the colour at `probes` in every frame and at rest after. With `stall`, the GPU's
    // completions are kept back while it moves, as on a GPU behind (no read-backs then).
    const peersDrive = async (
      page: Page,
      scene: number[],
      moves: number[][][],
      opts: {
        size: [number, number];
        pan?: [number, number];
        probes?: [number, number][];
        stall?: boolean;
      },
    ) => {
      await openEngine(page, build);
      const body = Buffer.from(Uint8Array.from(scene));
      await page.route(`${origin}/probe-scene`, (route) =>
        route.fulfill({ body, contentType: "application/octet-stream" }),
      );
      const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
      return page.evaluate(
        async ({ moves, expectedBackend, size: [w, h], pan, probes, stall }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let held = false;
          const waiting: (() => void)[] = [];
          if (stall && expectedBackend === "webgpu") {
            const done = GPUQueue.prototype.onSubmittedWorkDone;
            GPUQueue.prototype.onSubmittedWorkDone = function () {
              const real = done.call(this);
              if (!held) return real;
              const later = new Promise<void>((go) => waiting.push(go));
              return Promise.all([real, later]).then(() => undefined);
            };
          } else if (stall) {
            const wait = WebGL2RenderingContext.prototype.clientWaitSync;
            WebGL2RenderingContext.prototype.clientWaitSync = function (...args) {
              return held ? this.TIMEOUT_EXPIRED : wait.apply(this, args);
            };
          }
          const engine = new glue.Engine(0, 0);
          const device = await glue.createGpu(null, 0);
          try {
            if (device.backend !== expectedBackend) throw new Error(`got ${device.backend}`);
            if (!engine.attachGpu || !engine.renderGpu) throw new Error("no GPU entry points");
            requireOk(engine.attachGpu(device));
          } finally {
            device.free();
          }
          const list = new Uint8Array(await (await fetch("/probe-scene")).arrayBuffer());
          requireOk(engine.apply(list));
          const bg = new Float32Array([1, 1, 1, 1]);
          const draw = (moving: boolean) => {
            const out = engine.renderGpu?.(
              w,
              h,
              1,
              pan[0],
              pan[1],
              1,
              bg,
              moving,
              moving ? 4 : 0,
              true,
            );
            if (!out) throw new Error("no GPU renderer");
            const row = { plan: out.plan, exact: out.exact, submits: out.submits };
            requireOk(out);
            return row;
          };
          const sample = async () => {
            await engine.gpuFinished?.();
            const shown = await engine.gpuPixels?.();
            if (!(shown instanceof Uint8Array)) throw new Error(shown?.message ?? "no read-back");
            return probes.map(([x, y]) =>
              Array.from(shown.slice((y * w + x) * 4, (y * w + x) * 4 + 4)),
            );
          };
          try {
            const start = draw(false);
            if (!start.exact) throw new Error("the drag must start exact");
            await sample();
            held = stall;
            const rows = [];
            for (const patches of moves) {
              await new Promise(requestAnimationFrame);
              for (const patch of patches) requireOk(engine.apply(new Uint8Array(patch)));
              const row = draw(true);
              rows.push({ ...row, probes: stall ? [] : await sample() });
            }
            held = false;
            for (const go of waiting) go();
            await engine.gpuFinished?.();
            const rest = draw(false);
            return { rows, rest: { ...rest, probes: await sample() } };
          } finally {
            engine.free();
          }
        },
        {
          moves,
          expectedBackend,
          size: opts.size,
          pan: opts.pan ?? [0, 0],
          probes: opts.probes ?? [],
          stall: opts.stall ?? false,
        },
      );
    };

    test("a reader too wide for a repair's apron keeps to the moving path, which shows every edit", async ({
      page,
    }) => {
      // The review of #394 (re-check 10, P2): a peer moved a radius-1,500 backdrop blur over a
      // panel and recoloured it on the first move. The repair handed that frame to the retained
      // tiles, which drew one tile and kept the old panel as a stand-in, then took the tiles'
      // frame as its own and copied the old panel and blur for seven moves (170/255; main shows
      // the edit from the first move). A gesture that leaves the repair keeps to main's moving
      // path until release, and a repair continues only from a presentation it composed.
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, 1600, 960, [solidFill([0.92, 0.87, 0.75, 1])]));
      for (let i = 0; i < 75; i++) {
        const tint: Color = i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1];
        list.set(10 + i, ROOT, wireRect(20 * i, 0, 8, 960, [solidFill(tint)]));
      }
      const panel = (color: Color) => wireRect(94, 85, 120, 150, [solidFill(color)]);
      list.set(90, ROOT, panel([0, 0.1, 0.4, 1]));
      list.set(91, ROOT, wireRect(4000, 89, 95, 96, [blurOp(1500)]));
      list.set(92, ROOT, wireRect(1210, 668, 22, 60, [solidFill([0.3, 0.2, 0.3, 1])]));
      list.set(93, ROOT, card([1203, 658, 76, 82], 0));
      let revision = 1;
      const moves = Array.from({ length: 8 }, (_, i) => {
        const drag = new ListWriter(revision, ++revision);
        drag.transform(92, [1, 0, 0, 1, 1213 + i * 3, 668]);
        if (i !== 0) return [[...drag.finish()]];
        const peer = new ListWriter(revision, ++revision);
        peer.transform(91, [1, 0, 0, 1, 115, 89]);
        peer.set(90, ROOT, panel([0.05, 0.77, 0.05, 1]));
        return [[...drag.finish()], [...peer.finish()]];
      });
      // The panel, and the blur over it.
      const result = await peersDrive(page, [...list.finish()], moves, {
        size: [1600, 960],
        probes: [
          [100, 210],
          [170, 132],
        ],
      });
      const details = JSON.stringify(result);
      const [panelAtRest, readerAtRest] = result.rest.probes;
      for (const row of result.rows) expect(row.probes[0], details).toEqual(panelAtRest);
      expect(result.rows.at(-1)?.probes[1], details).toEqual(readerAtRest);
    });

    test("peers' edits past what a repair keeps apart never wait for the GPU", async ({ page }) => {
      // The review of #394 (re-check 10, P2): 22 peers' edits in bands of their own (67 copies
      // back from the frame on screen, past the 64 a repair takes) arrived while the GPU was
      // behind. The repair held for the GPU before it counted them: 8 calls held over 125 ms on
      // WebGPU and 5 over 81 ms on WebGL2, while main submitted on all 10. Whether a repair
      // can run is decided first now; one that can't goes to the moving path at once.
      test.setTimeout(240_000);
      const { scene, boxes } = peersPage([721, 481], (list) => {
        list.set(100, ROOT, card([59, 43, 57, 83], 0));
        return Array.from({ length: 22 }, (_, i): Box => [60 + (i % 6) * 80, 13 + i * 20, 7, 8]);
      });
      const moves = peerMoves(boxes, 10, (i) => (i === 2 ? tints[1] : undefined));
      const result = await peersDrive(page, scene, moves, {
        size: [721, 481],
        pan: [-0.375, 0.25],
        stall: true,
      });
      const details = JSON.stringify(result);
      for (const row of result.rows.slice(2)) expect(row.submits, details).toBeGreaterThan(0);
      expect(result.rest.exact, details).toBe(true);
    });

    for (const [seed, mode] of [
      [1, "plain"],
      [2, "plain"],
      [3, "plain"],
      [4, "row"],
      [5, "growth"],
      [6, "cold"],
      [7, "overflow"],
    ] as const) {
      test(`generated drags keep untouched pixels, time and release (seed ${seed}, ${mode})`, async ({
        page,
      }) => {
        // The review of #394 (re-check 6) found two more of the same kinds: planning work
        // growing with paths and hidden layers, and frames that changed pixels the drag never
        // reached. A random small scene (`randomDragScene`) dragged there without clock jumps
        // and back with them, at random reads of random moves. Every frame keeps what's outside
        // the damage; render calls take about what they take without the hidden layers; each
        // release settles exact. Re-checks 7 and 8 added a peer's edits (`row`: more than the
        // repair once kept apart) and readers that grow to meet round glass (`growth`). Re-check 9
        // added a drag from a cold frame (`cold`) and peers changing more than the repair keeps
        // apart on every other move (`overflow`): those gestures keep to the moving path, as
        // main does, from where they leave the repair (so pixels outside the damage are checked
        // only before), and readers never switch quality back and forth.
        test.setTimeout(300_000);
        const { scene, twin, gestures, damage, untouched, cold } = randomDragScene(seed, mode);
        const results = await probeDrag(page, build, { scene, twin, gestures, damage, cold });
        const details = JSON.stringify({ seed, damage, untouched, results });
        for (const [g, { frames, release }] of results.entries()) {
          const leaves = gestures[g]?.leaves ?? frames.length;
          for (const frame of frames.slice(0, leaves))
            expect(frame.outside, details).toBeLessThanOrEqual(1);
          const held = frames.map((frame) => (frame.plan === 1 ? "h" : "-")).join("");
          expect(held, details).not.toContain("hhh");
          // Once a frame of the gesture draws readers coarsely, none after it is exact.
          const drawn = frames.filter((frame) => frame.plan !== 1);
          const coarse = drawn.findIndex((frame) => !frame.exact);
          if (coarse >= 0)
            expect(
              drawn.slice(coarse).filter((frame) => frame.exact),
              details,
            ).toEqual([]);
          expect(release.exact, details).toBe(true);
          if (!(cold && g === 0)) expect(release.outside, details).toBeLessThanOrEqual(1);
          expect(release.error, details).toBeLessThanOrEqual(2);
        }
        const there = results[0]?.frames ?? [];
        expect(there.length, details).toBe(8);
        expect(median(there.map((f) => f.ms)), details).toBeLessThanOrEqual(
          1.5 * median(there.map((f) => f.twinMs)) + 4,
        );
      });
    }

    test("a long chain of overlapping lenses plans a coarse repair in linear time", async ({
      page,
    }) => {
      // The review of #394 (re-check 4, P1): with 475 overlapping glass siblings the coarse
      // widening rebuilt every reader's bounds for each of ~375 steps, scanning siblings for
      // masks each time: 1.6 s a frame before any drawing. The bounds are worked out once a
      // repair now, and widening goes over that list.
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
      for (let i = 0; i < 24; i++) {
        list.set(
          10 + i,
          ROOT,
          wireRect(20 * i, 0, 8, 320, [solidFill(i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1])]),
        );
      }
      list.set(
        100,
        ROOT,
        wireRect(
          27,
          83,
          10,
          20,
          Array.from({ length: 24 }, () => blurOp(4)),
        ),
      );
      for (let i = 0; i < 475; i++) {
        const lens = smallGlass(34 + 0.9 * i, 81, 1.15, 36);
        list.set(1000 + i, ROOT, {
          ...lens,
          paths: [{ kind: "rect", w: 1.15, h: 36, radii: [0, 0, 0, 0], smoothing: 0 }],
        });
      }
      list.set(2, ROOT, wireRect(18, 89, 10, 11, [solidFill([0.99, 0.8, 0.07, 1])]));
      const moves = movesOf(2, [24, 26, 24], 89);
      const rows = await driveEngine(
        page,
        build,
        [...list.finish()],
        [{ draw: "rest" }, ...moves.flatMap((apply) => [{ apply }, { draw: "move" as const }])],
      );
      const details = JSON.stringify(rows);
      const moving = rows.filter((row) => row.plan >= 0).slice(1);
      expect(moving.length, details).toBe(3);
      // 01191a51 took 1.6-2.0 s a call here, all of it before drawing.
      for (const row of moving) expect(row.ms, details).toBeLessThan(600);
    });

    test("growing a repair's scratch under memory pressure books what it holds", async ({
      page,
    }) => {
      // The review of #394 (re-check 4, P2): a repair scratch replaced after a trim had already
      // released it was credited twice, so the engine booked less than it held and could
      // allocate past its limit. Dropping every cache after the drag must bring the book back
      // to where it was before it.
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(101, ROOT, wireRect(0, 0, 1600, 960, [solidFill([0.94, 0.85, 0.8, 1])]));
      list.set(2, ROOT, wireRect(220, 300, 40, 55, [solidFill([0.99, 0.8, 0.07, 1])]));
      list.set(120, ROOT, smallGlass(220, 290, 300, 280));
      const at = (k: number, x: number, y: number) => {
        const patch = new ListWriter(k, k + 1);
        patch.transform(2, [1, 0, 0, 1, x, y]);
        return [...patch.finish()];
      };
      const moves = [
        [235, 300],
        [245, 300],
        [1070, 720],
        [1255, 825],
        [290, 310],
      ].map(([x, y], i) => at(i + 1, x ?? 0, y ?? 0));
      // The drag that grows the scratch under pressure, then one that doesn't: once released
      // and every cache dropped, both engines book the same frames and overview.
      const scene = [...list.finish()];
      const steps = (applied: number[][]): EngineStep[] => [
        { draw: "whole" },
        ...applied.flatMap((apply) => [{ apply }, { draw: "move" as const }]),
        { draw: "rest" },
        { clear: true },
      ];
      const pressed = await driveEngine(
        page,
        build,
        scene,
        steps(moves),
        [1600, 960],
        49 * 1024 * 1024,
      );
      const plain = await driveEngine(
        page,
        build,
        scene,
        steps([at(1, 225, 300)]),
        [1600, 960],
        49 * 1024 * 1024,
      );
      const details = JSON.stringify({ pressed, plain });
      const after = pressed.at(-1)?.booked ?? -1;
      const baseline = plain.at(-1)?.booked ?? -2;
      expect(baseline, details).toBeGreaterThan(0);
      expect(after, details).toBe(baseline);
    });

    test("one slow repair doesn't keep later drags coarse", async ({ page }) => {
      // The review of #394 (re-check 3, P2): one 145 ms repair (a GC pause, a driver stall)
      // made the estimate keep that gesture and the next two coarse. A sample now moves the
      // estimate by half at most, and a coarse gesture leaves the next one free to measure.
      test.skip(build !== "webgl", "the delay is injected into WebGL2 calls");
      test.setTimeout(240_000);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      list.set(1, ROOT, wireRect(0, 0, 480, 320, [solidFill([0.92, 0.87, 0.75, 1])]));
      for (let i = 0; i < 24; i++) {
        list.set(
          10 + i,
          ROOT,
          wireRect(20 * i, 0, 8, 320, [solidFill(i % 2 ? [0.1, 0.2, 0.8, 1] : [0.9, 0.2, 0.1, 1])]),
        );
      }
      list.set(2, ROOT, wireRect(95, 91, 18, 35, [solidFill([0.99, 0.8, 0.07, 1])]));
      list.set(120, ROOT, smallGlass(105, 80, 66, 64));
      // Slow on the first move, on every move, then on none.
      const gestures = [
        { slow: "first", patches: movesOf(2, [108, 111, 114, 117, 120, 123], 91, 1) },
        { slow: "every", patches: movesOf(2, [120, 117, 114, 111, 108, 105, 102, 99], 91, 7) },
        { slow: "none", patches: movesOf(2, [102, 105, 108, 111], 91, 15) },
      ];
      await openEngine(page, build);
      const result = await page.evaluate(
        async ({ list, gestures }) => {
          let [slow, injected] = [false, 0];
          const proto = WebGL2RenderingContext.prototype as unknown as Record<
            string,
            (...args: unknown[]) => unknown
          >;
          for (const name of [
            "copyTexSubImage2D",
            "drawArrays",
            "drawArraysInstanced",
            "drawElements",
            "drawElementsInstanced",
          ]) {
            const raw = proto[name];
            if (!raw) continue;
            proto[name] = function (this: unknown, ...args: unknown[]) {
              if (slow) {
                slow = false;
                injected++;
                const until = performance.now() + 145;
                while (performance.now() < until) {}
              }
              return raw.apply(this, args);
            };
          }
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const engine = new glue.Engine(0, 0);
          const device = await glue.createGpu(null, 0);
          if (!device.ok || device.backend !== "webgl2")
            throw new Error(`no WebGL2: ${device.message}`);
          if (!engine.attachGpu || !engine.renderGpu) throw new Error("no GPU entry points");
          requireOk(engine.attachGpu(device));
          device.free();
          requireOk(engine.apply(new Uint8Array(list)));
          const bg = new Float32Array([1, 1, 1, 1]);
          const draw = async (moving: boolean, budget: number) => {
            const out = engine.renderGpu?.(480, 320, 1, 0, 0, 1, bg, moving, budget, true);
            if (!out) throw new Error("no GPU renderer");
            const stats = { exact: out.exact, plan: out.plan, coarse: out.coarse };
            requireOk(out);
            await engine.gpuFinished?.();
            return stats;
          };
          const settle = async () => {
            let stats = await draw(false, 8);
            for (let i = 0; i < 60 && !stats.exact; i++) stats = await draw(false, 8);
            return stats;
          };
          try {
            if (!(await settle()).exact) throw new Error("the drag must start exact");
            const out = [];
            for (const gesture of gestures) {
              const frames = [];
              for (const [k, patch] of gesture.patches.entries()) {
                requireOk(engine.apply(new Uint8Array(patch)));
                slow = gesture.slow === "every" || (gesture.slow === "first" && k === 0);
                frames.push(await draw(true, 4));
                slow = false;
              }
              out.push({ slow: gesture.slow, frames, release: await settle() });
            }
            return { injected, gestures: out };
          } finally {
            engine.free();
          }
        },
        { list: [...list.finish()], gestures },
      );
      const details = JSON.stringify(result);
      expect(result.injected, details).toBe(9);
      for (const gesture of result.gestures) {
        expect(gesture.release.exact, details).toBe(true);
        if (gesture.slow === "every") continue;
        for (const frame of gesture.frames)
          expect(frame, details).toMatchObject({ exact: true, plan: 2, coarse: 0 });
      }
    });

    for (const [what, nested] of [
      ["a glass card inside a frame", "frame"],
      ["glass inside a group that follows its child", "group"],
    ] as const) {
      test(`dragging ${what} at 155% on Retina keeps every glass exact`, async ({ page }) => {
        const scene = nestedGlassPage();
        const patches: number[][] = [];
        for (let k = 1; k <= 8; k++) {
          const patch = new ListWriter(k, k + 1);
          if (nested === "frame") {
            patch.transform(scene.card, [1, 0, 0, 1, 20 + 6 * k, 16 + 3 * k]);
          } else {
            // The group's bounds follow the moved child, so the patch also sets the group: no
            // inferred drag, as the editor sends it.
            patch.set(scene.group, scene.frame, scene.groupRecord(110 + 4 * k, 34));
            patch.transform(scene.groupGlass, [1, 0, 0, 1, 50 + 4 * k, 0]);
          }
          patches.push([...patch.finish()]);
        }
        const view: ReplayView = { size: [480, 320], zoom: 1.55, x: -12.5, y: -6, dpr: 2 };
        const image = { id: 1, width: 200, height: 150 };
        const { frames, release } = await replayEdits(
          page,
          build,
          scene.list,
          patches,
          view,
          image,
        );
        const details = JSON.stringify({ frames, release });
        for (const frame of frames) {
          // A repair (plan 2) that redraws the moved glass and leaves the pill's pixels alone.
          expect(frame, details).toMatchObject({ exact: true, coarse: 0, pending: 0, plan: 2 });
          expect(frame.glassOps, details).toBeGreaterThan(0);
          expect(frame.error, details).toBeLessThanOrEqual(2);
        }
        expect(release.exact, details).toBe(true);
        expect(release.correction, details).toBeLessThanOrEqual(2);
        expect(release.error, details).toBeLessThanOrEqual(2);
      });
    }

    test("a drag erases its selection where only the last frame showed it", async ({ page }) => {
      // The view opens elsewhere, so no tile is kept where the selection is moved in; moved out,
      // the last frame's pixels are all that show it there, and a moving frame with no budget for
      // optional tiles must still erase it.
      const shift = (revision: number, x: number) => {
        const patch = new ListWriter(revision - 1, revision);
        patch.transform(1, [1, 0, 0, 1, x, 8]);
        return [...patch.finish()];
      };
      const moved = (revision: number, x: number): Frame => ({
        size: [64, 64],
        pixel: [32, 16],
        camera: [1, 0, 0, 1],
        moving: true,
        budget: 0.000001,
        patch: shift(revision, x),
      });
      const [, movedIn, movedOut] = await sample(
        page,
        solid(16),
        [
          { size: [64, 64], pixel: [32, 16], camera: [1, 4096, 0, 1], moving: false, budget: 0 },
          moved(2, 24),
          moved(3, 600),
        ],
        16 << 20,
        build,
      );
      expect(movedIn?.pixel).toEqual(red);
      expect(movedOut?.pixel).toEqual([0, 0, 0, 0]);
    });

    test("a page opened at a fractional device pixel ratio shows the coarse frame it draws and settles via renderGpuAhead", async ({
      page,
    }) => {
      // The opening frame draws a coarser level first: at 1.25 it must still be one the composite
      // lays (at most 4x coarser), never a frame of background only; then `renderGpuAhead` draws
      // exact tiles ahead so the next frame lands exact with zero new tile work.
      const [coarse, exact] = await sample(
        page,
        solid(512),
        [
          { size: [64, 64], pixel: [32, 32], camera: [1, 0, 0, 1.25], moving: false, budget: 12 },
          {
            size: [64, 64],
            pixel: [32, 32],
            camera: [1, 0, 0, 1.25],
            moving: false,
            budget: 0,
            aheadBudget: 0,
          },
        ],
        undefined,
        build,
      );
      expect(coarse?.exact).toBe(false);
      expect(coarse?.drawn).toBeGreaterThan(0);
      expect(coarse?.pixel).toEqual(red);
      expect(exact?.aheadDrawn).toBeGreaterThan(0);
      expect(exact?.exact).toBe(true);
      expect(exact?.drawn).toBe(0);
      expect(exact?.pixel).toEqual(red);
    });

    test("an edit on a view without tile slots never goes back while moving", async ({ page }) => {
      // No slot holds a tile, so every frame is drawn straight into a frame texture. The fill
      // turns from red to green, then the camera moves: a moving frame shows what's on screen
      // (red) or the new fill, never the background where the screen showed content, and once
      // green is shown somewhere, never red there again; at rest it's exact green.
      const green = [0, 255, 0, 255];
      const at = (name: string, x: number, moving: boolean): Step => ({
        name,
        size: [1024, 512],
        scale: 1,
        x,
        moving,
        budget: moving ? 4 : 0,
        // Two places on the page, at 128 and 800 page units.
        samples: [
          [128 + x, 128],
          [800 + x, 128],
        ],
      });
      const rows = await presented(
        page,
        build,
        solid(6000),
        [
          at("initial", 0, false),
          { apply: solid(6000, [0, 1, 0, 1], 1) },
          at("moving 1", -16, true),
          at("moving 2", -32, true),
          at("moving 3", -48, true),
          at("rest", -48, false),
        ],
        { tileBytes: 0 },
      );
      expect(rows[0]).toMatchObject({ exact: true, samples: [red, red] });
      for (const moving of rows.slice(1, 4)) {
        expect(moving.exact).toBe(false);
        for (const sample of moving.samples)
          expect([red.join(), green.join()]).toContain(sample.join());
      }
      // Moving frames still draw (rough, the nearest the middle first): green shows before rest.
      expect(rows.slice(1, 4).some((f) => f.samples.some((p) => p.join() === green.join()))).toBe(
        true,
      );
      neverBack(rows, red, green);
      expect(rows[4]).toMatchObject({ exact: true, pending: 0, samples: [green, green] });
    });

    test("a second limited moving frame after an edit leaves the older frame out", async ({
      page,
    }) => {
      // No tile slots and a 6-verb limit: after the edit (150 verbs) every moving frame hits the
      // limit and shows a frame warped. The first warps the frame on screen. The next ones keep
      // warping that same frame, which by then is older than the screen (a stand-in was shown
      // since), so where it changed since, they leave it out (re-checks of #345).
      await openEngine(page, build);
      const rows = await page.evaluate(
        async ({ before, patch }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const engine = new glue.Engine(0, 0);
          const read = (out: {
            ok: boolean;
            message: string;
            exact: boolean;
            standin: boolean;
            tiles_drawn: number;
            free(): void;
          }) => {
            const row = {
              ok: out.ok,
              message: out.message,
              exact: out.exact,
              standin: out.standin,
            };
            const drawn = out.tiles_drawn;
            out.free();
            if (!row.ok) throw new Error(row.message);
            return { exact: row.exact, standin: row.standin, drawn };
          };
          const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          try {
            requireOk(engine.setLimit("tile_bytes", 0));
            requireOk(engine.setLimit("frame_verbs", 6));
            const gpu = await glue.createGpu(null, 0);
            const attached = engine.attachGpu?.(gpu);
            gpu.free();
            if (!attached) throw new Error("no GPU entry points");
            requireOk(attached);
            const draw = async (scale: number, moving: boolean) => {
              const out = engine.renderGpu?.(
                1024,
                256,
                scale,
                0,
                0,
                1,
                new Float32Array([0, 0, 0, 1]),
                moving,
                moving ? 4 : 0,
              );
              if (!out) throw new Error("no renderGpu");
              const row = read(out as never);
              const pixels = await engine.gpuPixels?.();
              if (!(pixels instanceof Uint8Array)) throw new Error("no read-back");
              const at = (96 * 1024 + 250) * 4;
              return { ...row, pixel: [...pixels.subarray(at, at + 4)] };
            };
            requireOk(engine.apply(new Uint8Array(before)));
            const initial = await draw(1, false);
            requireOk(engine.apply(new Uint8Array(patch)));
            const first = await draw(0.99, true);
            const second = await draw(0.98, true);
            const third = await draw(0.97, true);
            return { initial, first, second, third };
          } finally {
            engine.free();
          }
        },
        { before: solid(6000), patch: denseGreen(1) },
      );
      expect(rows.initial).toMatchObject({ exact: true, pixel: red });
      // The first warps the frame on screen: what the screen shows (red) may show again.
      expect(rows.first).toMatchObject({ exact: false, standin: true, drawn: 0, pixel: red });
      // The next ones warp that same older frame, not what's on screen (the first stand-in):
      // where it changed since, it's left out.
      for (const moving of [rows.second, rows.third]) {
        expect(moving).toMatchObject({ exact: false, standin: true, drawn: 0 });
        expect(
          moving.pixel,
          "a limited moving frame showed the fill from before the edit",
        ).not.toEqual(red);
      }
    });

    test("a pinch restarted after an inexact frame at rest never goes back", async ({ page }) => {
      // GPU completions held back, so nothing is drawn while moving. After the edit: a pinch
      // frame, a composite-only frame at rest, then the pinch again. Green is never shown before
      // the exact frame, so each shows what's on screen (red): never the stale red tile, never
      // the background (re-checks of #345).
      await openEngine(page, build);
      const rows = await page.evaluate(
        async ({ before, patch, build }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          let hold = false;
          if (build === "browser") {
            const proto = (window as unknown as { GPUQueue: { prototype: GPUQueue } }).GPUQueue
              .prototype;
            const done = proto.onSubmittedWorkDone;
            proto.onSubmittedWorkDone = function (this: GPUQueue) {
              return hold ? new Promise<undefined>(() => {}) : done.call(this);
            };
          } else {
            const proto = WebGL2RenderingContext.prototype;
            const status = proto.getSyncParameter;
            const wait = proto.clientWaitSync;
            proto.getSyncParameter = function (
              this: WebGL2RenderingContext,
              sync: WebGLSync,
              pname: GLenum,
            ) {
              return hold && pname === this.SYNC_STATUS
                ? this.UNSIGNALED
                : status.call(this, sync, pname);
            };
            proto.clientWaitSync = function (
              this: WebGL2RenderingContext,
              sync: WebGLSync,
              flags: GLbitfield,
              timeout: GLuint64,
            ) {
              return hold ? this.TIMEOUT_EXPIRED : wait.call(this, sync, flags, timeout);
            };
          }
          const engine = new glue.Engine(0, 0);
          const requireOk = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          try {
            const gpu = await glue.createGpu(null, 0);
            const attached = engine.attachGpu?.(gpu);
            gpu.free();
            if (!attached) throw new Error("no GPU entry points");
            requireOk(attached);
            const bg = new Float32Array([0, 0, 0, 1]);
            const draw = (scale: number, moving: boolean, budget: number) => {
              const out = engine.renderGpu?.(256, 256, scale, 0, 0, 1, bg, moving, budget);
              if (!out) throw new Error("no renderGpu");
              const row = {
                ok: out.ok,
                message: out.message,
                exact: out.exact,
                pending: out.pending,
                drawn: out.tiles_drawn,
              };
              out.free();
              if (!row.ok) throw new Error(row.message);
              return { exact: row.exact, pending: row.pending, drawn: row.drawn };
            };
            const pixel = async () => {
              const rgba = await engine.gpuPixels?.();
              if (!(rgba instanceof Uint8Array)) throw new Error("no read-back");
              const at = (100 * 256 + 100) * 4;
              return [...rgba.subarray(at, at + 4)];
            };
            requireOk(engine.apply(new Uint8Array(before)));
            hold = true;
            const initial = draw(1, false, 0);
            requireOk(engine.apply(new Uint8Array(patch)));
            const pinch = draw(0.99, true, 4);
            const settle = draw(1, false, -1);
            const restart = draw(0.98, true, 4);
            const again = draw(0.97, true, 4);
            hold = false;
            const restarted = await pixel();
            const exact = draw(0.97, false, 0);
            return {
              initial,
              pinch,
              settle,
              restart,
              again,
              restarted,
              exact,
              final: await pixel(),
            };
          } finally {
            engine.free();
          }
        },
        { before: solid(6000), patch: solid(6000, [0, 1, 0, 1], 1), build },
      );
      expect(rows.initial).toMatchObject({ exact: true });
      for (const frame of [rows.pinch, rows.settle, rows.restart, rows.again]) {
        expect(frame).toMatchObject({ exact: false, drawn: 0 });
      }
      expect(
        [red.join(), [0, 255, 0, 255].join()],
        "a restarted pinch showed neither the screen nor the new fill",
      ).toContain(rows.restarted.join());
      expect(rows.exact).toMatchObject({ exact: true, pending: 0 });
      expect(rows.final).toEqual([0, 255, 0, 255]);
    });

    for (const [label, exactLeft] of [
      // Finer than the frame that follows, as in the final re-check of #345.
      ["finer", { size: [2048, 640], scale: 12, samples: [[1140, 384]] }],
      // Coarser: what the stale tiles (scale 1) would stand in for is laid at a lower scale.
      ["coarser", { size: [160, 40], scale: 0.5, samples: [[40, 16]] }],
    ] as const) {
      test(`an exact frame (${label}) over one of two changes is never undone at another zoom`, async ({
        page,
      }) => {
        // Two red rects turn green. An exact frame at another scale covers only the left one;
        // then a frame at rest at scale 1 (composite-only, so laid from what's kept), and the
        // pinch again. Once green was shown on the left, red never comes back there: not from
        // the stale scale 1 tiles drawn before the edit, nor from a frame laid from them (final
        // re-checks of #345).
        const wide: [number, number][] = [
          [95, 32],
          [715, 32],
        ];
        const rows = await heldFrames(
          page,
          build,
          spacedFills([1, 0, 0, 1]),
          spacedFills([0, 1, 0, 1], 1),
          [
            {
              name: "initial",
              size: [1024, 256],
              scale: 1,
              moving: false,
              budget: 0,
              samples: wide,
            },
            {
              name: "exactLeft",
              size: [exactLeft.size[0], exactLeft.size[1]],
              scale: exactLeft.scale,
              moving: false,
              budget: 0,
              samples: exactLeft.samples.map(([x, y]) => [x, y] as [number, number]),
            },
            {
              name: "atRest",
              size: [1024, 256],
              scale: 1,
              moving: false,
              budget: -1,
              samples: wide,
            },
            {
              name: "restart",
              size: [1024, 256],
              scale: 0.98,
              moving: true,
              budget: 4,
              samples: wide,
            },
            {
              name: "exact",
              size: [1024, 256],
              scale: 0.98,
              moving: false,
              budget: 0,
              samples: wide,
            },
          ],
        );
        const green = [0, 255, 0, 255];
        expect(rows[0]).toMatchObject({ exact: true, samples: [red, red] });
        expect(rows[1]).toMatchObject({ exact: true, samples: [green] });
        for (const row of [rows[2], rows[3]]) expect(row?.exact).toBe(false);
        // The left rect was shown green (the exact frame): never red there again, whatever the
        // zoom. The right one was never shown green before the end.
        neverBack(rows, red, green);
        expect(rows[2]?.samples[0], "the frame at rest went back to the old fill").toEqual(green);
        expect(rows[4]).toMatchObject({ exact: true, pending: 0, samples: [green, green] });
      });
    }

    test("an edit at rest on tiles slower than a slice shows the old fill, then the new, never a hole", async ({
      page,
    }) => {
      // The board under 4,096 squares turns from red to green at rest, drawn under a 1 ms budget
      // a frame: its tiles take several frames. Until they're in, the frame on screen (red)
      // stays where they are, never the background; then green, never red again.
      const green = [0, 255, 0, 255];
      const rest = (name: string, budget: number): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget,
        // Between squares, on the board.
        samples: [
          [87, 47],
          [607, 199],
        ],
      });
      const rows = await presented(page, build, slowBoard([1, 0, 0, 1]), [
        rest("initial", 0),
        { apply: slowBoard([0, 1, 0, 1], 1) },
        ...Array.from({ length: 30 }, (_, i) => rest(`slice ${i}`, 1)),
        rest("exact", 0),
      ]);
      expect(rows[0]).toMatchObject({ exact: true, samples: [red, red] });
      expect(
        rows.slice(1, -1).some((r) => !r.exact),
        "the redraw took more than one frame",
      ).toBe(true);
      for (const row of rows) {
        for (const sample of row.samples)
          expect(
            [red.join(), green.join()],
            `${row.name} showed neither the old fill nor the new`,
          ).toContain(sample.join());
      }
      neverBack(rows, red, green);
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0, samples: [green, green] });
    });

    test("a sharper image level arriving at rest never shows a hole", async ({ page }) => {
      // A red image at 16 px under 4,096 squares, then a 64 px level of the same image: the same
      // picture at another resolution, not an edit. Its tiles take several 1 ms frames to draw
      // again; meanwhile they stand in, so no frame shows the background where the image was,
      // and the view gets exact.
      const rest = (name: string, budget: number): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget,
        samples: [
          [87, 47],
          [607, 199],
        ],
      });
      const rows = await presented(
        page,
        build,
        slowBoard("image"),
        [
          { image: { id: 1, side: 16, color: "#ff0000" } },
          rest("initial", 0),
          { image: { id: 1, side: 64, color: "#ff0000" } },
          ...Array.from({ length: 30 }, (_, i) => rest(`slice ${i}`, 1)),
          rest("exact", 0),
        ],
        { viewImages: true },
      );
      expect(rows[0]).toMatchObject({ exact: true });
      expect(
        rows.slice(1, -1).some((r) => !r.exact),
        "the refinement took more than one frame",
      ).toBe(true);
      for (const row of rows) {
        expect(row.samples, `${row.name} showed a hole where the image was`).toEqual([red, red]);
      }
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0 });
    });

    test("image rows uploaded in strips land where they belong", async ({ page }) => {
      // A 512 px level in 8 bands, in strips of 48 rows (not a band's multiple), stretched over
      // the 1,024 x 256 board: each band's middle shows its colour.
      const bands = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff"];
      const rgba = [
        [255, 0, 0, 255],
        [0, 255, 0, 255],
        [0, 0, 255, 255],
        [255, 255, 0, 255],
        [255, 0, 255, 255],
        [0, 255, 255, 255],
      ];
      const band = 256 / bands.length;
      const rows = await presented(
        page,
        build,
        imageBoard(),
        [
          { rows: { id: 1, side: 512, colors: bands, from: 0, to: 512, strip: 48 } },
          {
            name: "after the strips",
            size: [1024, 256],
            scale: 1,
            moving: false,
            budget: 0,
            samples: bands.map((_, k) => [512, Math.floor(k * band + band / 2)]),
          },
        ],
        { viewImages: true },
      );
      expect(rows[0]).toMatchObject({ exact: true });
      rows[0]?.samples.forEach((got, k) => {
        for (let c = 0; c < 4; c++)
          expect(Math.abs((got[c] ?? -999) - (rgba[k]?.[c] ?? 0)), `band ${k}`).toBeLessThanOrEqual(
            2,
          );
      });
    });

    test("a level replaced at its width in strips shows the old one until its last strip", async ({
      page,
    }) => {
      // A red 512 px level, then a green one of that width in strips of 64 rows. Until the last
      // strip is in, frames show the red level (never less) and none is exact; then green, and
      // once green is shown, never red again. A cancelled upload keeps the red level, exact.
      const green = [0, 255, 0, 255];
      const rest = (name: string, budget = 0): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget,
        samples: [
          [100, 40],
          [700, 200],
        ],
      });
      const strips = (from: number, to: number): Step => ({
        rows: { id: 1, side: 512, colors: ["#00ff00"], from, to, strip: 64 },
      });
      const rows = await presented(
        page,
        build,
        imageBoard(),
        [
          { image: { id: 1, side: 512, color: "#ff0000" } },
          rest("whole level"),
          strips(0, 64),
          rest("after the first strip"),
          strips(64, 448),
          rest("before the last strip"),
          strips(448, 512),
          ...Array.from({ length: 6 }, (_, i) => rest(`after the last strip ${i}`, 1)),
          rest("exact"),
        ],
        { viewImages: true },
      );
      expect(rows[0]).toMatchObject({ exact: true, samples: [red, red] });
      for (const row of rows.slice(1, 3)) {
        expect(row.samples, `${row.name} showed less than the red level`).toEqual([red, red]);
        expect(row.exact, `${row.name} was exact mid-upload`).toBe(false);
      }
      for (const row of rows) {
        for (const sample of row.samples)
          expect([red.join(), green.join()], `${row.name}`).toContain(sample.join());
      }
      neverBack(rows, red, green);
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0, samples: [green, green] });

      const cancelled = await presented(
        page,
        build,
        imageBoard(),
        [
          { image: { id: 1, side: 512, color: "#ff0000" } },
          rest("whole level"),
          strips(0, 128),
          { cancel: { id: 1, width: 512 } },
          rest("cancelled"),
        ],
        { viewImages: true },
      );
      expect(cancelled.at(-1)).toMatchObject({ exact: true, pending: 0, samples: [red, red] });
    });

    test("strips of two uploads of one width never mix", async ({ page }) => {
      // A second strip upload of the same width starts (rows from 0) while a first is part
      // done: the first's later rows are refused, never landing in the second's texture, and
      // once the second is in, the level is all its colour (#352 re-check 2, probe R).
      const blue = [0, 0, 255, 255];
      const green = [0, 255, 0, 255];
      const rest = (name: string): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget: 0,
        samples: [
          [500, 8],
          [500, 200],
        ],
      });
      const rows = await presented(
        page,
        build,
        imageBoard(),
        [
          { image: { id: 1, side: 512, color: "#ff0000" } },
          { rows: { id: 1, side: 512, colors: ["#0000ff"], from: 0, to: 64, strip: 64 } },
          { rows: { id: 1, side: 512, colors: ["#00ff00"], from: 0, to: 64, strip: 64 } },
          {
            rows: {
              id: 1,
              side: 512,
              colors: ["#0000ff"],
              from: 64,
              to: 128,
              strip: 64,
              refused: true,
            },
          },
          rest("the second part done"),
          { rows: { id: 1, side: 512, colors: ["#00ff00"], from: 64, to: 512, strip: 64 } },
          rest("the second in"),
        ],
        { viewImages: true },
      );
      expect(rows[0]).toMatchObject({ exact: false, samples: [red, red] });
      expect(rows[1]).toMatchObject({ exact: true, samples: [green, green] });
      for (const row of rows) expect(row.samples, row.name).not.toContainEqual(blue);
    });

    test("a level's placeholder tiles never lie over an overview drawn with the image", async ({
      page,
    }) => {
      // Zoom 2 drawn with the placeholder; the image loads, and once the camera has been still
      // a while the overview is drawn again with it. A moving frame at zoom 12 shows page
      // (40, 10) as the image through the overview; at zoom 2.5, zoom 2's placeholder tiles stand
      // in there too, beneath the overview, never over it (#352 re-check 2, probe H).
      const frame = (
        name: string,
        scale: number,
        x: number,
        moving: boolean,
        budget: number,
      ): Step => {
        const at: [number, number] = [Math.floor(40 * scale + x), Math.floor(10 * scale)];
        const inside = at[0] >= 0 && at[0] < 1024 && at[1] >= 0 && at[1] < 256;
        return { name, size: [1024, 256], scale, x, moving, budget, samples: inside ? [at] : [] };
      };
      const rows = await presented(
        page,
        build,
        farBoard("placeholder"),
        [
          frame("zoom 2 left, placeholder", 2, 0, false, 0),
          frame("zoom 2 right, placeholder", 2, -1024, false, 0),
          { ahead: { times: 40, budget: 50 } },
          { image: { id: 1, side: 64, color: "#ff0000" } },
          { apply: farBoard("loaded", 1) },
          frame("zoom 2 right, image", 2, -1024, false, 0),
          { wait: 1100 },
          { ahead: { times: 40, budget: 50 } },
          frame("zoom 12 left, moving", 12, 0, true, 1),
          frame("zoom 12 panned, moving", 12, -1200, true, 1),
          frame("zoom 2.5 left, moving", 2.5, 0, true, 1),
          frame("zoom 2.5 left, rest", 2.5, 0, false, 0),
        ],
        { viewImages: true },
      );
      expect(rows[0]?.samples[0], "the placeholder first").not.toEqual(red);
      expect(
        rows.find((r) => r.name === "zoom 12 left, moving")?.samples[0],
        "the overview shows the image",
      ).toEqual(red);
      stays(rows, red);
      expect(rows.at(-1)).toMatchObject({ exact: true, samples: [red] });
    });

    test("an overview drawn with the image stays over placeholder tiles when the image changes again", async ({
      page,
    }) => {
      // Probe H with a 16 px first level: the overview is drawn again with the image and shown at
      // zoom 12; then a 512 px level arrives, refining the overview too. Refined tiles lie by when
      // they were drawn, so at zoom 2.5 the overview (drawn later, with the image) stays over
      // zoom 2's placeholder tiles (drawn earlier): the image never goes back (#352 re-check 3,
      // probe K-overview).
      const frame = (
        name: string,
        scale: number,
        x: number,
        moving: boolean,
        budget: number,
      ): Step => {
        const at: [number, number] = [Math.floor(40 * scale + x), Math.floor(10 * scale)];
        const inside = at[0] >= 0 && at[0] < 1024 && at[1] >= 0 && at[1] < 256;
        return { name, size: [1024, 256], scale, x, moving, budget, samples: inside ? [at] : [] };
      };
      const rows = await presented(
        page,
        build,
        farBoard("placeholder"),
        [
          frame("zoom 2 left, placeholder", 2, 0, false, 0),
          frame("zoom 2 right, placeholder", 2, -1024, false, 0),
          { ahead: { times: 40, budget: 50 } },
          { image: { id: 1, side: 16, color: "#ff0000" } },
          { apply: farBoard("loaded", 1) },
          frame("zoom 2 right, image", 2, -1024, false, 0),
          { wait: 1100 },
          { ahead: { times: 40, budget: 50 } },
          frame("zoom 12 left, moving", 12, 0, true, 1),
          frame("zoom 12 panned, moving", 12, -1200, true, 1),
          { image: { id: 1, side: 512, color: "#ff0000" } },
          frame("zoom 12 panned again, moving", 12, -1300, true, 1),
          frame("zoom 2.5 left, moving", 2.5, 0, true, 1),
          frame("zoom 2.5 left, rest", 2.5, 0, false, 0),
        ],
        { viewImages: true },
      );
      expect(
        rows.find((r) => r.name === "zoom 12 left, moving")?.samples[0],
        "the overview shows the image",
      ).toEqual(red);
      stays(rows, red);
      expect(rows.at(-1)).toMatchObject({ exact: true, samples: [red] });
    });

    test("an image once shown never goes back to its placeholder at another zoom", async ({
      page,
    }) => {
      // The board drawn at zoom 1 with its image's placeholder; the image arrives (the same
      // picture: zoom 1's tiles stand in until drawn again); zoom 2 drawn exact with it; then
      // back to zoom 1, moving and at rest, 1 ms at a time. Where zoom 2 showed the image, no
      // frame shows the placeholder again: tiles drawn with it lie beneath the frame on screen
      // and zoom 2's tiles (#352 re-check).
      const frame = (name: string, scale: number, moving: boolean, budget: number): Step => ({
        name,
        size: [1024, 256],
        scale,
        moving,
        budget,
        // Page (103.5, 47.5) and (399.5, 103.5), between the dark squares, shown at zoom 2.
        samples: [
          [Math.floor(103.5 * scale), Math.floor(47.5 * scale)],
          [Math.floor(399.5 * scale), Math.floor(103.5 * scale)],
        ],
      });
      const rows = await presented(
        page,
        build,
        slowBoard("placeholder"),
        [
          frame("zoom 1", 1, false, 0),
          { image: { id: 1, side: 64, color: "#ff0000" } },
          { apply: slowBoard("loaded", 1) },
          frame("zoom 2", 2, false, 0),
          frame("zooming 1.6", 1.6, true, 1),
          frame("zooming 1.25", 1.25, true, 1),
          frame("zooming 1", 1, true, 1),
          ...Array.from({ length: 20 }, (_, i) => frame(`zoom 1 slice ${i}`, 1, false, 1)),
          frame("zoom 1 exact", 1, false, 0),
        ],
        { viewImages: true },
      );
      expect(rows[0]).toMatchObject({ exact: true });
      expect(rows[0]?.samples[0], "the placeholder first").not.toEqual(red);
      expect(rows[1]).toMatchObject({ exact: true, samples: [red, red] });
      for (const row of rows.slice(1)) {
        expect(row.samples, `${row.name} went back to the placeholder`).toEqual([red, red]);
      }
      expect(
        rows.slice(2, -1).some((r) => !r.exact),
        "zoom 1 took more than one frame to draw again",
      ).toBe(true);
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0 });
    });

    for (const kind of ["edit", "image", "glyph"] as const) {
      test(`content arriving while pinching (${kind}) never goes back`, async ({ page }) => {
        // A remote fill edit (then its undo), an image replaced at the size it had, or shaped
        // text replacing provisional bars, while pinching with no tile slots. Each frame shows
        // what's on screen or the new content: once the new content was shown somewhere, the
        // old never is there again (before an undo makes it current again), and the view
        // settles exact (re-checks of #345).
        const green = [0, 255, 0, 255];
        const frame = (
          name: string,
          scale: number,
          moving: boolean,
          budget = moving ? 4 : 0,
        ): Step => ({
          name,
          size: [1280, 256],
          scale,
          x: -12,
          moving,
          budget,
          samples: [
            [120, 128],
            [600, 128],
            [1120, 128],
          ],
        });
        const list =
          kind === "edit"
            ? wideLayer("red")
            : kind === "image"
              ? wideLayer("image")
              : wideLayer("provisional");
        const change: Step =
          kind === "edit"
            ? { apply: wideLayer("green", 1) }
            : kind === "image"
              ? { image: { id: 1, side: 16, color: "#00ff00" } }
              : { apply: wideLayer("glyph", 1) };
        const steps: Step[] = [
          ...(kind === "image" ? [{ image: { id: 1, side: 16, color: "#ff0000" } }] : []),
          frame("initial", 1, false),
          frame("pinch", 0.99, true),
          change,
          frame("updated", 0.98, true),
          frame("next", 0.97, true),
          ...(kind === "edit" ? [{ apply: wideLayer("undo", 2) }, frame("undo", 0.96, true)] : []),
          frame("settled", 0.96, false, 4),
          frame("exact", 0.96, false),
        ];
        const rows = await presented(page, build, list, steps, {
          tileBytes: 0,
          viewImages: kind === "image",
        });
        expect(rows[0]?.samples).toEqual([red, red, red]);
        // Moving after the change: inexact.
        for (const row of rows.filter((r) => ["updated", "next", "undo"].includes(r.name)))
          expect(row.exact).toBe(false);
        // Before an undo makes red current again.
        neverBack(
          rows.filter((r) => r.name !== "undo" && r.name !== "settled" && r.name !== "exact"),
          red,
          green,
        );
        if (kind !== "edit") neverBack(rows, red, green);
        const settled = rows.find((r) => r.name === "settled");
        for (const sample of settled?.samples ?? [])
          expect([red.join(), green.join()], "the frame at rest showed a hole").toContain(
            sample.join(),
          );
        const color = kind === "edit" ? red : green;
        expect(rows.at(-1)).toMatchObject({
          exact: true,
          pending: 0,
          samples: [color, color, color],
        });
      });
    }

    test("a whole frame done in its first call reports the overview still to draw", async ({
      page,
    }) => {
      // A wide backdrop blur makes the view a whole frame; a long budget finishes it in its
      // first call. That first presentation must report the overview's tiles as queued, or the
      // editor's time between frames never wakes to draw them (re-check of #345).
      await openEngine(page, build);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      for (const [id, size, blur] of [
        [1, 6000, false],
        [2, 240, true],
      ] as const) {
        list.set(id, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, 0, 0],
          opacity: 1,
          width: size,
          height: size,
          coarseBelow: 0,
          reach: blur ? 320 : 0,
          unsupported: 0,
          paths: [{ kind: "rect", w: size, h: size, radii: [0, 0, 0, 0], smoothing: 0 }],
          ops: blur
            ? [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 160 }]
            : [
                {
                  op: "fill",
                  path: 0,
                  evenOdd: false,
                  paint: { kind: "solid", color: [1, 0, 0, 1] },
                },
              ],
          coarse: [],
        });
      }
      const rows = await page.evaluate(
        async (bytes) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const engine = new glue.Engine(0, 0);
          const read = (out: {
            ok: boolean;
            message: string;
            in_progress: boolean;
            pending: number;
            queued: number;
            free(): void;
          }) => {
            const row = {
              ok: out.ok,
              message: out.message,
              inProgress: out.in_progress,
              pending: out.pending,
              queued: out.queued,
            };
            out.free();
            if (!row.ok) throw new Error(row.message);
            return row;
          };
          try {
            const gpu = await glue.createGpu(null, 0);
            const attached = engine.attachGpu?.(gpu);
            gpu.free();
            if (!attached) throw new Error("no GPU entry points");
            attached.free();
            const applied = engine.apply(new Uint8Array(bytes));
            applied.free();
            const frame = (budget: number) => {
              const out = engine.renderGpu?.(
                256,
                256,
                2,
                0,
                0,
                1,
                new Float32Array([0, 0, 0, 1]),
                false,
                budget,
              );
              if (!out) throw new Error("no renderGpu");
              return read(out as never);
            };
            return { first: frame(10_000), again: frame(-1) };
          } finally {
            engine.free();
          }
        },
        [...list.finish()],
      );
      expect(rows.first).toMatchObject({ inProgress: false, pending: 0 });
      expect(rows.again.queued).toBeGreaterThan(0);
      expect(
        rows.first.queued,
        "the first presentation must wake the time between frames",
      ).toBeGreaterThan(0);
    });

    test("a view without tile slots settles at rest, the same as drawn at once", async ({
      page,
    }) => {
      // No slot holds a tile, so the frame is drawn straight into a frame texture. Under a
      // budget at rest (or composite-only) it's drawn over as many frames as it takes, each
      // laying the last unchanged beneath it; once settled it's exactly what one drawn at once
      // (no budget, a fresh engine) shows.
      const frame = {
        size: [1024, 64],
        pixel: [560, 32],
        camera: [1, 0, 0, 1],
        moving: false,
      } satisfies Omit<Frame, "budget">;
      for (const budget of [-1, 1, 8]) {
        const results = await sample(
          page,
          directStripes(100),
          [
            { ...frame, budget, repeatUntilExact: 40 },
            // At rest and exact: shown again as it is, nothing drawn.
            { ...frame, budget },
            { ...frame, budget: 0, freshReference: true },
          ],
          0,
          build,
        );
        expect(results[0]).toMatchObject({ exact: true, pending: 0, pixel: red });
        expect(results[1]).toMatchObject({ exact: true, pending: 0, drawn: 0, pixel: red });
        expect(results[2]).toMatchObject({ exact: true, differingBytes: 0 });
      }
    });

    test("an exact frame no slot can hold is drawn over several frames at rest", async ({
      page,
    }) => {
      // Up to 40 frames of 32,768 squares and a fresh reference: 40-50 s on SwiftShader.
      test.setTimeout(120_000);
      // 32,768 squares over a 2,048 x 1,024 view: eight direct tiles that take more than the
      // 1 ms budget each. The view settles over several calls, never one stall, inexact until
      // the last tile is in, and then matches a frame drawn at once byte for byte.
      const frame = {
        size: [2048, 1024],
        pixel: [1, 1],
        camera: [1, 0, 0, 1],
        moving: false,
      } satisfies Omit<Frame, "budget">;
      const results = await sample(
        page,
        denseSquares(2048, 1024),
        [
          { ...frame, budget: 1 },
          { ...frame, budget: 1, repeatUntilExact: 40 },
          { ...frame, budget: 0, freshReference: true },
        ],
        0,
        build,
      );
      expect(results[0]?.exact, "the first slice can't hold every tile").toBe(false);
      expect(results[0]?.pending).toBeGreaterThan(0);
      expect(results[0]?.drawn).toBeLessThan(8);
      expect(results[1]).toMatchObject({ exact: true, pending: 0 });
      expect(results[1]?.attempts).toBeGreaterThan(1);
      expect(results[2]).toMatchObject({ exact: true, differingBytes: 0 });
    });

    test("an edit while a frame no slot can hold is drawn at rest never goes back", async ({
      page,
    }) => {
      // The fill turns from red to green between slices of a frame no slot can hold: each frame
      // shows the frame on screen (red) or the new fill, never the background, and once green
      // shows somewhere, never red there again; the view settles exact green.
      const green = [0, 255, 0, 255];
      const rest = (name: string, budget: number): Step => ({
        name,
        size: [1536, 512],
        scale: 1,
        moving: false,
        budget,
        samples: [
          [100, 256],
          [800, 256],
          [1400, 256],
        ],
      });
      const rows = await presented(
        page,
        build,
        solid(6000),
        [
          rest("initial", 0),
          { apply: solid(6000, [0, 1, 0, 1], 1) },
          ...Array.from({ length: 12 }, (_, i) => rest(`slice ${i}`, 1)),
          rest("exact", 0),
        ],
        { tileBytes: 0 },
      );
      expect(rows[0]).toMatchObject({ exact: true, samples: [red, red, red] });
      for (const row of rows) {
        for (const sample of row.samples)
          expect(
            [red.join(), green.join()],
            `${row.name} showed neither the old fill nor the new`,
          ).toContain(sample.join());
      }
      neverBack(rows, red, green);
      expect(rows.at(-2)).toMatchObject({
        exact: true,
        pending: 0,
        samples: [green, green, green],
      });
      expect(rows.at(-1)).toMatchObject({ exact: true, samples: [green, green, green] });
    });

    for (const budget of [1, 8, -1]) {
      test(`text replacing provisional bars between slices settles exact (budget ${budget})`, async ({
        page,
      }) => {
        // Provisional bars draw a sliced frame inexact; the real glyphs arrive between slices
        // and redraw those tiles exact. One inexact tile once must not keep the frame inexact
        // for good (#358 review, P1).
        const green = [0, 255, 0, 255];
        const rest = (name: string): Step => ({
          name,
          size: [1536, 512],
          scale: 1,
          moving: false,
          budget,
          samples: [
            [100, 256],
            [800, 256],
            [1400, 256],
          ],
        });
        const rows = await presented(
          page,
          build,
          wideLayer("provisional"),
          [
            ...Array.from({ length: 10 }, (_, i) => rest(`bars ${i}`)),
            { apply: wideLayer("glyph", 1) },
            ...Array.from({ length: 20 }, (_, i) => rest(`glyphs ${i}`)),
          ],
          { tileBytes: 0 },
        );
        expect(
          rows.slice(0, 10).every((r) => !r.exact),
          "bars are never exact",
        ).toBe(true);
        expect(rows.at(-1)).toMatchObject({
          exact: true,
          pending: 0,
          samples: [green, green, green],
        });
      });
    }

    test("an image's first level arriving between slices shows, and the view settles exact", async ({
      page,
    }) => {
      // The placeholder is drawn into finished tiles of a sliced frame; the image's first level
      // arrives between slices. Those tiles are drawn again (an image level records where it
      // shows for sliced frames), never reported exact with the placeholder (#358 review, P2).
      const green = [0, 255, 0, 255];
      const rest = (name: string, budget: number): Step => ({
        name,
        size: [1536, 512],
        scale: 1,
        moving: false,
        budget,
        samples: [
          [100, 256],
          [800, 256],
          [1400, 256],
        ],
      });
      const rows = await presented(
        page,
        build,
        wideLayer("image"),
        [
          ...Array.from({ length: 10 }, (_, i) => rest(`no image ${i}`, 1)),
          { image: { id: 1, side: 16, color: "#00ff00" } },
          ...Array.from({ length: 20 }, (_, i) => rest(`image ${i}`, 1)),
        ],
        { tileBytes: 0, viewImages: true },
      );
      const after = rows.slice(10);
      for (const row of after)
        if (row.exact)
          expect(row.samples, `${row.name} exact with the placeholder`).toEqual([
            green,
            green,
            green,
          ]);
      // Once the image shows at a sample, it stays.
      for (let k = 0; k < 3; k++) {
        const first = after.findIndex((r) => r.samples[k]?.join() === green.join());
        if (first >= 0)
          for (const row of after.slice(first))
            expect(row.samples[k], `${row.name} sample ${k} went back`).toEqual(green);
      }
      expect(rows.at(-1)).toMatchObject({
        exact: true,
        pending: 0,
        samples: [green, green, green],
      });
    });

    test("an image loaded where its placeholder was mid-series shows, and settles exact", async ({
      page,
    }) => {
      // A frame no slot can hold, drawn over 1 ms slices, shows the placeholder; mid-series the
      // image loads where it was (a fill-in, not an edit). The finished tiles are drawn again
      // (`note_sharpened`, from the fill-in itself): no frame is exact with the placeholder, the
      // image never goes back once shown, and the view settles exact with it (#352 on #358).
      const frame = (name: string): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget: 1,
        samples: [
          [103, 47],
          [399, 103],
          [903, 199],
        ],
      });
      const rows = await presented(
        page,
        build,
        slowBoard("placeholder"),
        [
          ...Array.from({ length: 3 }, (_, i) => frame(`placeholder ${i}`)),
          { image: { id: 1, side: 16, color: "#ff0000" } },
          { apply: slowBoard("loaded", 1) },
          ...Array.from({ length: 30 }, (_, i) => frame(`image ${i}`)),
        ],
        { tileBytes: 0, viewImages: true },
      );
      expect(rows[0]?.samples[0], "the placeholder first").not.toEqual(red);
      for (const row of rows.slice(3))
        if (row.exact)
          expect(row.samples, `${row.name} exact with the placeholder`).toEqual([red, red, red]);
      stays(rows, red);
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0, samples: [red, red, red] });
    });

    test("an image's first level arriving mid-series on slow tiles shows, and settles exact", async ({
      page,
    }) => {
      // As above, with tiles slower than a 1 ms slice (#358 review, P2b).
      const green = [0, 255, 0, 255];
      const frame = (name: string): Step => ({
        name,
        size: [1024, 256],
        scale: 1,
        moving: false,
        budget: 1,
        samples: [
          [0, 0],
          [512, 0],
          [1020, 0],
        ],
      });
      const rows = await presented(
        page,
        build,
        slowBoard("image"),
        [
          frame("first"),
          { image: { id: 1, side: 16, color: "#00ff00" } },
          ...Array.from({ length: 20 }, (_, i) => frame(`image ${i}`)),
        ],
        { tileBytes: 0, viewImages: true },
      );
      for (const row of rows.slice(1))
        if (row.exact)
          expect(row.samples, `${row.name} exact with the placeholder`).toEqual([
            green,
            green,
            green,
          ]);
      expect(rows.at(-1)).toMatchObject({
        exact: true,
        pending: 0,
        samples: [green, green, green],
      });
    });

    test("after a wide edit, edits near the middle before every slice never starve the rest", async ({
      page,
    }) => {
      // The frame is done, then a wide edit drops all eight tiles, then a 20 px square near the
      // middle changes before every 1 ms slice. Tiles to draw again go longest dropped first, one
      // drawn and dropped again to the back, so every tile shows green within 20 slices (#358
      // re-check 2, P6).
      test.setTimeout(150_000);
      const green = [0, 255, 0, 255];
      const points: [number, number][] = [];
      for (let j = 0; j < 2; j++)
        for (let i = 0; i < 4; i++) points.push([258 + 512 * i, 258 + 512 * j]);
      const frame = (name: string): Step => ({
        name,
        size: [2048, 1024],
        scale: 1,
        moving: false,
        budget: 1,
        samples: points,
      });
      const steps: Step[] = Array.from({ length: 14 }, (_, i) => frame(`warm ${i}`));
      steps.push({ apply: cover(1, 999999, [0, 1, 0, 1]) });
      for (let i = 0; i < 20; i++) {
        steps.push({ apply: cover(2 + i, 1000000, [0, 0, 1, 1], 20, 20, [1000 + (i % 2), 500]) });
        steps.push(frame(`slice ${i}`));
      }
      const rows = await presented(page, build, denseSquares(2048, 1024), steps, { tileBytes: 0 });
      expect(rows.find((r) => r.name === "warm 13")?.exact, "the first series finished").toBe(true);
      const greenAt = (name: string) =>
        rows.find((r) => r.name === name)?.samples.filter((s) => s.join() === green.join()).length;
      expect(greenAt("slice 19"), "tiles away from the edits were starved").toBe(points.length);
    });

    test("a cheap page's slices never make the next page's frame be drawn at once", async ({
      page,
    }) => {
      // A light page's frame no slot can hold settles over cheap slices; then a dense page is
      // loaded. Its first frame at rest is still sliced, never drawn whole in one call on an
      // estimate from the cheap tiles (#358 re-check 2, P7).
      test.setTimeout(150_000);
      const frame = (name: string): Step => ({
        name,
        size: [2048, 1024],
        scale: 1,
        moving: false,
        budget: 8,
        samples: [[1, 1]],
      });
      const rows = await presented(
        page,
        build,
        solid(6000),
        [
          ...Array.from({ length: 20 }, (_, i) => frame(`light ${i}`)),
          { apply: denseSquares(2048, 1024, 2) },
          frame("dense, first"),
        ],
        { tileBytes: 0 },
      );
      expect(rows[19]).toMatchObject({ exact: true });
      const first = rows.at(-1);
      expect(first?.exact, "the dense frame was drawn at once").toBe(false);
      expect(first?.drawn).toBeLessThan(8);
    });

    test("edits near the middle before every slice never starve the rest", async ({ page }) => {
      // 32 frames of 32,768 squares take 40-55 s on SwiftShader.
      test.setTimeout(120_000);
      // Eight slow direct tiles are drawn green, while a small square near the middle changes
      // before every 1 ms slice (a collaborator dragging). Tiles drawn again take turns with those never
      // drawn, so every tile shows green within 20 slices, and the view settles once the
      // edits stop (#358 review, P4).
      const green = [0, 255, 0, 255];
      const points: [number, number][] = [];
      for (let j = 0; j < 2; j++)
        for (let i = 0; i < 4; i++) points.push([258 + 512 * i, 258 + 512 * j]);
      const frame = (name: string, budget = 1): Step => ({
        name,
        size: [2048, 1024],
        scale: 1,
        moving: false,
        budget,
        samples: points,
      });
      // No frame drawn at once first: 32,768 squares in one call can outlast a read-back's wait
      // on SwiftShader.
      const steps: Step[] = [{ apply: cover(1, 999999, [0, 1, 0, 1]) }];
      for (let i = 0; i < 20; i++) {
        steps.push({ apply: cover(2 + i, 1000000, [0, 0, 1, 1], 20, 20, [1000 + (i % 2), 500]) });
        steps.push(frame(`slice ${i}`));
      }
      steps.push(...Array.from({ length: 12 }, (_, i) => frame(`quiet ${i}`)));
      const rows = await presented(page, build, denseSquares(2048, 1024), steps, { tileBytes: 0 });
      const greenAt = (name: string) =>
        rows.find((r) => r.name === name)?.samples.filter((s) => s.join() === green.join()).length;
      expect(greenAt("slice 19"), "tiles away from the edits were starved").toBe(points.length);
      expect(rows.at(-1)).toMatchObject({ exact: true, pending: 0 });
    });

    for (const neighbour of ["green", "empty", "none", "clipped"] as const) {
      test(`a paused tile completes with identical pixels with ${neighbour} neighbour`, async ({
        page,
      }) => {
        // Full geometry and a second device for the fresh reference can be slow in SwiftShader.
        test.setTimeout(180_000);
        const frame: Frame = {
          camera: [1, 0, 0, 1],
          size: [neighbour === "none" || neighbour === "clipped" ? 256 : 1000, 64],
          pixel: [32, 32],
          moving: false,
          budget: 8,
          editorViewport: true,
        };
        const [_, interrupted, settled, fresh] = await sample(
          page,
          checkpointScene(neighbour),
          [
            { ...frame, camera: [1, -5000, 0, 1], budget: 0 },
            { ...frame, budget: neighbour === "none" || neighbour === "clipped" ? 8 : 1 },
            { ...frame, repeatUntilExact: 80 },
            { ...frame, budget: 0, freshReference: true },
          ],
          undefined,
          build,
        );
        expect(interrupted).toMatchObject({ exact: false, sawPause: true });
        expect(settled).toMatchObject({ exact: true, pending: 0 });
        expect(fresh).toMatchObject({ exact: true, differingBytes: 0 });
        console.log(
          `Checkpoint ${build}/${neighbour} settled in ${settled?.attempts} further frames, max draw ${Math.max(interrupted?.maxMs ?? 0, settled?.maxMs ?? 0)} ms`,
        );
      });
    }

    test("a see-through glyph run covers its overlaps once, on the GPU, the CPU and in a PNG", async ({
      page,
    }) => {
      // One glyph, a disjoint one, then the first again in the same place, at half alpha: covered
      // once, as Figma covers a text layer's overlaps (alpha 128). The CPU and its PNG export laid
      // the masks one over another (192) while the GPU laid them into one image.
      const list = (glyphs: number[], opacity: number) => {
        const writer = new ListWriter(0xffffffff, 1);
        writer.reset();
        writer.glyph(
          1,
          new PathData().moveTo(0, 0).lineTo(16, 0).lineTo(16, 16).lineTo(0, 16).close(),
        );
        writer.set(1, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, 8, 8],
          opacity: 1,
          width: 64,
          height: 48,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "glyphs", scale: 1, glyphs }],
          ops: [
            {
              op: "fill",
              path: 0,
              evenOdd: false,
              paint: { kind: "solid", color: [1, 0, 0, opacity] },
            },
          ],
          coarse: [],
        });
        return [...writer.finish()];
      };
      const cases = [
        list([1, 0, 24, 1, 32, 24, 1, 0, 24], 0.5),
        list([1, 0, 24, 1, 32, 24, 1, 0, 24], 1),
        list([1, 0, 24, 1, 32, 24], 0.5),
      ];
      const root = ROOTS[build];
      await page.route(`${origin}/**`, async (route) => {
        const name = new URL(route.request().url()).pathname.slice(1);
        if (name === "engine.js" || name === "engine_bg.wasm") {
          await route.fulfill({
            body: await readFile(root + name),
            contentType: name.endsWith(".js") ? "text/javascript" : "application/wasm",
          });
        } else {
          await route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
        }
      });
      await page.goto(origin);
      const results = await page.evaluate(async (cases) => {
        const name = "/engine.js";
        const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
        await glue.default({ module_or_path: "/engine_bg.wasm" });
        const out = [];
        const bg = new Float32Array(4);
        for (const [i, bytes] of cases.entries()) {
          const device = await glue.createGpu(null, 0);
          if (!device.ok) throw new Error(device.message);
          const e = new glue.Engine(0, 0);
          try {
            const check = (r: { ok: boolean; message: string; free(): void }) => {
              try {
                if (!r.ok) throw new Error(r.message);
              } finally {
                r.free();
              }
            };
            if (!e.attachGpu || !e.renderGpu || !e.gpuPixels)
              throw new Error("no GPU entry points");
            check(e.apply(new Uint8Array(bytes)));
            check(e.attachGpu(device));
            check(e.renderBand(96, 64, 1, 0, 0, 1, bg, 0, 64));
            const cpu = e.pixels();
            const frame = e.renderGpu(96, 64, 1, 0, 0, 1, bg, false, 0);
            const exact = frame.exact;
            check(frame);
            const gpu = await e.gpuPixels();
            if (!(gpu instanceof Uint8Array)) throw new Error(gpu.message);
            const at = (24 * 96 + 16) * 4;
            let worstAlpha = 0;
            for (let k = 3; k < cpu.length; k += 4)
              worstAlpha = Math.max(worstAlpha, Math.abs((cpu[k] ?? 0) - (gpu[k] ?? 0)));
            let png: number[] | null = null;
            if (i === 0) {
              check(e.pngBegin(96, 64, 1, 0, 0, 1, 64));
              check(e.pngBand(bg));
              const img = await createImageBitmap(
                new Blob([new Uint8Array(e.pngTake()), new Uint8Array(e.pngEnd())], {
                  type: "image/png",
                }),
              );
              const ctx = new OffscreenCanvas(96, 64).getContext("2d");
              if (!ctx) throw new Error("no 2D context");
              ctx.drawImage(img, 0, 0);
              png = Array.from(ctx.getImageData(16, 24, 1, 1).data);
              img.close();
            }
            out.push({
              exact,
              worstAlpha,
              cpu: [...cpu.slice(at, at + 4)],
              gpu: [...gpu.slice(at, at + 4)],
              png,
            });
          } finally {
            e.free();
            device.free();
          }
        }
        return out;
      }, cases);
      expect(results.every((r) => r.exact)).toBe(true);
      for (const r of results) expect(r.worstAlpha, JSON.stringify(r)).toBeLessThanOrEqual(2);
      const [overlap] = results;
      expect(Math.abs((overlap?.gpu[3] ?? 0) - 128)).toBeLessThanOrEqual(1);
      expect(Math.abs((overlap?.cpu[3] ?? 0) - 128)).toBeLessThanOrEqual(1);
      // A PNG is straight (unpremultiplied) red at the run's alpha.
      expect(Math.abs((overlap?.png?.[3] ?? 0) - 128)).toBeLessThanOrEqual(1);
    });
  });
}

for (const build of ["browser", "webgl"] as const) {
  test(`glass scratch budget and moving reader frames (${build})`, async ({ page }) => {
    test.setTimeout(180_000);
    const root = ROOTS[build];
    const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
    const glassScene = (
      base = 0xffffffff,
      revision = 1,
      kind: "glass" | "deep-frost" | "uniform" | "progressive" | "plain" = "glass",
    ) => {
      const w = new ListWriter(base, revision);
      w.reset();
      w.set(1, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, 0, 0],
        opacity: 1,
        width: 512,
        height: 512,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [
          { kind: "rect", w: 512, h: 512, radii: [0, 0, 0, 0], smoothing: 0 },
          {
            kind: "path",
            path: new PathData().moveTo(4, 0).lineTo(5, 0).lineTo(5, 512).lineTo(4, 512).close(),
          },
        ],
        ops: [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.1, 0.4, 0.9, 1] },
          },
          { op: "fill", path: 1, evenOdd: false, paint: { kind: "solid", color: [1, 0, 0, 1] } },
        ],
        coarse: [],
      });
      if (kind !== "plain") {
        w.set(2, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, 64, 64],
          opacity: 1,
          width: 320,
          height: 240,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w: 320, h: 240, radii: [24, 24, 24, 24], smoothing: 0 }],
          ops:
            kind === "glass" || kind === "deep-frost"
              ? [
                  {
                    op: "glass",
                    paths: [0],
                    evenOdd: false,
                    kind: 0,
                    inradius: 120,
                    angle: -45,
                    intensity: 80,
                    refraction: 75,
                    depth: 20,
                    dispersion: 50,
                    frost: kind === "deep-frost" ? 100 : 4,
                    splay: 0,
                    boxRadii: [24, 24, 24, 24],
                    boxSmoothing: [0, 0, 0, 0],
                  },
                ]
              : kind === "uniform"
                ? [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 160 }]
                : [
                    {
                      op: "progressiveBlur",
                      paths: [0],
                      evenOdd: false,
                      startRadius: 2,
                      endRadius: 36,
                      start: [0, 0],
                      end: [1, 1],
                    },
                  ],
          coarse: [],
        });
      }
      return [...w.finish()];
    };

    await page.route(`${origin}/**`, async (route) => {
      const filename = new URL(route.request().url()).pathname.slice(1);
      if (filename === "engine.js" || filename === "engine_bg.wasm") {
        await route.fulfill({
          body: await readFile(root + filename),
          contentType: filename.endsWith(".js") ? "text/javascript" : "application/wasm",
        });
      } else {
        await route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
      }
    });
    await page.goto(origin);

    const res = await page.evaluate(
      async ({ withGlass, deepFrost, uniform, progressive, withoutGlass, expectedBackend }) => {
        const name = "/engine.js";
        const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
        await glue.default({ module_or_path: "/engine_bg.wasm" });
        if (glue.gpuBackend() !== expectedBackend) throw new Error("wrong GPU backend");
        const bg = new Float32Array([1, 1, 1, 1]);
        const width = 513;
        const height = 511;

        const attach = async () => {
          let device = await glue.createGpu(null, 0);
          if (!device.ok && device.code === 12) {
            device.free();
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok) {
            const message = device.message;
            device.free();
            throw new Error(message);
          }
          return device;
        };
        const measure = async (list: number[], mib: number, dpr = 1) => {
          const device = await attach();
          const engine = new glue.Engine(0, 0);
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          try {
            check(engine.setLimit("gpu_bytes", mib << 20));
            check(engine.apply(new Uint8Array(list)));
            if (!engine.attachGpu) throw new Error("no attachGpu");
            check(engine.attachGpu(device));
            const draw = engine.renderGpu?.(width, height, 1, 0, 0, dpr, bg, false, 0);
            if (!draw) throw new Error("no renderGpu");
            const result = { mib, ok: draw.ok, code: draw.code, message: draw.message };
            draw.free();
            return result;
          } finally {
            engine.free();
            device.free();
          }
        };
        const budgets = {
          plain: await measure(withoutGlass, 21),
          plainDpr2: await measure(withoutGlass, 21, 2),
          // Thick frost at DPR 4 exceeds the tile halo. The whole-frame target
          // fits at 21 MiB, leaving the glass mask itself to exercise admission.
          glassLimited: await measure(deepFrost, 21, 4),
          glassFits: await measure(deepFrost, 128, 4),
          // Radius 160 at DPR 2 exceeds the tile halo so whole-frame reader
          // admission is observed directly instead of retrying on tiles. Both
          // the frame target (plainDpr2) and shape mask fit at 21 MiB, leaving
          // the fused backdrop Gaussian working textures to refuse admission.
          uniformLimited: await measure(uniform, 21, 2),
          uniformFits: await measure(uniform, 24, 2),
          progressiveLimited: await measure(progressive, 22),
          progressiveFits: await measure(progressive, 28),
        };

        // 2. Normal budget: moving frame draws analytic coarse glass (reads > 0), settles to exact,
        // then switching to a readerless list evicts scratch and renders cleanly.
        const dev = await attach();
        const e = new glue.Engine(0, 0);
        try {
          e.apply(new Uint8Array(withGlass)).free();
          e.attachGpu?.(dev).free();
          const moving = e.renderGpu?.(width, height, 1, 0, 0, 1, bg, true, 0);
          if (!moving) throw new Error("no renderGpu");
          const movingInfo = { ok: moving.ok, exact: moving.exact, reads: moving.reads };
          moving.free();
          const movingPx = await e.gpuPixels?.();
          if (!(movingPx instanceof Uint8Array)) throw new Error("moving gpuPixels failed");
          const cAt = (180 * width + 200) * 4;
          const accentAt = (180 * width + 4) * 4;
          const movingCentre = [...movingPx.subarray(cAt, cAt + 4)];

          const settled = e.renderGpu?.(width, height, 1, 0, 0, 1, bg, false, 0);
          if (!settled) throw new Error("no renderGpu");
          const settledInfo = { ok: settled.ok, exact: settled.exact, reads: settled.reads };
          settled.free();
          const settledPx = await e.gpuPixels?.();
          if (!(settledPx instanceof Uint8Array)) throw new Error("settled gpuPixels failed");

          const pan = (x: number) => {
            // Both moving cameras remain inside the same tile at 800%.
            const draw = e.renderGpu?.(160, 96, 8, x, -548, 1, bg, true, 80, true);
            if (!draw) throw new Error("no renderGpu");
            const stats = { drawn: draw.tiles_drawn, held: draw.held };
            if (!draw.ok) {
              const message = draw.message;
              draw.free();
              throw new Error(message);
            }
            draw.free();
            return stats;
          };
          pan(-548); // Change zoom and stop on the new tile grid.
          await e.gpuPixels?.();
          const panning = pan(-550);
          await e.gpuPixels?.();
          const reused = pan(-552);
          await e.gpuPixels?.();

          e.apply(new Uint8Array(withoutGlass)).free();
          const plain = e.renderGpu?.(width, height, 1, 0, 0, 1, bg, false, 0);
          if (!plain) throw new Error("no renderGpu");
          const plainInfo = { ok: plain.ok, exact: plain.exact, reads: plain.reads };
          plain.free();
          const plainPx = await e.gpuPixels?.();
          if (!(plainPx instanceof Uint8Array)) throw new Error("plain gpuPixels failed");
          const plainCentre = [...plainPx.subarray(cAt, cAt + 4)];

          return {
            budgets,
            movingInfo,
            movingCentre,
            movingPixelCount: movingPx.length / 4,
            movingAccent: movingPx[accentAt] ?? 0,
            settledAccent: settledPx[accentAt] ?? 0,
            settledInfo,
            panning,
            reused,
            plainInfo,
            plainCentre,
          };
        } finally {
          e.free();
          dev.free();
        }
      },
      {
        withGlass: glassScene(),
        deepFrost: glassScene(0xffffffff, 1, "deep-frost"),
        uniform: glassScene(0xffffffff, 1, "uniform"),
        progressive: glassScene(0xffffffff, 1, "progressive"),
        withoutGlass: glassScene(0xffffffff, 2, "plain"),
        expectedBackend,
      },
    );

    expect(res.budgets.plain.ok).toBe(true);
    expect(res.budgets.plainDpr2.ok).toBe(true);
    expect(res.budgets.glassLimited).toMatchObject({ ok: false, code: 4 });
    expect(res.budgets.glassLimited.message).toContain("reader mask");
    expect(res.budgets.glassFits.ok).toBe(true);
    expect(res.budgets.uniformLimited).toMatchObject({ ok: false, code: 4 });
    expect(res.budgets.uniformLimited.message).toContain("backdrop Gaussian working textures");
    expect(res.budgets.uniformFits.ok).toBe(true);
    expect(res.budgets.progressiveLimited).toMatchObject({ ok: false, code: 4 });
    expect(res.budgets.progressiveLimited.message).toContain("reader blur_out");
    expect(res.budgets.progressiveFits.ok).toBe(true);
    expect(res.movingInfo).toMatchObject({ ok: true, exact: false });
    expect(res.movingPixelCount).toBe(513 * 511);
    expect(res.movingAccent).toBe(255);
    expect(res.settledAccent).toBe(255);
    expect(res.movingInfo.reads).toBeGreaterThan(0);
    expect(res.movingCentre[3]).toBe(255);
    expect(res.settledInfo).toEqual({ ok: true, exact: true, reads: expect.any(Number) });
    expect(res.settledInfo.reads).toBeGreaterThan(0);
    expect(res.panning).toEqual({ drawn: 1, held: 1 });
    expect(res.reused).toEqual({ drawn: 0, held: 1 });
    expect(res.plainInfo).toEqual({ ok: true, exact: true, reads: 0 });
    expect(res.plainCentre[2]).toBeGreaterThan(200);
  });
}

for (const build of ["browser", "webgl"] as const) {
  test(`reader fallback samples the same backdrop beyond the view edge (${build})`, async ({
    page,
  }) => {
    const list = new ListWriter(0xffffffff, 1);
    list.reset();
    const paint = (id: number, x: number, width: number, color: [number, number, number, number]) =>
      list.set(id, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, x, 0],
        opacity: 1,
        width,
        height: 224,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: width, h: 224, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
        coarse: [],
      });
    paint(1, 0, 80, [1, 0.2, 0.1, 1]);
    paint(2, 80, 304, [0, 0.1, 1, 1]);
    list.set(3, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 60, 32],
      opacity: 1,
      width: 156,
      height: 160,
      coarseBelow: 0,
      reach: 128,
      unsupported: 0,
      paths: [{ kind: "rect", w: 156, h: 160, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 48 }],
      coarse: [],
    });
    const frame: Frame = {
      camera: [1, -80, 0, 1],
      size: [224, 224],
      pixel: [4, 110],
      moving: false,
      budget: 200,
      editorViewport: true,
    };
    const bytes = [...list.finish()];
    const [, tiled] = await sample(page, bytes, [frame, frame], undefined, build);
    const [moving, whole, crop] = await sample(
      page,
      bytes,
      [
        { ...frame, budget: 0, moving: true },
        { ...frame, budget: 0 },
        { ...frame, budget: 0, editorViewport: false },
      ],
      undefined,
      build,
    );
    expect(moving?.exact).toBe(false);
    expect(moving?.pixel[0]).toBeGreaterThan(40);
    expect(tiled?.exact).toBe(true);
    expect(whole?.exact).toBe(true);
    expect(tiled?.pixel[0]).toBeGreaterThan(40);
    expect(whole?.pixel).toEqual(tiled?.pixel);
    expect(crop?.exact).toBe(true);
    expect(crop?.pixel[0]).toBeLessThanOrEqual(1);
  });
}

for (const build of ["browser", "webgl"] as const) {
  test(`wide progressive and isolated backdrop blur keep device pixels (${build})`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const list = new ListWriter(0xffffffff, 1);
    list.reset();
    let id = 1;
    const rect = (
      parent: number,
      x: number,
      width: number,
      ops: WireRecord["ops"],
      flags = 0,
      opacity = 1,
    ) => {
      const key = id++;
      list.set(key, parent, {
        flags,
        transform: [1, 0, 0, 1, x, 0],
        opacity,
        width,
        height: 200,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: width, h: 200, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops,
        coarse: [],
      });
      return key;
    };
    const fill = (color: readonly [number, number, number, number]): WireRecord["ops"] => [
      { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
    ];
    rect(ROOT, 0, 1_200, fill([1, 0, 0, 1]));
    for (const [offset, isolated, progressive] of [
      [0, false, true],
      [500, true, false],
      [1_000, true, true],
    ] as const) {
      const parent = isolated
        ? rect(ROOT, offset, 200, [{ op: "children" }], FLAG.isolate, 0.75)
        : ROOT;
      const x = isolated ? 0 : offset;
      rect(parent, x, 200, fill([1, 1, 1, 1]));
      rect(parent, x, 100, fill([0, 0, 0, 1]));
      rect(
        parent,
        x,
        200,
        progressive
          ? [
              {
                op: "progressiveBlur",
                paths: [0],
                evenOdd: false,
                startRadius: 0,
                endRadius: 40,
                start: [0, 0.25],
                end: [0, 0.75],
              },
            ]
          : [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 40 }],
      );
    }

    const frame = (x: number, y: number, pixelX = 320, zoom = 100): Frame => ({
      camera: [zoom, 160 - x * zoom, 96 - y * zoom, 2],
      size: [640, 384],
      pixel: [pixelX, 192],
      moving: false,
      budget: 0,
      editorViewport: true,
    });
    const points = await sample(
      page,
      [...list.finish()],
      [
        frame(100, 25, 319),
        frame(100, 25),
        frame(100, 125),
        frame(600, 125),
        frame(1_100, 125, 320, 256),
      ],
      undefined,
      build,
    );
    expect(points.map((point) => point.bytes)).toEqual(Array(5).fill(640 * 384 * 4));
    expect(points[0]?.pixel).toEqual([0, 0, 0, 255]);
    expect(points[1]?.pixel).toEqual([255, 255, 255, 255]);
    for (const [point, reference] of [
      [points[2], [128, 128, 128, 255]],
      [points[3], [160, 96, 96, 255]],
      [points[4], [160, 96, 96, 255]],
    ] as const) {
      expect(point?.pixel).toHaveLength(4);
      for (const [i, channel] of reference.entries())
        expect(
          Math.abs((point?.pixel[i] ?? 0) - channel),
          `pixel ${point?.pixel}`,
        ).toBeLessThanOrEqual(3);
    }
  });
}

for (const build of ["browser", "webgl"] as const) {
  test(`resident image levels rebuild identically on ${build}`, async ({ page }) => {
    const makeList = (revision: number, base: number, x: number) => {
      const list = new ListWriter(base, revision);
      if (base === 0xffffffff) list.reset();
      list.set(1, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, x, 0],
        opacity: 1,
        width: 64,
        height: 64,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 64, h: 64, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops: [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "image",
              image: 1,
              matrix: [64, 0, 0, 64, 0, 0],
              tile: false,
              opacity: 1,
            },
          },
        ],
        coarse: [],
      });
      return [...list.finish()];
    };
    await page.route(`${origin}/**`, async (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name === "engine.js" || name === "engine_bg.wasm") {
        await route.fulfill({
          body: await readFile(ROOTS[build] + name),
          contentType: name.endsWith(".js") ? "text/javascript" : "application/wasm",
        });
      } else {
        await route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
      }
    });
    await page.goto(origin);
    const result = await page.evaluate(
      async ({ initial, patch, fresh }) => {
        const name = "/engine.js";
        const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
        await glue.default({ module_or_path: "/engine_bg.wasm" });
        const engine = new glue.Engine(0, 0);
        const checked = (outcome: { ok: boolean; message: string; free(): void }) => {
          const { ok, message } = outcome;
          outcome.free();
          if (!ok) throw new Error(message);
        };
        const device = await glue.createGpu(null, 0);
        const canvas = new OffscreenCanvas(64, 64);
        const ctx = canvas.getContext("2d");
        if (
          !ctx ||
          !engine.attachGpu ||
          !engine.putGpuImageLevel ||
          !engine.renderGpu ||
          !engine.gpuPixels
        )
          throw new Error("GPU image upload is unavailable");
        ctx.fillStyle = "rgba(255, 0, 0, 0.5)";
        ctx.fillRect(0, 0, 64, 32);
        ctx.fillStyle = "#0080ff";
        ctx.fillRect(0, 32, 64, 32);
        const rgba = new Uint8Array(ctx.getImageData(0, 0, 64, 64).data.buffer);
        const bitmap = await createImageBitmap(canvas, { premultiplyAlpha: "premultiply" });
        const bg = new Float32Array(4);
        const equal = (a: Uint8Array, b: Uint8Array) =>
          a.length === b.length && a.every((value, i) => value === b[i]);
        let drawnTiles = 0;
        const drawGpu = async () => {
          const outcome = engine.renderGpu?.(96, 64, 1, 0, 0, 1, bg, false, 0);
          if (!outcome) throw new Error("GPU drawing is unavailable");
          drawnTiles = outcome.tiles_drawn;
          checked(outcome);
          const pixels = await engine.gpuPixels?.();
          if (!(pixels instanceof Uint8Array)) throw new Error(pixels?.message ?? "no GPU pixels");
          return pixels;
        };
        try {
          if (!device.ok) throw new Error(device.message);
          checked(engine.attachGpu(device));
          device.free();
          engine.enableViewImages();
          checked(engine.apply(new Uint8Array(initial)));
          checked(engine.putGpuImageLevel(1, bitmap));
          bitmap.close();
          const heldBeforeCpuUpload = engine.imageBytes;
          checked(engine.putCpuImageLevel(1, 64, 64, rgba));
          const before = await drawGpu();
          const finer = await createImageBitmap(canvas, {
            premultiplyAlpha: "premultiply",
            resizeWidth: 128,
            resizeHeight: 128,
          });
          try {
            checked(engine.putGpuImageLevel(1, finer));
          } finally {
            finer.close();
          }
          const withPrefetch = await drawGpu();
          const prefetchRepainted = drawnTiles;
          checked(engine.dropImageLevel(1, 128));
          checked(engine.apply(new Uint8Array(patch)));
          const patched = await drawGpu();
          checked(engine.apply(new Uint8Array(fresh)));
          const rebuilt = await drawGpu();
          checked(engine.renderCpu(96, 64, 1, 0, 0, 1, bg, true));
          const cpu = engine.pixels();
          checked(engine.dropImageLevel(1, 64));
          engine.clearViewCaches();
          await drawGpu();
          const restored = await createImageBitmap(canvas, { premultiplyAlpha: "premultiply" });
          try {
            checked(engine.putGpuImageLevel(1, restored));
          } finally {
            restored.close();
          }
          const afterPressure = await drawGpu();
          return {
            heldBeforeCpuUpload,
            prefetchRepainted,
            prefetchChanged: !equal(before, withPrefetch),
            moved: !equal(before, patched),
            freshMatches: equal(patched, rebuilt) && equal(rebuilt, afterPressure),
            top: [...rebuilt.subarray((16 * 96 + 32) * 4, (16 * 96 + 32) * 4 + 4)],
            bottom: [...rebuilt.subarray((48 * 96 + 32) * 4, (48 * 96 + 32) * 4 + 4)],
            maxDelta: rebuilt.reduce(
              (max, value, i) => Math.max(max, Math.abs(value - (cpu[i] ?? 0))),
              0,
            ),
          };
        } finally {
          bitmap.close();
          engine.free();
        }
      },
      {
        initial: makeList(1, 0xffffffff, 0),
        patch: makeList(2, 1, 16),
        fresh: makeList(3, 0xffffffff, 16),
      },
    );
    expect(result.heldBeforeCpuUpload).toBe(0);
    expect(result.prefetchRepainted).toBe(0);
    expect(result.prefetchChanged).toBe(false);
    expect(result.moved).toBe(true);
    expect(result.freshMatches).toBe(true);
    expect(result.top).toEqual([255, 0, 0, 128]);
    expect(result.bottom).toEqual([0, 128, 255, 255]);
    expect(result.maxDelta).toBeLessThanOrEqual(1);
  });
}

for (const build of ["browser", "webgl"] as const) {
  test(`inner shadow inversion matches uninverted blur byte-for-byte (${build})`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const root = ROOTS[build];
    const expectedBackend = build === "webgl" ? "webgl2" : "webgpu";
    const width = 640;
    const height = 448;

    type InnerCase = {
      name: "canonical" | "direct" | "pyramid" | "reduced";
      w: number;
      h: number;
      radii: [number, number, number, number];
      smoothing: number;
      blur: number;
      count: number;
    };
    const cases: InnerCase[] = [
      {
        name: "canonical",
        w: 184,
        h: 125,
        radii: [13, 13, 13, 13],
        smoothing: 0,
        blur: 14,
        count: 2,
      },
      {
        name: "direct",
        w: 184,
        h: 125,
        radii: [4, 30, 13, 40],
        smoothing: 0.6,
        blur: 14,
        count: 2,
      },
      {
        name: "pyramid",
        w: 184,
        h: 125,
        radii: [4, 30, 13, 40],
        smoothing: 0.6,
        blur: 30,
        count: 2,
      },
      {
        name: "reduced",
        w: 560,
        h: 370,
        radii: [4, 30, 13, 40],
        smoothing: 0.6,
        blur: 125,
        count: 1,
      },
    ];

    const buildLists = (c: InnerCase) => {
      const make = (mode: "shape" | "inner" | "drop") => {
        const w = new ListWriter(0xffffffff, 1);
        w.reset();
        let nextId = 0;
        const paths: WireRecord["paths"] = [
          { kind: "rect", w: c.w, h: c.h, radii: c.radii, smoothing: c.smoothing },
        ];
        for (let i = 0; i < c.count; i++) {
          const x = 12.25 + i * 205;
          const y = 21.5 + i * 72;
          if (mode === "drop") {
            const parentId = ++nextId;
            w.set(parentId, ROOT, {
              flags: 0,
              opacity: 1,
              transform: [1, 0, 0, 1, x, y],
              width: c.w,
              height: c.h,
              coarseBelow: 0,
              reach: 0,
              unsupported: 0,
              paths,
              ops: [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
              coarse: [],
            });
            w.set(++nextId, parentId, {
              flags: 0,
              opacity: 1,
              transform: [1, 0, 0, 1, 0, 0],
              width: c.w,
              height: c.h,
              coarseBelow: 0,
              reach: 0,
              unsupported: 0,
              paths,
              ops: [
                {
                  op: "dropShadow",
                  paths: [0],
                  evenOdd: false,
                  dx: 8.5,
                  dy: -4.75,
                  blur: c.blur,
                  color: [1, 1, 1, 1],
                  blend: 0,
                },
              ],
              coarse: [],
            });
          } else {
            w.set(++nextId, ROOT, {
              flags: 0,
              opacity: 1,
              transform: [1, 0, 0, 1, x, y],
              width: c.w,
              height: c.h,
              coarseBelow: 0,
              reach: 0,
              unsupported: 0,
              paths,
              ops:
                mode === "shape"
                  ? [
                      {
                        op: "fill",
                        path: 0,
                        evenOdd: false,
                        paint: { kind: "solid", color: [1, 1, 1, 1] },
                      },
                    ]
                  : [
                      {
                        op: "innerShadow",
                        shape: 0,
                        hole: 0,
                        evenOdd: false,
                        dx: 8.5,
                        dy: -4.75,
                        blur: c.blur,
                        color: [1, 1, 1, 1],
                        blend: 0,
                      },
                    ],
              coarse: [],
            });
          }
        }
        return [...w.finish()];
      };
      return {
        name: c.name,
        shape: make("shape"),
        inner: make("inner"),
        drop: make("drop"),
      };
    };

    await page.route(`${origin}/**`, async (route) => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name === "engine.js" || name === "engine_bg.wasm") {
        await route.fulfill({
          body: await readFile(root + name),
          contentType: name.endsWith(".js") ? "text/javascript" : "application/wasm",
        });
      } else {
        await route.fulfill({ body: "<!doctype html>", contentType: "text/html" });
      }
    });
    await page.goto(origin);

    const results = await page.evaluate(
      async ({ scenes, width, height, expectedBackend }) => {
        const mod = "/engine.js";
        const glue = (await import(mod)) as typeof import("@drawpane/engine/browser-glue");
        await glue.default({ module_or_path: "/engine_bg.wasm" });
        if (glue.gpuBackend() !== expectedBackend) throw new Error("wrong GPU backend");
        const check = (out: { ok: boolean; message: string; free(): void } | undefined) => {
          if (!out) throw new Error("missing GPU API");
          const { ok, message } = out;
          out.free();
          if (!ok) throw new Error(message);
        };
        const black = new Float32Array([0, 0, 0, 1]);
        const render = async (list: number[]) => {
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok) {
            const msg = device.message;
            device.free();
            throw new Error(msg);
          }
          const engine = new glue.Engine(0, 0);
          try {
            check(engine.attachGpu?.(device));
            check(engine.apply(new Uint8Array(list)));
            const draw = engine.renderGpu?.(width, height, 1, 0, 0, 1, black, false, 0);
            if (!draw) throw new Error("no renderGpu");
            const shadowHits = draw.shadow_hits;
            const shadowOps = draw.shadow_ops;
            check(draw);
            const pixels = await engine.gpuPixels?.();
            if (!(pixels instanceof Uint8Array)) throw new Error("gpuPixels failed");
            return { pixels, shadowHits, shadowOps };
          } finally {
            engine.free();
            device.free();
          }
        };

        const summary = [];
        for (const s of scenes) {
          const shape = await render(s.shape);
          const inner = await render(s.inner);
          const drop = await render(s.drop);
          let interior = 0;
          let graded = 0;
          let diffCount = 0;
          let maxDiff = 0;
          for (let i = 0; i < shape.pixels.length; i += 4) {
            if (shape.pixels[i] !== 255) continue;
            interior++;
            const iv = inner.pixels[i] ?? 0;
            const dv = drop.pixels[i] ?? 0;
            if (iv > 0 && iv < 255) graded++;
            const err = Math.abs(iv + dv - 255);
            if (err > 0) {
              diffCount++;
              if (err > maxDiff) maxDiff = err;
            }
          }
          summary.push({
            name: s.name,
            interior,
            graded,
            diffCount,
            maxDiff,
            innerHits: inner.shadowHits,
            innerOps: inner.shadowOps,
          });
        }
        return summary;
      },
      { scenes: cases.map(buildLists), width, height, expectedBackend },
    );

    for (const row of results) {
      expect(row.interior).toBeGreaterThan(10_000);
      expect(row.graded).toBeGreaterThan(1_000);
      if (row.name === "canonical") {
        expect(row.innerHits).toBeGreaterThanOrEqual(1);
        expect(row.diffCount).toBe(0);
      } else if (row.name === "direct" || row.name === "pyramid") {
        expect(row.innerHits).toBe(0);
        expect(row.diffCount).toBe(0);
      } else {
        // Reduced shadows invert after bilinear upsampling in shadow.wgsl::fs_upsample_mask.
        expect(row.innerHits).toBe(0);
        expect(row.maxDiff).toBeLessThanOrEqual(1);
      }
    }
  });
}

const SCOPE_CLIP_COUNTER = GPU_RENDER_KINDS.indexOf("scopeClip");
const BLUR_CLIP_COUNTER = GPU_RENDER_KINDS.indexOf("blurClip");
const READER_CLIP_COUNTER = GPU_RENDER_KINDS.indexOf("readerClip");
const SCOPES_COUNTER = GPU_RENDER_KINDS.length + GPU_FLUSH_CAUSES.length;
const PAUSES_COUNTER = GPU_RENDER_KINDS.length + GPU_FLUSH_CAUSES.length + 3;

function hwBlendWarmupLists(): number[][] {
  const modes = [
    BLEND.multiply,
    BLEND.screen,
    BLEND["linear-dodge"],
    BLEND["linear-burn"],
  ] as const;
  return modes.map((blend, i) => {
    const w = new ListWriter(0xffffffff, i + 1);
    w.reset();
    w.set(1, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, 0, 0],
      opacity: 1,
      width: 16,
      height: 16,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: 16, h: 16, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.5, 0.4, 0.3, 0.7], blend },
        },
      ],
      coarse: [],
    });
    return [...w.finish()];
  });
}

function hwBlendShowcaseScene(base = 0xffffffff, revision = 10, shiftX = 0, offsetX = 0): number[] {
  const list = new ListWriter(base, revision);
  if (base === 0xffffffff) list.reset();
  let nextId = 1;
  const rect = (
    parent: number,
    x: number,
    y: number,
    w: number,
    h: number,
    ops: WireRecord["ops"],
    opts?: {
      flags?: number;
      blend?: number;
      opacity?: number;
      radii?: readonly [number, number, number, number];
      reach?: number;
      id?: number;
    },
  ) => {
    const id = opts?.id ?? nextId++;
    const tx = parent === ROOT ? x + offsetX : x;
    list.set(id, parent, {
      flags: opts?.flags ?? 0,
      transform: [1, 0, 0, 1, tx, y],
      opacity: opts?.opacity ?? 1,
      width: w,
      height: h,
      coarseBelow: 0,
      reach: opts?.reach ?? 0,
      unsupported: 0,
      paths: [
        {
          kind: "rect",
          w,
          h,
          radii: opts?.radii ?? [0, 0, 0, 0],
          smoothing: 0,
        },
      ],
      ops,
      coarse: [],
      ...(opts?.blend !== undefined ? { blend: opts.blend } : {}),
    });
    return id;
  };

  // Varied opaque backdrop stripes covering [384..640, 64..256] (straddling the x=512 tile seam).
  const stripes: readonly [number, number, readonly [number, number, number, number]][] = [
    [384, 64, [0.2, 0.4, 0.8, 1]],
    [448, 64, [0.95, 128 / 255, 10 / 255, 1]],
    [512, 64, [127 / 255, 64 / 255, 200 / 255, 1]],
    [576, 64, [1, 0.5, 0, 1]],
  ];
  for (const [x, w, color] of stripes) {
    rect(ROOT, x, 64, w, 192, [
      { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
    ]);
  }

  // Row 1 (y=68..106): Direct blended fills across all 4 HW modes with full and partial alpha,
  // spanning backdrop stripes and crossing the x=512 tile boundary.
  const fourModes = [
    BLEND.multiply,
    BLEND.screen,
    BLEND["linear-dodge"],
    BLEND["linear-burn"],
  ] as const;
  const directAlphas = [1, 0.5, 0.37, 0.75] as const;
  for (const [m, blend] of fourModes.entries()) {
    const alpha = directAlphas[m] ?? 0.5;
    rect(ROOT, 392 + m * 58, 68, 56, 38, [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: {
          kind: "solid",
          color: [(m * 53 + 47) / 255, (m * 71 + 61) / 255, (m * 43 + 31) / 255, alpha],
          blend,
        },
      },
    ]);
  }

  // Row 2 (y=112..152): Layer-blended leaves under AA-rect and rounded-rect clips. Each leaf
  // overhangs its clip edges so offscreen isolation rasterizes `scopeClip` masks while the HW path
  // clips inside Vello's strip pass with zero `scopeClip` renders.
  const aaClip = rect(ROOT, 392, 112, 112, 40, [
    { op: "clip", path: 0, evenOdd: false },
    { op: "children" },
    { op: "unclip" },
  ]);
  const roundClip = rect(
    ROOT,
    516,
    112,
    116,
    40,
    [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
    { radii: [14, 14, 14, 14] },
  );
  rect(
    aaClip,
    -8,
    -8,
    60,
    56,
    [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "solid", color: [0.35, 0.75, 0.5, 0.65] },
      },
    ],
    { flags: FLAG.blend, blend: BLEND.multiply },
  );
  rect(
    aaClip,
    60,
    -8,
    60,
    56,
    [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "solid", color: [0.85, 0.45, 0.3, 0.75] },
      },
    ],
    { flags: FLAG.blend, blend: BLEND.screen },
  );
  rect(
    roundClip,
    -10,
    -10,
    66,
    60,
    [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "solid", color: [0.75, 0.3, 0.55, 0.8] },
      },
    ],
    { flags: FLAG.blend, blend: BLEND["linear-dodge"] },
  );
  rect(
    roundClip,
    62,
    -10,
    66,
    60,
    [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "solid", color: [0.4, 0.65, 0.8, 0.55] },
      },
    ],
    { flags: FLAG.blend, blend: BLEND["linear-burn"] },
  );

  // Row 3 (straddling x=512): Disjoint-child blended frame moved by transform patch.
  const disjointFrameId = 900;
  const disjoint = rect(ROOT, 462 + shiftX, 158, 100, 36, [{ op: "children" }], {
    id: disjointFrameId,
    flags: FLAG.blend,
    blend: BLEND["linear-burn"],
  });
  rect(disjoint, 2, 4, 42, 28, [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0.6, 0.3, 0.2, 0.7] } },
  ]);
  rect(disjoint, 54, 4, 42, 28, [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0.2, 0.5, 0.8, 0.85] } },
  ]);

  // Row 4 (y=200..248): Blended stroke, zero-blur drop/inner shadows, and an opaque normal
  // occluder over a HW-blended rect (verifies painter's-order depth testing).
  rect(
    ROOT,
    394,
    202,
    48,
    40,
    [
      {
        op: "stroke",
        path: 0,
        style: { width: 6, join: JOIN.round, cap: CAP.round, miter: 4, dashes: [], dashOffset: 0 },
        paint: { kind: "solid", color: [0.8, 0.4, 0.2, 0.75], blend: BLEND["linear-dodge"] },
      },
    ],
    { reach: 8 },
  );
  rect(
    ROOT,
    464,
    202,
    56,
    36,
    [
      {
        op: "dropShadow",
        paths: [0],
        evenOdd: false,
        dx: 4,
        dy: 4,
        blur: 0,
        color: [0, 0, 0, 0.5],
        blend: BLEND["linear-burn"],
      },
      {
        op: "innerShadow",
        shape: 0,
        hole: null,
        evenOdd: false,
        dx: 3,
        dy: 3,
        blur: 0,
        color: [0.9, 0.85, 0.7, 0.5],
        blend: BLEND["linear-dodge"],
      },
    ],
    { reach: 12 },
  );
  rect(ROOT, 548, 200, 76, 44, [
    {
      op: "fill",
      path: 0,
      evenOdd: false,
      paint: { kind: "solid", color: [0.8, 0.2, 0.1, 1], blend: BLEND.multiply },
    },
  ]);
  rect(ROOT, 568, 210, 36, 24, [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0.1, 0.85, 0.3, 1] } },
  ]);

  return [...list.finish()];
}

function hwBlendBlurredShadowsScene(revision = 20, offsetX = 0): number[] {
  const list = new ListWriter(0xffffffff, revision);
  list.reset();
  let nextId = 1;
  const rect = (
    x: number,
    y: number,
    w: number,
    h: number,
    ops: WireRecord["ops"],
    opts?: { radii?: readonly [number, number, number, number]; reach?: number },
  ) => {
    const id = nextId++;
    list.set(id, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, x + offsetX, y],
      opacity: 1,
      width: w,
      height: h,
      coarseBelow: 0,
      reach: opts?.reach ?? 0,
      unsupported: 0,
      paths: [
        {
          kind: "rect",
          w,
          h,
          radii: opts?.radii ?? [0, 0, 0, 0],
          smoothing: 0,
        },
      ],
      ops,
      coarse: [],
    });
  };
  const stripes: readonly [number, number, readonly [number, number, number, number]][] = [
    [384, 64, [0.2, 0.4, 0.8, 1]],
    [448, 64, [0.95, 128 / 255, 10 / 255, 1]],
    [512, 64, [127 / 255, 64 / 255, 200 / 255, 1]],
    [576, 64, [1, 0.5, 0, 1]],
  ];
  for (const [x, w, color] of stripes) {
    rect(x, 64, w, 192, [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }]);
  }
  // Rounded-rect zero-blur linear-dodge inner shadow (exercises AA corner coverage).
  rect(
    396,
    80,
    56,
    36,
    [
      {
        op: "innerShadow",
        shape: 0,
        hole: null,
        evenOdd: false,
        dx: 3,
        dy: 3,
        blur: 0,
        color: [0.9, 0.85, 0.7, 0.5],
        blend: BLEND["linear-dodge"],
      },
    ],
    { radii: [10, 10, 10, 10], reach: 12 },
  );
  // Blurred linear-burn drop shadow straddling the x=512 tile seam.
  rect(
    484,
    80,
    56,
    36,
    [
      {
        op: "dropShadow",
        paths: [0],
        evenOdd: false,
        dx: 0,
        dy: 6,
        blur: 6,
        color: [0, 0, 0, 0.45],
        blend: BLEND["linear-burn"],
      },
    ],
    { radii: [10, 10, 10, 10], reach: 24 },
  );
  // Blurred linear-burn inner shadow.
  rect(
    396,
    152,
    60,
    40,
    [
      {
        op: "innerShadow",
        shape: 0,
        hole: null,
        evenOdd: false,
        dx: -2,
        dy: -2,
        blur: 5,
        color: [0, 0, 0, 0.4],
        blend: BLEND["linear-burn"],
      },
    ],
    { radii: [10, 10, 10, 10], reach: 16 },
  );
  // Blurred linear-dodge inner shadow.
  rect(
    480,
    152,
    60,
    40,
    [
      {
        op: "innerShadow",
        shape: 0,
        hole: null,
        evenOdd: false,
        dx: 2,
        dy: 2,
        blur: 4,
        color: [0.9, 0.85, 0.7, 0.5],
        blend: BLEND["linear-dodge"],
      },
    ],
    { radii: [10, 10, 10, 10], reach: 16 },
  );
  // Pixel-aligned solid linear-dodge and linear-burn fills (exact 0-byte match against CPU and
  // offscreen across all drivers).
  rect(556, 80, 20, 24, [
    {
      op: "fill",
      path: 0,
      evenOdd: false,
      paint: { kind: "solid", color: [0.4, 0.6, 0.3, 0.7], blend: BLEND["linear-dodge"] },
    },
  ]);
  rect(584, 80, 24, 24, [
    {
      op: "fill",
      path: 0,
      evenOdd: false,
      paint: { kind: "solid", color: [0.6, 0.4, 0.2, 0.7], blend: BLEND["linear-burn"] },
    },
  ]);
  // Boundary multiply case: s8=230 * b8=127 / 255 = 114.549 -> 115 on CPU; GPU fixed-function
  // and offscreen rounding can differ by 1 level depending on driver (e.g. Chrome vs Firefox GL).
  rect(556, 152, 56, 40, [
    {
      op: "fill",
      path: 0,
      evenOdd: false,
      paint: { kind: "solid", color: [0.9, 0.2, 0.1, 1], blend: BLEND.multiply },
    },
  ]);
  return [...list.finish()];
}

function hwBlendGlyphScene(
  blend: number,
  kind: "uniform" | "mixed",
  revision: number,
  offsetX = 0,
): number[] {
  const list = new ListWriter(0xffffffff, revision);
  list.reset();
  // Curved arch glyph (24x28) so quantized 1/8-px masks and unquantized outlines differ clearly
  // if a run ever splits mask-vs-outline across a tile seam.
  const smallGlyph = new PathData()
    .moveTo(2, 0)
    .lineTo(22, 0)
    .quadTo(24, 14, 18, 28)
    .lineTo(6, 28)
    .quadTo(0, 14, 2, 0)
    .close();
  // Oversize glyph (> 160 px glyph_mask_side) that must be outlined.
  const tallGlyph = new PathData()
    .moveTo(2, 0)
    .lineTo(22, 0)
    .quadTo(24, 102, 18, 204)
    .lineTo(6, 204)
    .quadTo(0, 102, 2, 0)
    .close();
  list.glyph(1, smallGlyph);
  list.glyph(2, tallGlyph);

  // Opaque varied backdrop straddling x=512 (shifted by offsetX).
  const stripes: readonly [number, number, readonly [number, number, number, number]][] = [
    [384, 128, [0.22, 0.48, 0.78, 1]],
    [512, 128, [0.86, 0.54, 0.28, 1]],
  ];
  let id = 1;
  for (const [x, w, color] of stripes) {
    list.set(id++, ROOT, {
      flags: 0,
      transform: [1, 0, 0, 1, x + offsetX, 32],
      opacity: 1,
      width: w,
      height: 280,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w, h: 280, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
      coarse: [],
    });
  }

  // Non-overlapping glyph run straddling x=512 at fractional coordinates.
  // In "mixed" mode, glyph 1 straddles x=512 while oversize glyph 2 sits strictly in tile x>=512.
  const glyphs =
    kind === "mixed" ? [1, 500.3, 270.4, 2, 560.3, 270.4] : [1, 500.3, 180.4, 1, 540.3, 180.4];
  list.set(id++, ROOT, {
    flags: 0,
    transform: [1, 0, 0, 1, offsetX, 0],
    opacity: 1,
    width: 640,
    height: 312,
    coarseBelow: 0,
    reach: 0,
    unsupported: 0,
    paths: [{ kind: "glyphs", scale: 1, glyphs }],
    ops: [
      {
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: { kind: "solid", color: [0.35, 0.65, 0.45, 0.8], blend },
      },
    ],
    coarse: [],
  });
  return [...list.finish()];
}

function hwBlendDualPlaneScene(includeBlends = true, revision = 1, offsetX = 0): number[] {
  const list = new ListWriter(0xffffffff, revision);
  list.reset();
  let nextId = 1;
  const setRect = (
    parent: number,
    x: number,
    y: number,
    w: number,
    h: number,
    ops: WireRecord["ops"],
    radii: readonly [number, number, number, number] = [0, 0, 0, 0],
  ) => {
    const id = nextId++;
    const tx = parent === ROOT ? x + offsetX : x;
    list.set(id, parent, {
      flags: 0,
      transform: [1, 0, 0, 1, tx, y],
      opacity: 1,
      width: w,
      height: h,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w, h, radii, smoothing: 0 }],
      ops,
      coarse: [],
    });
    return id;
  };
  const glassOp = (): WireRecord["ops"] => [
    {
      op: "glass",
      paths: [0],
      evenOdd: false,
      kind: 0,
      inradius: 36,
      angle: -45,
      intensity: 60,
      refraction: 50,
      depth: 14,
      dispersion: 20,
      frost: 4,
      splay: 0,
      boxRadii: [14, 14, 14, 14],
      boxSmoothing: [0, 0, 0, 0],
    },
  ];
  // Opaque striped backdrop.
  setRect(ROOT, 0, 0, 160, 256, [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0.22, 0.44, 0.82, 1] } },
  ]);
  setRect(ROOT, 160, 0, 160, 256, [
    { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0.88, 0.56, 0.24, 1] } },
  ]);
  // Lens 1 enables dual-plane tracking (main + backdrop) on the tile.
  setRect(ROOT, 12, 16, 100, 80, glassOp(), [14, 14, 14, 14]);
  if (includeBlends) {
    // 4 HW-blended rects drawn while dual-plane is active, positioned under Lens 2.
    const modes = [
      BLEND.multiply,
      BLEND.screen,
      BLEND["linear-dodge"],
      BLEND["linear-burn"],
    ] as const;
    for (const [i, blend] of modes.entries()) {
      setRect(ROOT, 120 + (i % 2) * 86, 20 + Math.floor(i / 2) * 96, 80, 88, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: {
            kind: "solid",
            color: [0.35 + i * 0.15, 0.8 - i * 0.15, 0.45, 0.7],
            blend,
          },
        },
      ]);
    }
  }
  // Lens 2 samples the backdrop written by the dual-plane replay of the 4 HW-blended rects.
  setRect(ROOT, 136, 44, 148, 168, glassOp(), [14, 14, 14, 14]);
  return [...list.finish()];
}

function hwBlendFallbackScenes(
  offsetX = 0,
  baseRev = 1,
  step = 1,
): Record<
  "overlappingSiblings" | "partialLayerOpacity" | "nonHwMode" | "nonOpaqueTarget",
  { list: number[]; size: [number, number]; bg: [number, number, number, number] }
> {
  let nextRev = baseRev;
  const make = (
    buildList: (w: ListWriter) => void,
    size: [number, number],
    bg: [number, number, number, number],
  ) => {
    const w = new ListWriter(0xffffffff, nextRev);
    nextRev += step;
    w.reset();
    buildList(w);
    return { list: [...w.finish()], size, bg };
  };
  const rect = (
    w: ListWriter,
    id: number,
    parent: number,
    x: number,
    y: number,
    width: number,
    height: number,
    ops: WireRecord["ops"],
    opts?: { flags?: number; blend?: number; opacity?: number },
  ) => {
    const tx = parent === ROOT ? x + offsetX : x;
    w.set(id, parent, {
      flags: opts?.flags ?? 0,
      transform: [1, 0, 0, 1, tx, y],
      opacity: opts?.opacity ?? 1,
      width,
      height,
      coarseBelow: 0,
      reach: 0,
      unsupported: 0,
      paths: [{ kind: "rect", w: width, h: height, radii: [0, 0, 0, 0], smoothing: 0 }],
      ops,
      coarse: [],
      ...(opts?.blend !== undefined ? { blend: opts.blend } : {}),
    });
  };
  return {
    overlappingSiblings: make(
      (w) => {
        rect(w, 1, ROOT, 0, 0, 640, 256, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.7, 0.55, 0.4, 1] },
          },
        ]);
        // Overlapping siblings straddling the x=512 tile seam under linear-burn.
        rect(w, 2, ROOT, 460, 40, 120, 160, [{ op: "children" }], {
          flags: FLAG.blend,
          blend: BLEND["linear-burn"],
        });
        rect(w, 3, 2, 0, 0, 80, 120, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.8, 0.2, 0.3, 0.6] },
          },
        ]);
        rect(w, 4, 2, 30, 30, 80, 120, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.2, 0.4, 0.9, 0.6] },
          },
        ]);
      },
      [640, 256],
      [0.2, 0.3, 0.4, 1],
    ),
    partialLayerOpacity: make(
      (w) => {
        rect(w, 1, ROOT, 0, 0, 160, 160, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.6, 0.7, 0.8, 1] },
          },
        ]);
        rect(
          w,
          2,
          ROOT,
          20,
          20,
          120,
          120,
          [
            {
              op: "fill",
              path: 0,
              evenOdd: false,
              paint: { kind: "solid", color: [0.9, 0.3, 0.2, 0.8] },
            },
          ],
          { flags: FLAG.blend, blend: BLEND.multiply, opacity: 0.5 },
        );
      },
      [160, 160],
      [0.1, 0.2, 0.3, 1],
    ),
    nonHwMode: make(
      (w) => {
        rect(w, 1, ROOT, 0, 0, 160, 160, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.3, 0.6, 0.9, 1] },
          },
        ]);
        rect(w, 2, ROOT, 20, 20, 120, 120, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.85, 0.4, 0.15, 0.7], blend: BLEND.luminosity },
          },
        ]);
      },
      [160, 160],
      [0.1, 0.2, 0.3, 1],
    ),
    nonOpaqueTarget: make(
      (w) => {
        rect(w, 1, ROOT, 10, 10, 140, 140, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.4, 0.6, 0.8, 0.6] },
          },
        ]);
        const modes = [
          BLEND.multiply,
          BLEND.screen,
          BLEND["linear-dodge"],
          BLEND["linear-burn"],
        ] as const;
        for (const [i, blend] of modes.entries()) {
          rect(w, 2 + i, ROOT, 20 + (i % 2) * 56, 20 + Math.floor(i / 2) * 56, 48, 48, [
            {
              op: "fill",
              path: 0,
              evenOdd: false,
              paint: { kind: "solid", color: [0.8, 0.3, 0.5, 0.7], blend },
            },
          ]);
        }
      },
      [160, 160],
      [0.2, 0.4, 0.6, 0.5],
    ),
  };
}

for (const build of ["browser", "webgl"] as const) {
  test.describe(`fixed-function hardware blending (${build})`, () => {
    test("matches offscreen isolation across all 4 modes, clips, strokes, zero-blur shadows, tile shifts and patches", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      const patch = new ListWriter(10, 11);
      patch.transform(900, [1, 0, 0, 1, 482, 158]);
      const result = await page.evaluate(
        async ({
          warmups,
          initial,
          shifted,
          tileShiftPx,
          patchBytes,
          fresh,
          expectedBackend,
          scopeClipIdx,
          scopesIdx,
        }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            let firstDiff: { px: number; a: number[]; b: number[] } | null = null;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
                if (!firstDiff) {
                  const p = Math.floor(i / 4) * 4;
                  firstDiff = {
                    px: p / 4,
                    a: [a[p] ?? 0, a[p + 1] ?? 0, a[p + 2] ?? 0, a[p + 3] ?? 0],
                    b: [b[p] ?? 0, b[p + 1] ?? 0, b[p + 2] ?? 0, b[p + 3] ?? 0],
                  };
                }
              }
            }
            return { bytes, maxDelta, firstDiff };
          };
          const diffRect = (
            a: Uint8Array,
            b: Uint8Array,
            width: number,
            x0: number,
            y0: number,
            x1: number,
            y1: number,
          ) => {
            let bytes = 0;
            for (let y = y0; y < y1; y++) {
              for (let x = x0; x < x1; x++) {
                const off = (y * width + x) * 4;
                for (let c = 0; c < 4; c++) {
                  if (a[off + c] !== b[off + c]) bytes++;
                }
              }
            }
            return bytes;
          };
          const open = async () => {
            let device = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
              device.free();
              await new Promise((r) => setTimeout(r, 300));
              device = await glue.createGpu(null, 0);
            }
            if (!device.ok || device.backend !== expectedBackend)
              throw new Error(device.message || `expected ${expectedBackend}`);
            const engine = new glue.Engine(0, 0);
            try {
              if (
                !engine.attachGpu ||
                !engine.renderGpu ||
                !engine.gpuPixels ||
                !engine.gpuCounters ||
                !engine.setGpuHwBlend
              )
                throw new Error("missing GPU entry points");
              check(engine.attachGpu(device));
              // Warm each HW-blend pipeline separately so SwiftShader JIT does not pile four
              // first-time shader compiles into a single 12 s readback window.
              const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
              for (const list of warmups) {
                check(engine.apply(new Uint8Array(list)));
                check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
                const px = await engine.gpuPixels();
                if (!(px instanceof Uint8Array)) throw new Error(px.message);
              }
              engine.clearTiles?.();
              return { engine, device };
            } catch (err) {
              engine.free();
              device.free();
              throw err;
            }
          };
          const draw = async (
            engine: InstanceType<typeof glue.Engine>,
            list: number[] | null,
            hwBlend: boolean,
            camX = -384,
            clearTiles = true,
          ) => {
            if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
              throw new Error("missing GPU entry points");
            engine.setGpuHwBlend?.(hwBlend);
            if (clearTiles) engine.clearTiles?.();
            if (list) check(engine.apply(new Uint8Array(list)));
            const before = engine.gpuCounters();
            const bg = new Float32Array([0.15, 0.25, 0.35, 1]);
            check(engine.renderGpu(256, 192, 1, camX, -64, 1, bg, false, 0, true));
            const pixels = await engine.gpuPixels();
            if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
            const after = engine.gpuCounters();
            return {
              pixels: new Uint8Array(pixels),
              scopes: (after[scopesIdx] ?? 0) - (before[scopesIdx] ?? 0),
              scopeClip: (after[scopeClipIdx] ?? 0) - (before[scopeClipIdx] ?? 0),
            };
          };

          const primary = await open();
          let hwTiled: Awaited<ReturnType<typeof draw>>;
          let offscreenTiled: Awaited<ReturnType<typeof draw>>;
          let hwPatched: Awaited<ReturnType<typeof draw>>;
          let hwShifted: Awaited<ReturnType<typeof draw>>;
          try {
            hwTiled = await draw(primary.engine, initial, true, -384);
            offscreenTiled = await draw(primary.engine, null, false, -384);
            // Warm tiled state at revision 10, then apply the transform patch (revision 11).
            await draw(primary.engine, null, true, -384);
            hwPatched = await draw(primary.engine, patchBytes, true, -384, false);
            // Real tile-shift check: shift content +128 px in page space and camera -128 px so
            // every shape lands at a different offset relative to the 512 px tile grid.
            hwShifted = await draw(primary.engine, shifted, true, -384 - tileShiftPx);
          } finally {
            primary.engine.free();
            primary.device.free();
          }
          const secondary = await open();
          let hwFresh: Awaited<ReturnType<typeof draw>>;
          try {
            hwFresh = await draw(secondary.engine, fresh, true, -384);
          } finally {
            secondary.engine.free();
            secondary.device.free();
          }
          // Row 1 pixel-aligned solid rects for linear-dodge (page x=508..564, y=68..106) and
          // linear-burn (page x=566..622, y=68..106) in viewport-local coordinates (-384, -64).
          const linearDodgeSolidDiff = diffRect(
            hwTiled.pixels,
            offscreenTiled.pixels,
            256,
            124,
            4,
            180,
            42,
          );
          const linearBurnSolidDiff = diffRect(
            hwTiled.pixels,
            offscreenTiled.pixels,
            256,
            182,
            4,
            238,
            42,
          );
          return {
            hwTiled: { scopes: hwTiled.scopes, scopeClip: hwTiled.scopeClip },
            offscreenTiled: { scopes: offscreenTiled.scopes, scopeClip: offscreenTiled.scopeClip },
            hwVsOffscreen: diffStats(hwTiled.pixels, offscreenTiled.pixels),
            linearDodgeSolidDiff,
            linearBurnSolidDiff,
            tileShift: diffStats(hwTiled.pixels, hwShifted.pixels),
            patchedVsFresh: diffStats(hwPatched.pixels, hwFresh.pixels),
          };
        },
        {
          warmups: hwBlendWarmupLists(),
          initial: hwBlendShowcaseScene(0xffffffff, 10, 0, 0),
          shifted: hwBlendShowcaseScene(0xffffffff, 12, 0, tileShiftPx),
          tileShiftPx,
          patchBytes: [...patch.finish()],
          fresh: hwBlendShowcaseScene(0xffffffff, 11, 20, 0),
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopeClipIdx: SCOPE_CLIP_COUNTER,
          scopesIdx: SCOPES_COUNTER,
        },
      );

      expect(result.hwTiled.scopes).toBe(0);
      expect(result.hwTiled.scopeClip).toBe(0);
      expect(result.offscreenTiled.scopes).toBeGreaterThan(0);
      expect(result.offscreenTiled.scopeClip).toBeGreaterThan(0);
      // Pixel-aligned solid linear-dodge and linear-burn match offscreen with 0 differing bytes
      // across every driver; AA edges and multiply/screen stay within 2 levels.
      expect(result.linearDodgeSolidDiff).toBe(0);
      expect(result.linearBurnSolidDiff).toBe(0);
      expect(
        result.hwVsOffscreen.maxDelta,
        JSON.stringify(result.hwVsOffscreen),
      ).toBeLessThanOrEqual(2);
      expect(result.tileShift.bytes, JSON.stringify(result.tileShift)).toBe(0);
      expect(result.patchedVsFresh.bytes, JSON.stringify(result.patchedVsFresh)).toBe(0);
    });

    test("blurred blended shadows and boundary multiply/linear modes match CPU within driver rounding with zero scopes and tile shift consistency", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      const result = await page.evaluate(
        async ({ warmups, list, shiftedList, tileShiftPx, expectedBackend, scopesIdx }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.gpuPixels ||
              !engine.gpuCounters ||
              !engine.setGpuHwBlend
            )
              throw new Error("missing GPU entry points");
            check(engine.attachGpu(device));
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const warmup of warmups) {
              check(engine.apply(new Uint8Array(warmup)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            const bg = new Float32Array([0.15, 0.25, 0.35, 1]);
            const drawGpu = async (srcList: number[] | null, hwBlend: boolean, camX: number) => {
              if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
                throw new Error("missing GPU entry points");
              engine.setGpuHwBlend?.(hwBlend);
              engine.clearTiles?.();
              if (srcList) check(engine.apply(new Uint8Array(srcList)));
              const before = engine.gpuCounters()[scopesIdx] ?? 0;
              check(engine.renderGpu(256, 192, 1, camX, -64, 1, bg, false, 0, true));
              const pixels = await engine.gpuPixels();
              if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
              const after = engine.gpuCounters()[scopesIdx] ?? 0;
              return { pixels: new Uint8Array(pixels), scopes: after - before };
            };
            const hwTiled = await drawGpu(list, true, -384);
            const offscreenTiled = await drawGpu(null, false, -384);
            check(engine.renderCpu(256, 192, 1, -384, -64, 1, bg, true));
            const cpuPixels = new Uint8Array(engine.pixels());
            const hwShifted = await drawGpu(shiftedList, true, -384 - tileShiftPx);

            let tileShiftDiffBytes = 0;
            let offMaxDelta = 0;
            let offSumDelta = 0;
            for (let i = 0; i < hwTiled.pixels.length; i++) {
              if (hwTiled.pixels[i] !== hwShifted.pixels[i]) tileShiftDiffBytes++;
              const d = Math.abs((hwTiled.pixels[i] ?? 0) - (offscreenTiled.pixels[i] ?? 0));
              if (d > offMaxDelta) offMaxDelta = d;
              offSumDelta += d;
            }
            const pickAt = (buf: Uint8Array, lx: number, ly: number) => {
              const off = (ly * 256 + lx) * 4;
              return [buf[off] ?? 0, buf[off + 1] ?? 0, buf[off + 2] ?? 0, buf[off + 3] ?? 0];
            };
            // Boundary multiply rect: page (564, 160) -> local (180, 96).
            // Pixel-aligned solid linear-dodge: page (564, 92) -> local (180, 28).
            // Pixel-aligned solid linear-burn: page (596, 92) -> local (212, 28).
            return {
              hwScopes: hwTiled.scopes,
              offScopes: offscreenTiled.scopes,
              tileShiftDiffBytes,
              offMaxDelta,
              offMeanDelta: offSumDelta / hwTiled.pixels.length,
              hwMultiplyPixel: pickAt(hwTiled.pixels, 180, 96),
              cpuMultiplyPixel: pickAt(cpuPixels, 180, 96),
              hwLinearDodgePixel: pickAt(hwTiled.pixels, 180, 28),
              offLinearDodgePixel: pickAt(offscreenTiled.pixels, 180, 28),
              cpuLinearDodgePixel: pickAt(cpuPixels, 180, 28),
              hwLinearBurnPixel: pickAt(hwTiled.pixels, 212, 28),
              offLinearBurnPixel: pickAt(offscreenTiled.pixels, 212, 28),
              cpuLinearBurnPixel: pickAt(cpuPixels, 212, 28),
            };
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          warmups: hwBlendWarmupLists(),
          list: hwBlendBlurredShadowsScene(20, 0),
          shiftedList: hwBlendBlurredShadowsScene(21, tileShiftPx),
          tileShiftPx,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopesIdx: SCOPES_COUNTER,
        },
      );

      expect(result.hwScopes).toBe(0);
      expect(result.offScopes).toBeGreaterThanOrEqual(7);
      expect(result.tileShiftDiffBytes).toBe(0);
      expect(result.cpuMultiplyPixel).toEqual([115, 13, 20, 255]);
      // Multiply/screen rounding against CPU is driver-dependent (Chrome/WebKit HW matches CPU;
      // Firefox NVIDIA GL rounds off by 1 level); require within 1 level per channel.
      for (let c = 0; c < 4; c++) {
        expect(
          Math.abs((result.hwMultiplyPixel[c] ?? 0) - (result.cpuMultiplyPixel[c] ?? 0)),
          `multiply channel ${c}: hw=${result.hwMultiplyPixel} cpu=${result.cpuMultiplyPixel}`,
        ).toBeLessThanOrEqual(1);
      }
      // Quantized linear-dodge and linear-burn solid fills match both CPU and offscreen exactly.
      expect(result.hwLinearDodgePixel).toEqual(result.cpuLinearDodgePixel);
      expect(result.hwLinearDodgePixel).toEqual(result.offLinearDodgePixel);
      expect(result.hwLinearBurnPixel).toEqual(result.cpuLinearBurnPixel);
      expect(result.hwLinearBurnPixel).toEqual(result.offLinearBurnPixel);
      expect(result.offMaxDelta).toBeLessThanOrEqual(1);
      expect(result.offMeanDelta).toBeLessThan(0.01);
    });

    test("blended glyph runs keep zero tile-edge seam across uniform maskable and mixed outline runs", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      const modes = [
        { name: "multiply", blend: BLEND.multiply },
        { name: "screen", blend: BLEND.screen },
        { name: "linear-dodge", blend: BLEND["linear-dodge"] },
        { name: "linear-burn", blend: BLEND["linear-burn"] },
      ] as const;
      let rev = 30;
      const cases = modes.flatMap((m) =>
        (["uniform", "mixed"] as const).map((kind) => ({
          label: `${m.name}/${kind}`,
          kind,
          base: hwBlendGlyphScene(m.blend, kind, rev++, 0),
          shifted: hwBlendGlyphScene(m.blend, kind, rev++, tileShiftPx),
        })),
      );
      const result = await page.evaluate(
        async ({ warmups, cases, tileShiftPx, expectedBackend, scopesIdx }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.gpuPixels ||
              !engine.gpuCounters ||
              !engine.setGpuHwBlend
            )
              throw new Error("missing GPU entry points");
            check(engine.attachGpu(device));
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const warmup of warmups) {
              check(engine.apply(new Uint8Array(warmup)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            const bg = new Float32Array([0.15, 0.25, 0.35, 1]);
            const drawAt = async (list: number[], camX: number) => {
              if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
                throw new Error("missing GPU entry points");
              engine.setGpuHwBlend?.(true);
              engine.clearTiles?.();
              check(engine.apply(new Uint8Array(list)));
              const before = engine.gpuCounters()[scopesIdx] ?? 0;
              const out = engine.renderGpu(256, 280, 1, camX, -32, 1, bg, false, 0, true);
              const glyphsMasked = out.glyphs_masked;
              const glyphsOutlined = out.glyphs_outlined;
              check(out);
              const pixels = await engine.gpuPixels();
              if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
              const after = engine.gpuCounters()[scopesIdx] ?? 0;
              return {
                pixels: new Uint8Array(pixels),
                scopes: after - before,
                glyphsMasked,
                glyphsOutlined,
              };
            };
            const report: Record<
              string,
              {
                kind: "uniform" | "mixed";
                scopes: number;
                glyphsMasked: number;
                glyphsOutlined: number;
                tileShiftDiffBytes: number;
                tileShiftMaxDelta: number;
              }
            > = {};
            for (const entry of cases) {
              const a = await drawAt(entry.base, -384);
              const b = await drawAt(entry.shifted, -384 - tileShiftPx);
              let diffBytes = 0;
              let maxDelta = 0;
              for (let i = 0; i < a.pixels.length; i++) {
                const d = Math.abs((a.pixels[i] ?? 0) - (b.pixels[i] ?? 0));
                if (d !== 0) {
                  diffBytes++;
                  if (d > maxDelta) maxDelta = d;
                }
              }
              report[entry.label] = {
                kind: entry.kind,
                scopes: a.scopes,
                glyphsMasked: a.glyphsMasked,
                glyphsOutlined: a.glyphsOutlined,
                tileShiftDiffBytes: diffBytes,
                tileShiftMaxDelta: maxDelta,
              };
            }
            return report;
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          warmups: hwBlendWarmupLists(),
          cases,
          tileShiftPx,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopesIdx: SCOPES_COUNTER,
        },
      );

      for (const [label, entry] of Object.entries(result)) {
        const info = `${label}: ${JSON.stringify(entry)}`;
        expect(entry.scopes, info).toBe(0);
        expect(entry.tileShiftDiffBytes, info).toBe(0);
        if (entry.kind === "uniform") {
          expect(entry.glyphsMasked, info).toBeGreaterThan(0);
          expect(entry.glyphsOutlined, info).toBe(0);
        } else {
          // Left exact tile outlines glyph 1 (1) + right exact tile outlines glyph 1 & glyph 2 (2)
          // = 3 outlined instances at 1x scale (a coarse zoom-out ladder tile may still mask when
          // the scaled tall glyph fits within glyph_mask_side).
          expect(entry.glyphsOutlined, info).toBe(3);
        }
      }
    });

    test("dual-plane tiles replay hardware-blended strips onto main and backdrop identically", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      const result = await page.evaluate(
        async ({
          warmups,
          withBlends,
          withBlendsShifted,
          withoutBlends,
          tileShiftPx,
          expectedBackend,
          scopesIdx,
        }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
              throw new Error("missing GPU entry points");
            check(engine.attachGpu(device));
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const list of warmups) {
              check(engine.apply(new Uint8Array(list)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            const render = async (list: number[] | null, hwBlend: boolean, camX = 0) => {
              if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
                throw new Error("missing GPU entry points");
              engine.setGpuHwBlend?.(hwBlend);
              engine.clearTiles?.();
              if (list) check(engine.apply(new Uint8Array(list)));
              const before = engine.gpuCounters()[scopesIdx] ?? 0;
              const bg = new Float32Array([0.18, 0.36, 0.72, 1]);
              check(engine.renderGpu(320, 256, 1, camX, 0, 1, bg, false, 0, true));
              const pixels = await engine.gpuPixels();
              if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
              const after = engine.gpuCounters()[scopesIdx] ?? 0;
              return { pixels: new Uint8Array(pixels), scopes: after - before };
            };
            const hw = await render(withBlends, true, 0);
            const off = await render(null, false, 0);
            const hwShifted = await render(withBlendsShifted, true, -tileShiftPx);
            const base = await render(withoutBlends, true, 0);
            let diffMaxDelta = 0;
            let tileShiftBytes = 0;
            let lensChangedBytes = 0;
            for (let i = 0; i < hw.pixels.length; i++) {
              const d = Math.abs((hw.pixels[i] ?? 0) - (off.pixels[i] ?? 0));
              if (d > diffMaxDelta) diffMaxDelta = d;
              if (hw.pixels[i] !== hwShifted.pixels[i]) tileShiftBytes++;
              if (hw.pixels[i] !== base.pixels[i]) lensChangedBytes++;
            }
            return {
              hwScopes: hw.scopes,
              offScopes: off.scopes,
              diffMaxDelta,
              tileShiftBytes,
              lensChangedBytes,
            };
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          warmups: hwBlendWarmupLists(),
          withBlends: hwBlendDualPlaneScene(true, 10, 0),
          withBlendsShifted: hwBlendDualPlaneScene(true, 11, tileShiftPx),
          withoutBlends: hwBlendDualPlaneScene(false, 12, 0),
          tileShiftPx,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopesIdx: SCOPES_COUNTER,
        },
      );

      expect(result.hwScopes).toBe(0);
      expect(result.offScopes).toBeGreaterThanOrEqual(4);
      expect(result.diffMaxDelta).toBeLessThanOrEqual(1);
      expect(result.tileShiftBytes).toBe(0);
      expect(result.lensChangedBytes).toBeGreaterThan(0);
    });

    test("overlapping siblings, partial layer opacity, non-HW modes and translucent targets fall back cleanly", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      const scenes = hwBlendFallbackScenes(0, 1, 2);
      const shiftedScenes = hwBlendFallbackScenes(tileShiftPx, 2, 2);
      const result = await page.evaluate(
        async ({ scenes, shiftedScenes, tileShiftPx, expectedBackend, scopesIdx }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
              throw new Error("missing GPU entry points");
            check(engine.attachGpu(device));
            const run = async (
              list: number[] | null,
              size: [number, number],
              bg: [number, number, number, number],
              hwBlend: boolean,
              camX: number,
            ) => {
              if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
                throw new Error("missing GPU entry points");
              engine.setGpuHwBlend?.(hwBlend);
              engine.clearTiles?.();
              if (list) check(engine.apply(new Uint8Array(list)));
              const before = engine.gpuCounters()[scopesIdx] ?? 0;
              check(
                engine.renderGpu(
                  size[0],
                  size[1],
                  1,
                  camX,
                  0,
                  1,
                  new Float32Array(bg),
                  false,
                  0,
                  true,
                ),
              );
              const pixels = await engine.gpuPixels();
              if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
              const after = engine.gpuCounters()[scopesIdx] ?? 0;
              return { pixels: new Uint8Array(pixels), scopes: after - before };
            };
            const out: Record<
              string,
              { hwScopes: number; offScopes: number; diffBytes: number; tileShiftBytes: number }
            > = {};
            for (const key of Object.keys(scenes) as Array<keyof typeof scenes>) {
              const scene = scenes[key];
              const shifted = shiftedScenes[key];
              const hw = await run(scene.list, scene.size, scene.bg, true, 0);
              const off = await run(null, scene.size, scene.bg, false, 0);
              const hwShifted = await run(
                shifted.list,
                shifted.size,
                shifted.bg,
                true,
                -tileShiftPx,
              );
              let diffBytes = 0;
              let tileShiftBytes = 0;
              for (let i = 0; i < hw.pixels.length; i++) {
                if (hw.pixels[i] !== off.pixels[i]) diffBytes++;
                if (hw.pixels[i] !== hwShifted.pixels[i]) tileShiftBytes++;
              }
              out[key] = {
                hwScopes: hw.scopes,
                offScopes: off.scopes,
                diffBytes,
                tileShiftBytes,
              };
            }
            return out;
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          scenes,
          shiftedScenes,
          tileShiftPx,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopesIdx: SCOPES_COUNTER,
        },
      );

      for (const [key, entry] of Object.entries(result)) {
        expect(entry.hwScopes, key).toBeGreaterThan(0);
        expect(entry.hwScopes, key).toBe(entry.offScopes);
        expect(entry.diffBytes, key).toBe(0);
        expect(entry.tileShiftBytes, key).toBe(0);
      }
    });

    test("idle HW-blend pipeline warmup precompiles without validation errors", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const result = await page.evaluate(
        async ({ warmups, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.gpuPixels ||
              !engine.gpuCheck ||
              !engine.warmGpuHwBlendPipeline ||
              !engine.gpuWebgpuHwBlendWarmup
            ) {
              throw new Error("missing GPU warmup entry points");
            }
            check(engine.attachGpu(device));
            const warmupInfo = engine.gpuWebgpuHwBlendWarmup();
            let asyncOk: boolean | null = null;
            if (expectedBackend === "webgpu") {
              if (!Array.isArray(warmupInfo) || warmupInfo.length < 3) {
                throw new Error("expected WebGPU HW-blend warmup tuple");
              }
              const [rawDevice, wgsl, externalTextures] = warmupInfo as [
                {
                  createBindGroupLayout(d: Record<string, unknown>): unknown;
                  createPipelineLayout(d: Record<string, unknown>): unknown;
                  createShaderModule(d: Record<string, unknown>): unknown;
                  createRenderPipelineAsync(d: Record<string, unknown>): Promise<unknown>;
                  pushErrorScope(f: string): void;
                  popErrorScope(): Promise<unknown>;
                },
                string,
                boolean,
              ];
              rawDevice.pushErrorScope("validation");
              const stripBgl = rawDevice.createBindGroupLayout({
                entries: [
                  {
                    binding: 0,
                    visibility: 2,
                    texture: { sampleType: "uint", viewDimension: "2d", multisampled: false },
                  },
                  {
                    binding: 1,
                    visibility: 3,
                    buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 32 },
                  },
                  {
                    binding: 2,
                    visibility: 2,
                    texture: {
                      sampleType: "unfilterable-float",
                      viewDimension: "2d",
                      multisampled: false,
                    },
                  },
                ],
              });
              const extEntries: Record<string, unknown>[] = [
                {
                  binding: 0,
                  visibility: 2,
                  texture: { sampleType: "float", viewDimension: "2d", multisampled: false },
                },
                { binding: 1, visibility: 2, sampler: { type: "filtering" } },
              ];
              if (externalTextures) {
                extEntries.push({ binding: 2, visibility: 2, externalTexture: {} });
              }
              const extBgl = rawDevice.createBindGroupLayout({ entries: extEntries });
              const paintsBgl = rawDevice.createBindGroupLayout({
                entries: [
                  {
                    binding: 0,
                    visibility: 3,
                    texture: { sampleType: "uint", viewDimension: "2d", multisampled: false },
                  },
                ],
              });
              const gradBgl = rawDevice.createBindGroupLayout({
                entries: [
                  {
                    binding: 0,
                    visibility: 2,
                    texture: { sampleType: "float", viewDimension: "2d", multisampled: false },
                  },
                ],
              });
              const layout = rawDevice.createPipelineLayout({
                bindGroupLayouts: [stripBgl, extBgl, paintsBgl, gradBgl],
              });
              const module = rawDevice.createShaderModule({ code: wgsl });
              const vertexBuffers = [
                {
                  arrayStride: 24,
                  stepMode: "instance",
                  attributes: [0, 1, 2, 3, 4, 5].map((loc) => ({
                    format: "uint32",
                    offset: loc * 4,
                    shaderLocation: loc,
                  })),
                },
              ];
              const specs = [
                {
                  entryPoint: "fs_main",
                  color: { srcFactor: "dst", dstFactor: "one-minus-src-alpha", operation: "add" },
                },
                {
                  entryPoint: "fs_main",
                  color: { srcFactor: "one", dstFactor: "one-minus-src", operation: "add" },
                },
                {
                  entryPoint: "fs_main_linear_dodge",
                  color: { srcFactor: "one", dstFactor: "one", operation: "add" },
                },
                {
                  entryPoint: "fs_main_linear_burn",
                  color: { srcFactor: "one", dstFactor: "one", operation: "reverse-subtract" },
                },
              ];
              const promises = specs.flatMap((spec) =>
                [true, false].map((withDepth) =>
                  rawDevice.createRenderPipelineAsync({
                    layout,
                    vertex: { module, entryPoint: "vs_main", buffers: vertexBuffers },
                    fragment: {
                      module,
                      entryPoint: spec.entryPoint,
                      targets: [
                        {
                          format: "rgba8unorm",
                          blend: {
                            color: spec.color,
                            alpha: {
                              srcFactor: "one",
                              dstFactor: "one-minus-src-alpha",
                              operation: "add",
                            },
                          },
                          writeMask: 0xf,
                        },
                      ],
                    },
                    primitive: { topology: "triangle-strip" },
                    ...(withDepth
                      ? {
                          depthStencil: {
                            format: "depth24plus",
                            depthWriteEnabled: false,
                            depthCompare: "less-equal",
                          },
                        }
                      : {}),
                    multisample: { count: 1 },
                  }),
                ),
              );
              const settled = await Promise.allSettled(promises);
              const err = await rawDevice.popErrorScope();
              asyncOk = err === null && settled.every((s) => s.status === "fulfilled");
            } else {
              asyncOk = warmupInfo === undefined;
            }
            const slotMore: boolean[] = [];
            for (let slot = 0; slot < 8; slot++) {
              slotMore.push(engine.warmGpuHwBlendPipeline(slot));
            }
            // Render all 4 modes using the warmed pipelines and check GPU health.
            const bg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const list of warmups) {
              check(engine.apply(new Uint8Array(list)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, bg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            const health = engine.gpuCheck();
            const healthOk = health.ok;
            const healthMsg = health.message;
            health.free();
            return { asyncOk, slotMore, healthOk, healthMsg };
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          warmups: hwBlendWarmupLists(),
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
        },
      );

      expect(result.asyncOk).toBe(true);
      expect(result.slotMore).toEqual([true, true, true, true, true, true, true, false]);
      expect(result.healthOk, result.healthMsg).toBe(true);
    });
  });

  test.describe(`clip mask cache and AA-rect scissor (${build})`, () => {
    const clipWarmupLists = (): number[][] => {
      const make = (
        rev: number,
        ops: WireRecord["ops"],
        radii: readonly [number, number, number, number] = [0, 0, 0, 0],
      ): number[] => {
        const w = new ListWriter(0xffffffff, rev);
        w.reset();
        w.set(1, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, 0, 0],
          opacity: 1,
          width: 16,
          height: 16,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w: 16, h: 16, radii, smoothing: 0 }],
          ops,
          coarse: [],
        });
        return [...w.finish()];
      };
      return [
        make(1, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.5, 0.4, 0.3, 0.7], blend: BLEND.luminosity },
          },
        ]),
        make(2, [{ op: "backgroundBlur", paths: [0], evenOdd: false, radius: 6 }]),
        make(3, [
          {
            op: "progressiveBlur",
            paths: [0],
            evenOdd: false,
            startRadius: 2,
            endRadius: 8,
            start: [0, 0],
            end: [0, 1],
          },
        ]),
        make(
          4,
          [
            {
              op: "glass",
              paths: [0],
              evenOdd: false,
              kind: 0,
              inradius: 8,
              angle: -45,
              intensity: 40,
              refraction: 40,
              depth: 8,
              dispersion: 10,
              frost: 2,
              splay: 0,
              boxRadii: [4, 4, 4, 4],
              boxSmoothing: [0, 0, 0, 0],
            },
          ],
          [4, 4, 4, 4],
        ),
      ];
    };

    const clipAaRectScissorScene = (revision: number, offsetX = 0): number[] => {
      const list = new ListWriter(0xffffffff, revision);
      list.reset();
      let nextId = 1;
      const setBox = (
        parent: number,
        transform: readonly [number, number, number, number, number, number],
        w: number,
        h: number,
        ops: WireRecord["ops"],
        opts?: {
          id?: number;
          flags?: number;
          blend?: number;
          opacity?: number;
          radii?: readonly [number, number, number, number];
        },
      ) => {
        const id = opts?.id ?? nextId++;
        list.set(id, parent, {
          flags: opts?.flags ?? 0,
          transform: [...transform],
          opacity: opts?.opacity ?? 1,
          ...(opts?.blend !== undefined ? { blend: opts.blend } : {}),
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [
            {
              kind: "rect",
              w,
              h,
              radii: [...(opts?.radii ?? [0, 0, 0, 0])],
              smoothing: 0,
            },
          ],
          ops,
          coarse: [],
        });
        return id;
      };
      const glassOp = (): WireRecord["ops"] => [
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: 0,
          inradius: 24,
          angle: -45,
          intensity: 55,
          refraction: 45,
          depth: 12,
          dispersion: 18,
          frost: 4,
          splay: 0,
          boxRadii: [10, 10, 10, 10],
          boxSmoothing: [0, 0, 0, 0],
        },
      ];
      // Varied opaque backdrop straddling tile boundary x = 512.
      for (let i = 0; i < 8; i++) {
        setBox(ROOT, [1, 0, 0, 1, 384 + offsetX + i * 32, 64], 32, 192, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "solid",
              color: [0.18 + (i % 4) * 0.2, 0.25 + ((i + 1) % 3) * 0.24, 0.78 - i * 0.07, 1],
            },
          },
        ]);
      }
      // 1. Plain integer AA-rect clip straddling x = 512.
      const clipA = setBox(
        ROOT,
        [1, 0, 0, 1, 396 + offsetX, 76],
        156,
        88,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      // Non-HW blends extending past the clip edge (triggers scopeClip without fast path).
      setBox(clipA, [1, 0, 0, 1, -12, -10], 70, 54, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.92, 0.35, 0.2, 0.85], blend: BLEND.luminosity },
        },
      ]);
      setBox(clipA, [1, 0, 0, 1, 98, -8], 76, 52, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.25, 0.82, 0.65, 0.75], blend: BLEND["color-dodge"] },
        },
      ]);
      // Background blur, progressive blur, and glass crossing clipA edges.
      setBox(clipA, [1, 0, 0, 1, 34, 48], 60, 56, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 14 },
      ]);
      setBox(clipA, [1, 0, 0, 1, 108, 42], 64, 58, [
        {
          op: "progressiveBlur",
          paths: [0],
          evenOdd: false,
          startRadius: 2,
          endRadius: 18,
          start: [0, 0],
          end: [0, 1],
        },
      ]);
      setBox(clipA, [1, 0, 0, 1, -8, 40], 54, 58, glassOp(), { radii: [10, 10, 10, 10] });
      // Completely clipped-out children (must contribute 0 pixels and 0 masks).
      setBox(clipA, [1, 0, 0, 1, 220, 10], 40, 40, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [1, 0, 0, 1], blend: BLEND.difference },
        },
      ]);
      setBox(clipA, [1, 0, 0, 1, 220, 10], 40, 40, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 },
      ]);

      // 2. Nested 90-degree rotated + horizontally flipped integer AA-rect clips.
      const clipRot = setBox(
        ROOT,
        [0, 1, -1, 0, 560 + offsetX, 174],
        64,
        140,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      const clipFlip = setBox(
        clipRot,
        [-1, 0, 0, 1, 56, 12],
        48,
        112,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      setBox(clipFlip, [1, 0, 0, 1, -10, -10], 70, 72, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.85, 0.72, 0.18, 0.8], blend: BLEND.difference },
        },
      ]);
      setBox(clipFlip, [1, 0, 0, 1, 4, 56], 54, 68, glassOp(), { radii: [8, 8, 8, 8] });
      return [...list.finish()];
    };

    const clipChainCacheScene = (
      revision: number,
      offsetX = 0,
      opts?: { radius?: number; clipShiftX?: number },
    ): number[] => {
      const list = new ListWriter(0xffffffff, revision);
      list.reset();
      let nextId = 1;
      const setBox = (
        parent: number,
        transform: readonly [number, number, number, number, number, number],
        w: number,
        h: number,
        ops: WireRecord["ops"],
        extra?: {
          id?: number;
          flags?: number;
          radii?: readonly [number, number, number, number];
        },
      ) => {
        const id = extra?.id ?? nextId++;
        list.set(id, parent, {
          flags: extra?.flags ?? 0,
          transform: [...transform],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [
            {
              kind: "rect",
              w,
              h,
              radii: [...(extra?.radii ?? [0, 0, 0, 0])],
              smoothing: 0,
            },
          ],
          ops,
          coarse: [],
        });
        return id;
      };
      const glassOp = (): WireRecord["ops"] => [
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: 0,
          inradius: 20,
          angle: -35,
          intensity: 50,
          refraction: 40,
          depth: 10,
          dispersion: 16,
          frost: 3,
          splay: 0,
          boxRadii: [8, 8, 8, 8],
          boxSmoothing: [0, 0, 0, 0],
        },
      ];
      // Varied opaque backdrop.
      for (let i = 0; i < 8; i++) {
        setBox(ROOT, [1, 0, 0, 1, 384 + offsetX + i * 32, 64], 32, 192, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "solid",
              color: [0.22 + (i % 3) * 0.25, 0.72 - (i % 4) * 0.14, 0.3 + (i % 5) * 0.12, 1],
            },
          },
        ]);
      }
      // Card A: shared rounded clip (id=500) straddling x = 512.
      const rad = opts?.radius ?? 24;
      const shiftX = opts?.clipShiftX ?? 0;
      const cardA = setBox(
        ROOT,
        [1, 0, 0, 1, 392 + offsetX + shiftX, 72],
        136,
        164,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { id: 500, flags: 0, radii: [rad, rad, rad, rad] },
      );
      const modes = [
        BLEND.luminosity,
        BLEND["color-dodge"],
        BLEND.saturation,
        BLEND.difference,
        BLEND.exclusion,
        BLEND["hard-light"],
      ] as const;
      for (const [i, blend] of modes.entries()) {
        setBox(cardA, [1, 0, 0, 1, (i % 2) * 70 - 6, Math.floor(i / 2) * 52 - 6], 78, 56, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "solid",
              color: [0.3 + i * 0.1, 0.85 - i * 0.1, 0.45 + (i % 3) * 0.2, 0.78],
              blend,
            },
          },
        ]);
      }
      // Inner integer AA-rect clip inside Card A: collapses onto Card A's cached rounded mask.
      const innerAa = setBox(
        cardA,
        [1, 0, 0, 1, 6, 8],
        124,
        148,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      for (let i = 0; i < 3; i++) {
        setBox(innerAa, [1, 0, 0, 1, -8 + i * 44, -8], 52, 48, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.9, 0.4, 0.7, 0.65], blend: BLEND.overlay },
          },
        ]);
      }
      setBox(innerAa, [1, 0, 0, 1, -4, 96], 62, 60, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 12 },
      ]);
      setBox(innerAa, [1, 0, 0, 1, 66, 92], 64, 64, [
        {
          op: "progressiveBlur",
          paths: [0],
          evenOdd: false,
          startRadius: 2,
          endRadius: 16,
          start: [0, 0],
          end: [0, 1],
        },
      ]);
      setBox(innerAa, [1, 0, 0, 1, 32, 46], 60, 56, glassOp(), { radii: [8, 8, 8, 8] });

      // Card B: fractional-offset AA rect clip (must NOT fold into integer scissor).
      const fracClip = setBox(
        ROOT,
        [1, 0, 0, 1, 536.25 + offsetX, 74.5],
        88,
        74,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      setBox(fracClip, [1, 0, 0, 1, -8, -8], 104, 48, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.95, 0.25, 0.55, 0.82], blend: BLEND.luminosity },
        },
      ]);
      setBox(fracClip, [1, 0, 0, 1, -4, 34], 96, 48, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 10 },
      ]);

      // Card C: 15-degree rotated rect clip (must NOT fold into integer scissor).
      const c = Math.cos(Math.PI / 12);
      const s = Math.sin(Math.PI / 12);
      const rotClip = setBox(
        ROOT,
        [c, s, -s, c, 554 + offsetX, 166],
        68,
        56,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { flags: 0 },
      );
      setBox(rotClip, [1, 0, 0, 1, -8, -8], 84, 72, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.2, 0.85, 0.9, 0.78], blend: BLEND.difference },
        },
      ]);
      setBox(rotClip, [1, 0, 0, 1, 4, 6], 56, 44, glassOp(), { radii: [8, 8, 8, 8] });

      return [...list.finish()];
    };

    const clipPausedWalkScene = (revision: number, radius = 28): number[] => {
      const list = new ListWriter(0xffffffff, revision);
      list.reset();
      let nextId = 1;
      const setBox = (
        parent: number,
        x: number,
        y: number,
        w: number,
        h: number,
        ops: WireRecord["ops"],
        extra?: {
          id?: number;
          flags?: number;
          radii?: readonly [number, number, number, number];
        },
      ) => {
        const id = extra?.id ?? nextId++;
        list.set(id, parent, {
          flags: extra?.flags ?? 0,
          transform: [1, 0, 0, 1, x, y],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [
            {
              kind: "rect",
              w,
              h,
              radii: [...(extra?.radii ?? [0, 0, 0, 0])],
              smoothing: 0,
            },
          ],
          ops,
          coarse: [],
        });
        return id;
      };
      setBox(ROOT, 0, 0, 256, 256, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.16, 0.28, 0.52, 1] },
        },
      ]);
      setBox(ROOT, 128, 0, 128, 256, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.76, 0.42, 0.22, 1] },
        },
      ]);
      const card = setBox(
        ROOT,
        16,
        16,
        224,
        224,
        [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        { id: 500, flags: 0, radii: [radius, radius, radius, radius] },
      );
      const modes = [
        BLEND.luminosity,
        BLEND["color-dodge"],
        BLEND.difference,
        BLEND.overlay,
      ] as const;
      for (let i = 0; i < 18; i++) {
        const x = (i % 3) * 76 - 10;
        const y = Math.floor(i / 3) * 38 - 10;
        setBox(card, x, y, 88, 46, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "solid",
              color: [0.25 + (i % 5) * 0.15, 0.85 - (i % 4) * 0.18, 0.35 + (i % 3) * 0.22, 0.7],
              blend: modes[i % modes.length] ?? BLEND.luminosity,
            },
          },
        ]);
      }
      setBox(card, -6, 150, 110, 80, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 14 },
      ]);
      setBox(card, 120, 150, 110, 80, [
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: 0,
          inradius: 20,
          angle: -45,
          intensity: 50,
          refraction: 45,
          depth: 10,
          dispersion: 16,
          frost: 4,
          splay: 0,
          boxRadii: [10, 10, 10, 10],
          boxSmoothing: [0, 0, 0, 0],
        },
      ]);
      return [...list.finish()];
    };

    /**
     * Exact curved/rotated/even-odd clip-atlas regression scene (big rounded clip A holding
     * nested rotated clip B, overlapping multi-subpath circles C, even-odd circles D with
     * blends/blurs/glass, plus 48 neighboring small rounded clips that pack and overflow slots).
     */
    const clipAtlasCurvedEdgesScene = (revision: number, sx = 0): number[] => {
      const list = new ListWriter(0xffffffff, revision);
      list.reset();
      let nextId = 1;
      let seed = 23 >>> 0;
      const rand = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 2 ** 32;
      };
      const rr = (w: number, h: number, r: number): WireRecord["paths"] => [
        { kind: "rect", w, h, radii: [r, r, r, r], smoothing: 0 },
      ];
      const circle = (p: PathData, cx: number, cy: number, r: number): PathData => {
        const k = 0.5523 * r;
        return p
          .moveTo(cx + r, cy)
          .cubicTo(cx + r, cy + k, cx + k, cy + r, cx, cy + r)
          .cubicTo(cx - k, cy + r, cx - r, cy + k, cx - r, cy)
          .cubicTo(cx - r, cy - k, cx - k, cy - r, cx, cy - r)
          .cubicTo(cx + k, cy - r, cx + r, cy - k, cx + r, cy)
          .close();
      };
      const add = (
        parent: number,
        r: Partial<WireRecord> & {
          x?: number;
          y?: number;
          w: number;
          h: number;
          ops: WireRecord["ops"];
        },
        id?: number,
      ): number => {
        const nid = id ?? nextId++;
        if (id && id >= nextId) nextId = id + 1;
        const { x = 0, y = 0, w, h, ...rest } = r;
        list.set(nid, parent, {
          flags: 0,
          transform: [1, 0, 0, 1, x, y],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
          coarse: [],
          ...rest,
        });
        return nid;
      };
      const fill = (
        color: readonly [number, number, number, number],
        blend?: number,
      ): WireRecord["ops"][number] => ({
        op: "fill",
        path: 0,
        evenOdd: false,
        paint: blend === undefined ? { kind: "solid", color } : { kind: "solid", color, blend },
      });
      const clipOps: WireRecord["ops"] = [
        { op: "clip", path: 0, evenOdd: false },
        { op: "children" },
        { op: "unclip" },
      ];
      const bb = (radius: number): WireRecord["ops"][number] => ({
        op: "backgroundBlur",
        paths: [0],
        evenOdd: false,
        radius,
      });
      const glass = (frost: number, r: number): WireRecord["ops"][number] => ({
        op: "glass",
        paths: [0],
        evenOdd: false,
        kind: 0,
        inradius: 20,
        angle: -45,
        intensity: 50,
        refraction: 45,
        depth: 10,
        dispersion: 16,
        frost,
        splay: 0,
        boxRadii: [r, r, r, r],
        boxSmoothing: [0, 0, 0, 0],
      });
      const blends = [
        BLEND.luminosity,
        BLEND.saturation,
        BLEND.difference,
        BLEND.hue,
        BLEND.exclusion,
        BLEND.overlay,
      ] as const;

      for (let i = 0; i < 30; i++) {
        add(ROOT, {
          x: i * 40 + sx,
          y: 0,
          w: 40,
          h: 1100,
          ops: [fill([rand(), rand(), rand(), 1])],
        });
      }
      for (let i = 0; i < 14; i++) {
        add(ROOT, {
          x: sx,
          y: 15 + i * 75,
          w: 1200,
          h: 9,
          ops: [fill([rand(), rand(), rand(), 1])],
        });
      }
      const clipA = add(
        ROOT,
        { x: 40 + sx, y: 30, w: 700, h: 700, paths: rr(700, 700, 90), ops: clipOps },
        900,
      );
      add(clipA, {
        x: 20,
        y: 20,
        w: 420,
        h: 400,
        ops: [fill([0.9, 0.2, 0.3, 0.7], BLEND.luminosity)],
      });
      const rot = 0.3;
      const c = Math.cos(rot);
      const sn = Math.sin(rot);
      const clipB = add(
        clipA,
        { x: 0, y: 0, w: 640, h: 600, transform: [c, sn, -sn, c, 120, -60], ops: clipOps },
        901,
      );
      add(clipB, {
        x: 10,
        y: 10,
        w: 560,
        h: 520,
        ops: [fill([0.2, 0.7, 0.9, 0.6], BLEND.difference)],
      });
      add(clipB, { x: 200, y: 150, w: 260, h: 220, ops: [bb(14)] });
      add(clipA, {
        x: 260,
        y: 280,
        w: 420,
        h: 400,
        ops: [fill([0.3, 0.9, 0.2, 0.7], BLEND.saturation)],
      });
      const two = circle(circle(new PathData(), 160, 160, 150), 290, 230, 150);
      const clipC = add(
        clipA,
        { x: 20, y: 300, w: 450, h: 390, paths: [{ kind: "path", path: two }], ops: clipOps },
        902,
      );
      add(clipC, {
        x: 0,
        y: 0,
        w: 450,
        h: 390,
        ops: [fill([0.95, 0.8, 0.1, 0.65], BLEND.hue)],
      });
      add(clipC, {
        x: 120,
        y: 80,
        w: 220,
        h: 200,
        ops: [
          {
            op: "progressiveBlur",
            paths: [0],
            evenOdd: false,
            startRadius: 1,
            endRadius: 20,
            start: [0, 0],
            end: [1, 1],
          },
        ],
      });
      const two2 = circle(circle(new PathData(), 150, 150, 140), 260, 200, 140);
      const clipD = add(
        clipA,
        {
          x: 330,
          y: 40,
          w: 410,
          h: 350,
          paths: [{ kind: "path", path: two2 }],
          ops: [{ op: "clip", path: 0, evenOdd: true }, { op: "children" }, { op: "unclip" }],
        },
        903,
      );
      add(clipD, {
        x: 0,
        y: 0,
        w: 410,
        h: 350,
        ops: [fill([0.6, 0.3, 0.9, 0.7], BLEND.exclusion)],
      });
      add(clipD, { x: 60, y: 60, w: 280, h: 230, paths: rr(280, 230, 30), ops: [glass(5, 30)] });
      for (let k = 0; k < 48; k++) {
        const gx = 760 + sx + (k % 6) * 74;
        const gy = 30 + Math.floor(k / 6) * 66;
        const g = add(
          ROOT,
          { x: gx, y: gy, w: 70, h: 62, paths: rr(70, 62, 8 + (k % 7) * 3), ops: clipOps },
          1000 + k,
        );
        add(g, {
          x: -6,
          y: -6,
          w: 82,
          h: 74,
          ops: [fill([rand(), rand(), rand(), 0.75], blends[k % blends.length])],
        });
        if (k % 3 === 0) add(g, { x: 10, y: 8, w: 50, h: 46, ops: [bb(10)] });
      }
      return [...list.finish()];
    };

    test("clip-chain mask cache and integer AA-rect scissor fast path stay byte-identical across scopes, blurs, glass, fractional clips, tile shifts and patches", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const tileShiftPx = 128;
      // Patch 1: move Card A's clip transform by +12 px.
      const transformPatch = new ListWriter(20, 21);
      transformPatch.transform(500, [1, 0, 0, 1, 392 + 12, 72]);
      // Patch 2: change Card A's corner radius from 24 to 8 while keeping shifted transform.
      const radiusPatch = new ListWriter(21, 22);
      radiusPatch.set(500, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, 392 + 12, 72],
        opacity: 1,
        width: 136,
        height: 164,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 136, h: 164, radii: [8, 8, 8, 8], smoothing: 0 }],
        ops: [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        coarse: [],
      });

      const result = await page.evaluate(
        async ({
          warmups,
          aaBase,
          aaShifted,
          cacheBase,
          cacheShifted,
          transformPatchBytes,
          radiusPatchBytes,
          cacheFreshTransform,
          cacheFreshRadius,
          tileShiftPx,
          expectedBackend,
          scopeClipIdx,
          blurClipIdx,
          readerClipIdx,
        }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            let firstDiff: { px: number; a: number[]; b: number[] } | null = null;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
                if (!firstDiff) {
                  const p = Math.floor(i / 4) * 4;
                  firstDiff = {
                    px: p / 4,
                    a: [a[p] ?? 0, a[p + 1] ?? 0, a[p + 2] ?? 0, a[p + 3] ?? 0],
                    b: [b[p] ?? 0, b[p + 1] ?? 0, b[p + 2] ?? 0, b[p + 3] ?? 0],
                  };
                }
              }
            }
            return { bytes, maxDelta, firstDiff };
          };
          const open = async () => {
            let device = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
              device.free();
              await new Promise((r) => setTimeout(r, 300));
              device = await glue.createGpu(null, 0);
            }
            if (!device.ok || device.backend !== expectedBackend)
              throw new Error(device.message || `expected ${expectedBackend}`);
            const engine = new glue.Engine(0, 0);
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels) {
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(device));
            // Warm reader and blend pipelines individually so SwiftShader WebGPU does not pile
            // several first-time shader compiles into a single 12 s readback window.
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const list of warmups) {
              check(engine.apply(new Uint8Array(list)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            engine.clearTiles?.();
            return { engine, device };
          };
          const draw = async (
            engine: InstanceType<typeof glue.Engine>,
            list: number[] | null,
            fastPath: boolean,
            camX = -384,
            clearTiles = true,
          ) => {
            if (!engine.renderGpu || !engine.gpuPixels || !engine.gpuCounters)
              throw new Error("missing GPU entry points");
            engine.setGpuClipFastPath?.(fastPath);
            if (clearTiles) engine.clearTiles?.();
            if (list) check(engine.apply(new Uint8Array(list)));
            const before = engine.gpuCounters();
            const bg = new Float32Array([0.12, 0.16, 0.22, 1]);
            check(engine.renderGpu(256, 192, 1, camX, -64, 1, bg, false, 0, true));
            const pixels = await engine.gpuPixels();
            if (!(pixels instanceof Uint8Array)) throw new Error(pixels.message);
            const after = engine.gpuCounters();
            return {
              pixels: new Uint8Array(pixels),
              scopeClip: (after[scopeClipIdx] ?? 0) - (before[scopeClipIdx] ?? 0),
              blurClip: (after[blurClipIdx] ?? 0) - (before[blurClipIdx] ?? 0),
              readerClip: (after[readerClipIdx] ?? 0) - (before[readerClipIdx] ?? 0),
            };
          };

          const primary = await open();
          const secondary = await open();
          try {
            const aaOn = await draw(primary.engine, aaBase, true, -384);
            const aaOff = await draw(primary.engine, null, false, -384);
            const aaShift = await draw(primary.engine, aaShifted, true, -384 - tileShiftPx);

            const cacheOn = await draw(primary.engine, cacheBase, true, -384);
            const cacheOff = await draw(primary.engine, null, false, -384);
            // Warm revision 20, apply transform patch (21), then radius patch (22).
            await draw(primary.engine, null, true, -384);
            const patchedTransform = await draw(
              primary.engine,
              transformPatchBytes,
              true,
              -384,
              false,
            );
            const patchedRadius = await draw(primary.engine, radiusPatchBytes, true, -384, false);
            const cacheShift = await draw(primary.engine, cacheShifted, true, -384 - tileShiftPx);

            const freshTransform = await draw(secondary.engine, cacheFreshTransform, true, -384);
            const freshRadius = await draw(secondary.engine, cacheFreshRadius, true, -384);

            return {
              aa: {
                on: {
                  scopeClip: aaOn.scopeClip,
                  blurClip: aaOn.blurClip,
                  readerClip: aaOn.readerClip,
                },
                off: {
                  scopeClip: aaOff.scopeClip,
                  blurClip: aaOff.blurClip,
                  readerClip: aaOff.readerClip,
                },
                onVsOff: diffStats(aaOn.pixels, aaOff.pixels),
                tileShift: diffStats(aaOn.pixels, aaShift.pixels),
              },
              cache: {
                on: {
                  scopeClip: cacheOn.scopeClip,
                  blurClip: cacheOn.blurClip,
                  readerClip: cacheOn.readerClip,
                },
                off: {
                  scopeClip: cacheOff.scopeClip,
                  blurClip: cacheOff.blurClip,
                  readerClip: cacheOff.readerClip,
                },
                onVsOff: diffStats(cacheOn.pixels, cacheOff.pixels),
                tileShift: diffStats(cacheOn.pixels, cacheShift.pixels),
                patchedTransformVsFresh: diffStats(patchedTransform.pixels, freshTransform.pixels),
                patchedRadiusVsFresh: diffStats(patchedRadius.pixels, freshRadius.pixels),
              },
            };
          } finally {
            primary.engine.free();
            primary.device.free();
            secondary.engine.free();
            secondary.device.free();
          }
        },
        {
          warmups: clipWarmupLists(),
          aaBase: clipAaRectScissorScene(10, 0),
          aaShifted: clipAaRectScissorScene(11, tileShiftPx),
          cacheBase: clipChainCacheScene(20, 0),
          cacheShifted: clipChainCacheScene(23, tileShiftPx),
          transformPatchBytes: [...transformPatch.finish()],
          radiusPatchBytes: [...radiusPatch.finish()],
          cacheFreshTransform: clipChainCacheScene(21, 0, { clipShiftX: 12 }),
          cacheFreshRadius: clipChainCacheScene(22, 0, { clipShiftX: 12, radius: 8 }),
          tileShiftPx,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopeClipIdx: SCOPE_CLIP_COUNTER,
          blurClipIdx: BLUR_CLIP_COUNTER,
          readerClipIdx: READER_CLIP_COUNTER,
        },
      );

      // AA-rect scissor fast path: zero clip masks rasterized, byte-identical to mask path and +128px shift.
      expect(result.aa.on).toEqual({ scopeClip: 0, blurClip: 0, readerClip: 0 });
      expect(result.aa.off.scopeClip).toBeGreaterThan(0);
      expect(result.aa.off.blurClip).toBeGreaterThan(0);
      expect(result.aa.off.readerClip).toBeGreaterThan(0);
      expect(result.aa.onVsOff.bytes, JSON.stringify(result.aa.onVsOff)).toBe(0);
      expect(result.aa.tileShift.bytes, JSON.stringify(result.aa.tileShift)).toBe(0);

      // Clip-chain cache + fractional/rotated preservation: big drop in clip renders, 0 differing bytes.
      const cacheOnTotal =
        result.cache.on.scopeClip + result.cache.on.blurClip + result.cache.on.readerClip;
      const cacheOffTotal =
        result.cache.off.scopeClip + result.cache.off.blurClip + result.cache.off.readerClip;
      expect(cacheOnTotal).toBeGreaterThan(0);
      expect(cacheOnTotal).toBeLessThan(Math.floor(cacheOffTotal / 2));
      expect(result.cache.onVsOff.bytes, JSON.stringify(result.cache.onVsOff)).toBe(0);
      expect(result.cache.tileShift.bytes, JSON.stringify(result.cache.tileShift)).toBe(0);
      expect(
        result.cache.patchedTransformVsFresh.bytes,
        JSON.stringify(result.cache.patchedTransformVsFresh),
      ).toBe(0);
      expect(
        result.cache.patchedRadiusVsFresh.bytes,
        JSON.stringify(result.cache.patchedRadiusVsFresh),
      ).toBe(0);
    });

    test("clip-chain mask cache stays exact across mid-tile PausedWalk pause/resume and mid-pause edits", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const midPausePatch = new ListWriter(30, 31);
      midPausePatch.set(500, ROOT, {
        flags: 0,
        transform: [1, 0, 0, 1, 16, 16],
        opacity: 1,
        width: 224,
        height: 224,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 224, h: 224, radii: [6, 6, 6, 6], smoothing: 0 }],
        ops: [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
        coarse: [],
      });

      const result = await page.evaluate(
        async ({
          warmups,
          initial,
          midPausePatchBytes,
          freshEdited,
          expectedBackend,
          scopeClipIdx,
          blurClipIdx,
          readerClipIdx,
          pausesIdx,
        }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffBytes = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) if (a[i] !== b[i]) bytes++;
            return bytes;
          };
          const open = async () => {
            let device = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
              device.free();
              await new Promise((r) => setTimeout(r, 300));
              device = await glue.createGpu(null, 0);
            }
            if (!device.ok || device.backend !== expectedBackend)
              throw new Error(device.message || `expected ${expectedBackend}`);
            const engine = new glue.Engine(0, 0);
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels) {
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(device));
            // Warm reader and blend pipelines individually so SwiftShader WebGPU does not pile
            // several first-time shader compiles into a single 12 s readback window.
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const list of warmups) {
              check(engine.apply(new Uint8Array(list)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            engine.clearTiles?.();
            return { engine, device };
          };
          const clipTotal = (before: Uint32Array, after: Uint32Array) =>
            (after[scopeClipIdx] ?? 0) -
            (before[scopeClipIdx] ?? 0) +
            ((after[blurClipIdx] ?? 0) - (before[blurClipIdx] ?? 0)) +
            ((after[readerClipIdx] ?? 0) - (before[readerClipIdx] ?? 0));

          const primary = await open();
          const secondary = await open();
          try {
            const p = primary.engine;
            const s = secondary.engine;
            if (!p.renderGpu || !p.gpuPixels || !p.gpuCounters || !s.renderGpu || !s.gpuPixels) {
              throw new Error("missing GPU entry points");
            }
            const readPixels = async (engine: typeof p) => {
              const px = await engine.gpuPixels?.();
              if (!(px instanceof Uint8Array)) {
                throw new Error(px?.message ?? "no GPU readback");
              }
              return new Uint8Array(px);
            };
            const bg = new Float32Array([0.1, 0.14, 0.2, 1]);
            check(p.apply(new Uint8Array(initial)));

            // 1. Unbudgeted baseline: fast path ON vs OFF.
            p.setGpuClipFastPath?.(true);
            p.clearTiles?.();
            let b0 = p.gpuCounters();
            check(p.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0, true));
            const fastPixels = await readPixels(p);
            const fastClips = clipTotal(b0, p.gpuCounters());

            p.setGpuClipFastPath?.(false);
            p.clearTiles?.();
            b0 = p.gpuCounters();
            check(p.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0, true));
            const slowPixels = await readPixels(p);
            const slowClips = clipTotal(b0, p.gpuCounters());

            // 2. Tiny budget forcing PausedWalk mid-tile pauses across the shared clip chain.
            p.setGpuClipFastPath?.(true);
            p.clearTiles?.();
            b0 = p.gpuCounters();
            let slices = 0;
            let exact = false;
            while (!exact && slices < 120) {
              const out = p.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0.01, true);
              exact = out.exact;
              check(out);
              await p.gpuFinished?.();
              slices++;
            }
            const pausedPixels = await readPixels(p);
            const afterPaused = p.gpuCounters();
            const pausedClips = clipTotal(b0, afterPaused);
            const pauses = (afterPaused[pausesIdx] ?? 0) - (b0[pausesIdx] ?? 0);

            // 3. Edit clip mid-pause and verify cache invalidation matches fresh engine.
            p.clearTiles?.();
            const firstSlice = p.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0.01, true);
            const startedPaused = firstSlice.in_progress;
            check(firstSlice);
            await p.gpuFinished?.();
            check(p.apply(new Uint8Array(midPausePatchBytes)));
            check(p.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0, true));
            const editedPixels = await readPixels(p);

            s.setGpuClipFastPath?.(true);
            check(s.apply(new Uint8Array(freshEdited)));
            check(s.renderGpu(256, 256, 1, 0, 0, 1, bg, false, 0, true));
            const freshEditedPixels = await readPixels(s);

            return {
              exact,
              pauses,
              startedPaused,
              fastClips,
              slowClips,
              pausedClips,
              fastVsSlowBytes: diffBytes(fastPixels, slowPixels),
              pausedVsFastBytes: diffBytes(pausedPixels, fastPixels),
              midPauseEditVsFreshBytes: diffBytes(editedPixels, freshEditedPixels),
            };
          } finally {
            primary.engine.free();
            primary.device.free();
            secondary.engine.free();
            secondary.device.free();
          }
        },
        {
          warmups: clipWarmupLists(),
          initial: clipPausedWalkScene(30, 28),
          midPausePatchBytes: [...midPausePatch.finish()],
          freshEdited: clipPausedWalkScene(31, 6),
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopeClipIdx: SCOPE_CLIP_COUNTER,
          blurClipIdx: BLUR_CLIP_COUNTER,
          readerClipIdx: READER_CLIP_COUNTER,
          pausesIdx: PAUSES_COUNTER,
        },
      );

      expect(result.exact).toBe(true);
      expect(result.pauses).toBeGreaterThan(0);
      expect(result.fastClips).toBeLessThanOrEqual(2);
      expect(result.slowClips).toBeGreaterThanOrEqual(16);
      expect(result.pausedClips).toBeLessThanOrEqual(2);
      expect(result.fastVsSlowBytes).toBe(0);
      expect(result.pausedVsFastBytes).toBe(0);
      expect(result.midPauseEditVsFreshBytes).toBe(0);
    });

    test("clip-atlas target-space rasterization matches uncached path byte-for-byte on curved, rotated, and even-odd clips across zooms", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);
      const views = [
        {
          id: "whole1",
          size: [1200, 760] as [number, number],
          cam: [1, 0, 0] as [number, number, number],
          budget: 0,
          ev: false,
        },
        {
          id: "tiled1",
          size: [1200, 760] as [number, number],
          cam: [1, 0, 0] as [number, number, number],
          budget: 40,
          ev: true,
        },
        {
          id: "z0.75",
          size: [900, 600] as [number, number],
          cam: [0.75, 0, 0] as [number, number, number],
          budget: 40,
          ev: true,
        },
        {
          id: "z1.5",
          size: [900, 700] as [number, number],
          cam: [1.5, -100, -20] as [number, number, number],
          budget: 40,
          ev: true,
        },
      ];
      const result = await page.evaluate(
        async ({
          warmups,
          list,
          views,
          expectedBackend,
          scopeClipIdx,
          blurClipIdx,
          readerClipIdx,
        }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array, w: number) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            let first: { x: number; y: number; a: number[]; b: number[] } | null = null;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
                if (!first) {
                  const p = Math.floor(i / 4);
                  first = {
                    x: p % w,
                    y: Math.floor(p / w),
                    a: [a[p * 4] ?? 0, a[p * 4 + 1] ?? 0, a[p * 4 + 2] ?? 0, a[p * 4 + 3] ?? 0],
                    b: [b[p * 4] ?? 0, b[p * 4 + 1] ?? 0, b[p * 4 + 2] ?? 0, b[p * 4 + 3] ?? 0],
                  };
                }
              }
            }
            return { bytes, maxDelta, first };
          };
          let device = await glue.createGpu(null, 0);
          for (let attempt = 0; attempt < 3 && !device.ok; attempt++) {
            device.free();
            await new Promise((r) => setTimeout(r, 300));
            device = await glue.createGpu(null, 0);
          }
          if (!device.ok || device.backend !== expectedBackend)
            throw new Error(device.message || `expected ${expectedBackend}`);
          const engine = new glue.Engine(0, 0);
          try {
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.gpuPixels ||
              !engine.gpuCounters
            ) {
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(device));
            const warmBg = new Float32Array([0.5, 0.5, 0.5, 1]);
            for (const wl of warmups) {
              check(engine.apply(new Uint8Array(wl)));
              check(engine.renderGpu(16, 16, 1, 0, 0, 1, warmBg, false, 0, true));
              const px = await engine.gpuPixels();
              if (!(px instanceof Uint8Array)) throw new Error(px.message);
            }
            engine.clearTiles?.();
            check(engine.apply(new Uint8Array(list)));
            const bg = new Float32Array([0.15, 0.25, 0.35, 1]);
            const clipTotal = (before: Uint32Array, after: Uint32Array) =>
              (after[scopeClipIdx] ?? 0) -
              (before[scopeClipIdx] ?? 0) +
              ((after[blurClipIdx] ?? 0) - (before[blurClipIdx] ?? 0)) +
              ((after[readerClipIdx] ?? 0) - (before[readerClipIdx] ?? 0));
            const renderView = async (v: (typeof views)[number], fast: boolean) => {
              engine.setGpuClipFastPath?.(fast);
              engine.clearTiles?.();
              const before = engine.gpuCounters?.() ?? new Uint32Array(0);
              let exact = false;
              let attempts = 0;
              do {
                const out = engine.renderGpu?.(
                  v.size[0],
                  v.size[1],
                  v.cam[0],
                  v.cam[1],
                  v.cam[2],
                  1,
                  bg,
                  false,
                  v.budget,
                  v.ev,
                );
                if (!out) throw new Error("no renderGpu");
                exact = out.exact;
                attempts++;
                check(out);
                await engine.gpuFinished?.();
              } while (!exact && attempts < 120);
              const px = await engine.gpuPixels?.();
              if (!(px instanceof Uint8Array)) throw new Error(px?.message ?? "no readback");
              const after = engine.gpuCounters?.() ?? new Uint32Array(0);
              return { pixels: new Uint8Array(px), exact, clips: clipTotal(before, after) };
            };

            const out: Record<
              string,
              {
                exact: [boolean, boolean];
                clips: [number, number];
                diff: ReturnType<typeof diffStats>;
              }
            > = {};
            for (const v of views) {
              const on = await renderView(v, true);
              const off = await renderView(v, false);
              out[v.id] = {
                exact: [on.exact, off.exact],
                clips: [on.clips, off.clips],
                diff: diffStats(on.pixels, off.pixels, v.size[0]),
              };
            }
            return out;
          } finally {
            engine.free();
            device.free();
          }
        },
        {
          warmups: clipWarmupLists(),
          list: clipAtlasCurvedEdgesScene(40, 0),
          views,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
          scopeClipIdx: SCOPE_CLIP_COUNTER,
          blurClipIdx: BLUR_CLIP_COUNTER,
          readerClipIdx: READER_CLIP_COUNTER,
        },
      );

      for (const v of views) {
        const row = result[v.id];
        expect(row, `missing result for ${v.id}`).toBeDefined();
        expect(row?.exact, `${v.id} exact`).toEqual([true, true]);
        expect(row?.diff.bytes, `${v.id}: ${JSON.stringify(row?.diff)}`).toBe(0);
      }
    });

    test("per-tile 2x-downsampled wide background blurs settle exact as ordinary 512 px tiles with zero seams", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);
      const makeControlCenterLikeScene = (
        accent: [number, number, number, number],
        revision = 1,
        patchOnly = false,
      ): number[] => {
        const list = new ListWriter(patchOnly ? revision - 1 : 0xffffffff, revision);
        if (!patchOnly) list.reset();
        const rect = (
          id: number,
          parent: number,
          x: number,
          y: number,
          w: number,
          h: number,
          ops: WireRecord["ops"],
          flags = 0,
          opacity = 1,
          radii: [number, number, number, number] = [0, 0, 0, 0],
        ) => {
          list.set(id, parent, {
            flags,
            transform: [1, 0, 0, 1, x, y],
            opacity,
            width: w,
            height: h,
            coarseBelow: 0,
            reach: 0,
            unsupported: 0,
            paths: [{ kind: "rect", w, h, radii, smoothing: 0 }],
            ops,
            coarse: [],
          });
        };
        const solidOp = (color: [number, number, number, number]): WireRecord["ops"] => [
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
        ];
        if (patchOnly) {
          rect(3, 2, 10, 10, 80, 65, solidOp(accent));
          return [...list.finish()];
        }
        // Bright outside paint to ensure ancestor clip bounds stop wide blur sampling cleanly.
        rect(1, ROOT, -200, -200, 900, 1400, solidOp([1, 0, 1, 1]));
        // 180 x 150 clipped frame (at 254% DPR 2 = 914 x 762 device px, spans 2x2 512 px tiles).
        rect(2, ROOT, 0, 0, 180, 150, [
          { op: "clip", path: 0, evenOdd: false },
          { op: "children" },
          { op: "unclip" },
        ]);
        // Backdrop content inside the clipped frame (stripes + colorful blocks).
        rect(3, 2, 10, 10, 80, 65, solidOp(accent));
        rect(4, 2, 94, 10, 76, 65, solidOp([0.1, 0.72, 0.36, 1]));
        rect(5, 2, 10, 80, 160, 60, solidOp([0.14, 0.34, 0.88, 1]));
        for (let i = 0; i < 5; i++) {
          rect(
            10 + i,
            2,
            0,
            i * 30,
            180,
            10,
            solidOp(i % 2 === 0 ? [0.96, 0.84, 0.16, 1] : [0.08, 0.12, 0.2, 1]),
          );
        }
        // Full-frame r=24 background blur overlay (sigma = 61 device px at 254% DPR 2).
        rect(40, 2, 0, 0, 180, 150, [
          { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 24 },
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0, 0, 0, 0.2] } },
        ]);
        // Large-radius pill r=250 (sigma=635, reach=1905 > hardware max_view_apron 1792) inside an
        // isolated scope crossing the x=512 & y=512 tile seams.
        rect(50, 2, 24, 34, 130, 100, [{ op: "children" }], FLAG.isolate, 0.92);
        rect(
          51,
          50,
          0,
          0,
          130,
          100,
          [
            { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 250 },
            {
              op: "fill",
              path: 0,
              evenOdd: false,
              paint: { kind: "solid", color: [1, 1, 1, 0.18] },
            },
          ],
          0,
          1,
          [24, 24, 24, 24],
        );
        // Adjacent glass lenses straddling and bracketing the x=512 & y=512 tile seams.
        const makeGlass = (w: number, h: number): WireRecord["ops"] => [
          {
            op: "glass",
            paths: [0],
            evenOdd: false,
            kind: GLASS_KIND.box,
            inradius: Math.min(w, h) * 0.5,
            angle: -45,
            intensity: 80,
            refraction: 60,
            depth: 10,
            dispersion: 30,
            frost: 4,
            splay: 0,
            boxRadii: [14, 14, 14, 14],
            boxSmoothing: [0, 0, 0, 0],
          },
        ];
        rect(60, 2, 66, 72, 32, 36, makeGlass(32, 36), 0, 1, [14, 14, 14, 14]);
        rect(61, 2, 102, 72, 32, 36, makeGlass(32, 36), 0, 1, [14, 14, 14, 14]);
        rect(62, 2, 84, 96, 36, 20, makeGlass(36, 20), 0, 1, [10, 10, 10, 10]);
        return [...list.finish()];
      };

      const v1 = makeControlCenterLikeScene([0.92, 0.22, 0.14, 1], 1, false);
      const patchToV2 = makeControlCenterLikeScene([0.08, 0.86, 0.78, 1], 2, true);
      const freshV2 = makeControlCenterLikeScene([0.08, 0.86, 0.78, 1], 2, false);

      const res = await page.evaluate(
        async ({ v1, patchToV2, freshV2, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            let outsideGlassBytes = 0;
            // Device-pixel envelope covering glass lenses 60, 61, 62 at scale = 5.08.
            const inGlass = (px: number, py: number) =>
              (px >= 330 && px <= 686 && py >= 360 && py <= 554) ||
              (px >= 422 && px <= 614 && py >= 482 && py <= 594);
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
                const p = Math.floor(i / 4);
                if (!inGlass(p % w, Math.floor(p / w))) outsideGlassBytes++;
              }
            }
            return { bytes, maxDelta, outsideGlassBytes };
          };
          const fnv1a = (buf: Uint8Array) => {
            let h = 0x811c9dc5;
            for (let i = 0; i < buf.length; i++) {
              h ^= buf[i] ?? 0;
              h = Math.imul(h, 0x01000193) >>> 0;
            }
            return h;
          };
          const makeEngine = async (list: number[]) => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.renderGpuAhead ||
              !engine.gpuPixels
            ) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(list)));
            return engine;
          };
          const bg = new Float32Array([0.12, 0.14, 0.18, 1]);
          const [w, h, zoom, dpr] = [576, 576, 2.54, 2];
          const settleTiled = async (
            engine: InstanceType<typeof glue.Engine>,
            x: number,
            y: number,
          ) => {
            const renderGpu = engine.renderGpu;
            const renderGpuAhead = engine.renderGpuAhead;
            const gpuPixels = engine.gpuPixels;
            if (!renderGpu || !renderGpuAhead || !gpuPixels)
              throw new Error("missing GPU entry points");
            let out = renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, false, 8, true);
            let plan = out.plan;
            let exact = out.exact;
            let pending = out.pending;
            let standin = out.standin;
            check(out);
            let slices = 0;
            await engine.gpuFinished?.();
            while ((!exact || pending > 0) && slices < 400) {
              const a = renderGpuAhead.call(engine, bg, 8);
              check(a);
              await engine.gpuFinished?.();
              out = renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, false, -1, true);
              plan = out.plan;
              exact = out.exact;
              pending = out.pending;
              standin = out.standin;
              check(out);
              await engine.gpuFinished?.();
              slices++;
              if (exact && pending === 0) break;
              if (slices % 20 === 0) {
                const r = renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, false, 8, true);
                plan = r.plan;
                exact = r.exact;
                pending = r.pending;
                standin = r.standin;
                check(r);
                await engine.gpuFinished?.();
              }
            }
            const px = await gpuPixels.call(engine);
            if (!(px instanceof Uint8Array)) throw new Error(px.message);
            return { plan, exact, pending, standin, slices, pixels: new Uint8Array(px) };
          };
          const renderWhole = async (
            engine: InstanceType<typeof glue.Engine>,
            x: number,
            y: number,
          ) => {
            if (!engine.renderGpu || !engine.gpuPixels) throw new Error("missing GPU entry points");
            const out = engine.renderGpu(w, h, zoom, x, y, dpr, bg, false, 0, true);
            const plan = out.plan;
            const exact = out.exact;
            check(out);
            const px = await engine.gpuPixels();
            if (!(px instanceof Uint8Array)) throw new Error(px.message);
            return { plan, exact, pixels: new Uint8Array(px) };
          };

          // Run sequentially so SwiftShader never holds four simultaneous GPU devices.
          let tiled: Awaited<ReturnType<typeof settleTiled>>;
          let panned: Awaited<ReturnType<typeof settleTiled>>;
          let patched: Awaited<ReturnType<typeof settleTiled>>;
          const tiledEng = await makeEngine(v1);
          try {
            tiled = await settleTiled(tiledEng, 0, 0);
            panned = await settleTiled(tiledEng, -13, -17);
            check(tiledEng.apply(new Uint8Array(patchToV2)));
            patched = await settleTiled(tiledEng, 0, 0);
          } finally {
            tiledEng.free();
          }

          let whole: Awaited<ReturnType<typeof renderWhole>>;
          const wholeEng = await makeEngine(v1);
          try {
            whole = await renderWhole(wholeEng, 0, 0);
          } finally {
            wholeEng.free();
          }

          let panFresh: Awaited<ReturnType<typeof settleTiled>>;
          const panFreshEng = await makeEngine(v1);
          try {
            panFresh = await settleTiled(panFreshEng, -13, -17);
          } finally {
            panFreshEng.free();
          }

          let freshEdited: Awaited<ReturnType<typeof settleTiled>>;
          const editFreshEng = await makeEngine(freshV2);
          try {
            freshEdited = await settleTiled(editFreshEng, 0, 0);
          } finally {
            editFreshEng.free();
          }

          const tiledVsWhole = diffStats(tiled.pixels, whole.pixels);
          const pannedVsFresh = diffStats(panned.pixels, panFresh.pixels);
          const patchedVsFresh = diffStats(patched.pixels, freshEdited.pixels);
          const editChanged = diffStats(tiled.pixels, patched.pixels);

          return {
            tiled: {
              plan: tiled.plan,
              exact: tiled.exact,
              pending: tiled.pending,
              standin: tiled.standin,
              slices: tiled.slices,
            },
            whole: { plan: whole.plan, exact: whole.exact },
            panned: { plan: panned.plan, exact: panned.exact, pending: panned.pending },
            patched: { plan: patched.plan, exact: patched.exact, pending: patched.pending },
            tiledVsWhole,
            pannedVsFresh,
            patchedVsFresh,
            editChangedBytes: editChanged.bytes,
            tiledHash: fnv1a(tiled.pixels),
            patchedHash: fnv1a(patched.pixels),
          };
        },
        { v1, patchToV2, freshV2, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      console.log(`[wide-blur ${build}] ${JSON.stringify(res)}`);
      expect(res.tiled.plan, "settled as ordinary 512 px tiles (not reader-halo 4)").toBe(0);
      expect(res.tiled.exact).toBe(true);
      expect(res.tiled.pending).toBe(0);
      expect(res.tiled.standin).toBe(false);
      expect(res.whole.exact).toBe(true);
      expect(
        res.tiledVsWhole.outsideGlassBytes,
        `wide background blurs tiled == whole byte-for-byte: ${JSON.stringify(res.tiledVsWhole)}`,
      ).toBe(0);
      expect(
        res.tiledVsWhole.maxDelta,
        `frosted glass lenses across tile seams within 1 LSB: ${JSON.stringify(res.tiledVsWhole)}`,
      ).toBeLessThanOrEqual(1);
      expect(res.panned.plan).toBe(0);
      expect(res.panned.exact).toBe(true);
      expect(res.pannedVsFresh.bytes, `panned == fresh: ${JSON.stringify(res.pannedVsFresh)}`).toBe(
        0,
      );
      expect(res.patched.plan).toBe(0);
      expect(res.patched.exact).toBe(true);
      expect(res.editChangedBytes, "patch behind wide blur updated pixels").toBeGreaterThan(10_000);
      expect(
        res.patchedVsFresh.bytes,
        `patched == fresh: ${JSON.stringify(res.patchedVsFresh)}`,
      ).toBe(0);
    });

    test("wide background blur exact paths agree across direct-sliced tiles and native whole frames (#384)", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);

      type Rec = {
        id: number;
        parent: number;
        x: number;
        y: number;
        w: number;
        h: number;
        ops: WireRecord["ops"];
        flags?: number;
        opacity?: number;
      };
      const fillOp = (color: [number, number, number, number]): WireRecord["ops"] => [
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
      ];
      const clipChildrenOps: WireRecord["ops"] = [
        { op: "clip", path: 0, evenOdd: false },
        { op: "children" },
        { op: "unclip" },
      ];
      const bgBlurOp = (
        radius: number,
        tint: [number, number, number, number],
      ): WireRecord["ops"] => [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius },
        ...fillOp(tint),
      ];
      const buildList = (recs: Rec[], rev = 1, patchIds?: number[]): number[] => {
        const list = new ListWriter(patchIds ? rev - 1 : 0xffffffff, rev);
        if (!patchIds) list.reset();
        for (const r of recs) {
          if (patchIds && !patchIds.includes(r.id)) continue;
          list.set(r.id, r.parent, {
            flags: r.flags ?? 0,
            transform: [1, 0, 0, 1, r.x, r.y],
            opacity: r.opacity ?? 1,
            width: r.w,
            height: r.h,
            coarseBelow: 0,
            reach: 0,
            unsupported: 0,
            paths: [{ kind: "rect", w: r.w, h: r.h, radii: [0, 0, 0, 0], smoothing: 0 }],
            ops: r.ops,
            coarse: [],
          });
        }
        return [...list.finish()];
      };
      const stripedBackdrop = (
        id0: number,
        parent: number,
        w: number,
        h: number,
        accent: [number, number, number, number],
      ): Rec[] => {
        const out: Rec[] = [
          { id: id0, parent, x: 0, y: 0, w, h, ops: fillOp([0.96, 0.95, 0.9, 1]) },
        ];
        let id = id0 + 1;
        for (let i = 0; i < Math.ceil(w / 23); i++) {
          const c: [number, number, number, number] =
            i % 3 === 0 ? accent : i % 3 === 1 ? [0.1, 0.3, 0.85, 1] : [0.1, 0.65, 0.3, 1];
          out.push({ id: id++, parent, x: i * 23, y: 0, w: 9, h, ops: fillOp(c) });
        }
        for (let j = 0; j < Math.ceil(h / 41); j++) {
          out.push({
            id: id++,
            parent,
            x: 0,
            y: j * 41,
            w,
            h: 4,
            ops: fillOp([0.05, 0.05, 0.08, 1]),
          });
        }
        return out;
      };

      // Scene 1: clipped wide-blur scene crossing the x=512 tile seam with reach > hardware
      // max_view_apron (sigma = 630, reach = 1892 > 1792), so default limits use WideBlurCache
      // cached tiles (plan=0) while tile_bytes=2 MiB uses direct-sliced tiles (plan=2).
      const makeDirectScene = (accent: [number, number, number, number]): Rec[] => [
        {
          id: 1,
          parent: ROOT,
          x: -200,
          y: -200,
          w: 1200,
          h: 1200,
          ops: fillOp([0.9, 0.1, 0.85, 1]),
        },
        { id: 2, parent: ROOT, x: 0, y: 0, w: 700, h: 700, ops: clipChildrenOps },
        ...stripedBackdrop(100, 2, 700, 700, accent),
        { id: 10, parent: 2, x: 0, y: 0, w: 700, h: 700, ops: bgBlurOp(75, [0, 0, 0, 0.14]) },
        {
          id: 11,
          parent: 2,
          x: 60,
          y: 60,
          w: 580,
          h: 580,
          ops: [{ op: "children" }],
          flags: FLAG.isolate,
          opacity: 0.92,
        },
        { id: 12, parent: 11, x: 20, y: 20, w: 540, h: 540, ops: bgBlurOp(1400, [1, 1, 1, 0.16]) },
      ];
      const directV1 = buildList(makeDirectScene([0.92, 0.2, 0.15, 1]), 1);
      const directPatchV2 = buildList(makeDirectScene([0.08, 0.85, 0.78, 1]), 2, [101]);

      // Scene 2a: unfilled integer clip with contrasting 1 px border (red at x=698, off-white at x=699).
      const intClampList = buildList([
        { id: 1, parent: ROOT, x: 0, y: 0, w: 700, h: 700, ops: clipChildrenOps },
        ...stripedBackdrop(100, 1, 700, 700, [0.92, 0.2, 0.15, 1]),
        { id: 21, parent: 1, x: 80, y: 80, w: 460, h: 460, ops: bgBlurOp(300, [1, 1, 1, 0.15]) },
      ]);

      // Scene 2b: unfilled fractional clip origin (10.3, 10.7) at scale 2 (20.6, 21.4 device px).
      const fracClampList = buildList([
        { id: 1, parent: ROOT, x: -50, y: -50, w: 500, h: 500, ops: fillOp([1, 0, 1, 1]) },
        { id: 2, parent: ROOT, x: 10.3, y: 10.7, w: 350, h: 350, ops: clipChildrenOps },
        ...stripedBackdrop(100, 2, 350, 350, [0.92, 0.2, 0.15, 1]),
        { id: 21, parent: 2, x: 40, y: 40, w: 240, h: 240, ops: bgBlurOp(150, [1, 1, 1, 0.15]) },
      ]);

      const res = await page.evaluate(
        async ({ directV1, directPatchV2, intClampList, fracClampList, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            let gt2 = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
                if (d > 2) gt2++;
              }
            }
            return { bytes, maxDelta, gt2 };
          };
          const makeEngine = async (list: number[], limits: Record<string, number>) => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            for (const [k, v] of Object.entries(limits)) {
              if (engine.setLimit) check(engine.setLimit(k, v));
            }
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.renderGpuAhead ||
              !engine.gpuPixels
            ) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(list)));
            return engine;
          };
          const bg = new Float32Array([0.12, 0.14, 0.18, 1]);
          const settle = async (
            engine: InstanceType<typeof glue.Engine>,
            w: number,
            h: number,
            zoom: number,
            x: number,
            y: number,
            firstBudget: number,
          ) => {
            const renderGpu = engine.renderGpu;
            const renderGpuAhead = engine.renderGpuAhead;
            const gpuPixels = engine.gpuPixels;
            if (!renderGpu || !renderGpuAhead || !gpuPixels)
              throw new Error("missing GPU entry points");
            let out = renderGpu.call(engine, w, h, zoom, x, y, 1, bg, false, firstBudget, true);
            let plan = out.plan;
            let exact = out.exact;
            let pending = out.pending;
            let inProgress = out.in_progress;
            check(out);
            await engine.gpuFinished?.();
            let slices = 0;
            while (firstBudget > 0 && (!exact || pending > 0 || inProgress) && slices < 200) {
              const a = renderGpuAhead.call(engine, bg, 8);
              check(a);
              await engine.gpuFinished?.();
              out = renderGpu.call(engine, w, h, zoom, x, y, 1, bg, false, -1, true);
              plan = out.plan;
              exact = out.exact;
              pending = out.pending;
              inProgress = out.in_progress;
              check(out);
              await engine.gpuFinished?.();
              slices++;
              if (exact && pending === 0 && !inProgress) break;
            }
            for (let i = 0; i < 10; i++) {
              if ((await engine.gpuFinished?.()) === undefined) break;
            }
            const px = await gpuPixels.call(engine);
            if (!(px instanceof Uint8Array)) throw new Error(px.message);
            return { plan, exact, pending, slices, pixels: new Uint8Array(px) };
          };

          // Part 1: cached tiles (plan=0) vs direct-sliced tiles (tile_bytes=2 MiB, plan=2).
          let cachedRest: Awaited<ReturnType<typeof settle>>;
          let cachedPan: Awaited<ReturnType<typeof settle>>;
          let cachedEdit: Awaited<ReturnType<typeof settle>>;
          const engCached = await makeEngine(directV1, {});
          try {
            cachedRest = await settle(engCached, 600, 600, 1, 0, 0, 8);
            cachedPan = await settle(engCached, 600, 600, 1, -50.3937, 0, 8);
            check(engCached.apply(new Uint8Array(directPatchV2)));
            cachedEdit = await settle(engCached, 600, 600, 1, 0, 0, 8);
          } finally {
            engCached.free();
          }

          let directRest: Awaited<ReturnType<typeof settle>>;
          let directPan: Awaited<ReturnType<typeof settle>>;
          let directEdit: Awaited<ReturnType<typeof settle>>;
          const engDirect = await makeEngine(directV1, {
            gpu_bytes: 128 * 1024 * 1024,
            tile_bytes: 2 * 1024 * 1024,
          });
          try {
            directRest = await settle(engDirect, 600, 600, 1, 0, 0, 1);
            directPan = await settle(engDirect, 600, 600, 1, -50.3937, 0, 1);
            check(engDirect.apply(new Uint8Array(directPatchV2)));
            directEdit = await settle(engDirect, 600, 600, 1, 0, 0, 1);
          } finally {
            engDirect.free();
          }

          // Part 2: true native 1x padded whole frame vs d=2 wide-blur tiles on unfilled clips.
          const runNativeVsWide = async (list: number[], zoom: number) => {
            let nativeRes: Awaited<ReturnType<typeof settle>>;
            const engNat = await makeEngine(list, { padded_view_pixels: 16_000_000 });
            try {
              nativeRes = await settle(engNat, 540, 540, zoom, 0, 0, 0);
            } finally {
              engNat.free();
            }
            let wideRes: Awaited<ReturnType<typeof settle>>;
            const engWide = await makeEngine(list, { padded_view_pixels: 1 });
            try {
              wideRes = await settle(engWide, 540, 540, zoom, 0, 0, 8);
            } finally {
              engWide.free();
            }
            return {
              native: { plan: nativeRes.plan, exact: nativeRes.exact, pending: nativeRes.pending },
              wide: { plan: wideRes.plan, exact: wideRes.exact, pending: wideRes.pending },
              diff: diffStats(nativeRes.pixels, wideRes.pixels),
            };
          };

          const intClamp = await runNativeVsWide(intClampList, 1);
          const fracClamp = await runNativeVsWide(fracClampList, 2);

          return {
            direct: {
              cached: {
                rest: {
                  plan: cachedRest.plan,
                  exact: cachedRest.exact,
                  pending: cachedRest.pending,
                },
                pan: { plan: cachedPan.plan, exact: cachedPan.exact, pending: cachedPan.pending },
                edit: {
                  plan: cachedEdit.plan,
                  exact: cachedEdit.exact,
                  pending: cachedEdit.pending,
                },
              },
              sliced: {
                rest: {
                  plan: directRest.plan,
                  exact: directRest.exact,
                  pending: directRest.pending,
                },
                pan: { plan: directPan.plan, exact: directPan.exact, pending: directPan.pending },
                edit: {
                  plan: directEdit.plan,
                  exact: directEdit.exact,
                  pending: directEdit.pending,
                },
              },
              restDiff: diffStats(cachedRest.pixels, directRest.pixels),
              panDiff: diffStats(cachedPan.pixels, directPan.pixels),
              editDiff: diffStats(cachedEdit.pixels, directEdit.pixels),
              editChangedBytes: diffStats(cachedRest.pixels, cachedEdit.pixels).bytes,
            },
            intClamp,
            fracClamp,
          };
        },
        {
          directV1,
          directPatchV2,
          intClampList,
          fracClampList,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
        },
      );

      console.log(`[wide-blur-384 ${build}] ${JSON.stringify(res)}`);
      expect(res.direct.cached.rest).toEqual({ plan: 0, exact: true, pending: 0 });
      expect(res.direct.cached.pan).toEqual({ plan: 0, exact: true, pending: 0 });
      expect(res.direct.cached.edit).toEqual({ plan: 0, exact: true, pending: 0 });
      expect(res.direct.sliced.rest).toEqual({ plan: 2, exact: true, pending: 0 });
      expect(res.direct.sliced.pan).toEqual({ plan: 2, exact: true, pending: 0 });
      expect(res.direct.sliced.edit).toEqual({ plan: 2, exact: true, pending: 0 });
      expect(res.direct.restDiff.maxDelta, JSON.stringify(res.direct.restDiff)).toBeLessThanOrEqual(
        2,
      );
      expect(res.direct.panDiff.maxDelta, JSON.stringify(res.direct.panDiff)).toBeLessThanOrEqual(
        2,
      );
      expect(res.direct.editDiff.maxDelta, JSON.stringify(res.direct.editDiff)).toBeLessThanOrEqual(
        2,
      );
      expect(res.direct.restDiff.bytes, JSON.stringify(res.direct.restDiff)).toBe(0);
      expect(res.direct.panDiff.bytes, JSON.stringify(res.direct.panDiff)).toBe(0);
      expect(res.direct.editDiff.bytes, JSON.stringify(res.direct.editDiff)).toBe(0);
      expect(res.direct.editChangedBytes).toBeGreaterThan(10_000);

      expect(res.intClamp.native).toEqual({ plan: 2, exact: true, pending: 0 });
      expect(res.intClamp.wide).toEqual({ plan: 0, exact: true, pending: 0 });
      expect(res.intClamp.diff.maxDelta, JSON.stringify(res.intClamp.diff)).toBeLessThanOrEqual(2);

      expect(res.fracClamp.native).toEqual({ plan: 2, exact: true, pending: 0 });
      expect(res.fracClamp.wide).toEqual({ plan: 0, exact: true, pending: 0 });
      expect(res.fracClamp.diff.maxDelta, JSON.stringify(res.fracClamp.diff)).toBeLessThanOrEqual(
        2,
      );
    });

    test("tight GPU budget wide-blur first engine settles honestly without wrong-exact or coarse fallback (#384)", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);

      type Rec = {
        id: number;
        parent: number;
        x: number;
        y: number;
        w: number;
        h: number;
        ops: WireRecord["ops"];
      };
      const fillOp = (color: [number, number, number, number]): WireRecord["ops"] => [
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
      ];
      const clipChildrenOps: WireRecord["ops"] = [
        { op: "clip", path: 0, evenOdd: false },
        { op: "children" },
        { op: "unclip" },
      ];
      const bgBlurOp = (
        radius: number,
        tint: [number, number, number, number],
      ): WireRecord["ops"] => [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius },
        ...fillOp(tint),
      ];
      const buildList = (recs: Rec[], rev = 1, patchIds?: number[]): number[] => {
        const list = new ListWriter(patchIds ? rev - 1 : 0xffffffff, rev);
        if (!patchIds) list.reset();
        for (const r of recs) {
          if (patchIds && !patchIds.includes(r.id)) continue;
          list.set(r.id, r.parent, {
            flags: 0,
            transform: [1, 0, 0, 1, r.x, r.y],
            opacity: 1,
            width: r.w,
            height: r.h,
            coarseBelow: 0,
            reach: 0,
            unsupported: 0,
            paths: [{ kind: "rect", w: r.w, h: r.h, radii: [0, 0, 0, 0], smoothing: 0 }],
            ops: r.ops,
            coarse: [],
          });
        }
        return [...list.finish()];
      };
      // Control-Center-sized wide-blur view (800x800, 393x852 clipped frame at zoom 2.54, dpr 2)
      // whose d=2 WideBlurCache exceeds a 48 MiB GPU / 2 MiB tile budget, forcing the degraded
      // direct-tile fallback while leaving room for the 2.5 MiB `gpuPixels` read-back buffer.
      const makeTightScene = (accent: [number, number, number, number]): Rec[] => {
        const out: Rec[] = [
          {
            id: 1,
            parent: ROOT,
            x: -200,
            y: -200,
            w: 1200,
            h: 1600,
            ops: fillOp([0.09, 0.11, 0.15, 1]),
          },
          { id: 2, parent: ROOT, x: 0, y: 0, w: 393, h: 852, ops: clipChildrenOps },
          { id: 100, parent: 2, x: 0, y: 0, w: 393, h: 852, ops: fillOp([0.96, 0.94, 0.89, 1]) },
        ];
        let id = 101;
        for (let i = 0; i < 18; i++) {
          const c: [number, number, number, number] =
            i % 3 === 0 ? accent : i % 3 === 1 ? [0.1, 0.3, 0.85, 1] : [0.12, 0.65, 0.3, 1];
          out.push({ id: id++, parent: 2, x: i * 22, y: 0, w: 9, h: 852, ops: fillOp(c) });
        }
        for (let j = 0; j < 20; j++) {
          out.push({
            id: id++,
            parent: 2,
            x: 0,
            y: j * 42,
            w: 393,
            h: 5,
            ops: fillOp([0.06, 0.07, 0.11, 1]),
          });
        }
        out.push(
          {
            id: 20,
            parent: 2,
            x: 24,
            y: 48,
            w: 164,
            h: 164,
            ops: bgBlurOp(135.91, [1, 1, 1, 0.14]),
          },
          {
            id: 21,
            parent: 2,
            x: 205,
            y: 48,
            w: 164,
            h: 164,
            ops: bgBlurOp(135.91, [1, 1, 1, 0.14]),
          },
          {
            id: 22,
            parent: 2,
            x: 24,
            y: 232,
            w: 345,
            h: 140,
            ops: bgBlurOp(135.91, [1, 1, 1, 0.14]),
          },
          { id: 23, parent: 2, x: 0, y: 0, w: 393, h: 852, ops: bgBlurOp(24, [0, 0, 0, 0.12]) },
        );
        return out;
      };
      const tightV1 = buildList(makeTightScene([0.92, 0.18, 0.14, 1]), 1);
      const tightPatchV2 = buildList(makeTightScene([0.08, 0.82, 0.78, 1]), 2, [101, 104, 107]);

      const res = await page.evaluate(
        async ({ tightV1, tightPatchV2, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes, maxDelta };
          };
          const drain = async (engine: InstanceType<typeof glue.Engine>) => {
            for (let i = 0; i < 16; i++) {
              const done = await engine.gpuFinished?.();
              if (done === undefined) break;
              check(done);
            }
          };
          const readPx = async (engine: InstanceType<typeof glue.Engine>) => {
            await drain(engine);
            const raw = await engine.gpuPixels?.();
            if (!(raw instanceof Uint8Array)) throw new Error(raw?.message ?? "gpuPixels failed");
            return new Uint8Array(raw);
          };
          const makeEngine = async (limits: Record<string, number>) => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            for (const [k, v] of Object.entries(limits)) {
              if (engine.setLimit) check(engine.setLimit(k, v));
            }
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.renderGpuAhead ||
              !engine.gpuPixels
            ) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(tightV1)));
            return engine;
          };
          const bg = new Float32Array([0.12, 0.14, 0.18, 1]);
          const [w, h, zoom, dpr] = [800, 800, 2.54, 2];

          const runStep = async (
            engine: InstanceType<typeof glue.Engine>,
            x: number,
            y: number,
            requireExact: boolean,
          ) => {
            const renderGpu = engine.renderGpu;
            const renderGpuAhead = engine.renderGpuAhead;
            if (!renderGpu || !renderGpuAhead) throw new Error("missing GPU entry points");
            const take = (
              o: ReturnType<NonNullable<InstanceType<typeof glue.Engine>["renderGpu"]>>,
            ) => {
              const s = {
                ok: o.ok,
                message: o.message,
                plan: o.plan,
                exact: o.exact,
                pending: o.pending,
                inProgress: o.in_progress,
                reduced: o.reduced,
                standin: o.standin,
              };
              o.free();
              if (!s.ok) throw new Error(s.message);
              return s;
            };
            const exactSnapshots: Uint8Array[] = [];
            let f = take(renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, false, 8, true));
            await drain(engine);
            if (!requireExact && f.exact) exactSnapshots.push(await readPx(engine));
            let slices = 0;
            const done = (s: typeof f) =>
              requireExact
                ? s.exact && s.pending === 0 && !s.inProgress
                : s.pending === 0 && !s.inProgress;
            while (!done(f) && slices < 120) {
              const a = take(renderGpuAhead.call(engine, bg, 8));
              await drain(engine);
              f = take(renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, false, -1, true));
              await drain(engine);
              if (!requireExact && f.exact) exactSnapshots.push(await readPx(engine));
              slices++;
              if (done(f) && a.pending === 0 && !a.inProgress) break;
            }
            const pixels = await readPx(engine);
            let afterAhead = { pending: 0, inProgress: false };
            const afterPresent: {
              moving: boolean;
              pending: number;
              inProgress: boolean;
              exact: boolean;
              reduced: number;
            }[] = [];
            if (!requireExact) {
              const aa = take(renderGpuAhead.call(engine, bg, 8));
              await drain(engine);
              afterAhead = { pending: aa.pending, inProgress: aa.inProgress };
              for (const moving of [false, true]) {
                const ap = take(
                  renderGpu.call(engine, w, h, zoom, x, y, dpr, bg, moving, -1, true),
                );
                await drain(engine);
                if (ap.exact) exactSnapshots.push(await readPx(engine));
                afterPresent.push({ moving, ...ap });
              }
            }
            return { f, slices, pixels, exactSnapshots, afterAhead, afterPresent };
          };

          // Create the tight-budget (48 MiB GPU, 2 MiB tile) engine FIRST in this page.
          const tightSteps: {
            name: string;
            x: number;
            y: number;
            f: {
              plan: number;
              exact: boolean;
              pending: number;
              inProgress: boolean;
              reduced: number;
              standin: boolean;
            };
            slices: number;
            pixels: Uint8Array;
            exactSnapshots: Uint8Array[];
            afterAhead: { pending: number; inProgress: boolean };
            afterPresent: Awaited<ReturnType<typeof runStep>>["afterPresent"];
          }[] = [];
          const engTight = await makeEngine({
            gpu_bytes: 48 * 1024 * 1024,
            tile_bytes: 2 * 1024 * 1024,
          });
          try {
            const rest = await runStep(engTight, 0, 0, false);
            tightSteps.push({ name: "rest", x: 0, y: 0, ...rest });
            const pan = await runStep(engTight, -13, -17, false);
            tightSteps.push({ name: "pan", x: -13, y: -17, ...pan });
            check(engTight.apply(new Uint8Array(tightPatchV2)));
            const edit = await runStep(engTight, 0, 0, false);
            tightSteps.push({ name: "edit", x: 0, y: 0, ...edit });
          } finally {
            engTight.free();
          }

          // Compute unbounded 0:0 exact references afterwards for pixel comparisons.
          const refs: Record<string, { exact: boolean; pending: number; pixels: Uint8Array }> = {};
          const engRef = await makeEngine({});
          try {
            const rRest = await runStep(engRef, 0, 0, true);
            refs.rest = { exact: rRest.f.exact, pending: rRest.f.pending, pixels: rRest.pixels };
            const rPan = await runStep(engRef, -13, -17, true);
            refs.pan = { exact: rPan.f.exact, pending: rPan.f.pending, pixels: rPan.pixels };
            check(engRef.apply(new Uint8Array(tightPatchV2)));
            const rEdit = await runStep(engRef, 0, 0, true);
            refs.edit = { exact: rEdit.f.exact, pending: rEdit.f.pending, pixels: rEdit.pixels };
          } finally {
            engRef.free();
          }

          return tightSteps.map((s) => {
            const ref = refs[s.name];
            if (!ref) throw new Error(`missing ref for ${s.name}`);
            const diff = diffStats(s.pixels, ref.pixels);
            let wrongExact = 0;
            for (const snap of s.exactSnapshots) {
              if (diffStats(snap, ref.pixels).maxDelta !== 0) wrongExact++;
            }
            return {
              name: s.name,
              refExact: ref.exact,
              refPending: ref.pending,
              plan: s.f.plan,
              exact: s.f.exact,
              pending: s.f.pending,
              inProgress: s.f.inProgress,
              reduced: s.f.reduced,
              slices: s.slices,
              diff,
              wrongExact,
              afterAhead: s.afterAhead,
              afterPresent: s.afterPresent,
            };
          });
        },
        {
          tightV1,
          tightPatchV2,
          expectedBackend: build === "webgl" ? "webgl2" : "webgpu",
        },
      );

      console.log(`[wide-blur-384-tight ${build}] ${JSON.stringify(res)}`);
      for (const row of res) {
        expect(row.refExact, `${row.name} reference settled exact`).toBe(true);
        expect(row.refPending, `${row.name} reference has nothing pending`).toBe(0);
        expect(row.wrongExact, `${row.name} never reported wrong-exact`).toBe(0);
        expect(row.pending, `${row.name} settled cleanly`).toBe(0);
        expect(row.inProgress, `${row.name} finished progress`).toBe(false);
        expect(row.afterAhead, `${row.name} stays settled on follow-up ahead`).toEqual({
          pending: 0,
          inProgress: false,
        });
        for (const present of row.afterPresent) {
          const name = `${row.name} ${present.moving ? "moving" : "still"} follow-up present`;
          expect(present.pending, `${name} stays settled`).toBe(0);
          expect(present.inProgress, `${name} stays idle`).toBe(false);
          if (!present.exact) {
            expect(present.reduced, `${name} preserves the reduction`).toBeGreaterThan(0);
          }
        }
        if (row.exact) {
          expect(row.diff.maxDelta, `${row.name} exact pixels match the reference`).toBe(0);
        } else {
          expect(row.reduced, `${row.name} degraded tiles report reduced`).toBeGreaterThan(0);
        }
        expect(
          row.diff.maxDelta,
          `${row.name} degraded direct tiles stay visibly closer than CoarseWhole (74-92)`,
        ).toBeLessThanOrEqual(45);
      }
    });

    test("fused 2x-downsampled level-1 background blurs match whole frames across 512 px tile seams and odd pans", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const rect = (
        id: number,
        parent: number,
        x: number,
        y: number,
        w: number,
        h: number,
        ops: WireRecord["ops"],
      ) => {
        list.set(id, parent, {
          flags: 0,
          transform: [1, 0, 0, 1, x, y],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
          ops,
          coarse: [],
        });
      };
      // Rich striped backdrop spanning [0, 1024] x [0, 1024].
      for (let i = 0; i < 32; i++) {
        rect(1 + i, ROOT, i * 32, 0, 16, 1024, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: {
              kind: "solid",
              color: i % 2 === 0 ? [0.95, 0.25, 0.15, 1] : [0.15, 0.45, 0.92, 1],
            },
          },
        ]);
      }
      // Unclipped root background blur (r=24 -> sigma=10.8, fused level-1) crossing x=512.
      rect(100, ROOT, 440, 80, 160, 160, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 24 },
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [1, 1, 1, 0.2] } },
      ]);
      // Disjoint sibling background blur (shares backdrop pyramid) + overlapping sibling on top,
      // plus a level-0 blur (r=12 -> sigma=5.4 <= DIRECT_SIGMA_MAX) inside an isolation scope.
      rect(101, ROOT, 440, 280, 160, 140, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 28 },
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0, 0, 0, 0.2] } },
      ]);
      rect(102, ROOT, 480, 320, 120, 120, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 26 },
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.2, 0.9, 0.5, 0.25] },
        },
      ]);
      list.set(110, ROOT, {
        flags: FLAG.isolate,
        transform: [1, 0, 0, 1, 440, 440],
        opacity: 0.9,
        width: 160,
        height: 120,
        coarseBelow: 0,
        reach: 0,
        unsupported: 0,
        paths: [{ kind: "rect", w: 160, h: 120, radii: [0, 0, 0, 0], smoothing: 0 }],
        ops: [{ op: "children" }],
        coarse: [],
      });
      rect(111, 110, 0, 0, 160, 120, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 16 },
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.85, 0.55, 0.2, 0.2] },
        },
      ]);
      // Clipped background blur crossing y=512 (sigma=12.6, fused level-1).
      rect(200, ROOT, 420, 440, 200, 180, [
        { op: "clip", path: 0, evenOdd: false },
        { op: "children" },
        { op: "unclip" },
      ]);
      rect(201, 200, 0, 0, 200, 180, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.1, 0.7, 0.2, 1] },
        },
      ]);
      rect(202, 200, 40, 20, 120, 140, [
        {
          op: "fill",
          path: 0,
          evenOdd: false,
          paint: { kind: "solid", color: [0.9, 0.8, 0.1, 1] },
        },
      ]);
      rect(203, 200, 20, 30, 160, 120, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 28 },
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [1, 1, 1, 0.15] } },
      ]);
      const bytes = [...list.finish()];

      const res = await page.evaluate(
        async ({ bytes, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytesDiff = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytesDiff++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes: bytesDiff, maxDelta };
          };
          const makeEngine = async () => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            if (!engine.attachGpu || !engine.renderGpu || !engine.gpuPixels) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(bytes)));
            return engine;
          };
          const bg = new Float32Array([0.1, 0.1, 0.12, 1]);
          const [w, h] = [768, 768];
          const out = [];
          for (const [px, py] of [
            [0, 0],
            [-13, -19],
          ] as const) {
            let exact = false;
            let plan = -1;
            let tPx: Uint8Array;
            const tEng = await makeEngine();
            try {
              if (!tEng.renderGpu || !tEng.gpuPixels) throw new Error("missing GPU entry points");
              for (let i = 0; i < 60 && !exact; i++) {
                const r = tEng.renderGpu(w, h, 1, px, py, 1, bg, false, 40, true);
                plan = r.plan;
                exact = r.exact;
                check(r);
                await tEng.gpuFinished?.();
              }
              const raw = await tEng.gpuPixels();
              if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
              tPx = new Uint8Array(raw);
            } finally {
              tEng.free();
            }
            let wExact = false;
            let wPx: Uint8Array;
            const wEng = await makeEngine();
            try {
              if (!wEng.renderGpu || !wEng.gpuPixels) throw new Error("missing GPU entry points");
              const wr = wEng.renderGpu(w, h, 1, px, py, 1, bg, false, 0, true);
              wExact = wr.exact;
              check(wr);
              const raw = await wEng.gpuPixels();
              if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
              wPx = new Uint8Array(raw);
            } finally {
              wEng.free();
            }
            out.push({
              pan: [px, py],
              plan,
              exact,
              wExact,
              diff: diffStats(tPx, wPx),
            });
          }
          return out;
        },
        { bytes, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      for (const row of res) {
        expect(row.plan, `pan ${row.pan} uses ordinary tiles`).toBe(0);
        expect(row.exact, `pan ${row.pan} tiled exact`).toBe(true);
        expect(row.wExact, `pan ${row.pan} whole exact`).toBe(true);
        expect(row.diff, `pan ${row.pan} tiled == whole`).toEqual({ bytes: 0, maxDelta: 0 });
      }
    });

    test("clipped pyramid blurs crossing 512 px tile seams match whole frames byte-for-byte", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);
      const makeClippedScene = (rotDeg: number, blurR: number): number[] => {
        const list = new ListWriter(0xffffffff, 1);
        list.reset();
        const add = (
          id: number,
          parent: number,
          x: number,
          y: number,
          w: number,
          h: number,
          ops: WireRecord["ops"],
          transform?: [number, number, number, number, number, number],
        ) => {
          list.set(id, parent, {
            flags: 0,
            transform: transform ?? [1, 0, 0, 1, x, y],
            opacity: 1,
            width: w,
            height: h,
            coarseBelow: 0,
            reach: 0,
            unsupported: 0,
            paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
            ops,
            coarse: [],
          });
        };
        const solid = (color: [number, number, number, number]): WireRecord["ops"] => [
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
        ];
        // Bright surround to verify ancestor clips stop backdrop blur sampling.
        add(1, ROOT, -200, -200, 1200, 1200, solid([1, 0, 1, 1]));
        // Filled clip frame crossing x=512 at zoom 1.5 (x=200..440 -> device 300..660).
        add(2, ROOT, 200, 40, 240, 200, [
          {
            op: "fill",
            path: 0,
            evenOdd: false,
            paint: { kind: "solid", color: [0.06, 0.14, 0.34, 1] },
          },
          { op: "clip", path: 0, evenOdd: false },
          { op: "children" },
          { op: "unclip" },
        ]);
        add(3, 2, 20, 20, 90, 160, solid([0.95, 0.3, 0.18, 1]));
        add(4, 2, 130, 30, 90, 140, solid([0.16, 0.84, 0.44, 1]));
        add(5, 2, 0, 0, 240, 200, [
          { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 55 },
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [1, 1, 1, 0.12] } },
        ]);
        // Unfilled clip frame crossing x=512 at zoom 1.5 (x=150..370 -> device 225..555),
        // both unrotated and rotated 12 degrees, with wide and sub-threshold blurs.
        const rad = (rotDeg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        add(
          8,
          ROOT,
          150,
          380,
          220,
          160,
          [{ op: "clip", path: 0, evenOdd: false }, { op: "children" }, { op: "unclip" }],
          rotDeg === 0 ? [1, 0, 0, 1, 150, 380] : [c, s, -s, c, 150, 380],
        );
        add(10, 8, 0, 0, 110, 160, solid([0.92, 0.72, 0.12, 1]));
        add(11, 8, 110, 0, 110, 160, solid([0.12, 0.42, 0.86, 1]));
        add(9, 8, 0, 0, 220, 160, [
          { op: "backgroundBlur", paths: [0], evenOdd: false, radius: blurR },
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [0, 0, 0, 0.14] } },
        ]);
        return [...list.finish()];
      };

      const variants = [
        { label: "rot12-r45", bytes: makeClippedScene(12, 45), pans: [[0, 0] as const] },
        {
          label: "rot0-r45",
          bytes: makeClippedScene(0, 45),
          pans: [[0, 0] as const, [-512 / 1.5, 0] as const],
        },
        { label: "rot12-r30", bytes: makeClippedScene(12, 30), pans: [[0, 0] as const] },
      ];

      const res = await page.evaluate(
        async ({ variants, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytesDiff = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytesDiff++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes: bytesDiff, maxDelta };
          };
          const makeEngine = async (bytes: number[]) => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.renderGpuAhead ||
              !engine.gpuPixels
            ) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(bytes)));
            return engine;
          };
          const bg = new Float32Array([0.1, 0.1, 0.12, 1]);
          const [w, h, zoom] = [800, 800, 1.5];
          const out = [];
          for (const v of variants) {
            for (const [px, py] of v.pans) {
              let exact = false;
              let plan = -1;
              let tPx: Uint8Array;
              const tEng = await makeEngine(v.bytes);
              try {
                if (!tEng.renderGpu || !tEng.renderGpuAhead || !tEng.gpuPixels)
                  throw new Error("missing GPU entry points");
                let r = tEng.renderGpu(w, h, zoom, px, py, 1, bg, false, 8, true);
                plan = r.plan;
                exact = r.exact;
                let pending = r.pending;
                check(r);
                await tEng.gpuFinished?.();
                for (let i = 0; i < 200 && (!exact || pending > 0); i++) {
                  check(tEng.renderGpuAhead(bg, 8));
                  await tEng.gpuFinished?.();
                  r = tEng.renderGpu(w, h, zoom, px, py, 1, bg, false, -1, true);
                  plan = r.plan;
                  exact = r.exact;
                  pending = r.pending;
                  check(r);
                  await tEng.gpuFinished?.();
                }
                const raw = await tEng.gpuPixels();
                if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
                tPx = new Uint8Array(raw);
              } finally {
                tEng.free();
              }
              let wExact = false;
              let wPx: Uint8Array;
              const wEng = await makeEngine(v.bytes);
              try {
                if (!wEng.renderGpu || !wEng.gpuPixels) throw new Error("missing GPU entry points");
                const wr = wEng.renderGpu(w, h, zoom, px, py, 1, bg, false, 0, true);
                wExact = wr.exact;
                check(wr);
                const raw = await wEng.gpuPixels();
                if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
                wPx = new Uint8Array(raw);
              } finally {
                wEng.free();
              }
              out.push({
                label: v.label,
                pan: [px, py],
                plan,
                exact,
                wExact,
                diff: diffStats(tPx, wPx),
              });
            }
          }
          return out;
        },
        { variants, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      for (const row of res) {
        expect(row.plan, `${row.label} pan ${row.pan} uses ordinary tiles`).toBe(0);
        expect(row.exact, `${row.label} pan ${row.pan} tiled exact`).toBe(true);
        expect(row.wExact, `${row.label} pan ${row.pan} whole exact`).toBe(true);
        expect(row.diff, `${row.label} pan ${row.pan} tiled == whole`).toEqual({
          bytes: 0,
          maxDelta: 0,
        });
      }
    });

    test("clear and frosted glass lenses match whole frames across tile seams over a zoom sweep", async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await openEngine(page, build);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const add = (
        id: number,
        parent: number,
        x: number,
        y: number,
        w: number,
        h: number,
        ops: WireRecord["ops"],
        radii: [number, number, number, number] = [0, 0, 0, 0],
      ) => {
        list.set(id, parent, {
          flags: 0,
          transform: [1, 0, 0, 1, x, y],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h, radii, smoothing: 0 }],
          ops,
          coarse: [],
        });
      };
      const solid = (color: [number, number, number, number]): WireRecord["ops"] => [
        { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } },
      ];
      // High-contrast striped backdrop spanning [-50, 650] x [-50, 650] to expose rim mip shifts.
      add(100, ROOT, -50, -50, 700, 700, solid([0.14, 0.16, 0.22, 1]));
      for (let i = 0; i < 20; i++) {
        add(
          101 + i,
          ROOT,
          -50 + i * 35,
          -50,
          17,
          700,
          solid(i % 2 === 0 ? [0.94, 0.28, 0.16, 1] : [0.16, 0.56, 0.94, 1]),
        );
        add(
          141 + i,
          ROOT,
          -50,
          -50 + i * 35,
          700,
          10,
          solid(i % 2 === 0 ? [0.96, 0.86, 0.18, 0.7] : [0.12, 0.82, 0.44, 0.7]),
        );
      }
      add(10, ROOT, 180, 180, 140, 140, [
        { op: "backgroundBlur", paths: [0], evenOdd: false, radius: 20 },
        ...solid([1, 1, 1, 0.1]),
      ]);
      const makeGlass = (
        w: number,
        h: number,
        frost: number,
        refraction: number,
        dispersion: number,
      ): WireRecord["ops"] => [
        {
          op: "glass",
          paths: [0],
          evenOdd: false,
          kind: GLASS_KIND.box,
          inradius: Math.min(w, h) * 0.5,
          angle: -45,
          intensity: 80,
          refraction,
          depth: 10,
          dispersion,
          frost,
          splay: 0,
          boxRadii: [14, 14, 14, 14],
          boxSmoothing: [0, 0, 0, 0],
        },
      ];
      add(11, ROOT, 230, 230, 60, 60, makeGlass(60, 60, 4, 60, 30), [14, 14, 14, 14]);
      add(12, ROOT, 20, 150, 300, 110, makeGlass(300, 110, 0, 80, 0), [14, 14, 14, 14]);
      add(13, ROOT, 300, 20, 120, 300, makeGlass(120, 300, 0, 100, 20), [14, 14, 14, 14]);
      const bytes = [...list.finish()];

      const res = await page.evaluate(
        async ({ bytes, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const check = (out: { ok: boolean; message: string; free(): void }) => {
            const { ok, message } = out;
            out.free();
            if (!ok) throw new Error(message);
          };
          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytesDiff = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytesDiff++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes: bytesDiff, maxDelta };
          };
          const makeEngine = async () => {
            let dev = await glue.createGpu(null, 0);
            for (let attempt = 0; attempt < 3 && !dev.ok; attempt++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}`;
              dev.free();
              throw new Error(msg);
            }
            const engine = new glue.Engine(0, 0);
            if (
              !engine.attachGpu ||
              !engine.renderGpu ||
              !engine.renderGpuAhead ||
              !engine.gpuPixels
            ) {
              dev.free();
              engine.free();
              throw new Error("missing GPU entry points");
            }
            check(engine.attachGpu(dev));
            dev.free();
            check(engine.apply(new Uint8Array(bytes)));
            return engine;
          };
          const bg = new Float32Array([0.1, 0.1, 0.12, 1]);
          const [w, h] = [800, 800];
          const cases: { zoom: number; x: number; y: number; maxDelta: number }[] = [
            { zoom: 1.4, x: 0, y: 0, maxDelta: 1 },
            // Odd device-pixel pan (-5 * 1.4 = -7 px): emulated vs hardware 2x2 derivatives on
            // rim corners still differ by up to ~19/255 (far below pre-#377 main).
            { zoom: 1.4, x: -5, y: -5, maxDelta: 24 },
            { zoom: 1.7, x: 0, y: 0, maxDelta: 1 },
            { zoom: 2, x: 0, y: 0, maxDelta: 1 },
            { zoom: 2.5, x: 0, y: 0, maxDelta: 1 },
            { zoom: 3, x: 0, y: 0, maxDelta: 1 },
          ];
          const out = [];
          for (const { zoom, x, y, maxDelta } of cases) {
            let exact = false;
            let plan = -1;
            let pending = 1;
            let tPx: Uint8Array;
            const tEng = await makeEngine();
            try {
              if (!tEng.renderGpu || !tEng.renderGpuAhead || !tEng.gpuPixels)
                throw new Error("missing GPU entry points");
              let r = tEng.renderGpu(w, h, zoom, x, y, 1, bg, false, 8, true);
              plan = r.plan;
              exact = r.exact;
              pending = r.pending;
              check(r);
              await tEng.gpuFinished?.();
              for (let i = 0; i < 200 && (!exact || pending > 0); i++) {
                check(tEng.renderGpuAhead(bg, 8));
                await tEng.gpuFinished?.();
                r = tEng.renderGpu(w, h, zoom, x, y, 1, bg, false, -1, true);
                plan = r.plan;
                exact = r.exact;
                pending = r.pending;
                check(r);
                await tEng.gpuFinished?.();
              }
              const raw = await tEng.gpuPixels();
              if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
              tPx = new Uint8Array(raw);
            } finally {
              tEng.free();
            }
            let wExact = false;
            let wPx: Uint8Array;
            const wEng = await makeEngine();
            try {
              if (!wEng.renderGpu || !wEng.gpuPixels) throw new Error("missing GPU entry points");
              const wr = wEng.renderGpu(w, h, zoom, x, y, 1, bg, false, 0, true);
              wExact = wr.exact;
              check(wr);
              await wEng.gpuFinished?.();
              const raw = await wEng.gpuPixels();
              if (!(raw instanceof Uint8Array)) throw new Error(raw.message);
              wPx = new Uint8Array(raw);
            } finally {
              wEng.free();
            }
            out.push({
              zoom,
              x,
              y,
              maxDelta,
              plan,
              exact,
              pending,
              wExact,
              diff: diffStats(tPx, wPx),
            });
          }
          return out;
        },
        { bytes, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      console.log(`[glass-zoom-sweep ${build}] ${JSON.stringify(res)}`);
      for (const row of res) {
        const label = `zoom ${row.zoom} pan (${row.x}, ${row.y})`;
        expect(row.plan, `${label} uses ordinary tiles`).toBe(0);
        expect(row.exact, `${label} tiled exact`).toBe(true);
        expect(row.pending, `${label} nothing pending`).toBe(0);
        expect(row.wExact, `${label} whole exact`).toBe(true);
        expect(
          row.diff.maxDelta,
          `${label} whole == tiled on lens rims: ${JSON.stringify(row.diff)}`,
        ).toBeLessThanOrEqual(row.maxDelta);
      }
    });
  });

  test.describe(`GPU memory budget and tile page eviction (${build})`, () => {
    test("panned wide-blur views stay exact across mobile GPU memory budgets (128, 160, 192 MiB)", async ({
      page,
    }) => {
      test.setTimeout(360_000);
      await openEngine(page, build);
      const makePhoneList = (edited: boolean, patchOnly: boolean) => {
        const list = new ListWriter(patchOnly ? 1 : 0xffffffff, patchOnly ? 2 : 1);
        if (!patchOnly) list.reset();
        const add = (
          id: number,
          parent: number,
          x: number,
          y: number,
          w: number,
          h: number,
          ops: WireRecord["ops"],
          radii: [number, number, number, number] = [0, 0, 0, 0],
        ) => {
          list.set(id, parent, {
            flags: 0,
            transform: [1, 0, 0, 1, x, y],
            opacity: 1,
            width: w,
            height: h,
            coarseBelow: 0,
            reach: 0,
            unsupported: 0,
            paths: [{ kind: "rect", w, h, radii, smoothing: 0 }],
            ops,
            coarse: [],
          });
        };
        const solid = (c: [number, number, number], a = 1): WireRecord["ops"] => [
          { op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color: [...c, a] } },
        ];
        if (patchOnly) {
          add(3, 2, 300, 780, 60, 40, solid([0.08, 0.86, 0.78]));
          return [...list.finish()];
        }
        const bgBlur = (
          r: number,
          tint: [number, number, number],
          a: number,
        ): WireRecord["ops"] => [
          { op: "backgroundBlur", paths: [0], evenOdd: false, radius: r },
          ...solid(tint, a),
        ];
        const glass = (w: number, h: number): WireRecord["ops"] => [
          {
            op: "glass",
            paths: [0],
            evenOdd: false,
            kind: GLASS_KIND.box,
            inradius: Math.min(w, h) * 0.5,
            angle: -45,
            intensity: 80,
            refraction: 20,
            depth: 10,
            dispersion: 0,
            frost: 3,
            splay: 0,
            boxRadii: [14, 14, 14, 14],
            boxSmoothing: [0, 0, 0, 0],
          },
        ];
        add(1, ROOT, -400, -400, 1200, 1700, solid([1, 0, 1]));
        add(2, ROOT, 0, 0, 393, 852, [
          { op: "clip", path: 0, evenOdd: false },
          { op: "children" },
          { op: "unclip" },
        ]);
        let id = 100;
        add(id++, 2, 0, 0, 393, 852, solid([0.96, 0.95, 0.9]));
        for (let i = 0; i < Math.ceil(393 / 23); i++) {
          add(
            id++,
            2,
            i * 23,
            0,
            9,
            852,
            solid(
              i % 3 === 0 ? [0.92, 0.2, 0.15] : i % 3 === 1 ? [0.1, 0.3, 0.85] : [0.1, 0.65, 0.3],
            ),
          );
        }
        for (let j = 0; j < Math.ceil(852 / 41); j++) {
          add(id++, 2, 0, j * 41, 393, 4, solid([0.05, 0.05, 0.08]));
        }
        add(3, 2, 300, 780, 60, 40, solid(edited ? [0.08, 0.86, 0.78] : [0.92, 0.22, 0.14]));
        add(10, 2, 20, 120, 170, 170, bgBlur(135.91, [1, 1, 1], 0.2), [40, 40, 40, 40]);
        add(11, 2, 200, 120, 170, 170, bgBlur(135.91, [1, 1, 1], 0.2), [40, 40, 40, 40]);
        add(12, 2, 0, 0, 393, 852, bgBlur(24, [0, 0, 0], 0.2));
        add(13, 2, 20, 320, 160, 70, bgBlur(30, [1, 1, 1], 0.2), [35, 35, 35, 35]);
        add(14, 2, 40, 420, 68, 68, glass(68, 68), [34, 34, 34, 34]);
        add(15, 2, 130, 420, 68, 68, glass(68, 68), [34, 34, 34, 34]);
        return [...list.finish()];
      };
      const v1 = makePhoneList(false, false);
      const patch = makePhoneList(true, true);
      const v2 = makePhoneList(true, false);

      const res = await page.evaluate(
        async ({ v1, patch, v2, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const bg = new Float32Array([0.1, 0.1, 0.12, 1]);
          const [w, h, zoom, cx, cy, dpr] = [824, 1830, 1, 9, 30, 2];
          const [px, py] = [cx - 37, cy - 53];

          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytes = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytes++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes, maxDelta };
          };
          const drain = async (e: InstanceType<typeof glue.Engine>) => {
            for (let i = 0; i < 16; i++) {
              const done = await e.gpuFinished?.();
              if (done === undefined) break;
              const ok = done.ok;
              const message = done.message;
              done.free();
              if (!ok) throw new Error(message);
            }
          };
          const readPx = async (e: InstanceType<typeof glue.Engine>) => {
            await drain(e);
            const raw = await e.gpuPixels?.();
            if (!(raw instanceof Uint8Array)) throw new Error(raw?.message ?? "gpuPixels failed");
            return new Uint8Array(raw);
          };
          const makeEngine = async (list: number[], gpuMiB: number, tileMiB: number) => {
            let dev = await glue.createGpu(null, 0);
            for (let i = 0; i < 3 && !dev.ok; i++) {
              dev.free();
              await new Promise((r) => setTimeout(r, 300));
              dev = await glue.createGpu(null, 0);
            }
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}, got ${dev.backend}`;
              dev.free();
              throw new Error(msg);
            }
            const e = new glue.Engine(0, 0);
            if (gpuMiB > 0) e.setLimit("gpu_bytes", gpuMiB << 20).free();
            if (tileMiB > 0) e.setLimit("tile_bytes", tileMiB << 20).free();
            const att = e.attachGpu?.(dev);
            dev.free();
            if (!att?.ok) {
              const msg = att?.message ?? "attachGpu failed";
              att?.free();
              e.free();
              throw new Error(msg);
            }
            att.free();
            const ap = e.apply(new Uint8Array(list));
            const apOk = ap.ok;
            const apMsg = ap.message;
            ap.free();
            if (!apOk) {
              e.free();
              throw new Error(apMsg);
            }
            return e;
          };
          const settle = async (
            e: InstanceType<typeof glue.Engine>,
            x: number,
            y: number,
            refPx?: Uint8Array,
          ) => {
            const take = (
              o: ReturnType<NonNullable<InstanceType<typeof glue.Engine>["renderGpu"]>>,
            ) => {
              const f = {
                ok: o.ok,
                message: o.message,
                plan: o.plan,
                exact: o.exact,
                pending: o.pending,
                inProgress: o.in_progress,
                held: o.held,
              };
              o.free();
              if (!f.ok) throw new Error(f.message);
              return f;
            };
            const render = (budget: number) => {
              const o = e.renderGpu?.(w, h, zoom, x, y, dpr, bg, false, budget, true);
              if (!o) throw new Error("missing renderGpu");
              return take(o);
            };
            let f = render(8);
            await drain(e);
            let badExactMid = 0;
            let exactWithPending = 0;
            if (f.exact && f.pending > 0) exactWithPending++;
            if (refPx && f.exact) {
              const mid = diffStats(await readPx(e), refPx);
              if (mid.bytes !== 0) badExactMid++;
            }
            let slices = 0;
            while ((!f.exact || f.pending > 0 || f.inProgress) && slices < 400) {
              const a = e.renderGpuAhead?.(bg, 8);
              if (!a) throw new Error("missing renderGpuAhead");
              take(a);
              await drain(e);
              f = render(-1);
              await drain(e);
              if (f.exact && f.pending > 0) exactWithPending++;
              if (refPx && f.exact) {
                const mid = diffStats(await readPx(e), refPx);
                if (mid.bytes !== 0) badExactMid++;
              }
              slices++;
            }
            return { f, slices, badExactMid, exactWithPending, px: await readPx(e) };
          };

          // Fresh unconstrained reference at the edited panned view.
          const freshRef = await (async () => {
            const e = await makeEngine(v2, 0, 0);
            try {
              return await settle(e, px, py);
            } finally {
              e.free();
            }
          })();

          // Sweep 128:16 three times in one page (bug #380 is nondeterministic across runs),
          // plus 160:16 and 192:32.
          const caps: [number, number][] = [
            [128, 16],
            [128, 16],
            [128, 16],
            [160, 16],
            [192, 32],
          ];
          const rows = [];
          for (const [idx, [gpuMiB, tileMiB]] of caps.entries()) {
            const e = await makeEngine(v1, gpuMiB, tileMiB);
            try {
              await settle(e, cx, cy);
              const ap = e.apply(new Uint8Array(patch));
              if (!ap.ok) throw new Error(ap.message);
              ap.free();
              await settle(e, cx, cy);
              const pan = await settle(e, px, py, freshRef.px);
              rows.push({
                run: idx,
                gpuMiB,
                tileMiB,
                plan: pan.f.plan,
                exact: pan.f.exact,
                pending: pan.f.pending,
                held: pan.f.held,
                slices: pan.slices,
                badExactMid: pan.badExactMid,
                exactWithPending: pan.exactWithPending,
                diff: diffStats(pan.px, freshRef.px),
              });
            } finally {
              e.free();
            }
          }
          return {
            ref: {
              plan: freshRef.f.plan,
              exact: freshRef.f.exact,
              pending: freshRef.f.pending,
            },
            rows,
          };
        },
        { v1, patch, v2, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      expect(res.ref.exact, "fresh reference is exact").toBe(true);
      expect(res.ref.pending, "fresh reference has nothing pending").toBe(0);
      for (const row of res.rows) {
        const label = `run ${row.run} (${row.gpuMiB}/${row.tileMiB} MiB)`;
        expect(row.plan, `${label} stays tiled`).toBe(0);
        expect(row.exact, `${label} settles exact`).toBe(true);
        expect(row.pending, `${label} has nothing pending`).toBe(0);
        expect(row.exactWithPending, `${label} never reports exact with pending > 0`).toBe(0);
        expect(row.badExactMid, `${label} every intermediate exact frame matches fresh`).toBe(0);
        expect(row.diff, `${label} settled pixels match fresh bit-for-bit`).toEqual({
          bytes: 0,
          maxDelta: 0,
        });
      }
    });

    test("shrinking tile page side under GPU budget pressure drops evicted tile slots cleanly", async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await openEngine(page, build);
      const list = new ListWriter(0xffffffff, 1);
      list.reset();
      const add = (
        id: number,
        x: number,
        y: number,
        w: number,
        h: number,
        color: [number, number, number, number],
      ) => {
        list.set(id, ROOT, {
          flags: 0,
          transform: [1, 0, 0, 1, x, y],
          opacity: 1,
          width: w,
          height: h,
          coarseBelow: 0,
          reach: 0,
          unsupported: 0,
          paths: [{ kind: "rect", w, h, radii: [0, 0, 0, 0], smoothing: 0 }],
          ops: [{ op: "fill", path: 0, evenOdd: false, paint: { kind: "solid", color } }],
          coarse: [],
        });
      };
      add(1, -200, -200, 1600, 2000, [0.94, 0.92, 0.88, 1]);
      for (let i = 0; i < 24; i++) {
        add(
          10 + i,
          i * 55,
          0,
          22,
          1800,
          i % 3 === 0
            ? [0.9, 0.2, 0.15, 1]
            : i % 3 === 1
              ? [0.1, 0.35, 0.85, 1]
              : [0.1, 0.65, 0.3, 1],
        );
      }
      for (let j = 0; j < 24; j++) {
        add(50 + j, 0, j * 70, 1400, 12, [0.08, 0.1, 0.16, 1]);
      }
      const bytes = [...list.finish()];

      const res = await page.evaluate(
        async ({ bytes, expectedBackend }) => {
          const name = "/engine.js";
          const glue = (await import(name)) as typeof import("@drawpane/engine/browser-glue");
          await glue.default({ module_or_path: "/engine_bg.wasm" });
          const bg = new Float32Array([0.1, 0.1, 0.12, 1]);
          const [w, h, zoom, dpr] = [824, 1830, 1, 2];

          const diffStats = (a: Uint8Array, b: Uint8Array) => {
            let bytesDiff = Math.abs(a.length - b.length);
            let maxDelta = 0;
            const n = Math.min(a.length, b.length);
            for (let i = 0; i < n; i++) {
              const d = Math.abs((a[i] ?? 0) - (b[i] ?? 0));
              if (d !== 0) {
                bytesDiff++;
                if (d > maxDelta) maxDelta = d;
              }
            }
            return { bytes: bytesDiff, maxDelta };
          };
          const drain = async (e: InstanceType<typeof glue.Engine>) => {
            for (let i = 0; i < 16; i++) {
              const done = await e.gpuFinished?.();
              if (done === undefined) break;
              const ok = done.ok;
              const message = done.message;
              done.free();
              if (!ok) throw new Error(message);
            }
          };
          const readPx = async (e: InstanceType<typeof glue.Engine>) => {
            await drain(e);
            const raw = await e.gpuPixels?.();
            if (!(raw instanceof Uint8Array)) throw new Error(raw?.message ?? "gpuPixels failed");
            return new Uint8Array(raw);
          };
          const makeEngine = async (gpuMiB: number, tileMiB: number) => {
            const dev = await glue.createGpu(null, 0);
            if (!dev.ok || dev.backend !== expectedBackend) {
              const msg = dev.message || `expected ${expectedBackend}, got ${dev.backend}`;
              dev.free();
              throw new Error(msg);
            }
            const e = new glue.Engine(0, 0);
            if (gpuMiB > 0) e.setLimit("gpu_bytes", gpuMiB << 20).free();
            if (tileMiB > 0) e.setLimit("tile_bytes", tileMiB << 20).free();
            const att = e.attachGpu?.(dev);
            dev.free();
            if (!att?.ok) {
              const msg = att?.message ?? "attachGpu failed";
              att?.free();
              e.free();
              throw new Error(msg);
            }
            att.free();
            e.apply(new Uint8Array(bytes)).free();
            return e;
          };
          const settle = async (e: InstanceType<typeof glue.Engine>, x: number, y: number) => {
            const take = (
              o: ReturnType<NonNullable<InstanceType<typeof glue.Engine>["renderGpu"]>>,
            ) => {
              const f = {
                ok: o.ok,
                message: o.message,
                plan: o.plan,
                exact: o.exact,
                pending: o.pending,
                inProgress: o.in_progress,
                held: o.held,
              };
              o.free();
              if (!f.ok) throw new Error(f.message);
              return f;
            };
            const render = (budget: number) => {
              const o = e.renderGpu?.(w, h, zoom, x, y, dpr, bg, false, budget, true);
              if (!o) throw new Error("missing renderGpu");
              return take(o);
            };
            let f = render(8);
            await drain(e);
            let slices = 0;
            while ((!f.exact || f.pending > 0 || f.inProgress) && slices < 300) {
              const a = e.renderGpuAhead?.(bg, 8);
              if (!a) throw new Error("missing renderGpuAhead");
              take(a);
              await drain(e);
              f = render(-1);
              await drain(e);
              slices++;
            }
            return { f, slices, px: await readPx(e) };
          };
          const freshAt = async (x: number, y: number) => {
            const e = await makeEngine(0, 0);
            try {
              const s = await settle(e, x, y);
              return s.px;
            } finally {
              e.free();
            }
          };

          // Warm an 8-tile 2048x2048 (16 MiB) page under the 128 MiB mobile GPU budget, then
          // upload 1024x1024 (4 MiB) GPU images so non-transient GPU bytes sweep through the
          // 16 MiB -> 4 MiB page-shrink window (`room = 128 - 32 - beside` in (4 MiB, 16 MiB),
          // leaving >= 24 MiB for pixel readback). After each step in the sweep, check both a
          // small pan (all 8 tile keys unchanged) and a seam-crossing pan (new tile slots
          // allocated) against fresh renders.
          const canvas = new OffscreenCanvas(1024, 1024);
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("no 2D context");
          ctx.fillStyle = "#336699";
          ctx.fillRect(0, 0, 1024, 1024);
          const bitmap = await createImageBitmap(canvas);
          const refSameKeys = await freshAt(-13, -17);
          const refCrossSeam = await freshAt(-180, -17);

          const e = await makeEngine(128, 16);
          const rows = [];
          try {
            const init = await settle(e, 0, 0);
            let uploaded = 0;
            // Preload 10 x 4 MiB images (40 MiB), still comfortably above the 16 MiB threshold.
            for (let id = 1; id <= 10; id++) {
              const put = e.putGpuImageLevel?.(id, bitmap);
              if (!put) throw new Error("missing putGpuImageLevel");
              const ok = put.ok;
              put.free();
              if (!ok) break;
              uploaded++;
            }
            // Step 4 MiB at a time across the 16 MiB -> 4 MiB page-shrink window (total up to
            // 18 x 4 MiB = 72 MiB of images, keeping total GPU bytes well below 128 MiB so
            // readback always succeeds).
            for (let id = 11; id <= 18; id++) {
              const put = e.putGpuImageLevel?.(id, bitmap);
              if (!put) throw new Error("missing putGpuImageLevel");
              const ok = put.ok;
              put.free();
              if (!ok) break;
              uploaded++;
              for (const cross of [false, true]) {
                const [tx, ty] = cross ? [-180, -17] : [-13, -17];
                const ref = cross ? refCrossSeam : refSameKeys;
                const cur = await settle(e, tx, ty);
                rows.push({
                  uploaded,
                  cross,
                  plan: cur.f.plan,
                  exact: cur.f.exact,
                  pending: cur.f.pending,
                  held: cur.f.held,
                  diff: diffStats(cur.px, ref),
                });
                await settle(e, 0, 0);
              }
            }
            return { initHeld: init.f.held, uploaded, rows };
          } finally {
            bitmap.close();
            e.free();
          }
        },
        { bytes, expectedBackend: build === "webgl" ? "webgl2" : "webgpu" },
      );

      expect(res.initHeld, "initial tiled settle populates 2048 px page").toBeGreaterThanOrEqual(8);
      expect(res.uploaded, "uploaded enough 4 MiB images to sweep through page-shrink window").toBe(
        18,
      );
      for (const row of res.rows) {
        const label = `after ${row.uploaded}x4MiB uploads (${row.cross ? "cross-seam" : "same-keys"})`;
        expect(row.exact, `${label} settles exact`).toBe(true);
        expect(row.pending, `${label} has nothing pending`).toBe(0);
        expect(row.diff, `${label} exact pixels match fresh bit-for-bit`).toEqual({
          bytes: 0,
          maxDelta: 0,
        });
      }
    });
  });
}
