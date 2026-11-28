// The token light settings popup: Light on/off, Follow token facing, Cone,
// Light angle, Intensity, Radius, Color, Reposition and Recenter. Split out
// of the token context menu so the menu doesn't show five-plus light rows
// every time, whether or not the person is working with the light right
// now - it opens as a small secondary popup next to the bulb icon, the
// same way the color palette popup works.
//
// This module and main.ts need each other both ways (main.ts opens this
// popup from the token menu; this popup needs to close main.ts's token
// menu when repositioning starts; main.ts's own outside-click handling for
// the token menu needs to know whether a click landed inside this popup) -
// a true two-way dependency, not a one-way "main.ts uses this" like most of
// the other extracted modules. Rather than import main.ts's functions
// directly here (which would make main.ts and this module import each
// other, a cycle bundlers generally handle but that's easy to get wrong),
// this module takes its collaborators as plain parameters via initLightSettingsPopup,
// and exposes the two small queries (isLightPopupOpenForToken,
// isClickInsideLightPopup) that main.ts needs for its own close-on-outside-click
// logic - so the dependency only ever points one way: main.ts -> this module.

import { ic2 } from "./icons";
import { numBox, syncRangeNum } from "./ui-helpers";
import type { Token } from "./domain-types";

export interface LightPopupState {
  lightColor: string;
}
export interface LightPopupDeps {
  state: LightPopupState;
  pushUndo: () => void;
  markSceneDirty: () => void;
  canvas: HTMLElement;
  /** Called when "reposition light" is clicked, with the token's id. Mirrors
   * exactly what the original inline handler did at this point: set
   * state.repositioning to this token's id, then close the token context
   * menu that the light popup was opened from (closeCtxMenu on the caller's
   * side - this popup has already closed itself by the time this runs). */
  beginReposition: (tokenId: string) => void;
}

let deps: LightPopupDeps | null = null;
let lightPopup: HTMLElement;
let lightPopupTokenId: string | null = null;

/** True while the popup is open and showing settings for this exact token -
 * what the bulb button's own click handler checks to decide whether a
 * second click should close the popup instead of reopening it. */
export function isLightPopupOpenForToken(tokenId: string): boolean {
  return lightPopup.classList.contains("open") && lightPopupTokenId === tokenId;
}
/** True if `target` is inside the popup while it's open - what main.ts's
 * own outside-click handling for the token menu needs, so a click on one
 * of this popup's buttons doesn't get treated as "outside the token menu"
 * and close everything before this popup's own handlers get to run. */
export function isClickInsideLightPopup(target: Node): boolean {
  return lightPopup.classList.contains("open") && lightPopup.contains(target);
}

