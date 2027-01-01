//! On-demand, read-only spectator HTTP + WebSocket server.
//!
//! Zero overhead when disabled: no runtime thread or listening socket is
//! created until the DM explicitly calls `start()`. When running:
//! - Only serves the static spectator web bundle (`spectator.html` + assets).
//! - Requires a random per-session join token (`?t=<token>`) on the page,
//!   WebSocket, and media routes.
//! - Uses a `tokio::sync::watch` channel for state snapshots so slow clients
//!   skip stale frames instead of piling up memory, and late joiners get the
//!   latest frame immediately.
//! - Streams raw audio files with HTTP Range (`206 Partial Content`) support
//!   so browsers decode/play locally with zero audio encoding on the host.
//! - Restricts `/media/asset/:id` and `/media/audio/:id` strictly to IDs
//!   currently referenced by the active spectator snapshot.

use axum::{
    body::Body,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, Query, State,
    },
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, RwLock,
    },
};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt},
    sync::{oneshot, watch},
};

use crate::state::Library;

#[derive(Clone)]
struct ServerState {
    data_dir: PathBuf,
    frontend_dir: PathBuf,
    token: String,
    snapshot_tx: watch::Sender<String>,
    allowed_assets: Arc<RwLock<HashSet<String>>>,
    allowed_audio: Arc<RwLock<Option<String>>>,
    client_count: Arc<AtomicUsize>,
}

pub struct SpectatorServer {
    port: u16,
    token: String,
    snapshot_tx: watch::Sender<String>,
    allowed_assets: Arc<RwLock<HashSet<String>>>,
    allowed_audio: Arc<RwLock<Option<String>>>,
    client_count: Arc<AtomicUsize>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpectatorStatus {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub clients: usize,
    pub local_ip: Option<String>,
}

#[derive(Deserialize)]
struct AuthQuery {
    t: Option<String>,
}

#[derive(Deserialize)]
struct SnapshotMeta {
    #[serde(default)]
    asset_ids: Vec<String>,
    #[serde(default)]
    audio_track_id: Option<String>,
}

fn generate_token() -> String {
    let mut bytes = [0u8; 12];
    if getrandom::getrandom(&mut bytes).is_err() {
        // Fallback only if OS entropy fails unexpectedly.
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..12].copy_from_slice(&now.to_le_bytes()[..12]);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn check_token(expected: &str, provided: Option<&str>) -> bool {
    let Some(provided) = provided else {
        return false;
    };
    if provided.len() != expected.len() {
        return false;
    }
    // Constant-time byte comparison.
    provided
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn detect_local_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    // Doesn't transmit any packet; just asks the OS routing table which local
    // interface would be used to reach the internet.
    socket.connect("8.8.8.8:80").ok()?;
    Some(socket.local_addr().ok()?.ip().to_string())
}

fn valid_asset_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.chars().all(|c| c.is_ascii_hexdigit())
}

fn content_type_for_ext(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "json" => "application/json",
        _ => "application/octet-stream",
    }
}

fn load_library(dir: &Path) -> Library {
    std::fs::read_to_string(dir.join("library.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn resolve_asset_file(dir: &Path, id: &str, allowed_audio_only: bool) -> Option<(PathBuf, String)> {
    if !valid_asset_id(id) {
        return None;
    }
    let lib = load_library(dir);
    let name = if allowed_audio_only {
        lib.tracks
            .iter()
            .find(|(aid, _)| aid == id)
            .map(|(_, name)| name.clone())
    } else {
        lib.token_assets
            .get(id)
            .or_else(|| lib.map_assets.get(id))
            .map(|(_, name)| name.clone())
    }?;
    let ext = Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())?
        .to_ascii_lowercase();
    let path = dir.join("assets").join(format!("{id}.{ext}"));
    if path.is_file() {
        Some((path, ext))
    } else {
        None
    }
}

async fn serve_index(
    State(state): State<ServerState>,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !check_token(&state.token, query.t.as_deref()) {
        return (StatusCode::FORBIDDEN, "Missing or invalid session token.").into_response();
    }
    let path = state.frontend_dir.join("spectator.html");
    match tokio::fs::read(&path).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], bytes).into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            "Spectator bundle not found. Run `npm run build` first.",
        )
            .into_response(),
    }
}

