import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { check as checkForUpdate } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

/* ================= domain model ================= */
import {
  localOffsetToWorld, worldOffsetToLocal, lerpAngle,
} from "./geometry";
import {
  drawBaseBackground,
  drawTokenBody,
  drawWallSegments,
  fallbackLightPolygonForCamera,
  projectToScreen,
  revealFogPolygon,
  tintLightPolygon,
} from "./renderer";
import type { SpectatorFrame, SpectatorServerStatus } from "./spectator-protocol";
import {
  PALETTE, ROT_LERP, TOKEN_MIN_R, TOKEN_MAX_R, uid, TOKEN_LAYERS,
} from "./domain-types";
import type {
  Vec2, Camera, Token, Wall, LightPoint, MapObject,
  AssetFolder, TokenAsset, MapAsset, Track, Campaign,
  WallHandle, LightSource,
} from "./domain-types";
import { icon, ic2 } from "./icons";
import { openAssetDeletePopup } from "./asset-delete-popup";
import { openPalette, closePalette } from "./palette-popup";
import { showNameModal } from "./name-modal";
import {
  initAssetImports, importTokenImage, importMapImage, importAudioTracks,
} from "./asset-imports";
import { numBox, syncRangeNum } from "./ui-helpers";
import {
  initLightSettingsPopup, openLightSettingsPopup, closeLightSettingsPopup,
  isLightPopupOpenForToken, isClickInsideLightPopup,
} from "./light-settings-popup";

interface AppState {
  openTab: string | null; railOpen: boolean; tool: string;
  darkness: number; lightColor: string; absoluteDarkness: boolean; snap: boolean;
  camera: Camera;
  tokens: Token[]; walls: Wall[]; lights: LightPoint[]; mapObjects: MapObject[];
  wallDraft: Vec2 | null; wallDraftCursor: Vec2 | null;
  selectedToken: string | null; selectedWall: number | null; selectedMap: string | null; selectedLight: string | null;
  draggingWallHandle: WallHandle | null; rotatingToken: Token | null; repositioning: string | null;
  mergingToken: string | null;
  maps: MapAsset[];
  tokenFolders: AssetFolder[]; currentFolder: string;
  mapFolders: AssetFolder[]; currentMapFolder: string;
  tokenAssets: TokenAsset[]; assetImages: Record<string, HTMLImageElement>;
  tracks: Track[]; trackIndex: number; audioEl: HTMLAudioElement; audioAltEl: HTMLAudioElement; loopTrack: boolean;
  campaigns: Campaign[]; currentCampaignId: string | null; tokensSub: string;
}

const imageLoads: Record<string, Promise<HTMLImageElement | null> | undefined> = {};

const ACCENT = "#8777a1";
const RENDER_SCALE = Math.min(devicePixelRatio, 1.5);

/* ================= state ================= */
const state: AppState = {
  openTab: null, railOpen: true, tool: "select",
  darkness: 78, lightColor: "#ffd98a", absoluteDarkness: true, snap: false,
  camera: { x: 0, y: 0, zoom: 1 },
  tokens: [], walls: [], lights: [], mapObjects: [],
  wallDraft: null, wallDraftCursor: null,
  selectedToken: null, selectedWall: null, selectedMap: null, selectedLight: null,
  draggingWallHandle: null, rotatingToken: null, repositioning: null,
  mergingToken: null,
  maps: [],
  tokenFolders: [{ id: "root", color: PALETTE[0] }], currentFolder: "root",
  mapFolders: [{ id: "root", color: PALETTE[0] }], currentMapFolder: "root",
  tokenAssets: [], assetImages: {},
  tracks: [], trackIndex: -1, audioEl: new Audio(), audioAltEl: new Audio(), loopTrack: false,
  campaigns: [], currentCampaignId: null, tokensSub: "tokens",
};

/* ================= undo ================= */
let undoStack: string[] = [];
let sceneDirty = false;
let sceneRevision = 0;
let saveTimer: number | null = null;
function markSceneDirty(): void {
  sceneDirty = true;
  sceneRevision += 1;
  if (saveTimer != null) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => { void saveCurrentScene(); }, 1200);
}
function snapshotScene(): string {
  // Deep serialize all mutable fields (including merged token `states` and
  // `lightOffset`) so later edits never corrupt older undo snapshots.
  return JSON.stringify({
    tokens: state.tokens.map(t => ({
      ...t,
      lightOffset: { dx: t.lightOffset.dx, dy: t.lightOffset.dy },
      states: (t.states || []).map(st => ({ ...st })),
    })),
    walls: state.walls.map(w => ({ a: { x: w.a.x, y: w.a.y }, b: { x: w.b.x, y: w.b.y } })),
    lights: state.lights.map(l => ({ ...l })),
    mapObjects: state.mapObjects.map(m => ({ ...m })),
  });
}
function pushUndo(): void {
  undoStack.push(snapshotScene());
  if (undoStack.length > 30) undoStack.shift();
  markSceneDirty();
}
function doUndo(): void {
  const raw = undoStack.pop();
  if (!raw) return;
  const s = JSON.parse(raw);
  state.tokens = (s.tokens || []).map((token: Token) => ({
    ...token,
    layer: token.layer ?? "normal",
    lightOffset: token.lightOffset ?? { dx: 0, dy: 0 },
    states: Array.isArray(token.states) ? token.states : [],
    activeState: token.activeState ?? 0,
  }));
  state.walls = s.walls || [];
  state.lights = s.lights || [];
  state.mapObjects = (s.mapObjects || []).map((map: MapObject) => ({
    ...map,
    layer: map.layer ?? "back",
  }));
  state.selectedToken = null; state.selectedWall = null; state.selectedMap = null;
  invalidateStaticLayer();
  closeCtxMenu();
  if (state.openTab) renderPanel();
  markSceneDirty();
  requestRender();
}

/* ================= canvas + fog layer ================= */
const canvas = document.getElementById("stage") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const fogCanvas = document.createElement("canvas");
const fogCtx = fogCanvas.getContext("2d")!;
// Cached "background/maps/walls" layer - see rebuildStaticLayer() below.
// Declared here (ahead of resize(), which references lastStaticSig) rather
// than near where it's used, specifically to avoid a temporal-dead-zone
// crash: resize() runs immediately at module load, before any `let`/`const`
// further down the file has been evaluated.
const staticCanvas = document.createElement("canvas");
const staticCtx = staticCanvas.getContext("2d")!;
const frontCanvas = document.createElement("canvas");
const frontCtx = frontCanvas.getContext("2d")!;
let lastStaticSig: number | null = null;
let frameRequested = false;
let ambientLightTimer: number | null = null;
function requestRender(): void {
  if (!frameRequested) {
    frameRequested = true;
    requestAnimationFrame(render);
  }
}
function requestAmbientLightRender(): void {
  if (ambientLightTimer != null) return;
  ambientLightTimer = window.setTimeout(() => {
    ambientLightTimer = null;
    requestRender();
  }, 33);
}
function invalidateStaticLayer(): void { lastStaticSig = null; }
function resize(): void {
  canvas.width = innerWidth * RENDER_SCALE; canvas.height = innerHeight * RENDER_SCALE;
  canvas.style.width = innerWidth + "px"; canvas.style.height = innerHeight + "px";
  fogCanvas.width = canvas.width; fogCanvas.height = canvas.height;
  staticCanvas.width = canvas.width; staticCanvas.height = canvas.height;
  frontCanvas.width = canvas.width; frontCanvas.height = canvas.height;
  invalidateStaticLayer(); // dimensions aren't part of the signature - force a rebuild next frame
  requestRender();
}
resize();
addEventListener("resize", resize);

function addToken(kind: string, x: number, y: number, assetId: string | null = null): Token {
  const t: Token = {
    id: uid(), kind, assetId, x, y, r: 26,
    facing: -Math.PI / 2, facingTarget: -Math.PI / 2,
    lightFacing: -Math.PI / 2, lightFacingTarget: -Math.PI / 2, followToken: true, lightFacingOffset: 0,
    cone: 40, light: true, lightOffset: { dx: 0, dy: 0 },
    lightIntensity: 100, lightRadius: 100, lightColor: state.lightColor,
    locked: false, flip: false, flipScale: 1, sx: 0, sy: 0,
    layer: "normal", states: [], activeState: 0,
  };
  state.tokens.push(t);
  markSceneDirty();
  return t;
}
addToken("circle", -60, 40);
const seedToken = addToken("tri", 40, -20);
selectToken(seedToken.id);

/** Creates a copy of a token at a small offset, including its merged states. */
function duplicateToken(t: Token): Token {
  pushUndo();
  const copy: Token = {
    ...t, id: uid(), x: t.x + 24, y: t.y + 24,
    states: t.states.map(s => ({ ...s })),
  };
  state.tokens.push(copy);
  markSceneDirty();
  return copy;
}
/** Starts a merge: remembers `t` as the "first" token and waits for the next
 * token click to complete it (see the mousedown handler below). */
function beginMergeToken(t: Token): void {
  state.mergingToken = t.id;
  canvas.classList.add("merge-mode");
}
/** Combines two tokens into one multi-state token. The first token (`a`)
 * is kept (its position, rotation, light settings, etc. are preserved);
 * its own current look and `b`'s look become its first two states. If `a`
 * is already a merged token, `b` is simply appended as a new state. `b`
 * is removed from the scene. */
function completeMergeToken(a: Token, b: Token): void {
  pushUndo();
  // Each state remembers its own size - b's own radius becomes state 2's
  // size, so merging in a smaller/bigger token (e.g. a standard pose vs. a
  // crouching one) keeps that difference instead of forcing both states to
  // a's current size.
  if (a.states.length === 0) a.states.push({ kind: a.kind, assetId: a.assetId, radius: a.r });
  a.states.push({ kind: b.kind, assetId: b.assetId, radius: b.r });
  state.tokens = state.tokens.filter(x => x.id !== b.id);
  if (state.selectedToken === b.id) selectToken(a.id);
  state.mergingToken = null;
  canvas.classList.remove("merge-mode");
  markSceneDirty();
}
/** Switches a merged token to the given 0-based state index, updating its
 * visible kind/asset/size in place. A no-op for tokens with no states. */
function setTokenState(t: Token, index: number): void {
  if (!t.states.length || index < 0 || index >= t.states.length) return;
  const s = t.states[index];
  t.activeState = index; t.kind = s.kind; t.assetId = s.assetId;
  if (s.radius) t.r = Math.min(TOKEN_MAX_R, Math.max(TOKEN_MIN_R, s.radius));
  markSceneDirty();
}
/** Sets a token's radius, keeping the currently-active state's own stored
 * size in sync for a merged token - otherwise resizing while state 2 is
 * active would be silently lost the moment the person switched states and
 * back, since setTokenState would restore the old stored radius. Every
 * place that changes t.r directly should go through this instead. */
function resizeToken(t: Token, r: number): void {
  t.r = Math.min(TOKEN_MAX_R, Math.max(TOKEN_MIN_R, r));
  if (t.states.length) t.states[t.activeState].radius = t.r;
}