export function openLightSettingsPopup(t: Token, x: number, y: number): void {
  if (!deps) return;
  const { state, pushUndo, markSceneDirty, canvas, beginReposition } = deps;
  lightPopupTokenId = t.id;
  lightPopup.innerHTML = `
    <div class="ctx-row"><span>Light</span><div class="switch ${t.light ? "on" : ""}" id="pLight"></div></div>
    <div class="ctx-row"><span>Follow token facing</span><div class="switch ${t.followToken ? "on" : ""}" id="pFollow"></div></div>
    <div class="row" style="margin:6px 0 0;"><label><span>Cone</span>${numBox("pConeNum", 5, 360, t.cone)}</label><input type="range" id="pCone" min="5" max="360" value="${t.cone}"></div>
    <div class="row" style="margin:6px 0 0;" id="pLARow"><label><span>Light angle</span>${numBox("pLANum", -180, 180, Math.round(t.lightFacingTarget * 180 / Math.PI))}</label><input type="range" id="pLA" min="-180" max="180" value="${Math.round(t.lightFacingTarget * 180 / Math.PI)}" ${t.followToken ? "disabled" : ""}></div>
    <div class="row" style="margin:6px 0 0;"><label><span>Intensity</span>${numBox("pIntNum", 10, 400, t.lightIntensity ?? 100)}</label><input type="range" id="pInt" min="10" max="400" value="${t.lightIntensity ?? 100}"></div>
    <div class="row" style="margin:6px 0 0;"><label><span>Radius</span>${numBox("pRadNum", 20, 800, t.lightRadius ?? 100)}</label><input type="range" id="pRad" min="20" max="800" value="${t.lightRadius ?? 100}"></div>
    <div class="row" style="margin:8px 0 0;"><label><span>Color</span><span></span></label><input type="color" id="pColor" value="${t.lightColor || state.lightColor}"></div>
    <div class="ctx-btns" style="margin-top:4px;">
      <div class="ctx-btn" id="pReposition" title="Reposition light">${ic2("pin")}</div>
      <div class="ctx-btn" id="pRecenter" title="Recenter light">${ic2("target")}</div>
    </div>
  `;
  lightPopup.style.left = Math.min(x + 6, innerWidth - 206) + "px";
  lightPopup.style.top = Math.min(y, innerHeight - 400) + "px";
  lightPopup.classList.add("open");
  const q2 = <T extends HTMLElement>(sel: string): T => lightPopup.querySelector(sel) as T;
  q2<HTMLElement>("#pLight").onclick = e => { pushUndo(); t.light = !t.light; (e.target as HTMLElement).classList.toggle("on", t.light); };
  q2<HTMLElement>("#pFollow").onclick = e => {
    pushUndo(); t.followToken = !t.followToken; (e.target as HTMLElement).classList.toggle("on", t.followToken);
    // Capture the relative offset *once*, right as follow turns on, from
    // whatever angle the light is currently at - e.g. manually set to 90
    // degrees while follow was off. From then on the per-frame loop holds
    // that same offset from the token's facing as it turns. No capture
    // needed when turning follow off; lightFacingTarget just stays put and
    // the slider takes over editing it directly.
    if (t.followToken) {
      // Wrap into (-PI, PI] so the stored offset is always the shortest
      // signed angle between the two, regardless of how many times either
      // has wrapped around before now.
      let diff = (t.lightFacingTarget - t.facingTarget) % (2 * Math.PI);
      if (diff > Math.PI) diff -= 2 * Math.PI;
      if (diff < -Math.PI) diff += 2 * Math.PI;
      t.lightFacingOffset = diff;
    }
    openLightSettingsPopup(t, x, y);
  };
  syncRangeNum(q2("#pCone"), q2("#pConeNum"), v => { t.cone = v; markSceneDirty(); });
  syncRangeNum(q2("#pLA"), q2("#pLANum"), v => { t.lightFacingTarget = v * Math.PI / 180; markSceneDirty(); });
  syncRangeNum(q2("#pInt"), q2("#pIntNum"), v => { t.lightIntensity = v; markSceneDirty(); });
  syncRangeNum(q2("#pRad"), q2("#pRadNum"), v => { t.lightRadius = v; markSceneDirty(); });
  (q2<HTMLInputElement>("#pColor")).oninput = e => { t.lightColor = (e.target as HTMLInputElement).value; markSceneDirty(); };
  // Matches the original inline handler's effects exactly: set
  // repositioning, flip the canvas into reposition-mode, then close
  // whatever menus are open. beginReposition's own closeCtxMenu call
  // already closes this popup too (closeCtxMenu calls
  // closeLightSettingsPopup internally), so there's no separate close call
  // needed here - adding one anyway would just be a harmless but
  // unnecessary double-close.
  q2<HTMLElement>("#pReposition").onclick = () => { beginReposition(t.id); canvas.classList.add("reposition-mode"); };
  q2<HTMLElement>("#pRecenter").onclick = () => {
    pushUndo(); t.lightOffset = { dx: 0, dy: 0 }; t.lightFacingTarget = t.facingTarget; t.lightFacingOffset = 0;
    openLightSettingsPopup(t, x, y);
  };
}

export function closeLightSettingsPopup(): void { lightPopup.classList.remove("open"); lightPopupTokenId = null; }

/** Wires up the light settings popup's DOM and outside-click handling.
 * Call once at startup, after the DOM (index.html's #lightPopup) exists,
 * passing the collaborators this popup needs from the rest of the app. */
export function initLightSettingsPopup(d: LightPopupDeps): void {
  deps = d;
  lightPopup = document.getElementById("lightPopup") as HTMLElement;
  addEventListener("mousedown", e => {
    // The bulb trigger button itself is excluded by the caller's own check
    // (isLightPopupOpenForToken handles the toggle), so this listener only
    // needs to close the popup for genuine clicks elsewhere.
    const target = e.target as HTMLElement;
    const isTriggerButton = target.closest && target.closest("#cLightPop");
    if (lightPopup.classList.contains("open") && !lightPopup.contains(target) && !isTriggerButton) closeLightSettingsPopup();
  }, true);
}
