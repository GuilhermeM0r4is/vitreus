// Shared, pure canvas rendering helpers used by both the DM app (src/main.ts)
// and the read-only spectator browser client (src/spectator.ts). Nothing in
// this module touches Tauri, global app state, or DOM event listeners.

import { hexToRgb } from "./geometry";
import type { Camera, LightSource, Vec2, Wall } from "./domain-types";

export const RENDER_ACCENT = "#8777a1";

export function projectToScreen(x: number, y: number, camera: Camera, cw: number, ch: number): Vec2 {
  return {
    x: cw / 2 + (x - camera.x) * camera.zoom,
    y: ch / 2 + (y - camera.y) * camera.zoom,
  };
}

/** Computes a letterboxed transform that fits the DM's exact viewport
 * (`adminW x adminH`) inside a spectator's window (`clientW x clientH`)
 * without cropping or revealing anything outside the DM's screen. */
export function computeFitViewport(
  adminW: number,
  adminH: number,
  clientW: number,
  clientH: number,
): { scale: number; offsetX: number; offsetY: number; drawW: number; drawH: number } {
  const safeW = Math.max(1, adminW);
  const safeH = Math.max(1, adminH);
  const scale = Math.min(clientW / safeW, clientH / safeH);
  const drawW = safeW * scale;
  const drawH = safeH * scale;
  return {
    scale,
    offsetX: (clientW - drawW) / 2,
    offsetY: (clientH - drawH) / 2,
    drawW,
    drawH,
  };
}

export function drawBaseBackground(c: CanvasRenderingContext2D, w: number, h: number): void {
  const g = c.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.75);
  g.addColorStop(0, "#1c1c1e");
  g.addColorStop(1, "#000");
  c.fillStyle = g;
  c.fillRect(0, 0, w, h);
}

export function drawWallSegments(
  c: CanvasRenderingContext2D,
  walls: Wall[],
  camera: Camera,
  cw: number,
  ch: number,
  selectedWall: number | null,
  showHandles: boolean,
): void {
  c.lineCap = "round";
  walls.forEach((w, i) => {
    const a = projectToScreen(w.a.x, w.a.y, camera, cw, ch);
    const b = projectToScreen(w.b.x, w.b.y, camera, cw, ch);
    c.strokeStyle = i === selectedWall ? RENDER_ACCENT : "rgba(255,255,255,0.55)";
    c.lineWidth = i === selectedWall ? 3 : 2;
    c.beginPath();
    c.moveTo(a.x, a.y);
    c.lineTo(b.x, b.y);
    c.stroke();
    if (showHandles) {
      c.fillStyle = i === selectedWall ? RENDER_ACCENT : "rgba(255,255,255,0.7)";
      [a, b].forEach(p => {
        c.beginPath();
        c.arc(p.x, p.y, 4, 0, Math.PI * 2);
        c.fill();
      });
    }
  });
}

export function clipToLightPoly(
  c: CanvasRenderingContext2D,
  poly: Vec2[],
  camera: Camera,
  cw: number,
  ch: number,
): boolean {
  if (poly.length < 3) return false;
  c.beginPath();
  poly.forEach((p, i) => {
    const s = projectToScreen(p.x, p.y, camera, cw, ch);
    if (i === 0) c.moveTo(s.x, s.y);
    else c.lineTo(s.x, s.y);
  });
  c.closePath();
  c.clip();
  return true;
}

export function revealFogPolygon(
  fogCtx: CanvasRenderingContext2D,
  src: LightSource,
  poly: Vec2[],
  camera: Camera,
  cw: number,
  ch: number,
): void {
  const baseRadius = 360 * ((src.radius ?? 100) / 100);
  const originS = projectToScreen(src.x, src.y, camera, cw, ch);
  fogCtx.save();
  if (!clipToLightPoly(fogCtx, poly, camera, cw, ch)) {
    fogCtx.restore();
    return;
  }
  const inten = (src.intensity ?? 100) / 100;
  const grad = fogCtx.createRadialGradient(originS.x, originS.y, 0, originS.x, originS.y, baseRadius);
  grad.addColorStop(0, `rgba(255,255,255,${Math.min(1, 0.97 * inten)})`);
  grad.addColorStop(0.3, `rgba(255,255,255,${Math.min(1, 0.8 * inten)})`);
  grad.addColorStop(0.65, `rgba(255,255,255,${Math.min(1, 0.4 * inten)})`);
  grad.addColorStop(1, "rgba(255,255,255,0)");
  fogCtx.globalCompositeOperation = "destination-out";
  fogCtx.filter = "blur(2px)";
  fogCtx.fillStyle = grad;
  fogCtx.fillRect(originS.x - baseRadius, originS.y - baseRadius, baseRadius * 2, baseRadius * 2);
  fogCtx.filter = "none";
  fogCtx.restore();
}

