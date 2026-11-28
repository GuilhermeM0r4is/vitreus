// Pure math helpers used by the renderer and by token/light positioning.
// Nothing here reads app state, the DOM, or Tauri - every function's output
// depends only on its own parameters, which is what makes it safe for this
// module to sit at the bottom of the dependency graph: everything else can
// import from here, and this file imports from nothing of ours.

import type { LightOffset } from "./domain-types";

/** A token's light position relative to its own body, stored in the token's
 * *local* frame (as if the token were facing angle 0) rather than in raw
 * world-space dx/dy. Rotating it by the token's current `facing` (see
 * localOffsetToWorld) is what keeps the light glued to the same spot on the
 * token - e.g. "in its hand" - as the token turns, instead of staying
 * pinned to a fixed world direction while the token's art spins under it. */
export function localOffsetToWorld(o: LightOffset, facing: number): LightOffset {
  const c = Math.cos(facing), s = Math.sin(facing);
  return { dx: o.dx * c - o.dy * s, dy: o.dx * s + o.dy * c };
}
export function worldOffsetToLocal(o: LightOffset, facing: number): LightOffset {
  const c = Math.cos(facing), s = Math.sin(facing);
  // Inverse rotation (rotate by -facing): same matrix, transposed.
  return { dx: o.dx * c + o.dy * s, dy: -o.dx * s + o.dy * c };
}

export function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (2 * Math.PI)) - Math.PI;
  if (diff < -Math.PI) diff += 2 * Math.PI;
  return a + diff * t;
}

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