function loadImage(id: string, url: string): Promise<HTMLImageElement | null> {
  const cached = state.assetImages[id];
  if (cached) return Promise.resolve(cached);
  if (imageLoads[id]) return imageLoads[id]!;
  imageLoads[id] = new Promise(resolve => {
    const image = new Image();
    image.onload = () => { state.assetImages[id] = image; delete imageLoads[id]; invalidateStaticLayer(); requestRender(); resolve(image); };
    image.onerror = () => { delete imageLoads[id]; resolve(null); };
    image.src = url;
  });
  return imageLoads[id]!;
}
function ensureTokenImage(assetId: string): Promise<HTMLImageElement | null> {
  const asset = state.tokenAssets.find(item => item.id === assetId);
  return asset ? loadImage(assetId, asset.url) : Promise.resolve(null);
}
function ensureMapImage(assetId: string): Promise<HTMLImageElement | null> {
  const asset = state.maps.find(item => item.id === assetId);
  return asset ? loadImage("map:" + assetId, asset.url) : Promise.resolve(null);
}
async function addMapObject(assetId: string, at: Vec2 = { x: state.camera.x, y: state.camera.y }): Promise<MapObject | undefined> {
  const image = await ensureMapImage(assetId);
  if (!image) return;
  const maxDim = 280;
  const scale = Math.min(maxDim / image.width, maxDim / image.height, 1);
  const m: MapObject = {
    id: uid(), assetId, x: at.x, y: at.y,
    w: image.width * scale, h: image.height * scale,
    rotation: 0, rotationTarget: 0, locked: false,
    layer: "back",
  };
  state.mapObjects.push(m);
  selectMap(m.id);
  markSceneDirty();
  return m;
}
/* ================= geometry ================= */
function toScreen(x: number, y: number, cw: number, ch: number): Vec2 {
  return projectToScreen(x, y, state.camera, cw, ch);
}
function toWorld(sx: number, sy: number, cw: number, ch: number): Vec2 {
  return { x: state.camera.x + (sx - cw / 2) / state.camera.zoom, y: state.camera.y + (sy - ch / 2) / state.camera.zoom };
}
// Wall-vs-light raycasting itself now lives in src-tauri/src/lighting.rs
// (see refreshLightPolys below) - nothing left to do with it here.

/* ================= lighting (two-pass: reveal fog, then tint) ================= */
/** Identifies the *world-space* inputs to raycasting: which lights are on
 * and where/how they point, plus every wall. Camera x/y (panning) is
 * deliberately excluded - panning moves nothing in world space, only the
 * screen projection, so it must not trigger a Rust re-raycast. Zoom stays
 * in, since it changes each light's world-space reach (radius/zoom).
 * A numeric rolling hash instead of string concatenation - this runs
 * unconditionally every single frame just to check "did anything change",
 * so it should cost as close to nothing as possible when the answer is no. */
function worldSignature(sampleCount: number): number {
  let h = 0x811c9dc5;
  const mix = (v: number) => { h = (Math.imul(h ^ (v * 1000 | 0), 16777619)) | 0; };
  mix(state.camera.zoom);
  mix(sampleCount);
  for (const t of state.tokens) if (t.light) { mix(t.x); mix(t.y); mix(t.facing); mix(t.lightFacing); mix(t.cone); mix(t.lightOffset.dx); mix(t.lightOffset.dy); mix(t.lightRadius ?? 100); }
  for (const l of state.lights) if (l.on) { mix(l.x); mix(l.y); mix(l.radius); }
  for (const w of state.walls) { mix(w.a.x); mix(w.a.y); mix(w.b.x); mix(w.b.y); }
  return h;
}
function revealFog(src: LightSource, poly: Vec2[], cw: number, ch: number): void {
  revealFogPolygon(fogCtx, src, poly, state.camera, cw, ch);
}
function tintLight(src: LightSource, poly: Vec2[], cw: number, ch: number): void {
  tintLightPolygon(ctx, src, poly, state.camera, state.lightColor, cw, ch);
}

/* ================= glyphs ================= */
function drawTokenGlyph(t: Token): void {
  const img = t.assetId ? state.assetImages[t.assetId] ?? null : null;
  if (!img && t.assetId) void ensureTokenImage(t.assetId);
  drawTokenBody(
    ctx,
    t.sx,
    t.sy,
    t.r,
    state.camera.zoom,
    t.facing,
    t.flipScale ?? 1,
    t.kind,
    img,
    t.id === state.selectedToken,
  );
  if (t.id === state.selectedToken) {
    if (t.light) {
      const worldOff = localOffsetToWorld(t.lightOffset, t.facing);
      const lx = t.sx + worldOff.dx * state.camera.zoom, ly = t.sy + worldOff.dy * state.camera.zoom;
      const lfx = lx + Math.cos(t.lightFacing) * 16, lfy = ly + Math.sin(t.lightFacing) * 16;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lfx, lfy); ctx.strokeStyle = "#ffd98a"; ctx.lineWidth = 1.5; ctx.stroke();
      ctx.beginPath(); ctx.arc(lx, ly, 3, 0, Math.PI * 2); ctx.strokeStyle = "#ffd98a"; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }
}
function drawTorchGlyph(l: LightPoint): void {
  // Dimmed by default so the editing marker doesn't give away a light's
  // exact position at a glance - it's still findable (a faint dot, not
  // invisible), just no longer as obvious as the full-strength fill used to
  // make it. Brightens back to full opacity while its own menu is open,
  // i.e. while it's actually being worked on.
  const selected = l.id === state.selectedLight;
  ctx.save(); ctx.translate(l.sx, l.sy);
  ctx.globalAlpha = selected ? 1 : 0.35;
  ctx.fillStyle = l.color || state.lightColor;
  ctx.beginPath(); ctx.arc(0, 0, 7 * state.camera.zoom, 0, Math.PI * 2); ctx.fill();
  ctx.strokeStyle = "rgba(0,0,0,0.5)"; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.restore();
}
function drawMapObject(c: CanvasRenderingContext2D, m: MapObject, cw: number, ch: number): void {
  const img = state.assetImages["map:" + m.assetId];
  if (!img) { void ensureMapImage(m.assetId); return; }
  const p = toScreen(m.x, m.y, cw, ch);
  c.save(); c.translate(p.x, p.y); c.rotate(m.rotation);
  c.drawImage(img, -m.w * state.camera.zoom / 2, -m.h * state.camera.zoom / 2, m.w * state.camera.zoom, m.h * state.camera.zoom);
  if (m.id === state.selectedMap) {
    c.strokeStyle = ACCENT; c.lineWidth = 2; c.setLineDash(m.locked ? [3, 3] : []);
    c.strokeRect(-m.w * state.camera.zoom / 2, -m.h * state.camera.zoom / 2, m.w * state.camera.zoom, m.h * state.camera.zoom);
  }
  c.restore();
}

/* ================= render loop ================= */
function drawBase(c: CanvasRenderingContext2D, w: number, h: number): void {
  drawBaseBackground(c, w, h);
}
function drawWallsStatic(c: CanvasRenderingContext2D, cw: number, ch: number): void {
  drawWallSegments(c, state.walls, state.camera, cw, ch, state.selectedWall, state.tool === "walls");
}

/* Static layer: background + map objects + walls. These only change on an
 * explicit edit, a camera move, or (briefly) while a map's rotation is
 * mid-animation - not every single frame the way lights/flicker do. Caching
 * them to an offscreen canvas and blitting with one drawImage() instead of
 * redrawing a gradient fill, every map image, and every wall stroke 60
 * times a second is the "offscreen canvas buffering" from the original
 * spec, which hadn't actually been implemented until now - this is the
 * direct fix for the idle CPU/wake-up numbers Activity Monitor was showing. */
function staticSignature(): number {
  let h = 0x811c9dc5;
  const mix = (v: number) => { h = (Math.imul(h ^ (v * 1000 | 0), 16777619)) | 0; };
  mix(state.camera.x); mix(state.camera.y); mix(state.camera.zoom);
  mix(state.selectedWall ?? -1); mix(state.tool === "walls" ? 1 : 0);
  for (const m of state.mapObjects) {
    mix(m.x); mix(m.y); mix(m.w); mix(m.h); mix(m.rotation);
    mix(m.layer === "back" ? 0 : m.layer === "normal" ? 1 : 2);
    mix(m.id === state.selectedMap ? 1 : 0);
  }
  for (const w of state.walls) { mix(w.a.x); mix(w.a.y); mix(w.b.x); mix(w.b.y); }
  return h;
}
function rebuildStaticLayer(cw: number, ch: number): void {
  staticCanvas.width = canvas.width; staticCanvas.height = canvas.height;
  staticCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  drawBase(staticCtx, cw, ch);
  state.mapObjects.filter(m => m.layer !== "front").forEach(m => drawMapObject(staticCtx, m, cw, ch));
  drawWallsStatic(staticCtx, cw, ch);

  frontCanvas.width = canvas.width; frontCanvas.height = canvas.height;
  frontCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  state.mapObjects.filter(m => m.layer === "front").forEach(m => drawMapObject(frontCtx, m, cw, ch));
}

let lastWorldSig: number | null = null, pendingSig: number | null = null, cachedPolys: Vec2[][] | null = null;
let visibilityRequest = 0;
let lastFogProjSig: string | null = null; // camera + darkness only - cheap to rebuild from, no raycasting involved
// Reused across frames instead of a fresh array literal every frame - cuts
// one GC allocation per frame on top of the token/light object literals,
// which is as far as it's worth going for a scene with a handful of lights.
const activeLights: LightSource[] = [];
let sceneInteractionActive = false;
let interactionQualityTimer: number | null = null;
function useInteractiveLightingQuality(): void {
  sceneInteractionActive = true;
  if (interactionQualityTimer != null) window.clearTimeout(interactionQualityTimer);
  interactionQualityTimer = window.setTimeout(() => {
    interactionQualityTimer = null;
    sceneInteractionActive = false;
    requestRender();
  }, 160);
}
function restoreFullLightingQuality(): void {
  if (interactionQualityTimer != null) window.clearTimeout(interactionQualityTimer);
  interactionQualityTimer = null;
  if (sceneInteractionActive) {
    sceneInteractionActive = false;
    requestRender();
  }
}

/** Redraws the fog canvas by reprojecting the *already-known* world-space
 * polygons to current screen coordinates. Pure local work, no raycasting,
 * no IPC - safe to call every time the camera pans/zooms or darkness
 * changes, which is the common case (dragging the view around). */
function rebuildFogCanvas(lights: LightSource[], polys: Vec2[][], cw: number, ch: number): void {
  fogCtx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  fogCtx.clearRect(0, 0, cw, ch);
  fogCtx.fillStyle = `rgba(0,0,0,${state.darkness / 100})`;
  fogCtx.fillRect(0, 0, cw, ch);
  lights.forEach((src, i) => revealFog(src, polys[i], cw, ch));
}

function fallbackLightPolygon(source: LightSource): Vec2[] {
  return fallbackLightPolygonForCamera(source, state.camera.zoom);
}

/** Kicks off the Rust-side raycast for the current light set, in the
 * background, as a single batched call (one IPC round-trip covering every
 * light, not one per light). render() never awaits this - it keeps drawing
 * with the last known-good polygons until this resolves, so a slow frame
 * here never stalls the 60fps loop. Only called when world-space geometry
 * actually changed (see worldSignature) - panning/zooming alone handles
 * the view locally via rebuildFogCanvas instead. */
