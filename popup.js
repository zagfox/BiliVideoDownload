// Runs in the extension popup. Reads window.__playinfo__ from the active
// Bilibili tab (MAIN world), lists the available DASH streams, and hands the
// chosen video+audio baseUrls to chrome.downloads. The declarativeNetRequest
// ruleset (rules.json) injects the Referer header so the CDN returns 200.

const CODEC_NAME = (c = "") =>
  c.startsWith("avc") ? "H.264" :
  c.startsWith("hev") || c.startsWith("hvc") ? "HEVC" :
  c.startsWith("av01") ? "AV1" :
  c.startsWith("mp4a") ? "AAC" : c;

const QN_LABEL = {
  127: "8K", 126: "Dolby", 125: "HDR", 120: "4K",
  116: "1080P60", 112: "1080P+", 80: "1080P",
  74: "720P60", 64: "720P", 48: "720P", 32: "480P", 16: "360P", 6: "240P",
};

const titleEl = document.getElementById("title");
const listEl = document.getElementById("list");
const statusEl = document.getElementById("status");

const sanitize = (s) => (s || "video").replace(/[\\/:*?"<>|]+/g, "_").slice(0, 120);
const mb = (bytes) => (bytes / 1e6).toFixed(1) + " MB";

// Injected into the page's MAIN world. Returns { info } or { reason } so the
// popup can tell the user exactly what went wrong.
function grabPlayInfo() {
  const parse = (pi) => {
    if (!pi || !pi.data || !pi.data.dash) return null;
    const d = pi.data.dash;
    const pick = (arr) => (arr || []).map((s) => ({
      id: s.id,
      codecs: s.codecs,
      width: s.width,
      height: s.height,
      bandwidth: s.bandwidth,
      url: s.baseUrl || s.base_url,
      backup: s.backupUrl || s.backup_url || [],
    }));
    if (!d.video || !d.video.length) return null;
    return {
      title: document.title.replace(/_哔哩哔哩.*$/, "").trim(),
      duration: d.duration,
      video: pick(d.video),
      audio: pick(d.audio),
    };
  };

  // 1. Live variable — freshest, reflects the currently selected quality.
  let info = parse(window.__playinfo__);
  if (info) return { info, source: "live" };

  // 2. Fall back to the inline <script>window.__playinfo__={...}</script>
  //    that Bilibili bakes into the page HTML (present even before play).
  try {
    const html = document.documentElement.innerHTML;
    const m = html.match(/window\.__playinfo__\s*=\s*(\{.+?\})\s*<\/script>/s);
    if (m) {
      info = parse(JSON.parse(m[1]));
      if (info) return { info, source: "dom" };
    }
  } catch (e) {
    return { reason: "parse-failed", detail: String(e) };
  }

  // 3. Nothing usable. Distinguish "not there" from "there but no dash".
  if (!window.__playinfo__) return { reason: "no-playinfo" };
  return { reason: "no-dash" };
}

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/bilibili\.com\/video\//.test(tab.url || "")) {
    titleEl.textContent = "Open a bilibili.com/video/... page first.";
    return;
  }

  let out;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: grabPlayInfo,
    });
    out = res && res.result;
  } catch (e) {
    titleEl.textContent = "Injection blocked by the page: " + e.message;
    return;
  }

  const REASONS = {
    "no-playinfo":
      "Stream data not loaded yet.\n▶ Press play on the video, then reopen this popup.",
    "no-dash":
      "Player is using a non-DASH (flv/mp4) source. Reload the page and try again.",
    "parse-failed":
      "Found the data but could not parse it. Reload the page and retry.",
  };

  if (!out || out.reason) {
    const r = out && out.reason;
    titleEl.textContent = REASONS[r] || "No stream found. Press play, then reopen.";
    if (out && out.detail) statusEl.textContent = out.detail;
    return;
  }

  const info = out.info;
  if (out.source === "dom") {
    statusEl.textContent =
      "Note: read the page's initial data. For the highest / login-gated " +
      "qualities, select that quality in the player first, then reopen.";
  }

  titleEl.textContent = info.title;
  titleEl.title = info.title;

  // Best audio = highest bandwidth.
  const bestAudio = [...info.audio].sort((a, b) => b.bandwidth - a.bandwidth)[0];

  // One row per unique video quality (highest bandwidth codec per qn).
  const byQn = new Map();
  for (const v of info.video) {
    const cur = byQn.get(v.id);
    if (!cur || v.bandwidth > cur.bandwidth) byQn.set(v.id, v);
  }
  const videos = [...byQn.values()].sort((a, b) => b.id - a.id);

  for (const v of videos) {
    const row = document.createElement("div");
    row.className = "row";
    const label = QN_LABEL[v.id] || v.id;
    const est = ((v.bandwidth + (bestAudio?.bandwidth || 0)) * (info.duration || 0)) / 8;
    row.innerHTML = `
      <div>
        <div>${label} <span class="meta">${CODEC_NAME(v.codecs)} · ${v.width}×${v.height}</span></div>
        <div class="meta">~${mb(est)}</div>
      </div>`;
    const btn = document.createElement("button");
    btn.textContent = "Download";
    btn.onclick = () => download(info.title, v, bestAudio, btn);
    row.appendChild(btn);
    listEl.appendChild(row);
  }

  if (!bestAudio) {
    statusEl.textContent = "Warning: no audio track found — video will be silent.";
  }
}

// The popup is only a launcher: it queues the job in session storage and opens
// (or focuses) the Downloads tab, which does the fetching + saving and shows
// progress. That tab keeps running when you switch tabs; this popup does not.
function download(title, video, audio, btn) {
  btn.disabled = true;
  const base = sanitize(title);
  const mirrors = (s) => [s.url, ...(s.backup || [])].filter(Boolean);
  const files = [{ urls: mirrors(video), name: `${base}.video.m4s` }];
  if (audio) files.push({ urls: mirrors(audio), name: `${base}.audio.m4s` });

  const job = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title,
    base,
    files,
    status: "pending",
    progress: { fileIndex: 0, received: 0, total: 0, label: "" },
    createdAt: Date.now(),
  };

  queueAndOpen(job)
    .then(() => {
      statusEl.textContent = "Queued → see the Downloads tab for progress.";
    })
    .catch((e) => {
      statusEl.textContent = "Could not start: " + (e.message || e);
    })
    .finally(() => setTimeout(() => (btn.disabled = false), 1200));
}

async function queueAndOpen(job) {
  await chrome.storage.session.set({ [`job:${job.id}`]: job });

  // Reuse the existing Downloads tab if it's still open; else open a new one.
  const { managerTabId } = await chrome.storage.session.get("managerTabId");
  if (managerTabId != null) {
    try {
      await chrome.tabs.update(managerTabId, { active: true });
      return;
    } catch {
      /* tab was closed — fall through to create a new one */
    }
  }
  const tab = await chrome.tabs.create({
    url: chrome.runtime.getURL("downloads.html"),
  });
  await chrome.storage.session.set({ managerTabId: tab.id });
}

main();