async fn serve_static_bundle(
    State(state): State<ServerState>,
    AxumPath(file): AxumPath<String>,
) -> Response {
    // Only allow safe single-segment filenames inside `assets/` (Vite output).
    if file.contains("..") || file.contains('/') || file.contains('\\') || file.is_empty() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let path = state.frontend_dir.join("assets").join(&file);
    if !path.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, content_type_for_ext(ext)),
                (header::CACHE_CONTROL, "public, max-age=3600"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn serve_scene_asset(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<AuthQuery>,
) -> Response {
    if !check_token(&state.token, query.t.as_deref()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let allowed = state
        .allowed_assets
        .read()
        .map(|set| set.contains(&id))
        .unwrap_or(false);
    if !allowed {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some((path, ext)) = resolve_asset_file(&state.data_dir, &id, false) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match tokio::fs::read(&path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, content_type_for_ext(&ext)),
                (header::CACHE_CONTROL, "private, max-age=3600"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

fn parse_range_header(header_val: &str, file_len: u64) -> Option<(u64, u64)> {
    let spec = header_val.strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    if file_len == 0 {
        return None;
    }
    let start: u64 = if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        file_len.saturating_sub(suffix)
    } else {
        start_s.parse().ok()?
    };
    let end: u64 = if end_s.is_empty() || start_s.is_empty() {
        file_len - 1
    } else {
        end_s.parse::<u64>().ok()?.min(file_len - 1)
    };
    if start > end || start >= file_len {
        return None;
    }
    Some((start, end))
}

async fn serve_audio(
    State(state): State<ServerState>,
    AxumPath(id): AxumPath<String>,
    Query(query): Query<AuthQuery>,
    headers: HeaderMap,
) -> Response {
    if !check_token(&state.token, query.t.as_deref()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let allowed = state
        .allowed_audio
        .read()
        .map(|cur| cur.as_deref() == Some(id.as_str()))
        .unwrap_or(false);
    if !allowed {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some((path, ext)) = resolve_asset_file(&state.data_dir, &id, true) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let meta = match file.metadata().await {
        Ok(m) => m,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let file_len = meta.len();
    let mime = content_type_for_ext(&ext);

    if let Some(range_hdr) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        if let Some((start, end)) = parse_range_header(range_hdr, file_len) {
            let chunk_len = end - start + 1;
            if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let mut buf = vec![0u8; chunk_len as usize];
            if file.read_exact(&mut buf).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            return Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, mime)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_LENGTH, chunk_len.to_string())
                .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{file_len}"))
                .header(header::CACHE_CONTROL, "private, max-age=3600")
                .body(Body::from(buf))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
        return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    }

    let mut buf = Vec::with_capacity(file_len.min(64 * 1024 * 1024) as usize);
    if file.read_to_end(&mut buf).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, file_len.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=3600")
        .body(Body::from(buf))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

async fn ws_handler(
    State(state): State<ServerState>,
    Query(query): Query<AuthQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if !check_token(&state.token, query.t.as_deref()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.on_upgrade(move |socket| handle_ws(socket, state))
}

async fn handle_ws(socket: WebSocket, state: ServerState) {
    state.client_count.fetch_add(1, Ordering::Relaxed);
    let (mut sender, mut receiver) = socket.split();
    let mut rx = state.snapshot_tx.subscribe();

    // Send the latest known snapshot right away if non-empty.
    let initial = rx.borrow_and_update().clone();
    if !initial.is_empty() && sender.send(Message::Text(initial.into())).await.is_err() {
        state.client_count.fetch_sub(1, Ordering::Relaxed);
        return;
    }

    // Spectators are strictly read-only: drain/ignore any incoming messages
    // until disconnect while forwarding every new watch snapshot.
    loop {
        tokio::select! {
            changed = rx.changed() => {
                if changed.is_err() {
                    break;
                }
                let payload = rx.borrow_and_update().clone();
                if payload.is_empty() {
                    continue;
                }
                if sender.send(Message::Text(payload.into())).await.is_err() {
                    break;
                }
            }
            incoming = receiver.next() => {
                match incoming {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => { /* read-only: ignore client input */ }
                }
            }
        }
    }

    state.client_count.fetch_sub(1, Ordering::Relaxed);
}

impl SpectatorServer {
    pub fn start(data_dir: PathBuf, frontend_dir: PathBuf, port: u16) -> Result<Self, String> {
        let token = generate_token();
        let (snapshot_tx, _) = watch::channel(String::new());
        let allowed_assets = Arc::new(RwLock::new(HashSet::new()));
        let allowed_audio = Arc::new(RwLock::new(None));
        let client_count = Arc::new(AtomicUsize::new(0));
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<u16, String>>();

        let server_state = ServerState {
            data_dir,
            frontend_dir,
            token: token.clone(),
            snapshot_tx: snapshot_tx.clone(),
            allowed_assets: allowed_assets.clone(),
            allowed_audio: allowed_audio.clone(),
            client_count: client_count.clone(),
        };

        let thread = std::thread::Builder::new()
            .name("vitreus-spectator".into())
            .spawn(move || {
                let rt = match tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                {
                    Ok(rt) => rt,
                    Err(e) => {
                        let _ = ready_tx.send(Err(e.to_string()));
                        return;
                    }
                };
                rt.block_on(async move {
                    let app = Router::new()
                        .route("/", get(serve_index))
                        .route("/assets/{file}", get(serve_static_bundle))
                        .route("/media/asset/{id}", get(serve_scene_asset))
                        .route("/media/audio/{id}", get(serve_audio))
                        .route("/ws", get(ws_handler))
                        .with_state(server_state);

                    let addr = SocketAddr::from(([0, 0, 0, 0], port));
                    let listener = match tokio::net::TcpListener::bind(addr).await {
                        Ok(l) => l,
                        Err(e) => {
                            let _ = ready_tx.send(Err(format!("Failed to bind port {port}: {e}")));
                            return;
                        }
                    };
                    let bound_port = listener.local_addr().map(|a| a.port()).unwrap_or(port);
                    let _ = ready_tx.send(Ok(bound_port));

                    let _ = axum::serve(listener, app)
                        .with_graceful_shutdown(async move {
                            let _ = shutdown_rx.await;
                        })
                        .await;
                });
            })
            .map_err(|e| e.to_string())?;

        let bound_port = ready_rx
            .recv()
            .map_err(|_| "Spectator server failed to start".to_string())??;

        Ok(Self {
            port: bound_port,
            token,
            snapshot_tx,
            allowed_assets,
            allowed_audio,
            client_count,
            shutdown_tx: Some(shutdown_tx),
            thread: Some(thread),
        })
    }

    pub fn push_snapshot(&self, json: String) {
        if let Ok(meta) = serde_json::from_str::<SnapshotMeta>(&json) {
            if let Ok(mut assets) = self.allowed_assets.write() {
                assets.clear();
                for id in meta.asset_ids {
                    if valid_asset_id(&id) {
                        assets.insert(id);
                    }
                }
            }
            if let Ok(mut audio) = self.allowed_audio.write() {
                *audio = meta.audio_track_id.filter(|id| valid_asset_id(id));
            }
        }
        let _ = self.snapshot_tx.send(json);
    }

    pub fn status(&self) -> SpectatorStatus {
        SpectatorStatus {
            running: true,
            port: self.port,
            token: self.token.clone(),
            clients: self.client_count.load(Ordering::Relaxed),
            local_ip: detect_local_ip(),
        }
    }

    pub fn stop(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}
