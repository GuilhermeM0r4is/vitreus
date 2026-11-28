// The color palette popup: a small grid of PALETTE swatches plus an
// optional delete button, used for recoloring asset folders (right-click a
// folder square) and similar color-pick needs. Takes plain callbacks for
// picking a color and (optionally) deleting whatever the popup was opened
// for, so it has no dependency on app state - same shape as
// asset-delete-popup.ts's openAssetDeletePopup.

import { icon } from "./icons";
import { PALETTE } from "./domain-types";

const palettePopup = document.getElementById("palettePopup") as HTMLElement;

export function openPalette(x: number, y: number, onPick: (c: string) => void, onDelete: (() => void) | null): void {
  palettePopup.innerHTML = "";
  PALETTE.forEach(c => {
    const sw = document.createElement("div"); sw.className = "sw"; sw.style.background = c;
    sw.onclick = () => { onPick(c); closePalette(); };
    palettePopup.appendChild(sw);
  });
  if (onDelete) {
    const del = document.createElement("div"); del.className = "delsw"; del.innerHTML = icon("trash");
    del.onclick = () => { onDelete(); closePalette(); };
    palettePopup.appendChild(del);
  }
  palettePopup.style.left = Math.min(x, innerWidth - 150) + "px";
  palettePopup.style.top = Math.min(y, innerHeight - 100) + "px";
  palettePopup.classList.add("open");
}
export function closePalette(): void { palettePopup.classList.remove("open"); }
addEventListener("mousedown", e => {
  if (palettePopup.classList.contains("open") && !palettePopup.contains(e.target as Node)) closePalette();
}, true);
