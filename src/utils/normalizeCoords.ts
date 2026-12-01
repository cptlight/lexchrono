import { NormalizedBox } from "../types/schema";
import { newId } from "./uuid";

/**
 * Convert a screen-space rectangle (relative to a container) into a
 * 0..1-normalized box that survives window resizing and stage scaling.
 */
export function screenRectToNormalized(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  cw: number,
  ch: number,
  page: number,
): NormalizedBox {
  const left = Math.min(sx, ex);
  const top = Math.min(sy, ey);
  const w = Math.abs(ex - sx);
  const h = Math.abs(ey - sy);
  return {
    id: newId(),
    page,
    x: Math.max(0, Math.min(1, left / cw)),
    y: Math.max(0, Math.min(1, top / ch)),
    w: Math.max(0.02, Math.min(1, w / cw)),
    h: Math.max(0.02, Math.min(1, h / ch)),
  };
}
