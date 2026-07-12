# Bili Video Downloader (Chrome MV3)

Downloads Bilibili videos by reading the DASH stream URLs the page already
exposes in `window.__playinfo__`, then fetching them with the `Referer` header
the CDN requires. No cache scraping.

## How it works

1. Bilibili serves video as **DASH**: separate video-only and audio-only `.m4s`
   files. `window.__playinfo__.data.dash` lists every quality with a ready-to-use
   `baseUrl` (plus `backupUrl` mirrors).
2. **popup** injects a function into the page (MAIN world) to read that variable,
   lists the qualities, and on click **queues a job** into `chrome.storage.session`
   and opens/focuses the **Downloads tab**.
3. **downloads.html** (a real tab, so it survives switching tabs and shows
   progress) fetches each stream in **4 MB Range chunks**, because bilivideo's
   HTTP/2 endpoint aborts whole-file GETs (`ERR_HTTP2_PROTOCOL_ERROR`). It reads
   each chunk's body inside a retry and **rotates across mirror URLs** to ride out
   transient aborts, then saves via `chrome.downloads`.
4. `rules.json` (a `declarativeNetRequest` rule) sets
   `Referer: https://www.bilibili.com/` on requests to the CDN domains, which is
   why they return the file instead of **403**. Requests also carry your login
   cookies, so subscriber/charged qualities work if your account can watch them.
5. The Downloads tab then **muxes video + audio into one `.mp4`** using
   `ffmpeg.wasm` (bundled in `vendor/`) — a lossless remux (`-c copy`, no
   re-encode). For streams too large to fit in wasm memory, it falls back to
   saving the two `.m4s` files and shows the CLI command to merge them yourself.

### Files

- `manifest.json` — MV3 config, permissions, DNR ruleset, wasm CSP.
- `rules.json` — injects the `Referer` header for the CDN.
- `popup.html` / `popup.js` — reads `__playinfo__`, lists qualities, queues jobs.
- `downloads.html` / `downloads.js` — worker + progress UI + in-browser mux.
- `vendor/` — bundled ffmpeg.wasm core (`ffmpeg-core.js` + `ffmpeg-core.wasm`,
  ~32 MB). Loaded locally, never from a CDN. Driven directly on the main thread
  (the `@ffmpeg/ffmpeg` wrapper's module-worker/blob-URL loading is incompatible
  with MV3 CSP), so the tab pauses briefly during the merge.

## Install (unpacked)

1. Chrome → `chrome://extensions`
2. Toggle **Developer mode** (top right).
3. **Load unpacked** → select this folder (`C:\Users\Family\Code\VideoDownload`).
4. Open a `bilibili.com/video/...` page, **press play**, then click the
   extension icon and pick a quality.

## Notes / limits

- **Press play first.** `__playinfo__` and the current quality are populated by
  the player; the highest qualities only appear after they've been selected/
  loaded once (and, for gated content, after login).
- Only qualities your account is allowed to watch will download.
- **Keep the Downloads tab open** until a job finishes — it's the worker. You can
  switch to other tabs freely; just don't close that one mid-download. (Closing
  it stops the fetch; reopening re-runs any unfinished job from scratch.)
- The finished file is held in memory before saving, so a full 1080P episode
  (~500 MB) briefly spikes RAM.
- The two-file + ffmpeg step is deliberate for now — robust and instant.

## Roadmap ideas

- [ ] In-browser mux with `ffmpeg.wasm` → single `.mp4`, no CLI.
- [ ] Stream chunks to disk (File System Access API) to avoid buffering whole
      files in memory.
- [ ] Call the `playurl` API directly (needs WBI signing) to fetch every quality
      without switching quality in the player first.
- [ ] Multi-part / season batch download.
