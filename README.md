# unkernel-tailcat

A lightweight, self-hosted browser playground that boots **Debian 13 on a real Linux 7.x kernel** inside your browser tab, rendered with **Ghostty** (Tokyo Night theme) and connected to the internet privately through **Tailcat** (end-to-end WireGuard straight to your own machine).

**Live demo:** [https://unkernel.oaleinyk.xyz](https://unkernel.oaleinyk.xyz)

> **How is this different from the official `unkernel` demo ([unkernel.dev](https://unkernel.dev))?**
>
> - **Private WireGuard networking instead of a public Wisp relay:** `unkernel.dev` routes guest traffic through a hosted Wisp proxy (`wss://wisp.pi0.io:6680/`) that only accepts `unkernel.dev`/`localhost` origins and sees destination metadata and plain HTTP. This project replaces it with **[Tailcat](https://github.com/tailscale/tailcat)** compiled to WebAssembly (`js/wasm`), opening an **end-to-end WireGuard tunnel directly to your own machine** (`tailcat serve exit-node`) — works from any domain, with no third-party proxy inspecting your traffic and no Tailscale account needed.
> - **Ghostty terminal instead of a browser desktop:** Instead of a full React/Tailwind/Wayland desktop shell with `wterm`, this is a minimal single-terminal Vite + vanilla TypeScript app using **[Ghostty (`ghostty-web`)](https://github.com/coder/ghostty-web)** with the Tokyo Night palette.
> - **Cloudflare Workers + R2 hosting:** Serves the app from Workers Static Assets while streaming the 74 MB Debian image (with HTTP `206 Partial Content` range requests) and 26 MB Tailcat WASM directly from R2.

---

## Comparison at a glance

| Area | Official `unkernel.dev` | `unkernel-tailcat` |
| --- | --- | --- |
| **UI & Stack** | Full desktop window manager built with React, Tailwind CSS, Nitro, and Wayland (`wland`) | Single full-screen terminal built with **Vite 8 + vanilla TypeScript** — easy to read, hack, and embed |
| **Terminal Emulator** | `wterm` (or `xterm.js` in simple examples) | **[Ghostty (`ghostty-web`)](https://github.com/coder/ghostty-web)** — Ghostty's native Zig VT100/ANSI parser compiled to WebAssembly with the Tokyo Night palette |
| **Guest Networking** | Public **Wisp** WebSocket relay (`wss://wisp.pi0.io:6680/`) | **[Tailcat](https://github.com/tailscale/tailcat) (`js/wasm`)** — E2E WireGuard tunnel to your own machine *(Wisp and Offline modes are still selectable)* |
| **Hosting Architecture** | Self-hosted Nitro server | **Cloudflare Workers + R2** — edge static assets + R2 byte-range streaming for files >25 MiB |

---

## What's inside (in plain language)

1. **[unkernel](https://github.com/pithings/unkernel)** — A real Linux 7.x kernel compiled directly into WebAssembly (`unkernel.wasm`). Syscalls, the scheduler, page tables, `ext4`, and TCP/IP run at native Wasm speed, while unmodified Debian ARM64 (`aarch64`) binaries execute through its built-in CPU emulator and JIT (`kwemu`).
2. **Debian 13 (`debian.erofs`)** — A read-only 74 MB Debian root filesystem fetched lazily in small chunks using HTTP `Range` requests, layered under a writable persistent `/data` disk saved in your browser's IndexedDB so files and `apt-get` packages survive reloads.
3. **[Ghostty (`ghostty-web`)](https://github.com/coder/ghostty-web)** — Ghostty's terminal parser compiled to WebAssembly, wired to `unkernel`'s console I/O and `SIGWINCH` resize events with a Tokyo Night theme.
4. **[Tailcat](https://github.com/tailscale/tailcat) (`tailcat-bridge/`)** — Because browsers cannot open raw TCP or UDP sockets, `tailcat-bridge/wasm` compiles Tailcat's WireGuard data plane to `js/wasm` and implements `unkernel`'s `NetBackend` (`lookup` over UDP DNS + `connect` over TCP). All traffic exits directly from your own computer via `tailcat serve exit-node`.
5. **Cloudflare Worker + R2 (`worker/index.ts`)** — Serves the Vite app via Workers Static Assets with the required Cross-Origin Isolation headers (`COOP`/`COEP`), streams `debian.erofs` (with byte-range `206` support) and `tailcat.wasm` from R2, and proxies `/derpmap.json` same-origin so short `tc…` addresses work without CORS errors.

---

## Connecting your machine with Tailcat

1. **Install the `tailcat` CLI** on your computer:
   ```sh
   # macOS (Homebrew)
   brew install tailcat

   # Windows (Scoop)
   scoop install tailcat

   # Linux (Snap)
   sudo snap install tailcat

   # Any OS with Go 1.27+
   go install github.com/tailscale/tailcat/cmd/tailcat@latest
   ```
   Prebuilt Linux/Windows binaries are also on the [Tailcat Releases page](https://github.com/tailscale/tailcat/releases), or you can use Docker:
   ```sh
   docker run --rm -i ghcr.io/tailscale/tailcat:latest serve --full-address --log exit-node
   ```

2. **Start an exit node:**
   ```sh
   tailcat serve --full-address --log exit-node
   ```
   *(If you cloned this repo, you can also run `npm run exit-node`.)*

3. **Connect from the browser:**
   Copy the `tc…` address printed by `tailcat`, paste it into the toolbar box at [https://unkernel.oaleinyk.xyz](https://unkernel.oaleinyk.xyz) (or `http://localhost:5173`), and press **Enter**.

> **Browser requirements:** Needs WebAssembly JSPI (`WebAssembly.Suspending`) — Chrome/Edge 137+, Firefox 153+, or Safari 27+.

---

## Local Development

**Prerequisites:** Node.js 24+ and Go 1.27+ (only needed to rebuild `tailcat.wasm` or run the bundled exit-node).

```sh
# 1. Install JS dependencies
npm install

# 2. Download the verified Debian 13 .erofs image (~74 MB) into public/distros/
npm run fetch:debian

# 3. Compile the browser Tailcat js/wasm client into public/tailcat/
npm run build:tailcat-wasm

# 4. Start the local dev server (http://localhost:5173)
npm run dev
```

In a second terminal, start your Tailcat exit node:

```sh
npm run exit-node
# or: tailcat serve --full-address --log exit-node
```

---

## Deploying to Cloudflare Workers + R2

Because Workers Static Assets caps individual files at 25 MiB (and does not serve `206 Partial Content` range responses), `public/.assetsignore` excludes `debian.erofs` and `tailcat.wasm` from static uploads so they are served from R2 instead:

```sh
# 1. Create the R2 bucket (update bucket_name & routes in wrangler.jsonc for your own domain)
wrangler r2 bucket create unkernel-ghostty-assets

# 2. Upload the large assets to remote R2
wrangler r2 object put unkernel-ghostty-assets/distros/debian.erofs \
  --file public/distros/debian.erofs --content-type application/octet-stream --remote
wrangler r2 object put unkernel-ghostty-assets/tailcat/tailcat.wasm \
  --file public/tailcat/tailcat.wasm --content-type application/wasm --remote

# 3. Build and deploy
npm run deploy
```

## Project Layout

```text
├── index.html                   # Playground UI + Tailcat setup popover
├── src/
│   ├── main.ts                  # Ghostty terminal + unkernel lifecycle & UI wiring
│   ├── tailcat-net.ts           # unkernel NetBackend backed by tailcat.wasm
│   └── style.css                # Tokyo Night styling
├── tailcat-bridge/
│   ├── wasm/main.go             # Browser js/wasm WireGuard TCP + DNS client
│   └── exitnode/main.go         # Lightweight local exit-node peer (`npm run exit-node`)
├── worker/index.ts              # Cloudflare Worker: R2 Range streaming + /derpmap.json proxy
├── scripts/
│   ├── fetch-distro.mjs         # Downloads & verifies debian.erofs via unkernel/node
│   └── build-tailcat-wasm.mjs   # Compiles tailcat.wasm + copies wasm_exec.js
├── public/
│   ├── _headers                 # COOP/COEP/CORP headers for Workers Static Assets
│   └── .assetsignore            # Excludes >25 MiB R2-hosted files from static upload
├── vite.config.ts               # Vite 8 config + COOP/COEP + /derpmap.json dev proxy
└── wrangler.jsonc               # Cloudflare Workers + R2 + custom domain config
```
