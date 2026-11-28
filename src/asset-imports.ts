// File-picker-backed asset import: token images, map images, audio tracks,
// and document images. Each one opens a native file picker, hands the
// chosen path(s) to the Rust backend to copy into the app's asset library,
// then records the result in app state.
//
// All four only need a narrow slice of state (the current folder for
// tokens/maps, the asset lists themselves, and the track-playback bits
// importAudioTracks touches) plus two collaborators (renderPanel to refresh
// the UI, playTrack to auto-start playback the first time a track is
// imported) - rather than importing the real state object and those
// functions from main.ts directly, this module takes them once via
// initAssetImports(), the same pattern as document-viewer.ts and
// light-settings-popup.ts use.

import { invoke } from "@tauri-apps/api/core";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { TokenAsset, MapAsset, Track, DocumentImage } from "./domain-types";

interface ImportedAsset { id: string; ext: string; name: string; }

export interface AssetImportState {
  currentFolder: string;
  currentMapFolder: string;
  tokenAssets: TokenAsset[];
  maps: MapAsset[];
  tracks: Track[];
  trackIndex: number;
  documents: DocumentImage[];
}
export interface AssetImportDeps {
  state: AssetImportState;
  renderPanel: () => void;
  playTrack: (index: number) => void;
}

let deps: AssetImportDeps | null = null;

export function initAssetImports(d: AssetImportDeps): void {
  deps = d;
}

async function pickFiles(filters: { name: string; extensions: string[] }[], multiple: boolean): Promise<string[]> {
  const res = await openDialog({ multiple, filters });
  if (!res) return [];
  return Array.isArray(res) ? res : [res];
}

export async function importTokenImage(): Promise<void> {
  if (!deps) return;
  const { state } = deps;
  const paths = await pickFiles([{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }], false);
  for (const p of paths) {
    const asset = await invoke<ImportedAsset>("import_asset", { sourcePath: p, kind: "token", folderId: state.currentFolder });
    const src = convertFileSrc(await invoke<string>("asset_path", { id: asset.id, ext: asset.ext }));
    state.tokenAssets.push({ id: asset.id, name: asset.name, folderId: state.currentFolder, url: src });
  }
}
export async function importMapImage(): Promise<void> {
  if (!deps) return;
  const { state } = deps;
  const paths = await pickFiles([{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }], false);
  for (const p of paths) {
    const asset = await invoke<ImportedAsset>("import_asset", { sourcePath: p, kind: "map", folderId: state.currentMapFolder });
    const src = convertFileSrc(await invoke<string>("asset_path", { id: asset.id, ext: asset.ext }));
    state.maps.push({ id: asset.id, name: asset.name, folderId: state.currentMapFolder, url: src });
  }
}
export async function importAudioTracks(): Promise<void> {
  if (!deps) return;
  const { state, renderPanel, playTrack } = deps;
  const paths = await pickFiles([{ name: "Audio", extensions: ["mp3", "wav", "ogg", "m4a"] }], true);
  for (const p of paths) {
    const asset = await invoke<ImportedAsset>("import_asset", { sourcePath: p, kind: "audio", folderId: null });
    const url = convertFileSrc(await invoke<string>("asset_path", { id: asset.id, ext: asset.ext }));
    state.tracks.push({ id: asset.id, name: asset.name, url, cover: null });
  }
  if (state.trackIndex === -1 && state.tracks.length) playTrack(0); else renderPanel();
}
export async function importDocumentImages(): Promise<void> {
  if (!deps) return;
  const { state, renderPanel } = deps;
  const paths = await pickFiles([{ name: "Image", extensions: ["png", "jpg", "jpeg", "webp"] }], true);
  for (const p of paths) {
    const asset = await invoke<ImportedAsset>("import_asset", { sourcePath: p, kind: "document", folderId: null });
    const url = convertFileSrc(await invoke<string>("asset_path", { id: asset.id, ext: asset.ext }));
    state.documents.push({ id: asset.id, name: asset.name, url });
  }
  renderPanel();
}
