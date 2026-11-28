// Small UI building blocks shared across several context menus and popups
// (the token menu, the light settings popup, the standalone light menu,
// the map menu). Nothing here depends on app state - numBox is a pure
// string template, and syncRangeNum only touches the two DOM elements
// it's given.

/** A small styled number input, meant to sit next to a matching <input
 * type="range"> (see syncRangeNum) as a precise/typable alternative to
 * dragging the slider. */
export function numBox(id: string, min: number, max: number, val: number): string {
  return `<input type="number" id="${id}" min="${min}" max="${max}" value="${val}" style="width:52px; background:rgba(255,255,255,0.06); border:1px solid var(--border); border-radius:6px; color:var(--text); font-size:11px; padding:3px 5px; text-align:center; font-family:inherit;">`;
}

/** Keeps a range slider and a number box in sync with each other, calling
 * onChange with the resulting numeric value whenever either one changes. */
export function syncRangeNum(range: HTMLInputElement, num: HTMLInputElement, onChange: (v: number) => void): void {
  range.oninput = () => { num.value = range.value; onChange(+range.value); };
  num.oninput = () => {
    let v = +num.value; if (isNaN(v)) return;
    v = Math.max(+num.min, Math.min(+num.max, v)); range.value = String(v); onChange(v);
  };
}
