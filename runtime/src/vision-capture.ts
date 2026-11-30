import { silentLog, type LogFn } from "./infra";
import type { ObsController } from "./obs-controller";

/**
 * The live game picture for the thinking layer: one still of OBS's clean game source (no overlay, no game-thread work) is
 * attached to a wake-up when the model can read images. A failure of any kind — OBS off, slow, a black frame, an answer
 * the model could not take — means the wake-up goes out without the picture; it never waits for it longer than the timeout
 * and never throws.
 */

/** A picture in the shape pi hands to the model (`ImageContent` of pi-ai): pure base64, no `data:` prefix. */
export interface PromptImage {
  type: "image";
  data: string;
  mimeType: string;
}

export const VISION_WIDTH = 1024;
export const VISION_HEIGHT = 576;
export const VISION_QUALITY = 75;
export const VISION_TIMEOUT_MS = 1_500;
/** A real frame of the game is tens of kilobytes; a black or empty capture compresses to a couple. */
export const VISION_MIN_BYTES = 4_096;

export interface VisionCaptureOptions {
  obs: Pick<ObsController, "gameScreenshot">;
  /** `llm.vision`: the model accepts images. */
  modelSeesImages: boolean;
  /** `PZ_VISION_CAPTURE` (default on): switched off for tests and headless runs. */
  enabled: boolean;
  log?: LogFn;
  timeoutMs?: number;
  now?: () => number;
}

/** Decoded size of a base64 string, without decoding it. */
export const base64Bytes = (base64: string): number => Math.floor((base64.length * 3) / 4) - (base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0);

/** Returns the picture(s) to attach to the next wake-up, or `undefined` for none. */
export function createVisionCapture(options: VisionCaptureOptions): () => Promise<PromptImage[] | undefined> {
  const log = options.log ?? silentLog;
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? VISION_TIMEOUT_MS;
  return async () => {
    if (!options.enabled || !options.modelSeesImages) return undefined;
    const started = now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const shot = await Promise.race([
        options.obs.gameScreenshot({ width: VISION_WIDTH, height: VISION_HEIGHT, quality: VISION_QUALITY, timeoutMs }),
        new Promise<{ ok: false; why: string }>((resolve) => {
          timer = setTimeout(() => resolve({ ok: false, why: "timeout" }), timeoutMs + 100);
        }),
      ]);
      const ms = now() - started;
      if (!shot.ok) {
        log("l2_vision_skipped", { why: shot.why, ms });
        return undefined;
      }
      const bytes = base64Bytes(shot.base64);
      if (bytes < VISION_MIN_BYTES) {
        log("l2_vision_skipped", { why: "blank_frame", bytes, ms });
        return undefined;
      }
      // sizes and timing only: the picture itself is never logged
      log("l2_vision_attached", { width: VISION_WIDTH, height: VISION_HEIGHT, bytes, ms, source: shot.source });
      return [{ type: "image", data: shot.base64, mimeType: shot.mimeType }];
    } catch (error) {
      log("l2_vision_skipped", { why: (error as Error).message, ms: now() - started });
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