async function refreshLightPolys(sig: number, lights: LightSource[], sampleCount: number): Promise<void> {
  const request = ++visibilityRequest;
  pendingSig = sig;
  try {
    const walls = state.walls.map(w => ({ a: { x: w.a.x, y: w.a.y }, b: { x: w.b.x, y: w.b.y } }));
    const lightReqs = lights.map(src => ({
      ox: src.x, oy: src.y, max_dist: (360 * ((src.radius ?? 100) / 100)) / state.camera.zoom,
      facing: src.facing, cone: src.cone,
    }));
    const results = await invoke<[number, number][][]>("compute_visibility_batch", { input: { walls, lights: lightReqs, sampleCount } });
    if (request === visibilityRequest) {
      cachedPolys = results.map((pts, index) => {
        const polygon = pts.map(([x, y]) => ({ x, y }));
        return polygon.length >= 3 ? polygon : fallbackLightPolygon(lights[index]);
      });
      lastWorldSig = sig;
      lastFogProjSig = null; // force a fog rebuild next frame with the fresh polygons
      requestRender();
    }
  } catch (e) {
    console.error("compute_visibility_batch failed", e);
    if (request === visibilityRequest) {
      cachedPolys = lights.map(fallbackLightPolygon);
      lastWorldSig = sig;
      lastFogProjSig = null;
      requestRender();
    }
  } finally {
    if (request === visibilityRequest) pendingSig = null;
  }
}

function render(): void {
  frameRequested = false;
  const cw = innerWidth, ch = innerHeight;
  const now = performance.now();
  let animationActive = false;
  let ambientLightActive = false;

  // Single pass per entity type: animate (lerp) and compute screen position
  // - merged from what used to be 3-4 separate forEach passes over the same
  // arrays. Map objects no longer draw themselves here; staticSignature()
  // picks up their animated rotation below and the static layer rebuilds
  // only while that animation is actually in progress.
  activeLights.length = 0;
  for (const m of state.mapObjects) {
    if (Math.abs(lerpAngle(m.rotation, m.rotationTarget, 1) - m.rotation) > 0.0005) {
      m.rotation = lerpAngle(m.rotation, m.rotationTarget, ROT_LERP);
      animationActive = true;
    } else m.rotation = m.rotationTarget;
  }
  for (const t of state.tokens) {
    if (Math.abs(lerpAngle(t.facing, t.facingTarget, 1) - t.facing) > 0.0005) {
      t.facing = lerpAngle(t.facing, t.facingTarget, ROT_LERP);
      animationActive = true;
    } else t.facing = t.facingTarget;
    // Following is continuous tracking at a fixed *relative* angle, not a
    // one-time snap to the token's own facing: while it's on, the light
    // keeps that same offset from the token's facing as the token turns.
    // The offset itself is only set once, at the instant follow is switched
    // on (see the toggle handler) - from whatever angle the light is
    // already at - so turning follow off, setting a new angle by hand, then
    // back on resumes following at that new angle instead of resetting to
    // directly-ahead. With follow off, this line does nothing, so
    // lightFacingTarget keeps whatever the slider last set directly.
    if (t.followToken) t.lightFacingTarget = t.facingTarget + t.lightFacingOffset;
    if (Math.abs(lerpAngle(t.lightFacing, t.lightFacingTarget, 1) - t.lightFacing) > 0.0005) {
      t.lightFacing = lerpAngle(t.lightFacing, t.lightFacingTarget, ROT_LERP);
      animationActive = true;
    } else t.lightFacing = t.lightFacingTarget;
    const flipTarget = t.flip ? -1 : 1;
    if (Math.abs(t.flipScale - flipTarget) > 0.004) {
      t.flipScale += (flipTarget - t.flipScale) * 0.22;
      animationActive = true;
    } else t.flipScale = flipTarget;
    const p = toScreen(t.x, t.y, cw, ch); t.sx = p.x; t.sy = p.y;
    if (t.light) {
      const worldOff = localOffsetToWorld(t.lightOffset, t.facing);
      activeLights.push({
        x: t.x + worldOff.dx, y: t.y + worldOff.dy, facing: t.lightFacing,
        cone: t.cone, color: t.lightColor || state.lightColor, intensity: t.lightIntensity ?? 100, radius: t.lightRadius ?? 100, flicker: 1,
      });
    }
  }
  for (const l of state.lights) {
    const p = toScreen(l.x, l.y, cw, ch); l.sx = p.x; l.sy = p.y;
    if (l.on) {
      ambientLightActive ||= state.absoluteDarkness;
      const seed = l.id.charCodeAt(0) + l.id.charCodeAt(l.id.length - 1);
      const flicker = 1 + Math.sin(now / 180 + seed) * 0.05 + Math.sin(now / 53 + seed * 2) * 0.025;
      activeLights.push({ x: l.x, y: l.y, facing: 0, cone: 360, color: l.color, intensity: l.intensity, radius: l.radius, flicker });
    }
  }

  const ssig = staticSignature();
  if (ssig !== lastStaticSig) { rebuildStaticLayer(cw, ch); lastStaticSig = ssig; }
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(staticCanvas, 0, 0); ctx.restore();
  ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);

  if (state.absoluteDarkness) {
    const sampleCount = sceneInteractionActive ? 32 : 72;
    const sig = worldSignature(sampleCount);
    if (sig !== lastWorldSig && sig !== pendingSig) {
      refreshLightPolys(sig, activeLights.slice(), sampleCount);
    }
    if (cachedPolys && cachedPolys.length === activeLights.length) {
      // Cheap, local, synchronous: only reruns when the camera moved or
      // darkness changed, not every frame and never via Rust.
      const projSig = `${state.camera.x}|${state.camera.y}|${state.camera.zoom}|${state.darkness}`;
      if (projSig !== lastFogProjSig) {
        rebuildFogCanvas(activeLights, cachedPolys, cw, ch);
        lastFogProjSig = projSig;
      }
      ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(fogCanvas, 0, 0); ctx.restore();
      activeLights.forEach((src, i) => tintLight(src, cachedPolys![i], cw, ch));
    }
  }

  if (state.wallDraft && state.wallDraftCursor) {
    const a = toScreen(state.wallDraft.x, state.wallDraft.y, cw, ch);
    ctx.save(); ctx.strokeStyle = ACCENT; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(state.wallDraftCursor.x, state.wallDraftCursor.y); ctx.stroke();
    ctx.restore();
  }

  state.lights.forEach(l => drawTorchGlyph(l));
  for (const layer of TOKEN_LAYERS) {
    for (const t of state.tokens) {
      if (t.layer !== layer) continue;
      drawTokenGlyph(t);
    }
  }
  ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(frontCanvas, 0, 0); ctx.restore();

  scheduleSpectatorPush();

  if (animationActive) requestRender();
  else if (ambientLightActive) requestAmbientLightRender();
}
requestRender();

/* ================= interaction ================= */
let dragging: Token | null = null, draggingMap: MapObject | null = null;
let dragOffset: Vec2 = { x: 0, y: 0 }; // world-space cursor->center offset, preserved for the whole drag
let dragMapOffset: Vec2 = { x: 0, y: 0 };
let panStart: Vec2 | null = null, camStart: Camera | null = null;
// Tracks whether a token or a map was selected more recently, so +/- (and
// q/e/f/r) apply to whichever the person actually meant, instead of a token
// selection from an earlier click always winning over the map now selected.
let lastSelectedKind: "token" | "map" | null = null;
function selectToken(id: string | null): void { state.selectedToken = id; if (id) lastSelectedKind = "token"; }
function selectMap(id: string | null): void { state.selectedMap = id; if (id) lastSelectedKind = "map"; }

function hitTestToken(mx: number, my: number): Token | null {
  for (let i = state.tokens.length - 1; i >= 0; i--) {
    const t = state.tokens[i];
    if (Math.hypot(mx - t.sx, my - t.sy) <= Math.max(t.r * state.camera.zoom, 10)) return t;
  }
  return null;
}
function hitTestLight(mx: number, my: number): LightPoint | null {
  for (let i = state.lights.length - 1; i >= 0; i--) {
    const l = state.lights[i];
    if (Math.hypot(mx - l.sx, my - l.sy) <= 10) return l;
  }
  return null;
}
function hitTestMap(mx: number, my: number, cw: number, ch: number): MapObject | null {
  for (let i = state.mapObjects.length - 1; i >= 0; i--) {
    const m = state.mapObjects[i];
    const w = toWorld(mx, my, cw, ch);
    const dx = w.x - m.x, dy = w.y - m.y;
    const c = Math.cos(-m.rotation), s = Math.sin(-m.rotation);
    const lx = dx * c - dy * s, ly = dx * s + dy * c;
    if (Math.abs(lx) <= m.w / 2 && Math.abs(ly) <= m.h / 2) return m;
  }
  return null;
}
function hitTestWallHandle(mx: number, my: number): WallHandle | null {
  const cw = innerWidth, ch = innerHeight;
  for (let i = 0; i < state.walls.length; i++) {
    const w = state.walls[i];
    const a = toScreen(w.a.x, w.a.y, cw, ch), b = toScreen(w.b.x, w.b.y, cw, ch);
    if (Math.hypot(mx - a.x, my - a.y) < 9) return { wall: w, idx: i, end: "a" };
    if (Math.hypot(mx - b.x, my - b.y) < 9) return { wall: w, idx: i, end: "b" };
  }
  return null;
}
function hitTestWallBody(mx: number, my: number): number | null {
  const cw = innerWidth, ch = innerHeight;
  for (let i = 0; i < state.walls.length; i++) {
    const w = state.walls[i];
    const a = toScreen(w.a.x, w.a.y, cw, ch), b = toScreen(w.b.x, w.b.y, cw, ch);
    const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    let t = l2 ? ((mx - a.x) * (b.x - a.x) + (my - a.y) * (b.y - a.y)) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = a.x + t * (b.x - a.x), py = a.y + t * (b.y - a.y);
    if (Math.hypot(mx - px, my - py) < 7) return i;
  }
  return null;
}
function snap(v: number): number { return state.snap ? Math.round(v / 25) * 25 : v; }

canvas.addEventListener("dblclick", e => {
  requestRender();
  const cw = innerWidth, ch = innerHeight;
  const hit = hitTestToken(e.clientX, e.clientY);
  if (hit) { selectToken(hit.id); openTokenMenu(hit, e.clientX, e.clientY); return; }
  const lh = hitTestLight(e.clientX, e.clientY);
  if (lh) { openLightMenu(lh, e.clientX, e.clientY); return; }
  const mh = hitTestMap(e.clientX, e.clientY, cw, ch);
  if (mh) { selectMap(mh.id); openMapMenu(mh, e.clientX, e.clientY); return; }
  if (state.tool === "walls") {
    const wi = hitTestWallBody(e.clientX, e.clientY);
    if (wi != null) { pushUndo(); state.walls.splice(wi, 1); state.selectedWall = null; }
  }
});

