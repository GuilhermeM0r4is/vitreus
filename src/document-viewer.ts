// The document-sheet side panel: a right-docked viewer for images imported
// into the Documents tab, with zoom, click-and-drag panning (left or
// middle mouse button), and a draggable resize handle on its left edge.
//
// This module only needs three fields out of the app's shared state
// (which document is open, and at what zoom), so rather than importing the
// real `state` object from main.ts - which would tie this module to the
// whole AppState shape and make a circular import likely once more of
// main.ts is split up - it declares the narrow slice it actually needs
// (DocViewerState) and receives a reference to the real state object once,
// via initDocumentViewer(), at startup.

import { ic2 } from "./icons";
import type { DocumentImage } from "./domain-types";

export interface DocViewerState {
  documents: DocumentImage[];
  openDocument: string | null;
  documentZoom: number;
}

const DOC_ZOOM_MIN = 0.25, DOC_ZOOM_MAX = 4;
const DOC_WIDTH_MIN = 260, DOC_WIDTH_MAX_FRACTION = 0.9; // vs innerWidth, so it can't swallow the whole window
const DOC_WIDTH_KEY = "vitreus-doc-viewer-width";

let state: DocViewerState | null = null;
let docViewer: HTMLElement, docViewerBody: HTMLElement, docViewerImg: HTMLImageElement, docViewerResize: HTMLElement;

export function openDocumentViewer(id: string): void {
  if (!state) return;
  const doc = state.documents.find(d => d.id === id);
  if (!doc) return;
  state.openDocument = id; state.documentZoom = 1;
  docViewerImg.src = doc.url;
  docViewerImg.style.transform = "scale(1)";
  docViewerBody.scrollLeft = 0; docViewerBody.scrollTop = 0;
  docViewer.classList.add("open");
}
export function closeDocumentViewer(): void {
  if (!state) return;
  state.openDocument = null;
  docViewer.classList.remove("open");
}
function setDocumentZoom(z: number): void {
  if (!state) return;
  state.documentZoom = Math.min(DOC_ZOOM_MAX, Math.max(DOC_ZOOM_MIN, z));
  docViewerImg.style.transform = `scale(${state.documentZoom})`;
}

/** Wires up the document viewer's DOM and event handlers. Call once at
 * startup, after the DOM (index.html's #docViewer and friends) exists,
 * passing the live app state object so this module can read/write
 * documents/openDocument/documentZoom on it. */
export function initDocumentViewer(appState: DocViewerState): void {
  state = appState;
  docViewer = document.getElementById("docViewer") as HTMLElement;
  docViewerBody = document.getElementById("docViewerBody") as HTMLElement;
  docViewerImg = document.getElementById("docViewerImg") as HTMLImageElement;
  docViewerResize = document.getElementById("docViewerResize") as HTMLElement;

  (document.getElementById("docZoomIn") as HTMLElement).innerHTML = ic2("plus");
  (document.getElementById("docZoomOut") as HTMLElement).innerHTML = ic2("minus");
  (document.getElementById("docClose") as HTMLElement).innerHTML = ic2("close");
  (document.getElementById("docZoomIn") as HTMLElement).onclick = () => setDocumentZoom(state!.documentZoom + 0.25);
  (document.getElementById("docZoomOut") as HTMLElement).onclick = () => setDocumentZoom(state!.documentZoom - 0.25);
  (document.getElementById("docClose") as HTMLElement).onclick = closeDocumentViewer;

  // --- panel width resize (drag the left edge) ---
  // Restores whatever width the person last dragged to, same idea as other
  // per-device UI preferences - stored locally, not part of the saved
  // campaign, since it's a property of the window, not the scene.
  try {
    const savedWidth = localStorage.getItem(DOC_WIDTH_KEY);
    if (savedWidth) docViewer.style.width = savedWidth + "px";
  } catch { /* localStorage unavailable (e.g. private mode) - fall back to the CSS default width */ }
  let resizingViewer = false, resizeStartX = 0, resizeStartWidth = 0;
  docViewerResize.addEventListener("mousedown", e => {
    if (e.button !== 0) return; // only a plain left-click drags the handle
    e.preventDefault();
    resizingViewer = true; resizeStartX = e.clientX; resizeStartWidth = docViewer.getBoundingClientRect().width;
    docViewer.classList.add("resizing"); docViewerResize.classList.add("active");
  });
  addEventListener("mousemove", e => {
    if (!resizingViewer) return;
    // Dragging the *left* edge of a right-docked panel: moving the cursor
    // left (negative delta) should widen it, so the new width is the start
    // width minus how far right the cursor has moved.
    const next = resizeStartWidth - (e.clientX - resizeStartX);
    const max = innerWidth * DOC_WIDTH_MAX_FRACTION;
    docViewer.style.width = Math.min(max, Math.max(DOC_WIDTH_MIN, next)) + "px";
  });
  addEventListener("mouseup", () => {
    if (!resizingViewer) return;
    resizingViewer = false;
    docViewer.classList.remove("resizing"); docViewerResize.classList.remove("active");
    try { localStorage.setItem(DOC_WIDTH_KEY, Math.round(docViewer.getBoundingClientRect().width).toString()); } catch { /* ignore */ }
  });

  // --- pan inside the viewer (left-click drag or middle-click drag) ---
  // overflow:auto already gives native scrollbars; this adds click-and-drag
  // panning on top, the way an image viewer or map tool usually works, for
  // both the primary mouse button and the middle button (common wheel-click
  // pan convention) without needing a modifier key.
  let panningDoc = false, panDocStartX = 0, panDocStartY = 0, panDocScrollX = 0, panDocScrollY = 0;
  docViewerBody.addEventListener("mousedown", e => {
    if (e.button !== 0 && e.button !== 1) return; // left or middle only
    e.preventDefault();
    panningDoc = true; panDocStartX = e.clientX; panDocStartY = e.clientY;
    panDocScrollX = docViewerBody.scrollLeft; panDocScrollY = docViewerBody.scrollTop;
    docViewerBody.classList.add("panning");
  });
  addEventListener("mousemove", e => {
    if (!panningDoc) return;
    docViewerBody.scrollLeft = panDocScrollX - (e.clientX - panDocStartX);
    docViewerBody.scrollTop = panDocScrollY - (e.clientY - panDocStartY);
  });
  addEventListener("mouseup", () => {
    if (!panningDoc) return;
    panningDoc = false;
    docViewerBody.classList.remove("panning");
  });
  // Middle-click (auto-scroll icon / paste-on-Linux) has default browser
  // behaviors this panel doesn't want; suppressed only within the viewer.
  docViewerBody.addEventListener("auxclick", e => { if (e.button === 1) e.preventDefault(); });
}