export function fillLightTintGradient(
  c: CanvasRenderingContext2D,
  src: LightSource,
  defaultLightColor: string,
  origin: Vec2,
  radius: number,
  strength: number,
): void {
  const [r, g, b] = hexToRgb(src.color || defaultLightColor);
  const intensity = ((src.intensity ?? 100) / 100) * (src.flicker || 1) * strength;
  const gradient = c.createRadialGradient(origin.x, origin.y, 0, origin.x, origin.y, radius);
  gradient.addColorStop(0, `rgba(${r},${g},${b},${Math.min(1, 0.7 * intensity)})`);
  gradient.addColorStop(0.14, `rgba(${r},${g},${b},${Math.min(1, 0.5 * intensity)})`);
  gradient.addColorStop(0.48, `rgba(${r},${g},${b},${Math.min(1, 0.22 * intensity)})`);
  gradient.addColorStop(0.78, `rgba(${r},${g},${b},${Math.min(1, 0.06 * intensity)})`);
  gradient.addColorStop(1, `rgba(${r},${g},${b},0)`);
  c.fillStyle = gradient;
  c.fillRect(origin.x - radius, origin.y - radius, radius * 2, radius * 2);
}

export function tintLightPolygon(
  c: CanvasRenderingContext2D,
  src: LightSource,
  poly: Vec2[],
  camera: Camera,
  defaultLightColor: string,
  cw: number,
  ch: number,
): void {
  const baseRadius = 360 * ((src.radius ?? 100) / 100);
  const originS = projectToScreen(src.x, src.y, camera, cw, ch);
  if (src.cone < 359.5) {
    c.save();
    if (clipToLightPoly(c, poly, camera, cw, ch)) {
      c.globalCompositeOperation = "lighter";
      fillLightTintGradient(c, src, defaultLightColor, originS, baseRadius, 0.16);
    }
    c.restore();
  }
  c.save();
  if (!clipToLightPoly(c, poly, camera, cw, ch)) {
    c.restore();
    return;
  }
  c.globalCompositeOperation = "lighter";
  fillLightTintGradient(c, src, defaultLightColor, originS, baseRadius, 1);
  c.restore();
}

export function fallbackLightPolygonForCamera(source: LightSource, zoom: number): Vec2[] {
  const radius = (360 * ((source.radius ?? 100) / 100)) / zoom;
  const points: Vec2[] = [];
  const cone = Math.min(360, Math.max(5, source.cone));
  const start = cone >= 359.5 ? -Math.PI : source.facing - (cone * Math.PI / 360);
  const sweep = cone >= 359.5 ? Math.PI * 2 : cone * Math.PI / 180;
  const samples = cone >= 359.5 ? 32 : 16;
  for (let index = 0; index <= samples; index += 1) {
    const angle = start + sweep * (index / samples);
    points.push({ x: source.x + Math.cos(angle) * radius, y: source.y + Math.sin(angle) * radius });
  }
  return cone >= 359.5 ? points : [{ x: source.x, y: source.y }, ...points];
}

export function drawTokenBody(
  c: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  radius: number,
  zoom: number,
  facing: number,
  flipScale: number,
  kind: string,
  img: HTMLImageElement | null,
  selected: boolean,
): void {
  if (!img) {
    c.save();
    c.beginPath();
    c.arc(sx, sy, radius * zoom, 0, Math.PI * 2);
    c.fillStyle = "rgba(28,28,30,0.96)";
    c.fill();
    c.lineWidth = selected ? 2 : 1;
    c.strokeStyle = selected ? RENDER_ACCENT : "rgba(255,255,255,0.3)";
    c.stroke();
    c.restore();
  }
  c.save();
  c.translate(sx, sy);
  const s = radius * zoom * 0.4;
  c.rotate(facing + Math.PI / 2);
  c.scale(flipScale, 1);
  if (img) {
    const d = radius * zoom * 2;
    const scale = Math.min(d / img.width, d / img.height);
    c.drawImage(img, -img.width * scale / 2, -img.height * scale / 2, img.width * scale, img.height * scale);
  } else {
    c.fillStyle = "#e4e4e6";
    if (kind === "tri") {
      c.beginPath();
      c.moveTo(0, -s);
      c.lineTo(s * 0.86, s * 0.7);
      c.lineTo(-s * 0.86, s * 0.7);
      c.closePath();
      c.fill();
    } else {
      c.beginPath();
      c.arc(0, 0, s, 0, Math.PI * 2);
      c.fill();
    }
  }
  c.restore();
}