canvas.addEventListener("mousedown", e => {
  requestRender();
  useInteractiveLightingQuality();
  const cw = innerWidth, ch = innerHeight;
  if (state.repositioning) {
    const t = state.tokens.find(t => t.id === state.repositioning);
    if (t) {
      const w = toWorld(e.clientX, e.clientY, cw, ch);
      let dx = w.x - t.x, dy = w.y - t.y;
      const dist = Math.hypot(dx, dy);
      if (dist > t.r) { dx = dx / dist * t.r; dy = dy / dist * t.r; }
      // Store relative to the token's *current* facing so the click position
      // (e.g. "in its hand") is remembered in the token's own body frame,
      // not as a fixed world direction - see localOffsetToWorld.
      pushUndo(); t.lightOffset = worldOffsetToLocal({ dx, dy }, t.facing);
    }
    state.repositioning = null; canvas.classList.remove("reposition-mode"); return;
  }
  closeCtxMenu(); closePalette();
  if (state.mergingToken) {
    const hit = hitTestToken(e.clientX, e.clientY);
    const first = state.tokens.find(x => x.id === state.mergingToken);
    if (hit && first && hit.id !== first.id) { completeMergeToken(first, hit); return; }
    state.mergingToken = null; canvas.classList.remove("merge-mode");
    return;
  }
  if (state.tool === "light") {
    const existing = hitTestLight(e.clientX, e.clientY);
    pushUndo();
    if (existing) { state.lights = state.lights.filter(l => l !== existing); }
    else { const w = toWorld(e.clientX, e.clientY, cw, ch); state.lights.push({ id: uid(), x: snap(w.x), y: snap(w.y), on: true, color: state.lightColor, intensity: 100, radius: 100, sx: 0, sy: 0 }); }
    return;
  }
  if (state.tool === "walls") {
    const handle = hitTestWallHandle(e.clientX, e.clientY);
    if (handle) { pushUndo(); state.draggingWallHandle = handle; state.selectedWall = handle.idx; return; }
    const body = hitTestWallBody(e.clientX, e.clientY);
    if (body != null) { state.selectedWall = body; return; }
    const w = toWorld(e.clientX, e.clientY, cw, ch); const p = { x: snap(w.x), y: snap(w.y) };
    if (!state.wallDraft) { state.wallDraft = p; }
    else { pushUndo(); state.walls.push({ a: state.wallDraft, b: p }); state.wallDraft = e.shiftKey ? p : null; }
    return;
  }
  if (state.tool === "rotate") {
    const hit = hitTestToken(e.clientX, e.clientY);
    if (hit && !hit.locked) { pushUndo(); selectToken(hit.id); state.rotatingToken = hit; }
    return;
  }
  const hit = hitTestToken(e.clientX, e.clientY);
  if (hit && e.button === 0) {
    selectToken(hit.id);
    if (!hit.locked) {
      pushUndo(); dragging = hit; canvas.classList.add("token-drag");
      const w = toWorld(e.clientX, e.clientY, cw, ch);
      dragOffset = { x: hit.x - w.x, y: hit.y - w.y }; // keep the grabbed point under the cursor, no snap-to-center
    }
    return;
  }
  const mapHit = hitTestMap(e.clientX, e.clientY, cw, ch);
  if (mapHit && e.button === 0) {
    selectMap(mapHit.id);
    if (!mapHit.locked) {
      pushUndo(); draggingMap = mapHit; canvas.classList.add("token-drag");
      const w = toWorld(e.clientX, e.clientY, cw, ch);
      dragMapOffset = { x: mapHit.x - w.x, y: mapHit.y - w.y };
    }
    return;
  }
  panStart = { x: e.clientX, y: e.clientY }; camStart = { ...state.camera }; canvas.classList.add("panning");
});
addEventListener("mousemove", e => {
  requestRender();
  if (dragging || draggingMap || panStart || state.draggingWallHandle || state.rotatingToken || state.wallDraft) useInteractiveLightingQuality();
  const cw = innerWidth, ch = innerHeight;
  if (state.tool === "walls" && state.wallDraft) state.wallDraftCursor = { x: e.clientX, y: e.clientY };
  if (state.draggingWallHandle) {
    const w = toWorld(e.clientX, e.clientY, cw, ch);
    const h = state.draggingWallHandle;
    h.wall[h.end] = { x: snap(w.x), y: snap(w.y) };
    return;
  }
  if (state.rotatingToken) { const t = state.rotatingToken; t.facing = t.facingTarget = Math.atan2(e.clientY - t.sy, e.clientX - t.sx); return; }
  if (dragging) { const w = toWorld(e.clientX, e.clientY, cw, ch); dragging.x = snap(w.x + dragOffset.x); dragging.y = snap(w.y + dragOffset.y); return; }
  if (draggingMap) { const w = toWorld(e.clientX, e.clientY, cw, ch); draggingMap.x = snap(w.x + dragMapOffset.x); draggingMap.y = snap(w.y + dragMapOffset.y); return; }
  if (panStart && camStart) {
    state.camera.x = camStart.x - (e.clientX - panStart.x) / state.camera.zoom;
    state.camera.y = camStart.y - (e.clientY - panStart.y) / state.camera.zoom;
  }
});
addEventListener("mouseup", () => {
  dragging = null; draggingMap = null; panStart = null; state.draggingWallHandle = null; state.rotatingToken = null;
  canvas.classList.remove("token-drag", "panning");
  restoreFullLightingQuality();
  requestRender();
});
canvas.addEventListener("contextmenu", e => e.preventDefault());
// Lets a token/map be dragged straight off the asset grid and dropped at the
// exact point on the board the person releases over, instead of spawning it
// near the viewport center and then having to drag it into place by hand.
canvas.addEventListener("dragover", e => {
  if (e.dataTransfer?.types.includes("application/x-vitreus-token") || e.dataTransfer?.types.includes("application/x-vitreus-map")) {
    e.preventDefault(); e.dataTransfer.dropEffect = "copy";
  }
});
canvas.addEventListener("drop", e => {
  const tokenAssetId = e.dataTransfer?.getData("application/x-vitreus-token");
  const mapAssetId = e.dataTransfer?.getData("application/x-vitreus-map");
  if (!tokenAssetId && !mapAssetId) return;
  e.preventDefault();
  const w = toWorld(e.clientX, e.clientY, innerWidth, innerHeight);
  if (tokenAssetId) { pushUndo(); selectToken(addToken("img", snap(w.x), snap(w.y), tokenAssetId).id); }
  else if (mapAssetId) { pushUndo(); void addMapObject(mapAssetId, { x: snap(w.x), y: snap(w.y) }); }
});
canvas.addEventListener("wheel", e => {
  e.preventDefault();
  const d = -e.deltaY * 0.001;
  // Widened range: noticeably more room to zoom out (for seeing a whole big
  // map at once) and a modest amount more zoom-in than before.
  state.camera.zoom = Math.min(3.2, Math.max(0.12, state.camera.zoom * (1 + d)));
  useInteractiveLightingQuality();
  requestRender();
}, { passive: false });
addEventListener("keydown", e => {
  requestRender();
  if ((e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z")) { e.preventDefault(); doUndo(); return; }
  if (e.key === "Escape") {
    state.wallDraft = null; state.repositioning = null;
    if (state.mergingToken) { state.mergingToken = null; canvas.classList.remove("merge-mode"); }
    closeCtxMenu(); closePalette(); closeLightSettingsPopup();
  }
  if (e.key === "Backspace" || e.key === "Delete") {
    if (state.selectedWall != null) { pushUndo(); state.walls.splice(state.selectedWall, 1); state.selectedWall = null; if (state.openTab) renderPanel(); return; }
    if (state.selectedMap) {
      const m = state.mapObjects.find(m => m.id === state.selectedMap);
      if (m && !m.locked) { pushUndo(); state.mapObjects = state.mapObjects.filter(x => x.id !== m.id); state.selectedMap = null; closeCtxMenu(); }
      return;
    }
  }
  // Resize (+/-) targets whichever of token/map was most recently selected,
  // not "token always wins" - a token being selected from an earlier click
  // must not swallow +/- meant for a currently-selected map.
  const t = state.tokens.find(t => t.id === state.selectedToken);
  const m = state.mapObjects.find(m => m.id === state.selectedMap);
  const targetIsMap = !!m && lastSelectedKind === "map";
  if (t && !t.locked && !targetIsMap) {
    if (e.key === "q" || e.key === "Q") { t.facingTarget -= Math.PI / 9; markSceneDirty(); return; }
    if (e.key === "e" || e.key === "E") { t.facingTarget += Math.PI / 9; markSceneDirty(); return; }
    if (e.key === "+" || e.key === "=") { resizeToken(t, t.r + 4); markSceneDirty(); return; }
    if (e.key === "-" || e.key === "_") { resizeToken(t, t.r - 4); markSceneDirty(); return; }
    if (e.key === "f" || e.key === "F") { t.flip = !t.flip; markSceneDirty(); return; }
    if (t.states.length >= 2 && e.key >= "1" && e.key <= "9") {
      const idx = +e.key - 1;
      if (idx < t.states.length) { pushUndo(); setTokenState(t, idx); }
      return;
    }
    return;
  }
  if (m && !m.locked) {
    if (e.key === "q" || e.key === "Q") { m.rotationTarget -= Math.PI / 9; markSceneDirty(); }
    if (e.key === "r" || e.key === "R") { m.rotationTarget += Math.PI / 9; markSceneDirty(); }
    if (e.key === "+" || e.key === "=") { m.w *= 1.08; m.h *= 1.08; markSceneDirty(); }
    if (e.key === "-" || e.key === "_") { m.w *= 0.92; m.h *= 0.92; markSceneDirty(); }
  }
});

/* ================= context menus ================= */
const ctxmenu = document.getElementById("ctxmenu") as HTMLElement;
function positionMenu(x: number, y: number, h?: number): void {
  ctxmenu.style.left = Math.min(x + 10, innerWidth - 180) + "px";
  ctxmenu.style.top = Math.min(y + 10, innerHeight - (h || 240)) + "px";
  ctxmenu.classList.add("open");
}
function q<T extends HTMLElement>(sel: string): T { return ctxmenu.querySelector(sel) as T; }

function openTokenMenu(t: Token, x: number, y: number): void {
  const stateRow = t.states.length >= 2
    ? `<div class="ctx-btns" id="cStates">${t.states.map((_, i) => `<div class="ctx-btn${i === t.activeState ? " active" : ""}" data-state="${i}">${i + 1}</div>`).join("")}</div>`
    : "";
  ctxmenu.innerHTML = `
    <div class="ctx-btns">
      <div class="ctx-btn" id="cLockBtn" title="${t.locked ? "Unlock" : "Lock"} token">${ic2(t.locked ? "unlock" : "lock")}</div>
      <div class="ctx-btn" id="cDup" title="Duplicate">${ic2("dup")}</div>
      <div class="ctx-btn" id="cMerge" title="Merge with another token">${ic2("merge")}</div>
      <div class="ctx-btn danger" id="cDel" title="Delete">${ic2("trash")}</div>
    </div>
    ${stateRow}
    <div class="ctx-btns">
      <div class="ctx-btn" id="cSendBack" title="Send to back layer">${ic2("back")}</div>
      <div class="ctx-btn" id="cBringFront" title="Bring to front layer">${ic2("front")}</div>
      <div class="ctx-btn" id="cLightPop" title="Light settings">${ic2("bulb")}</div>
    </div>
  `;
  positionMenu(x, y, t.states.length >= 2 ? 150 : 110);
  q<HTMLElement>("#cDel").onclick = () => { pushUndo(); state.tokens = state.tokens.filter(x => x.id !== t.id); state.selectedToken = null; closeCtxMenu(); requestRender(); };
  q<HTMLElement>("#cLockBtn").onclick = () => { pushUndo(); t.locked = !t.locked; openTokenMenu(t, x, y); };
  q<HTMLElement>("#cDup").onclick = () => { const copy = duplicateToken(t); closeCtxMenu(); selectToken(copy.id); };
  q<HTMLElement>("#cMerge").onclick = () => { beginMergeToken(t); closeCtxMenu(); };
  q<HTMLElement>("#cLightPop").onclick = ev => {
    // Toggle: clicking the bulb again while its own popup is already open
    // for this token closes it, instead of tearing it down and immediately
    // reopening it (which looked like it was refusing to close at all).
    if (isLightPopupOpenForToken(t.id)) { closeLightSettingsPopup(); return; }
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    openLightSettingsPopup(t, r.right, r.top);
  };
  q<HTMLElement>("#cSendBack").onclick = () => { pushUndo(); t.layer = "back"; openTokenMenu(t, x, y); };
  q<HTMLElement>("#cBringFront").onclick = () => { pushUndo(); t.layer = "front"; openTokenMenu(t, x, y); };
  const statesEl = ctxmenu.querySelector("#cStates") as HTMLElement | null;
  if (statesEl) statesEl.querySelectorAll("[data-state]").forEach(el => {
    (el as HTMLElement).onclick = () => { pushUndo(); setTokenState(t, +(el as HTMLElement).dataset.state!); openTokenMenu(t, x, y); };
  });
}

function openLightMenu(l: LightPoint, x: number, y: number): void {
  state.selectedLight = l.id;
  ctxmenu.innerHTML = `
    <div class="ctx-row"><span>On</span><div class="switch ${l.on ? "on" : ""}" id="lOn"></div></div>
    <div class="row" style="margin:8px 0;"><label><span>Color</span><span></span></label><input type="color" id="lColor" value="${l.color || state.lightColor}"></div>
    <div class="row"><label><span>Intensity</span>${numBox("lIntNum", 10, 400, l.intensity ?? 100)}</label><input type="range" id="lInt" min="10" max="400" value="${l.intensity ?? 100}"></div>
    <div class="row"><label><span>Radius</span>${numBox("lRadNum", 20, 800, l.radius ?? 100)}</label><input type="range" id="lRad" min="20" max="800" value="${l.radius ?? 100}"></div>
    <div class="ctx-btn danger" id="lDel" title="Delete" style="width:100%; margin-top:2px;">${ic2("trash")}</div>
  `;
  positionMenu(x, y, 280);
  q<HTMLElement>("#lOn").onclick = e => { pushUndo(); l.on = !l.on; (e.target as HTMLElement).classList.toggle("on", l.on); };
  (q<HTMLInputElement>("#lColor")).oninput = e => { l.color = (e.target as HTMLInputElement).value; markSceneDirty(); };
  syncRangeNum(q("#lInt"), q("#lIntNum"), v => { l.intensity = v; markSceneDirty(); });
  syncRangeNum(q("#lRad"), q("#lRadNum"), v => { l.radius = v; markSceneDirty(); });
  q<HTMLElement>("#lDel").onclick = () => { pushUndo(); state.lights = state.lights.filter(x => x !== l); closeCtxMenu(); };
}
function openMapMenu(m: MapObject, x: number, y: number): void {
  ctxmenu.innerHTML = `
    <div class="ctx-btns">
      <div class="ctx-btn" id="mRotL" title="Rotate">${ic2("rot")}</div><div class="ctx-btn" id="mMinus" title="Smaller">${ic2("minus")}</div>
      <div class="ctx-btn" id="mPlus" title="Bigger">${ic2("plus")}</div><div class="ctx-btn danger" id="mDel" title="Delete">${ic2("trash")}</div>
    </div>
    <div class="ctx-btns">
      <div class="ctx-btn" id="mLock" title="${m.locked ? "Unlock" : "Lock"} position">${ic2(m.locked ? "unlock" : "lock")}</div>
      <div class="ctx-btn" id="mLayer" title="${m.layer === "front" ? "Send to back layer" : "Bring to front layer"}">${ic2(m.layer === "front" ? "back" : "front")}</div>
    </div>
  `;
  positionMenu(x, y, 180);
  q<HTMLElement>("#mRotL").onclick = () => { pushUndo(); m.rotationTarget -= Math.PI / 9; };
  q<HTMLElement>("#mMinus").onclick = () => { pushUndo(); m.w *= 0.9; m.h *= 0.9; };
  q<HTMLElement>("#mPlus").onclick = () => { pushUndo(); m.w *= 1.1; m.h *= 1.1; };
  q<HTMLElement>("#mDel").onclick = () => { pushUndo(); state.mapObjects = state.mapObjects.filter(x => x.id !== m.id); closeCtxMenu(); };
  q<HTMLElement>("#mLock").onclick = () => { pushUndo(); m.locked = !m.locked; openMapMenu(m, x, y); };
  q<HTMLElement>("#mLayer").onclick = () => { pushUndo(); m.layer = m.layer === "front" ? "back" : "front"; openMapMenu(m, x, y); };
}
function closeCtxMenu(): void { ctxmenu.classList.remove("open"); state.selectedLight = null; closeLightSettingsPopup(); }
addEventListener("mousedown", e => {
  // The light settings popup is a separate element from #ctxmenu (so it can
  // float next to its own trigger button rather than being clipped inside
  // the token menu), but a click inside it still counts as "inside the menu
  // session" here - otherwise this listener saw it as an outside click and
  // closed everything (including the popup itself, via closeCtxMenu) before
  // the popup's own button handlers ever got to run.
  const insideLightPopup = isClickInsideLightPopup(e.target as Node);
  if (ctxmenu.classList.contains("open") && !ctxmenu.contains(e.target as Node) && !insideLightPopup && e.target !== canvas) closeCtxMenu();
}, true);

/* ================= color palette popup (folders: recolor + delete) ================= */

/* ================= shared UI helpers ================= */
/* ================= rail / panel ================= */
const hamburger = document.getElementById("hamburger") as HTMLElement;
const rail = document.getElementById("rail") as HTMLElement;
const subpanel = document.getElementById("subpanel") as HTMLElement;
function resetTool(): void { state.tool = "select"; canvas.className = ""; state.wallDraft = null; state.selectedWall = null; state.repositioning = null; }
function setRail(open: boolean): void {
  state.railOpen = open; hamburger.classList.toggle("open", open); rail.classList.toggle("open", open);
  if (!open) closeTab();
}
setRail(true);
hamburger.addEventListener("click", () => setRail(!state.railOpen));
function openTab(tab: string): void {
  if (state.openTab === tab) { closeTab(); return; }
  state.openTab = tab;
  document.querySelectorAll(".rail-btn").forEach(b => b.classList.toggle("active", (b as HTMLElement).dataset.tab === tab));
  subpanel.classList.add("open");
  subpanel.classList.toggle("tab-tools", tab === "tools");
  subpanel.classList.toggle("tab-lighting", tab === "lighting");
  renderPanel();
}
function closeTab(): void {
  state.openTab = null;
  document.querySelectorAll(".rail-btn").forEach(b => b.classList.remove("active"));
  subpanel.classList.remove("open", "tab-tools", "tab-lighting");
  resetTool();
}
document.querySelectorAll(".rail-btn").forEach(btn => btn.addEventListener("click", () => openTab((btn as HTMLElement).dataset.tab!)));

function folderRow(
  folders: AssetFolder[], currentId: string,
  onSelect: (id: string) => void, onAdd: () => void,
  onRecolor: (f: AssetFolder, color: string) => void, onDelete: (f: AssetFolder) => void,
): HTMLElement {
  const wrap = document.createElement("div"); wrap.className = "folder-row";
  folders.forEach(f => {
    const sq = document.createElement("div"); sq.className = "folder-sq" + (f.id === currentId ? " active" : ""); sq.style.background = f.color;
    sq.onclick = () => onSelect(f.id);
    sq.oncontextmenu = e => {
      e.preventDefault();
      // Never offer delete on the "root" folder (also enforced server-side).
      const canDelete = f.id !== "root" && folders.length > 1;
      openPalette(e.clientX, e.clientY, c => onRecolor(f, c), canDelete ? () => onDelete(f) : null);
    };
    wrap.appendChild(sq);
  });
  const add = document.createElement("div"); add.className = "folder-add"; add.innerHTML = icon("plus"); add.onclick = onAdd;
  wrap.appendChild(add);
  return wrap;
}

/** A tiny popup with just a delete button, for removing one asset from its
 * folder (right-click an asset thumbnail). Deliberately not openPalette,
 * which always shows the full color swatch grid - irrelevant here, since a
 * single image has no color of its own to recolor. */
/** Deletes one token image: removes it from the library (and its file on
 * disk, server-side) and drops it from state so it disappears from the
 * grid immediately. Any token already placed on the board keeps showing
 * its last-loaded image (state.assetImages caches the decoded bitmap) but
 * won't be re-importable from the library once gone. */
async function deleteTokenAsset(id: string): Promise<void> {
  try { await invoke("delete_asset", { kind: "token", id }); } catch (e) { console.error("delete_asset(token) failed", e); return; }
  state.tokenAssets = state.tokenAssets.filter(a => a.id !== id);
  renderPanel();
}
async function deleteMapAsset(id: string): Promise<void> {
  try { await invoke("delete_asset", { kind: "map", id }); } catch (e) { console.error("delete_asset(map) failed", e); return; }
  state.maps = state.maps.filter(m => m.id !== id);
  renderPanel();
}
/** Deletes a token folder and every asset inside it - actually deleting
 * those assets, not moving them into whichever folder is now first in the
 * list (the old, confusing behavior this replaces). The "root" folder is
 * never offered for deletion by folderRow (it only shows a delete option
 * via right-click when more than one folder exists, and root always stays
 * in the list), so this never needs to guard against deleting it itself. */
async function deleteTokenFolder(folderId: string): Promise<void> {
  if (folderId === "root") return;
  try { await invoke("delete_asset_folder", { kind: "token", folderId }); } catch (e) { console.error("delete_asset_folder(token) failed", e); return; }
  // Match backend behavior: rescue any tokens from the deleted folder back into "root".
  state.tokenAssets.forEach(a => { if (a.folderId === folderId) a.folderId = "root"; });
  state.tokenFolders = state.tokenFolders.filter(f => f.id !== folderId);
  if (state.currentFolder === folderId) {
    state.currentFolder = state.tokenFolders.find(f => f.id === "root")?.id ?? state.tokenFolders[0].id;
  }
  renderPanel();
}
async function deleteMapFolder(folderId: string): Promise<void> {
  if (folderId === "root") return;
  try { await invoke("delete_asset_folder", { kind: "map", folderId }); } catch (e) { console.error("delete_asset_folder(map) failed", e); return; }
  // Match backend behavior: rescue any maps from the deleted folder back into "root".
  state.maps.forEach(m => { if (m.folderId === folderId) m.folderId = "root"; });
  state.mapFolders = state.mapFolders.filter(f => f.id !== folderId);
  if (state.currentMapFolder === folderId) {
    state.currentMapFolder = state.mapFolders.find(f => f.id === "root")?.id ?? state.mapFolders[0].id;
  }
  renderPanel();
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;",
  })[character]!);
}

