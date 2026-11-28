// A small text-input modal (title + input + Cancel/Create), used anywhere
// the app needs to ask for a short piece of text and a native OS dialog
// isn't available in the Tauri webview - for example, naming a new
// campaign. Builds its own overlay/box elements on demand rather than
// relying on something already in index.html, and tears them down again
// once closed, so there's nothing persistent for this module to own beyond
// the function itself.

export function showNameModal(title: string, placeholder: string, onConfirm: (name: string) => void): void {
  const overlay = document.createElement("div"); overlay.id = "modalOverlay";
  overlay.innerHTML = `<div id="modalBox"><div class="mt">${title}</div>
    <input type="text" id="modalInput" placeholder="${placeholder}">
    <div class="mrow"><button class="btn" id="modalCancel">Cancel</button><button class="btn primary" id="modalOk">Create</button></div></div>`;
  document.body.appendChild(overlay);
  const input = overlay.querySelector("#modalInput") as HTMLInputElement;
  input.focus();
  const close = () => overlay.remove();
  (overlay.querySelector("#modalCancel") as HTMLElement).onclick = close;
  overlay.addEventListener("mousedown", e => { if (e.target === overlay) close(); });
  (overlay.querySelector("#modalOk") as HTMLElement).onclick = () => { const v = input.value.trim(); if (v) onConfirm(v); close(); };
  input.onkeydown = e => {
    if (e.key === "Enter") { const v = input.value.trim(); if (v) onConfirm(v); close(); }
    if (e.key === "Escape") close();
  };
}
