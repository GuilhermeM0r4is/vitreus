// A tiny popup with just a delete button, for removing one asset from its
// folder (right-click an asset thumbnail). Deliberately not the color
// palette popup, which always shows the full color swatch grid - irrelevant
// here, since a single image has no color of its own to recolor.
//
// Unlike the light settings popup (which mutates a Token and reaches into
// several other parts of the app - undo, the canvas, scene-dirty tracking),
// this one only ever needs a plain callback to run when "delete" is
// clicked, so it has no dependency on app state at all.

import { icon } from "./icons";

const assetDeletePopup = document.getElementById("assetDeletePopup") as HTMLElement;

export function openAssetDeletePopup(x: number, y: number, onDelete: () => void): void {
  assetDeletePopup.innerHTML = `<div class="delsw">${icon("trash")}</div>`;
  (assetDeletePopup.firstElementChild as HTMLElement).onclick = () => { onDelete(); closeAssetDeletePopup(); };
  assetDeletePopup.style.left = Math.min(x, innerWidth - 60) + "px";
  assetDeletePopup.style.top = Math.min(y, innerHeight - 40) + "px";
  assetDeletePopup.classList.add("open");
}
export function closeAssetDeletePopup(): void { assetDeletePopup.classList.remove("open"); }
addEventListener("mousedown", e => {
  if (assetDeletePopup.classList.contains("open") && !assetDeletePopup.contains(e.target as Node)) closeAssetDeletePopup();
}, true);