function showBindingsModal(): void {
  const existing = document.getElementById("modalOverlay");
  if (existing) existing.remove();
  const overlay = document.createElement("div");
  overlay.id = "modalOverlay";
  const rows: [string, string][] = [
    ["Q / E", "Rotate token"],
    ["Q / R", "Rotate map"],
    ["+ / -", "Resize token or map"],
    ["F", "Flip token horizontally"],
    ["1 – 9", "Switch merged token state"],
    ["Ctrl / Cmd + Z", "Undo"],
    ["Backspace / Del", "Delete selected wall or map"],
    ["Esc", "Cancel action / close menus"],
    ["Double-click", "Open token / light / map menu"],
    ["Right-click folder", "Recolor or delete folder"],
    ["Right-click asset", "Delete asset"],
  ];
  overlay.innerHTML = `
    <div id="modalBox" style="width:270px;">
      <div class="mt" style="font-weight:600; color:var(--text);">Keybindings</div>
      <div class="bindings-list">
        ${rows.map(([k, d]) => `<div class="binding-row"><span>${d}</span><span class="binding-key">${k}</span></div>`).join("")}
      </div>
      <button class="btn primary" id="closeBindingsBtn" style="margin:0;">Close</button>
    </div>
  `;
  const close = () => overlay.remove();
  overlay.onclick = e => { if (e.target === overlay) close(); };
  (overlay.querySelector("#closeBindingsBtn") as HTMLElement).onclick = close;
  document.body.appendChild(overlay);
}

