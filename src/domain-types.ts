// Plain data shapes shared across the app. Nothing in this file touches the
// DOM, Tauri, or the live `state` object - it's just the types (and the
// small set of constants those types reference) that everything else is
// built from, so it sits at the bottom of the import graph.

export interface Vec2 { x: number; y: number; }
/** A token's light position relative to its own body, stored in the token's
 * *local* frame (as if the token were facing angle 0) rather than in raw
 * world-space dx/dy. Rotating it by the token's current `facing` (see
 * localOffsetToWorld in geometry.ts) is what keeps the light glued to the
 * same spot on the token - e.g. "in its hand" - as the token turns, instead
 * of staying pinned to a fixed world direction while the token's art spins
 * under it. */
export interface LightOffset { dx: number; dy: number; }
export interface Camera { x: number; y: number; zoom: number; }

export interface TokenState { kind: string; assetId: string | null; radius: number; }
export interface Token {
  id: string; kind: string; assetId: string | null;
  x: number; y: number; r: number;
  facing: number; facingTarget: number;
  lightFacing: number; lightFacingTarget: number; followToken: boolean;
  /** The light's angle relative to the token's own facing, maintained while
   * followToken is on (captured the instant it's switched on, from whatever
   * angle the light is at then, so "set 90°, re-enable follow" keeps
   * following at 90° rather than snapping to 0°). Irrelevant while follow is
   * off - the slider edits lightFacingTarget directly in that case. */
  lightFacingOffset: number;
  cone: number; light: boolean; lightOffset: LightOffset;
  lightIntensity: number; lightRadius: number; lightColor: string;
  locked: boolean; flip: boolean; flipScale: number;
  layer: "back" | "normal" | "front";
  sx: number; sy: number;
  /** Merged token states (switchable with 1/2/.../9 on the keyboard). A plain
   * token has no states; a merged token stores each state's visual (kind +
   * assetId) here and `activeState` picks which one is currently shown. */
  states: TokenState[]; activeState: number;
}
export interface Wall { a: Vec2; b: Vec2; }
export interface LightPoint {
  id: string; x: number; y: number; on: boolean; color: string;
  intensity: number; radius: number; sx: number; sy: number;
}
export interface MapObject {
  id: string; assetId: string; x: number; y: number; w: number; h: number;
  rotation: number; rotationTarget: number; locked: boolean;
  layer: "back" | "normal" | "front";
}
export interface AssetFolder { id: string; color: string; }
export interface TokenAsset { id: string; name: string; folderId: string; url: string; }
export interface MapAsset { id: string; name: string; folderId: string; url: string; }
export interface Track { id: string; name: string; url: string; cover: string | null; }
export interface DocumentImage { id: string; name: string; url: string; }
export interface Campaign { id: string; name: string; }
export interface WallHandle { wall: Wall; idx: number; end: "a" | "b"; }
/** What gets fed into the renderer per frame for each light-emitting thing (token or torch). */
export interface LightSource {
  x: number; y: number; facing: number; cone: number;
  color: string; intensity: number; radius: number; flicker: number;
}

export const PALETTE = ["#ffb3b3","#ffd9a6","#fff3a6","#c6f2c6","#b3dcff","#c9b3ff","#f3b3e0","#d6d6d6"];
export const ROT_LERP = 0.16;
export const TOKEN_MIN_R = 5, TOKEN_MAX_R = 300;
export const uid = (): string => Math.random().toString(36).slice(2, 10);
export const TOKEN_LAYERS: Token["layer"][] = ["back", "normal", "front"];
