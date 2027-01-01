# Hosting a Vitreus Session for Players

Vitreus is designed to be **self-hosted with zero database and no central server**. Your computer (the DM's desktop app) holds the campaign, assets, lighting, and audio, and runs a lightweight local web server **only while sharing is enabled**.

Friends don't need to install anything—they open a read-only link in any web browser and see the exact board view you present, plus hear synced session audio.

---

## How it works

When you turn on **Spectator Sharing** in Vitreus:

1. The app starts a tiny HTTP + WebSocket server on your machine (default port `4170`).
2. It generates a random **join token** for the session so strangers can't browse to your board.
3. Players open the link you share (`http://<address>:4170/?t=<token>`).
4. Their browser receives:
   - The read-only canvas view (locked to your camera/dungeon view so nothing outside what you show is visible)
   - Precomputed visibility polygons (your machine never encodes video like Discord screen-share—their browser GPU draws the scene)
   - Only the image/audio assets currently in use
   - Live audio playback sync (the audio file is streamed directly to their browser; no re-encoding happens on your CPU)
5. Spectators **cannot** move tokens, edit walls, open menus, or browse your asset folders.

When sharing is turned **off**, the server stops completely—zero background processes, zero open ports, zero memory overhead.

---

## Ways to let friends connect

Pick whichever option fits your group best. None of them require a database, hosting account with Vitreus, or touching anyone else's server.

### Option 1: Cloudflare Quick Tunnel (Easiest over the internet)

Best when your friends are on different networks and you don't want to touch your router settings.

1. Install `cloudflared` (free):
   - **macOS:** `brew install cloudflared`
   - **Windows:** `winget install Cloudflare.cloudflared`
   - **Linux:** see [Cloudflare's install docs](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
2. Start **Spectator Sharing** in Vitreus (say it runs on port `4170`).
3. In a terminal, run:
   ```bash
   cloudflared tunnel --url http://localhost:4170
   ```
4. Cloudflare prints a temporary `https://....trycloudflare.com` URL.
5. Append the session token from Vitreus and send the link to your players:
   ```text
   https://your-random-name.trycloudflare.com/?t=<token>
   ```
6. When the session ends, press `Ctrl+C` in the terminal to close the tunnel.

> Note: Quick Tunnel URLs change every time you restart `cloudflared`. No account is required.

### Option 2: Tailscale (Most private)

Best for a regular group that wants a permanent private connection with no public URL at all.

1. You and your friends install [Tailscale](https://tailscale.com/) (free for personal use) and join the same network (or share just your machine with them).
2. Start **Spectator Sharing** in Vitreus.
3. Share your Tailscale IP/hostname with the token:
   ```text
   http://<your-tailscale-ip>:4170/?t=<token>
   ```

### Option 3: Same Wi-Fi / LAN

If everyone is in the same room:

1. Start **Spectator Sharing** in Vitreus.
2. Find your computer's local IP address (e.g., `192.168.1.42`).
   - **macOS:** System Settings → Network → Wi-Fi → Details
   - **Windows:** `ipconfig` in Command Prompt
   - **Linux:** `ip addr`
3. Share:
   ```text
   http://192.168.1.42:4170/?t=<token>
   ```
   If friends can't connect, allow incoming connections for Vitreus (or port `4170`) in your OS firewall.

### Option 4: Router Port Forwarding (Not usually recommended)

You *can* forward TCP port `4170` to your computer and share `http://<your-public-ip>:4170/?t=<token>`, but:
- Always keep the join token enabled.
- HTTP without a tunnel/TLS is unencrypted (prefer Option 1 or 2 over the open internet).
- Some ISPs use CGNAT, which blocks port forwarding anyway.

---

## Performance & battery notes (MacBook Air / low-spec hosts)

- **Sharing OFF:** Zero extra threads, sockets, or memory.
- **Sharing ON, idle:** No WebSocket traffic is sent while the scene is still.
- **Sharing ON, active:** Updates are lightweight JSON (token positions, camera, precomputed visibility polygons). Rendering happens on each player's own device, making it dramatically lighter than video screen-sharing.
- **Audio:** Files are served statically with HTTP Range support so browsers download/stream them once and play locally—no live audio encoding on your machine.

---

## Security & privacy

- **Read-only by design:** The spectator WebSocket ignores all mutation messages from clients.
- **No library browsing:** Only images referenced by the active scene (and the active audio track) are served.
- **No database or telemetry:** Campaign data stays strictly as local JSON files on the DM's computer.
- **DM-only data:** Only an explicit spectator snapshot is broadcast—anything private to the DM stays off the wire.
- **Revoke access anytime:** Stop sharing (or regenerate the join token) to disconnect everyone immediately.