function renderPanel(): void {
  if (!state.openTab) return;
  const c = subpanel;
  if (state.openTab === "tools") {
    const toolBtns: [string, string, string][] = [
      ["select", "select", "Select"], ["rotate", "rot", "Rotate"],
      ["walls", "wall", "Walls"], ["light", "bulb", "Light"],
    ];
    c.innerHTML = `
      <h2>Tools</h2>
      <div class="tool-stack">${toolBtns.map(([t, ic, label]) =>
        `<div class="ctx-btn${state.tool === t ? " active" : ""}" data-t="${t}" title="${label}">${ic2(ic)}</div>`).join("")}</div>
      <div class="hairline" style="margin:7px 0;"></div>
      <div class="ctx-btn" id="showBindingsBtn" title="Keybindings" style="width:100%; height:28px;">${ic2("wrench")}</div>
      ${state.tool === "walls" && state.selectedWall != null ? `<div class="ctx-btn danger" id="delWall" title="Delete selected wall" style="width:100%; margin-top:5px;">${ic2("trash")}</div>` : ""}
      ${state.tool === "walls" ? `<div class="toggle-row" style="margin-top:6px; flex-direction:column; gap:5px; font-size:10.5px;"><span>Snap</span><div class="switch ${state.snap ? "on" : ""}" id="snapT"></div></div>` : ""}
    `;
    c.querySelectorAll("[data-t]").forEach(el => {
      const d = el as HTMLElement;
      d.onclick = () => {
        state.tool = d.dataset.t!; state.wallDraft = null; state.selectedWall = null;
        canvas.className = "";
        if (state.tool === "walls") canvas.classList.add("wall-mode");
        if (state.tool === "rotate") canvas.classList.add("rotate-mode");
        if (state.tool === "light") canvas.classList.add("light-mode");
        renderPanel();
      };
    });
    (c.querySelector("#showBindingsBtn") as HTMLElement).onclick = showBindingsModal;
    const dw = c.querySelector("#delWall") as HTMLElement | null;
    if (dw) dw.onclick = () => { pushUndo(); state.walls.splice(state.selectedWall!, 1); state.selectedWall = null; renderPanel(); };
    const sn = c.querySelector("#snapT") as HTMLElement | null;
    if (sn) sn.onclick = e => { state.snap = !state.snap; (e.target as HTMLElement).classList.toggle("on", state.snap); };
  } else if (state.openTab === "lighting") {
    c.innerHTML = `
      <h2>Lighting</h2>
      <div class="row"><label><span>Darkness</span>${numBox("dNum", 0, 100, state.darkness)}</label><input type="range" id="darkness" min="0" max="100" value="${state.darkness}"></div>
      <div class="row"><label><span>Color</span><span></span></label><input type="color" id="color" value="${state.lightColor}"></div>
      <div class="toggle-row"><span>Absolute</span><div class="switch ${state.absoluteDarkness ? "on" : ""}" id="dk"></div></div>
    `;
    syncRangeNum(c.querySelector("#darkness") as HTMLInputElement, c.querySelector("#dNum") as HTMLInputElement, v => { state.darkness = v; });
    (c.querySelector("#color") as HTMLInputElement).oninput = e => { state.lightColor = (e.target as HTMLInputElement).value; markSceneDirty(); };
    (c.querySelector("#dk") as HTMLElement).onclick = e => { state.absoluteDarkness = !state.absoluteDarkness; (e.target as HTMLElement).classList.toggle("on", state.absoluteDarkness); };
  } else if (state.openTab === "tokens") {
    const sub = state.tokensSub;
    c.innerHTML = `<div class="seg"><div data-s="tokens" class="${sub === "tokens" ? "active" : ""}">Tokens</div><div data-s="maps" class="${sub === "maps" ? "active" : ""}">Maps</div></div><div id="subBody"></div>`;
    c.querySelectorAll(".seg div").forEach(el => { (el as HTMLElement).onclick = () => { state.tokensSub = (el as HTMLElement).dataset.s!; renderPanel(); }; });
    const body = c.querySelector("#subBody") as HTMLElement;
    if (sub === "tokens") {
      body.appendChild(folderRow(state.tokenFolders, state.currentFolder,
        id => { state.currentFolder = id; renderPanel(); },
        () => { const id = uid(); state.tokenFolders.push({ id, color: PALETTE[state.tokenFolders.length % PALETTE.length] }); state.currentFolder = id; void persistMeta(); renderPanel(); },
        (f, color) => { f.color = color; persistMeta(); renderPanel(); },
        f => { void deleteTokenFolder(f.id); }));
      const grid = document.createElement("div"); grid.className = "asset-grid";
      state.tokenAssets.filter(a => a.folderId === state.currentFolder).forEach(a => {
        const el = document.createElement("div"); el.className = "asset-item";
        const im = document.createElement("img"); im.src = a.url; el.appendChild(im);
        el.draggable = true;
        el.onclick = () => addToken("img", state.camera.x + (Math.random() - 0.5) * 60, state.camera.y + (Math.random() - 0.5) * 60, a.id);
        el.ondragstart = e => { e.dataTransfer?.setData("application/x-vitreus-token", a.id); e.dataTransfer!.effectAllowed = "copy"; };
        el.oncontextmenu = e => { e.preventDefault(); openAssetDeletePopup(e.clientX, e.clientY, () => void deleteTokenAsset(a.id)); };
        grid.appendChild(el);
      });
      body.appendChild(grid);
      const btn = document.createElement("button"); btn.className = "btn"; btn.innerHTML = icon("plus") + " Import into folder"; btn.onclick = importTokenImage;
      body.appendChild(btn);
    } else {
      body.appendChild(folderRow(state.mapFolders, state.currentMapFolder,
        id => { state.currentMapFolder = id; renderPanel(); },
        () => { const id = uid(); state.mapFolders.push({ id, color: PALETTE[state.mapFolders.length % PALETTE.length] }); state.currentMapFolder = id; persistMeta(); renderPanel(); },
        (f, color) => { f.color = color; persistMeta(); renderPanel(); },
        f => { void deleteMapFolder(f.id); }));
      const grid = document.createElement("div"); grid.className = "asset-grid";
      state.maps.filter(m => m.folderId === state.currentMapFolder).forEach(m => {
        const el = document.createElement("div"); el.className = "asset-item";
        const im = document.createElement("img"); im.src = m.url; el.appendChild(im);
        el.draggable = true;
        el.oncontextmenu = e => { e.preventDefault(); openAssetDeletePopup(e.clientX, e.clientY, () => void deleteMapAsset(m.id)); };
        el.onclick = () => { void addMapObject(m.id).then(() => renderPanel()); };
        el.ondragstart = e => { e.dataTransfer?.setData("application/x-vitreus-map", m.id); e.dataTransfer!.effectAllowed = "copy"; };
        grid.appendChild(el);
      });
      body.appendChild(grid);
      const btn = document.createElement("button"); btn.className = "btn"; btn.innerHTML = icon("plus") + " Import map"; btn.onclick = importMapImage;
      body.appendChild(btn);
    }
  } else if (state.openTab === "music") {
    const track = state.tracks[state.trackIndex];
    c.innerHTML = `
      <h2>Music</h2>
      <div class="music-title">${track ? escapeHtml(track.name) : "No track loaded"}</div>
      <div class="row"><input type="range" id="seek" min="0" max="100" value="0"></div>
      <div class="music-controls">
        <div class="ctl" id="prevBtn">${icon("prev")}</div>
        <div class="ctl play" id="playBtn">${icon(state.audioEl.paused ? "play" : "pause")}</div>
        <div class="ctl" id="nextBtn">${icon("next")}</div>
        <div class="ctl${state.loopTrack ? " active" : ""}" id="loopBtn" title="Repeat current track">${icon("loop")}</div>
      </div>
      <button class="btn" id="importAudioBtn">${icon("plus")} Import tracks</button>
      <div class="hairline"></div>
      <div id="trackList"></div>
    `;
    const tl = c.querySelector("#trackList") as HTMLElement;
    state.tracks.forEach((tr, i) => {
      const el = document.createElement("div"); el.className = "music-track" + (i === state.trackIndex ? " playing" : "");
      el.textContent = tr.name; el.onclick = () => playTrack(i); tl.appendChild(el);
    });
    (c.querySelector("#prevBtn") as HTMLElement).onclick = () => playTrack(Math.max(0, state.trackIndex - 1));
    (c.querySelector("#nextBtn") as HTMLElement).onclick = () => playTrack(Math.min(state.tracks.length - 1, state.trackIndex + 1));
    (c.querySelector("#playBtn") as HTMLElement).onclick = () => { if (!state.tracks.length) return; if (state.audioEl.paused) state.audioEl.play(); else state.audioEl.pause(); renderPanel(); };
    (c.querySelector("#importAudioBtn") as HTMLElement).onclick = importAudioTracks;
    (c.querySelector("#loopBtn") as HTMLElement).onclick = () => { state.loopTrack = !state.loopTrack; renderPanel(); };
    const seek = c.querySelector("#seek") as HTMLInputElement;
    seek.oninput = e => { if (state.audioEl.duration) state.audioEl.currentTime = (+(e.target as HTMLInputElement).value / 100) * state.audioEl.duration; };
    state.audioEl.ontimeupdate = () => { if (state.audioEl.duration) seek.value = String((state.audioEl.currentTime / state.audioEl.duration) * 100); };
  } else if (state.openTab === "settings") {
    const onDefault = !state.currentCampaignId;
    c.innerHTML = `
      <h2>Settings</h2>
      ${onDefault ? `
        <div class="row"><label><span>Campaign</span><span></span></label><input type="text" value="DEFAULT" disabled style="opacity:.6;"></div>
      ` : `
        <div class="row"><label><span>Campaign name</span><span></span></label><input type="text" id="campName" value="${escapeHtml(currentCampaignName())}"></div>
      `}
      ${state.campaigns.length ? `<div class="row"><label><span>Switch campaign</span><span></span></label>
        <div id="campList" style="border:1px solid var(--border); border-radius:9px; overflow:hidden;">${state.campaigns.map(cp => `<div class="camp-item ${cp.id === state.currentCampaignId ? "active" : ""}" data-id="${cp.id}">${cp.id === state.currentCampaignId ? "● " : ""}${escapeHtml(cp.name)}</div>`).join("")}</div></div>` : ""}
      <div class="ctx-btns">
        <div class="ctx-btn" id="newCamp" title="New campaign">${ic2("plus")}</div>
        <div class="ctx-btn" id="exportCamp" title="Export campaign">${ic2("export")}</div>
        <div class="ctx-btn" id="importCamp" title="Import campaign">${ic2("import")}</div>
        <div class="ctx-btn" id="resetView" title="Reset camera">${ic2("camera")}</div>
      </div>
      <button class="btn danger" id="wipeData">${icon("trash")} Clear local data</button>
      <div class="hairline"></div>
      <div class="row">
        <label><span>Spectator sharing</span><span>${spectatorStatus.running ? `${spectatorStatus.clients} watching` : "Off"}</span></label>
        ${spectatorStatus.running ? `
          <div style="display:flex; gap:6px; align-items:center;">
            <input type="text" id="spectatorUrl" readonly value="${escapeHtml(spectatorShareUrl())}" style="flex:1; font-size:11px;">
            <div class="ctx-btn" id="copySpectatorUrl" title="Copy link" style="flex:0 0 30px; width:30px; height:28px;">${ic2("plus")}</div>
          </div>
          <button class="btn danger" id="toggleSpectator" style="margin-top:6px;">Stop sharing</button>
          <div style="font-size:11px; color:var(--text-dim); margin-top:4px;">Port ${spectatorStatus.port}. See docs/HOSTING.md for internet/tunnel access.</div>
        ` : `
          <button class="btn" id="toggleSpectator">Start sharing</button>
          ${spectatorError ? `<div style="font-size:11px; color:#ff8a8a; margin-top:4px;">${escapeHtml(spectatorError)}</div>` : ""}
        `}
      </div>
      <div class="hairline"></div>
      <div class="toggle-row" style="justify-content:flex-start; gap:8px;">
        <span style="flex:1;">${updateStatusLabel()}</span>
        ${updateStatus === "available"
          ? `<div class="ctx-btn" id="updInstall" title="Download and install update" style="flex:0 0 30px; width:30px; height:28px;">${ic2("download")}</div>`
          : `<div class="ctx-btn" id="updCheck" title="Check for updates" style="flex:0 0 30px; width:30px; height:28px;">${ic2("refresh")}</div>`}
      </div>
    `;
    if (!onDefault) {
      (c.querySelector("#campName") as HTMLInputElement).oninput = e => {
        const cp = state.campaigns.find(c => c.id === state.currentCampaignId);
        if (cp) { cp.name = (e.target as HTMLInputElement).value; persistMeta(); renderPanel(); }
      };
    }
    const cl = c.querySelector("#campList");
    if (cl) cl.querySelectorAll(".camp-item").forEach(el => {
      (el as HTMLElement).onclick = async () => {
        const id = (el as HTMLElement).dataset.id!;
        if (id !== state.currentCampaignId) { await switchCampaign(id); renderPanel(); }
      };
    });
    (c.querySelector("#newCamp") as HTMLElement).onclick = () => {
      showNameModal("New campaign name", "e.g. The Sunken Keep", async name => {
        await createCampaign(name, state.campaigns.length === 0);
        renderPanel();
      });
    };
    (c.querySelector("#exportCamp") as HTMLElement).onclick = () => { void exportCurrentCampaign(); };
    (c.querySelector("#importCamp") as HTMLElement).onclick = () => { void importCampaignFile(); };
    (c.querySelector("#resetView") as HTMLElement).onclick = () => { state.camera = { x: 0, y: 0, zoom: 1 }; };
    (c.querySelector("#wipeData") as HTMLElement).onclick = async () => { await invoke("clear_all_data"); location.reload(); };
    const updCheck = c.querySelector("#updCheck") as HTMLElement | null;
    if (updCheck) updCheck.onclick = () => { void checkForUpdates(false); };
    const updInstall = c.querySelector("#updInstall") as HTMLElement | null;
    if (updInstall) updInstall.onclick = () => { void installPendingUpdate(); };
    const toggleSpec = c.querySelector("#toggleSpectator") as HTMLElement | null;
    if (toggleSpec) toggleSpec.onclick = () => { void toggleSpectatorSharing(); };
    const copySpec = c.querySelector("#copySpectatorUrl") as HTMLElement | null;
    if (copySpec) copySpec.onclick = () => {
      const url = spectatorShareUrl();
      if (url && navigator.clipboard) void navigator.clipboard.writeText(url);
    };
  }
}
let spectatorStatus: SpectatorServerStatus = { running: false, port: 4170, token: "", clients: 0, local_ip: null };
let spectatorError = "";
let spectatorPushTimer: number | null = null;
let lastSpectatorKey = "";
let spectatorPollTimer: number | null = null;

