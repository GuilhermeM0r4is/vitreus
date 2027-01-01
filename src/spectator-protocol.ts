// Wire format pushed from the DM's Vitreus app over WebSocket to read-only
// spectator browsers. Deliberately separate from the internal AppState/Library
// shapes so DM-only fields can never accidentally leak to players.

import type { Camera, Wall } from "./domain-types";

export interface SpectatorToken {
  id: string;
  kind: string;
  assetId: string | null;
  x: number;
  y: number;
  r: number;
  facing: number;
  lightFacing: number;
  cone: number;
  light: boolean;
  lightOffset: { dx: number; dy: number };
  lightIntensity: number;
  lightRadius: number;
  lightColor: string;
  flip: boolean;
  layer: "back" | "normal" | "front";
}

export interface SpectatorLight {
  id: string;
  x: number;
  y: number;
  on: boolean;
  color: string;
  intensity: number;
  radius: number;
}

export interface SpectatorMapObject {
  id: string;
  assetId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  layer: "back" | "normal" | "front";
}

export interface SpectatorAudioState {
  trackId: string;
  playing: boolean;
  currentTime: number;
  loop: boolean;
  volume: number;
  sentAt: number; // ms since epoch on the host when this snapshot was built
}

export interface SpectatorView {
  camera: Camera;
  /** Exact DM viewport size in CSS pixels so spectators letterbox to match. */
  width: number;
  height: number;
  darkness: number;
  lightColor: string;
  absoluteDarkness: boolean;
}

export interface SpectatorFrame {
  /** Also read server-side to whitelist `/media/asset/:id`. */
  asset_ids: string[];
  /** Also read server-side to whitelist `/media/audio/:id`. */
  audio_track_id: string | null;
  view: SpectatorView;
  tokens: SpectatorToken[];
  walls: Wall[];
  lights: SpectatorLight[];
  mapObjects: SpectatorMapObject[];
  /** Precomputed visibility polygons matching active lights in order. */
  polys: [number, number][][];
  audio: SpectatorAudioState | null;
}

export interface SpectatorServerStatus {
  running: boolean;
  port: number;
  token: string;
  clients: number;
  local_ip: string | null;
}
