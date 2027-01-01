// Read-only browser spectator client for Vitreus.
// - Strictly no controls, no menus, no scene interaction.
// - Letterboxes to the DM's exact viewport so nothing outside what the DM
//   shows is ever visible on wider/taller screens.
// - Draws precomputed visibility polygons received from the host (zero
//   raycasting CPU cost on the viewer's device).
// - Syncs session audio directly from `/media/audio/:id` (native browser
//   streaming, zero host re-encoding).

import { localOffsetToWorld } from "./geometry";
import { TOKEN_LAYERS } from "./domain-types";
import type { LightSource, Vec2 } from "./domain-types";
import {
  computeFitViewport,
  drawBaseBackground,
  drawTokenBody,
  drawWallSegments,
  fallbackLightPolygonForCamera,
  projectToScreen,
  revealFogPolygon,
  tintLightPolygon,
} from "./renderer";
import type { SpectatorAudioState, SpectatorFrame } from "./spectator-protocol";

const params = new URLSearchParams(window.location.search);
const sessionToken = params.get("t") ?? "";

const canvas = document.getElementById("stage") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const fogCanvas = document.createElement("canvas");
const fogCtx = fogCanvas.getContext("2d")!;
const statusEl = document.getElementById("status") as HTMLElement;
const audioUnlockBtn = document.getElementById("audioUnlock") as HTMLButtonElement;

const RENDER_SCALE = Math.min(window.devicePixelRatio || 1, 1.5);
const imageCache = new Map<string, HTMLImageElement>();
const imagePending = new Set<string>();

let currentFrame: SpectatorFrame | null = null;
let frameRequested = false;
let ambientTimer: number | null = null;

const audioEl = new Audio();
audioEl.preload = "auto";
let currentAudioId: string | null = null;
let lastAudioState: SpectatorAudioState | null = null;
let audioBlocked = false;

function setStatus(text: string, visible: boolean): void {
  statusEl.textContent = text;
  statusEl.classList.toggle("hidden", !visible);
}

function requestRender(): void {
  if (!frameRequested) {
    frameRequested = true;
    requestAnimationFrame(render);
  }
}

function ensureAssetImage(id: string): HTMLImageElement | null {
  const existing = imageCache.get(id);
  if (existing) return existing;
  if (imagePending.has(id)) return null;
  imagePending.add(id);
  const img = new Image();
  img.onload = () => {
    imageCache.set(id, img);
    imagePending.delete(id);
    requestRender();
  };
  img.onerror = () => {
    imagePending.delete(id);
  };
  img.src = `/media/asset/${encodeURIComponent(id)}?t=${encodeURIComponent(sessionToken)}`;
  return null;
}

function syncAudio(audio: SpectatorAudioState | null): void {
  lastAudioState = audio;
  if (!audio) {
    if (currentAudioId !== null) {
      audioEl.pause();
      currentAudioId = null;
    }
    audioUnlockBtn.classList.remove("visible");
    return;
  }

  audioEl.loop = audio.loop;
  audioEl.volume = Math.min(1, Math.max(0, audio.volume));

  if (currentAudioId !== audio.trackId) {
    currentAudioId = audio.trackId;
    audioEl.src = `/media/audio/${encodeURIComponent(audio.trackId)}?t=${encodeURIComponent(sessionToken)}`;
  }

  const elapsedSec = audio.playing ? Math.max(0, (Date.now() - audio.sentAt) / 1000) : 0;
  const targetTime = audio.currentTime + elapsedSec;
  if (Number.isFinite(targetTime) && Math.abs((audioEl.currentTime || 0) - targetTime) > 1.25) {
    try {
      audioEl.currentTime = targetTime;
    } catch {
      // Metadata may not be loaded yet; next sync or loadedmetadata will catch up.
    }
  }

  if (audio.playing) {
    if (audioEl.paused) {
      audioEl.play().then(() => {
        audioBlocked = false;
        audioUnlockBtn.classList.remove("visible");
      }).catch(() => {
        audioBlocked = true;
        audioUnlockBtn.classList.add("visible");
      });
    }
  } else if (!audioEl.paused) {
    audioEl.pause();
  }
}

audioUnlockBtn.addEventListener("click", () => {
  if (!lastAudioState) return;
  audioBlocked = false;
  audioUnlockBtn.classList.remove("visible");
  syncAudio(lastAudioState);
});

audioEl.addEventListener("loadedmetadata", () => {
  if (lastAudioState && !audioBlocked) {
    const elapsedSec = lastAudioState.playing ? Math.max(0, (Date.now() - lastAudioState.sentAt) / 1000) : 0;
    const targetTime = lastAudioState.currentTime + elapsedSec;
    if (Number.isFinite(targetTime) && Math.abs((audioEl.currentTime || 0) - targetTime) > 1.25) {
      try { audioEl.currentTime = targetTime; } catch { /* ignore */ }
    }
  }
});

function resize(): void {
  canvas.width = Math.max(1, Math.floor(window.innerWidth * RENDER_SCALE));
  canvas.height = Math.max(1, Math.floor(window.innerHeight * RENDER_SCALE));
  canvas.style.width = `${window.innerWidth}px`;
  canvas.style.height = `${window.innerHeight}px`;
  requestRender();
}
window.addEventListener("resize", resize);
resize();