function spectatorShareUrl(): string {
  if (!spectatorStatus.running) return "";
  const host = spectatorStatus.local_ip || "localhost";
  return `http://${host}:${spectatorStatus.port}/?t=${spectatorStatus.token}`;
}

function buildSpectatorFrame(): SpectatorFrame {
  const assetIds = new Set<string>();
  const tokens = state.tokens.map(t => {
    if (t.assetId) assetIds.add(t.assetId);
    return {
      id: t.id, kind: t.kind, assetId: t.assetId,
      x: t.x, y: t.y, r: t.r,
      facing: t.facing, lightFacing: t.lightFacing, cone: t.cone,
      light: t.light, lightOffset: { dx: t.lightOffset.dx, dy: t.lightOffset.dy },
      lightIntensity: t.lightIntensity ?? 100, lightRadius: t.lightRadius ?? 100,
      lightColor: t.lightColor || state.lightColor,
      flip: t.flip, layer: t.layer,
    };
  });
  const mapObjects = state.mapObjects.map(m => {
    assetIds.add(m.assetId);
    return {
      id: m.id, assetId: m.assetId,
      x: m.x, y: m.y, w: m.w, h: m.h,
      rotation: m.rotation, layer: m.layer,
    };
  });
  const lights = state.lights.map(l => ({
    id: l.id, x: l.x, y: l.y, on: l.on,
    color: l.color || state.lightColor, intensity: l.intensity, radius: l.radius,
  }));
  const currentTrack = state.trackIndex >= 0 ? state.tracks[state.trackIndex] ?? null : null;
  const audio = currentTrack ? {
    trackId: currentTrack.id,
    playing: !state.audioEl.paused,
    currentTime: state.audioEl.currentTime || 0,
    loop: state.loopTrack,
    volume: state.audioEl.volume,
    sentAt: Date.now(),
  } : null;
  const polys: [number, number][][] = cachedPolys
    ? cachedPolys.map(poly => poly.map(p => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10]))
    : [];
  return {
    asset_ids: Array.from(assetIds),
    audio_track_id: currentTrack ? currentTrack.id : null,
    view: {
      camera: { x: state.camera.x, y: state.camera.y, zoom: state.camera.zoom },
      width: innerWidth,
      height: innerHeight,
      darkness: state.darkness,
      lightColor: state.lightColor,
      absoluteDarkness: state.absoluteDarkness,
    },
    tokens,
    walls: state.walls,
    lights,
    mapObjects,
    polys,
    audio,
  };
}

function pushSpectatorNow(force = false): void {
  if (!spectatorStatus.running) return;
  const frame = buildSpectatorFrame();
  // Exclude `sentAt` and minor audio time ticks from the dedupe key so idle
  // renders never broadcast redundant frames.
  const key = JSON.stringify({
    ...frame,
    audio: frame.audio
      ? {
          trackId: frame.audio.trackId,
          playing: frame.audio.playing,
          loop: frame.audio.loop,
          volume: Math.round(frame.audio.volume * 100),
          bucket: Math.floor(frame.audio.currentTime / 2),
        }
      : null,
  });
  if (!force && key === lastSpectatorKey) return;
  lastSpectatorKey = key;
  const payload = JSON.stringify(frame);
  void invoke("push_spectator_snapshot", { payload }).catch(() => {});
}

function scheduleSpectatorPush(): void {
  if (!spectatorStatus.running || spectatorPushTimer != null) return;
  spectatorPushTimer = window.setTimeout(() => {
    spectatorPushTimer = null;
    pushSpectatorNow();
  }, 50);
}

async function toggleSpectatorSharing(): Promise<void> {
  spectatorError = "";
  try {
    if (spectatorStatus.running) {
      spectatorStatus = await invoke<SpectatorServerStatus>("stop_spectator_server");
      lastSpectatorKey = "";
      if (spectatorPushTimer != null) { window.clearTimeout(spectatorPushTimer); spectatorPushTimer = null; }
      if (spectatorPollTimer != null) { window.clearInterval(spectatorPollTimer); spectatorPollTimer = null; }
    } else {
      spectatorStatus = await invoke<SpectatorServerStatus>("start_spectator_server", { port: 4170 });
      lastSpectatorKey = "";
      pushSpectatorNow(true);
      if (spectatorPollTimer != null) window.clearInterval(spectatorPollTimer);
      spectatorPollTimer = window.setInterval(async () => {
        if (!spectatorStatus.running) return;
        try {
          const next = await invoke<SpectatorServerStatus>("get_spectator_status");
          const changed = next.clients !== spectatorStatus.clients || next.running !== spectatorStatus.running;
          spectatorStatus = next;
          if (changed && state.openTab === "settings") renderPanel();
        } catch { /* ignore */ }
      }, 3000);
    }
  } catch (e) {
    spectatorError = String(e);
  }
  if (state.openTab === "settings") renderPanel();
}
function updateStatusLabel(): string {
  switch (updateStatus) {
    case "checking": return "Checking for updates…";
    case "upToDate": return "You're on the latest version";
    case "available": return `Update ${pendingUpdate?.version ?? ""} available`;
    case "downloading": return "Installing update…";
    case "error": return `Update check failed${updateError ? ": " + escapeHtml(updateError) : ""}`;
    default: return "Check for updates";
  }
}
function currentCampaignName(): string {
  if (!state.currentCampaignId) return "DEFAULT";
  const cp = state.campaigns.find(c => c.id === state.currentCampaignId);
  return cp ? cp.name : "DEFAULT";
}

const AUDIO_CROSSFADE_MS = 900;
let audioFadeFrame: number | null = null;
function stopAudioFade(): void {
  if (audioFadeFrame != null) cancelAnimationFrame(audioFadeFrame);
  audioFadeFrame = null;
}
function nextTrackIndex(): number {
  return state.tracks.length ? (state.trackIndex + 1 + state.tracks.length) % state.tracks.length : -1;
}
function wireAudioDeck(deck: HTMLAudioElement): void {
  deck.addEventListener("play", () => { if (deck === state.audioEl) pushSpectatorNow(true); });
  deck.addEventListener("pause", () => { if (deck === state.audioEl) pushSpectatorNow(true); });
  deck.addEventListener("seeked", () => { if (deck === state.audioEl) pushSpectatorNow(true); });
  deck.onended = () => {
    if (deck !== state.audioEl || !state.tracks.length) return;
    // Looping replays the same track in place rather than crossfading to
    // itself: playTrack(i) already takes the "same src, just restart"
    // shortcut below whenever outgoing.src matches the requested track, so
    // passing the current index straight through reuses that path exactly.
    playTrack(state.loopTrack ? state.trackIndex : nextTrackIndex());
  };
}
wireAudioDeck(state.audioEl);
wireAudioDeck(state.audioAltEl);
function playTrack(i: number): void {
  if (i < 0 || i >= state.tracks.length) return;
  const outgoing = state.audioEl;
  const incoming = state.audioAltEl;
  const changedTrack = outgoing.src !== state.tracks[i].url;
  const previousIndex = state.trackIndex;
  state.trackIndex = i;
  stopAudioFade();
  if (!changedTrack || outgoing.paused) {
    outgoing.src = state.tracks[i].url;
    outgoing.volume = 1;
    outgoing.play().catch(() => {});
    renderPanel();
    return;
  }
  incoming.pause();
  incoming.src = state.tracks[i].url;
  incoming.currentTime = 0;
  incoming.volume = 0;
  incoming.play().then(() => {
    const started = performance.now();
    const fade = (now: number) => {
      const progress = Math.min(1, (now - started) / AUDIO_CROSSFADE_MS);
      incoming.volume = progress;
      outgoing.volume = 1 - progress;
      if (progress < 1) {
        audioFadeFrame = requestAnimationFrame(fade);
        return;
      }
      outgoing.pause();
      outgoing.currentTime = 0;
      outgoing.volume = 1;
      state.audioEl = incoming;
      state.audioAltEl = outgoing;
      audioFadeFrame = null;
      pushSpectatorNow(true);
      renderPanel();
    };
    audioFadeFrame = requestAnimationFrame(fade);
  }).catch(() => {
    state.trackIndex = previousIndex;
    incoming.pause();
    incoming.currentTime = 0;
    incoming.volume = 1;
    outgoing.volume = 1;
    renderPanel();
  });
}