function render(): void {
  frameRequested = false;
  const clientW = window.innerWidth;
  const clientH = window.innerHeight;

  ctx.setTransform(RENDER_SCALE, 0, 0, RENDER_SCALE, 0, 0);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, clientW, clientH);

  if (!currentFrame) return;

  const { view, tokens, walls, lights, mapObjects, polys } = currentFrame;
  const { camera, width: adminW, height: adminH, darkness, lightColor, absoluteDarkness } = view;
  const fit = computeFitViewport(adminW, adminH, clientW, clientH);

  // Strict DM viewport clipping: spectators can never see beyond the DM's
  // exact camera rectangle, even on wider or taller monitors.
  ctx.save();
  ctx.beginPath();
  ctx.rect(fit.offsetX, fit.offsetY, fit.drawW, fit.drawH);
  ctx.clip();
  ctx.translate(fit.offsetX, fit.offsetY);
  ctx.scale(fit.scale, fit.scale);

  drawBaseBackground(ctx, adminW, adminH);

  const drawMapsForLayer = (front: boolean) => {
    for (const m of mapObjects) {
      const isFront = m.layer === "front";
      if (isFront !== front) continue;
      const img = ensureAssetImage(m.assetId);
      if (!img) continue;
      const p = projectToScreen(m.x, m.y, camera, adminW, adminH);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(m.rotation);
      ctx.drawImage(
        img,
        (-m.w * camera.zoom) / 2,
        (-m.h * camera.zoom) / 2,
        m.w * camera.zoom,
        m.h * camera.zoom,
      );
      ctx.restore();
    }
  };

  drawMapsForLayer(false);
  drawWallSegments(ctx, walls, camera, adminW, adminH, null, false);

  const activeLights: LightSource[] = [];
  const now = performance.now();
  let hasFlicker = false;
  for (const t of tokens) {
    if (t.light) {
      const worldOff = localOffsetToWorld(t.lightOffset, t.facing);
      activeLights.push({
        x: t.x + worldOff.dx,
        y: t.y + worldOff.dy,
        facing: t.lightFacing,
        cone: t.cone,
        color: t.lightColor || lightColor,
        intensity: t.lightIntensity ?? 100,
        radius: t.lightRadius ?? 100,
        flicker: 1,
      });
    }
  }
  for (const l of lights) {
    if (l.on) {
      hasFlicker ||= absoluteDarkness;
      const seed = l.id.charCodeAt(0) + l.id.charCodeAt(l.id.length - 1);
      const flicker = 1 + Math.sin(now / 180 + seed) * 0.05 + Math.sin(now / 53 + seed * 2) * 0.025;
      activeLights.push({
        x: l.x,
        y: l.y,
        facing: 0,
        cone: 360,
        color: l.color || lightColor,
        intensity: l.intensity,
        radius: l.radius,
        flicker,
      });
    }
  }

  if (absoluteDarkness) {
    const fw = Math.max(1, Math.round(adminW));
    const fh = Math.max(1, Math.round(adminH));
    if (fogCanvas.width !== fw || fogCanvas.height !== fh) {
      fogCanvas.width = fw;
      fogCanvas.height = fh;
    }
    const worldPolys: Vec2[][] = activeLights.map((src, i) => {
      const raw = polys[i];
      if (raw && raw.length >= 3) return raw.map(([x, y]) => ({ x, y }));
      return fallbackLightPolygonForCamera(src, camera.zoom);
    });

    fogCtx.setTransform(1, 0, 0, 1, 0, 0);
    fogCtx.clearRect(0, 0, fw, fh);
    fogCtx.fillStyle = `rgba(0,0,0,${darkness / 100})`;
    fogCtx.fillRect(0, 0, fw, fh);
    activeLights.forEach((src, i) => {
      revealFogPolygon(fogCtx, src, worldPolys[i], camera, adminW, adminH);
    });
    ctx.drawImage(fogCanvas, 0, 0, adminW, adminH);
    activeLights.forEach((src, i) => {
      tintLightPolygon(ctx, src, worldPolys[i], camera, lightColor, adminW, adminH);
    });
  }

  for (const layer of TOKEN_LAYERS) {
    for (const t of tokens) {
      if (t.layer !== layer) continue;
      const p = projectToScreen(t.x, t.y, camera, adminW, adminH);
      const img = t.assetId ? ensureAssetImage(t.assetId) : null;
      drawTokenBody(
        ctx,
        p.x,
        p.y,
        t.r,
        camera.zoom,
        t.facing,
        t.flip ? -1 : 1,
        t.kind,
        img,
        false,
      );
    }
  }

  drawMapsForLayer(true);
  ctx.restore();

  if (hasFlicker && ambientTimer == null) {
    ambientTimer = window.setTimeout(() => {
      ambientTimer = null;
      requestRender();
    }, 50);
  }
}

function connect(): void {
  if (!sessionToken) {
    setStatus("Missing session token in URL (?t=...)", true);
    return;
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${proto}//${window.location.host}/ws?t=${encodeURIComponent(sessionToken)}`;
  setStatus("Connecting…", true);
  const ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    setStatus("Waiting for host…", true);
  };
  ws.onmessage = (event) => {
    try {
      const frame = JSON.parse(String(event.data)) as SpectatorFrame;
      currentFrame = frame;
      setStatus("", false);
      syncAudio(frame.audio);
      requestRender();
    } catch {
      // Ignore malformed frames.
    }
  };
  ws.onclose = () => {
    setStatus("Disconnected — retrying…", true);
    window.setTimeout(connect, 2000);
  };
  ws.onerror = () => {
    ws.close();
  };
}

connect();