initLightSettingsPopup({
  state, pushUndo, markSceneDirty, canvas,
  beginReposition: tokenId => { state.repositioning = tokenId; closeCtxMenu(); },
});
initAssetImports({ state, renderPanel, playTrack });

/* ================= campaigns (persisted natively by Rust, see commands.rs) ================= */
interface Library {
  campaigns: Campaign[];
  current_campaign: string | null;
  token_folders: AssetFolder[];
  map_folders: AssetFolder[];
  token_assets: Record<string, [string, string]>;
  map_assets: Record<string, [string, string]>;
  tracks: [string, string][];
}
function sceneSnapshot() {
  // snake_case keys to match the Rust Scene/Token/etc structs directly (serde).
  return {
    tokens: state.tokens.map(t => ({
      id: t.id, kind: t.kind, asset_id: t.assetId, x: t.x, y: t.y, r: t.r,
      facing: t.facing, light_facing: t.lightFacing, light_facing_offset: t.lightFacingOffset, follow_token: t.followToken, cone: t.cone, light: t.light,
      light_offset: { x: t.lightOffset.dx, y: t.lightOffset.dy },
      light_intensity: t.lightIntensity ?? 100, light_radius: t.lightRadius ?? 100, light_color: t.lightColor || state.lightColor,
      locked: t.locked, flip: t.flip, layer: t.layer,
      states: t.states.map(s => ({ kind: s.kind, asset_id: s.assetId, radius: s.radius })), active_state: t.activeState,
    })),
    walls: state.walls.map(w => ({ a: { x: w.a.x, y: w.a.y }, b: { x: w.b.x, y: w.b.y } })),
    lights: state.lights.map(l => ({ id: l.id, x: l.x, y: l.y, on: l.on, color: l.color || state.lightColor, intensity: l.intensity ?? 100, radius: l.radius ?? 100 })),
    map_objects: state.mapObjects.map(m => ({ id: m.id, asset_id: m.assetId, x: m.x, y: m.y, w: m.w, h: m.h, rotation: m.rotation, locked: m.locked, layer: m.layer })),
  };
}
async function saveCurrentScene(): Promise<void> {
  if (!sceneDirty) return;
  const revision = sceneRevision;
  try {
    await invoke("save_scene", { scene: sceneSnapshot() });
    if (sceneRevision === revision) sceneDirty = false;
  } catch (e) { console.error("save_scene failed", e); }
}
async function persistMeta(): Promise<void> {
  try {
    for (const cp of state.campaigns) await invoke("rename_campaign", { id: cp.id, name: cp.name });
    await invoke("save_folders", { tokenFolders: state.tokenFolders, mapFolders: state.mapFolders });
  } catch (e) { console.error("persistMeta failed", e); }
}
function loadScene(scene: any): void {
  state.tokens = (scene.tokens || []).map((t: any): Token => ({
    id: t.id, kind: t.kind, assetId: t.asset_id, x: t.x, y: t.y, r: t.r,
    facing: t.facing, facingTarget: t.facing,
    lightFacing: t.light_facing ?? t.facing, lightFacingTarget: t.light_facing ?? t.facing,
    lightFacingOffset: t.light_facing_offset ?? 0,
    followToken: t.follow_token !== false, cone: t.cone, light: t.light,
    lightOffset: { dx: t.light_offset?.x ?? 0, dy: t.light_offset?.y ?? 0 },
    lightIntensity: t.light_intensity ?? 100, lightRadius: t.light_radius ?? 100, lightColor: t.light_color ?? state.lightColor,
    locked: !!t.locked, flip: !!t.flip, flipScale: t.flip ? -1 : 1,
    layer: t.layer === "back" || t.layer === "front" ? t.layer : "normal", sx: 0, sy: 0,
    states: Array.isArray(t.states) ? t.states.map((s: any) => ({ kind: s.kind, assetId: s.asset_id, radius: s.radius ?? t.r })) : [],
    activeState: t.active_state ?? 0,
  }));
  state.walls = (scene.walls || []).map((w: any): Wall => ({ a: { x: w.a.x, y: w.a.y }, b: { x: w.b.x, y: w.b.y } }));
  state.lights = (scene.lights || []).map((l: any): LightPoint => ({ id: l.id, x: l.x, y: l.y, on: l.on, color: l.color, intensity: l.intensity, radius: l.radius, sx: 0, sy: 0 }));
  state.mapObjects = (scene.map_objects || []).map((m: any): MapObject => ({
    id: m.id, assetId: m.asset_id, x: m.x, y: m.y, w: m.w, h: m.h,
    rotation: m.rotation, rotationTarget: m.rotation, locked: m.locked,
    layer: m.layer === "front" || m.layer === "normal" ? m.layer : "back",
  }));
  state.selectedToken = state.tokens[0] ? state.tokens[0].id : null;
  lastSelectedKind = state.selectedToken ? "token" : null;
  state.selectedWall = null; state.selectedMap = null;
  undoStack = [];
  sceneDirty = false;
  requestRender();
}
async function createCampaign(name: string, keepScene: boolean): Promise<void> {
  await saveCurrentScene();
  const lib = await invoke<Library>("create_campaign", { name, keepScene: !!keepScene });
  state.campaigns = lib.campaigns; state.currentCampaignId = lib.current_campaign;
  const scene = await invoke("load_current_scene");
  loadScene(scene);
}
async function switchCampaign(id: string): Promise<void> {
  await saveCurrentScene();
  const scene = await invoke("switch_campaign", { id });
  state.currentCampaignId = id;
  loadScene(scene);
}

async function exportCurrentCampaign(): Promise<void> {
  await saveCurrentScene();
  const path = await saveDialog({
    defaultPath: `${currentCampaignName()}.vitreus`,
    filters: [{ name: "Vitreus campaign", extensions: ["vitreus"] }],
  });
  if (path) await invoke("export_campaign", { path });
}

async function importCampaignFile(): Promise<void> {
  const path = await openDialog({
    multiple: false,
    filters: [{ name: "Vitreus campaign", extensions: ["vitreus"] }],
  });
  if (typeof path !== "string") return;
  await saveCurrentScene();
  const library = await invoke<Library>("import_campaign", { path });
  state.campaigns = library.campaigns;
  state.currentCampaignId = library.current_campaign;
  await hydrateLibraryAssets(library);
  loadScene(await invoke("load_current_scene"));
  renderPanel();
}

async function hydrateLibraryAssets(library: Library): Promise<void> {
  for (const [id, [folderId, fname]] of Object.entries(library.token_assets || {})) {
    if (state.tokenAssets.some(asset => asset.id === id)) continue;
    const ext = fname.split(".").pop()!;
    const url = convertFileSrc(await invoke<string>("asset_path", { id, ext }));
    state.tokenAssets.push({ id, name: fname, folderId, url });
  }
  for (const [id, [folderId, fname]] of Object.entries(library.map_assets || {})) {
    if (state.maps.some(asset => asset.id === id)) continue;
    const ext = fname.split(".").pop()!;
    const url = convertFileSrc(await invoke<string>("asset_path", { id, ext }));
    state.maps.push({ id, name: fname, folderId, url });
  }
  for (const [id, fname] of library.tracks || []) {
    if (state.tracks.some(track => track.id === id)) continue;
    const ext = fname.split(".").pop()!;
    const url = convertFileSrc(await invoke<string>("asset_path", { id, ext }));
    state.tracks.push({ id, name: fname, url, cover: null });
  }
}

/* ================= automatic updates =================
 * Tauri's updater plugin handles the actual download/verify/install; this
 * just decides when to ask it and how to surface the result. Checking is
 * cheap (one HTTPS request to the configured update manifest) so it's safe
 * to do unconditionally on launch - the panel UI below is only for the
 * "an update is ready, install now?" case, nothing polls or nags otherwise. */
type UpdateStatus = "idle" | "checking" | "upToDate" | "available" | "downloading" | "error";
let updateStatus: UpdateStatus = "idle";
let updateError = "";
let pendingUpdate: Awaited<ReturnType<typeof checkForUpdate>> | null = null;

async function checkForUpdates(auto: boolean): Promise<void> {
  updateStatus = "checking"; updateError = "";
  if (state.openTab === "settings") renderPanel();
  try {
    const update = await checkForUpdate();
    if (update) { pendingUpdate = update; updateStatus = "available"; }
    else { pendingUpdate = null; updateStatus = "upToDate"; }
  } catch (e) {
    updateStatus = "error"; updateError = e instanceof Error ? e.message : String(e);
    console.error("update check failed", e);
  }
  // An automatic (launch-time) check that finds nothing stays silent rather
  // than popping the settings panel open; a manual check always shows its result.
  if (!auto || updateStatus === "available" || updateStatus === "error") {
    if (state.openTab === "settings") renderPanel();
  }
}
async function installPendingUpdate(): Promise<void> {
  if (!pendingUpdate) return;
  updateStatus = "downloading";
  if (state.openTab === "settings") renderPanel();
  try {
    await pendingUpdate.downloadAndInstall();
    await saveCurrentScene(); // flush any pending edits before the relaunch
    await relaunch();
  } catch (e) {
    updateStatus = "error"; updateError = e instanceof Error ? e.message : String(e);
    console.error("update install failed", e);
    if (state.openTab === "settings") renderPanel();
  }
}

/* ================= load persisted data on launch ================= */
(async () => {
  try {
    const lib = await invoke<Library>("get_library");
    state.campaigns = lib.campaigns || []; state.currentCampaignId = lib.current_campaign || null;
    state.tokenFolders = lib.token_folders?.length ? lib.token_folders : state.tokenFolders;
    state.mapFolders = lib.map_folders?.length ? lib.map_folders : state.mapFolders;
    // Asset metadata becomes URLs here; image decoding stays lazy until an
    // asset is visible on the tabletop or library panel.
    await hydrateLibraryAssets(lib);
    const scene = await invoke("load_current_scene");
    loadScene(scene);
    if (state.openTab) renderPanel();
  } catch (e) {
    console.error("startup load failed", e);
  }
})();

addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void saveCurrentScene();
});

void checkForUpdates(true);
