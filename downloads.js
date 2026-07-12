// The Downloads tab: worker + UI. Reads jobs the popup queued into session
// storage, fetches each stream in Range'd chunks (rotating mirrors, retrying
// bilivideo's HTTP/2 aborts), saves the files, and shows live progress. Runs in
// a real tab, so it keeps going when you switch away and you can watch it.

const CHUNK = 4 * 1024 * 1024; // 4 MB
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (b) => (b / 1e6).toFixed(1) + " MB";

// ---- fetch engine ---------------------------------------------------------

// 206 headers arrive, then bilivideo may abort the BODY (ERR_HTTP2_PROTOCOL_
// ERROR). So arrayBuffer() is read inside the retry, rotating mirror URLs. A
// 403 means the signed URL expired — skip that mirror.
async function fetchChunk(urls, start, end, tries = 5) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    for (const url of urls) {
      try {
        const resp = await fetch(url, {
          headers: { Range: `bytes=${start}-${end}` },
          cache: "no-store",
        });
        if (resp.status === 403) { lastErr = new Error("HTTP 403 (URL expired)"); continue; }
        if (resp.status !== 206 && resp.status !== 200) {
          lastErr = new Error(`HTTP ${resp.status}`);
          continue;
        }
        const buf = await resp.arrayBuffer();
        return { buf, status: resp.status, headers: resp.headers };
      } catch (e) {
        lastErr = e;
      }
    }
    await sleep(400 * (attempt + 1));
  }
  throw lastErr;
}

async function fetchRanged(urls, onProgress) {
  const first = await fetchChunk(urls, 0, CHUNK - 1);
  const cr = first.headers.get("Content-Range");
  const total = cr ? Number(cr.split("/")[1]) : null;

  const parts = [first.buf];
  let received = first.buf.byteLength;
  onProgress(received, total);

  if (first.status === 200 || !total || received >= total) {
    return new Blob(parts, { type: "application/octet-stream" });
  }

  let start = received;
  while (start < total) {
    const end = Math.min(start + CHUNK - 1, total - 1);
    const { buf } = await fetchChunk(urls, start, end);
    parts.push(buf);
    start += buf.byteLength;
    received += buf.byteLength;
    onProgress(received, total);
  }
  return new Blob(parts, { type: "application/octet-stream" });
}

// ---- in-browser mux (ffmpeg.wasm) ----------------------------------------

// ffmpeg.wasm holds inputs AND output in 32-bit wasm memory (~2 GB ceiling), so
// above this combined size we skip muxing and save two files instead. Tunable.
const MUX_MAX_BYTES = 900 * 1024 * 1024;

// We bypass the @ffmpeg/ffmpeg wrapper (its module-worker + blob-URL loading is
// incompatible with MV3's CSP) and drive @ffmpeg/core directly on the main
// thread. `createFFmpegCore` is the global defined by vendor/ffmpeg-core.js.
let coreInstance = null;
let coreLoading = null;
async function getCore() {
  if (coreInstance) return coreInstance;
  if (!coreLoading) {
    coreLoading = (async () => {
      if (typeof createFFmpegCore === "undefined")
        throw new Error("createFFmpegCore missing (vendor/ffmpeg-core.js did not load)");
      const core = await createFFmpegCore({
        // Point the loader at the vendored .wasm (extension URL).
        locateFile: (path, prefix) =>
          path.endsWith(".wasm")
            ? chrome.runtime.getURL("vendor/ffmpeg-core.wasm")
            : (prefix || "") + path,
      });
      if (core.setLogger) {
        core.setLogger((e) =>
          console.log("[ffmpeg]", e && e.message !== undefined ? e.message : e)
        );
      }
      coreInstance = core;
      return core;
    })();
  }
  return coreLoading;
}

// Remux (no re-encode, so fast) a video-only + audio-only stream into one MP4.
// core.exec() is synchronous and blocks the tab briefly while it runs.
async function muxToMp4(videoBlob, audioBlob) {
  const core = await getCore();
  const v = "in.video.m4s", a = "in.audio.m4s", o = "out.mp4";
  core.FS.writeFile(v, new Uint8Array(await videoBlob.arrayBuffer()));
  core.FS.writeFile(a, new Uint8Array(await audioBlob.arrayBuffer()));
  // Let the "Merging…" UI paint before the synchronous exec blocks the thread.
  await new Promise((r) => setTimeout(r, 60));

  core.exec("-i", v, "-i", a, "-c", "copy", o);
  const code = core.ret;
  if (code && code !== 0) {
    try { core.FS.unlink(v); core.FS.unlink(a); } catch {}
    if (core.reset) core.reset();
    throw new Error(`ffmpeg exited with code ${code}`);
  }

  const data = core.FS.readFile(o, { encoding: "binary" }); // Uint8Array
  const mp4 = new Blob([data], { type: "video/mp4" });
  try { core.FS.unlink(v); core.FS.unlink(a); core.FS.unlink(o); } catch {}
  if (core.reset) core.reset();
  return mp4;
}

// ---- storage helpers ------------------------------------------------------

const jobKey = (id) => `job:${id}`;

async function getJob(id) {
  const k = jobKey(id);
  const got = await chrome.storage.session.get(k);
  return got[k];
}

async function patchJob(id, patch) {
  const job = await getJob(id);
  if (!job) return null;
  Object.assign(job, patch);
  await chrome.storage.session.set({ [jobKey(id)]: job });
  return job;
}

// ---- UI -------------------------------------------------------------------

const jobsEl = document.getElementById("jobs");
const emptyEl = document.getElementById("empty");
const cards = new Map();

function renderJob(job) {
  if (!job) return;
  emptyEl.style.display = "none";
  let c = cards.get(job.id);
  if (!c) {
    const el = document.createElement("div");
    el.className = "job";
    el.innerHTML = `
      <div class="job-title"></div>
      <progress max="100" value="0"></progress>
      <div class="meta label"></div>
      <div class="meta status"></div>
      <div class="ffmpeg" style="display:none"></div>`;
    jobsEl.prepend(el);
    c = {
      el,
      title: el.querySelector(".job-title"),
      bar: el.querySelector("progress"),
      label: el.querySelector(".label"),
      status: el.querySelector(".status"),
      ff: el.querySelector(".ffmpeg"),
    };
    cards.set(job.id, c);
  }

  c.title.textContent = job.title;
  const p = job.progress || {};
  const pct = p.total ? Math.floor((p.received / p.total) * 100) : 0;
  c.status.className = "meta status";
  c.ff.style.display = "none";

  if (job.status === "done") {
    c.bar.value = 100;
    if (job.merged) {
      c.label.textContent = "Merged";
      c.status.textContent = `Saved ${job.base}.mp4 to your Downloads folder.`;
      c.status.classList.add("done");
    } else {
      c.label.textContent = "Saved as two files";
      c.status.textContent = job.tooBig
        ? "Too large to merge in-browser — saved video + audio separately."
        : job.mergeError
        ? `In-browser merge failed — saved separately. Reason: ${job.mergeError}`
        : "Saved video + audio separately.";
      c.status.classList.add("done");
      const cmd = `ffmpeg -i "${job.base}.video.m4s" -i "${job.base}.audio.m4s" -c copy "${job.base}.mp4"`;
      c.ff.style.display = "block";
      c.ff.innerHTML =
        `<div class="meta">Merge into one MP4 (lossless):</div><code>${cmd}</code>` +
        `<button class="copy">Copy command</button>`;
      c.ff.querySelector(".copy").onclick = (e) => {
        navigator.clipboard.writeText(cmd);
        e.target.textContent = "Copied!";
      };
    }
  } else if (job.status === "error") {
    c.bar.value = pct;
    c.label.textContent = "";
    c.status.textContent =
      "Failed: " + (job.error || "") +
      "  (If HTTP 403 → reload the video page for fresh URLs and re-download.)";
    c.status.classList.add("error");
  } else if (job.status === "active" && job.phase === "merging") {
    c.bar.removeAttribute("value"); // indeterminate
    c.label.textContent = "Merging video + audio (ffmpeg.wasm)…";
    c.status.textContent =
      "The first merge loads the ~32 MB engine; the tab may pause briefly.";
  } else if (job.status === "active") {
    c.bar.value = pct;
    const chunks = p.total ? Math.ceil(p.total / CHUNK) : 0;
    const done = p.total ? Math.min(Math.ceil(p.received / CHUNK), chunks) : 0;
    c.label.textContent = p.total
      ? `${p.label} — chunk ${done}/${chunks} · ${pct}% · ${mb(p.received)} / ${mb(p.total)}`
      : p.label || "Starting…";
    c.status.textContent = "Downloading…";
  } else {
    c.bar.value = pct;
    c.label.textContent = "";
    c.status.textContent = "Queued…";
  }
}

// ---- queue processing (one job at a time) --------------------------------

const enqueued = new Set();
let chain = Promise.resolve();

function maybeEnqueue(job) {
  if (enqueued.has(job.id)) return;
  // "active" means the tab was closed mid-download; re-run it from scratch.
  if (job.status === "pending" || job.status === "active") {
    enqueued.add(job.id);
    chain = chain.then(() => processJob(job.id));
  }
}

async function processJob(id) {
  const job = await getJob(id);
  if (!job) return;
  await patchJob(id, { status: "active", phase: "fetching" }).then(renderJob);

  try {
    const blobs = [];
    for (let i = 0; i < job.files.length; i++) {
      const f = job.files[i];
      const kind = f.name.endsWith(".video.m4s") ? "video" : "audio";
      const label = `${kind} (${i + 1}/${job.files.length})`;

      let lastWrite = 0;
      const blob = await fetchRanged(f.urls, (received, total) => {
        const now = Date.now();
        if (now - lastWrite > 400 || received >= total) {
          lastWrite = now;
          patchJob(id, { progress: { fileIndex: i, received, total, label } })
            .then((j) => j && renderJob(j));
        }
      });
      blobs.push({ blob, name: f.name, kind });
    }

    const video = blobs.find((b) => b.kind === "video");
    const audio = blobs.find((b) => b.kind === "audio");
    const combined = blobs.reduce((n, b) => n + b.blob.size, 0);

    // Mux to a single MP4 when we have both streams and they fit in wasm memory.
    if (video && audio && combined <= MUX_MAX_BYTES) {
      await patchJob(id, { phase: "merging" }).then(renderJob);
      try {
        const mp4 = await muxToMp4(video.blob, audio.blob);
        await saveBlob(mp4, `${job.base}.mp4`);
        await patchJob(id, { status: "done", merged: true }).then(renderJob);
        return;
      } catch (e) {
        console.error("[mux] merge failed:", e);
        await saveBlobs(blobs); // merge failed → keep the raw streams
        await patchJob(id, {
          status: "done",
          merged: false,
          mergeError: String(e && (e.message || e)),
        }).then(renderJob);
        return;
      }
    }

    // No audio, or too large to mux in-browser → save the raw stream(s).
    await saveBlobs(blobs);
    await patchJob(id, {
      status: "done",
      merged: false,
      tooBig: combined > MUX_MAX_BYTES,
    }).then(renderJob);
  } catch (e) {
    await patchJob(id, { status: "error", error: String(e.message || e) }).then(renderJob);
  }
}

async function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  await chrome.downloads.download({ url, filename });
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}

async function saveBlobs(blobs) {
  for (const b of blobs) await saveBlob(b.blob, b.name);
}

// ---- boot -----------------------------------------------------------------

async function loadAll() {
  const all = await chrome.storage.session.get(null);
  const jobs = Object.entries(all)
    .filter(([k]) => k.startsWith("job:"))
    .map(([, v]) => v)
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const job of jobs) {
    renderJob(job);
    maybeEnqueue(job);
  }
}

// New jobs queued by the popup (or our own updates) arrive here.
chrome.storage.session.onChanged.addListener((changes) => {
  for (const [k, { newValue }] of Object.entries(changes)) {
    if (!k.startsWith("job:") || !newValue) continue;
    renderJob(newValue);
    maybeEnqueue(newValue);
  }
});

document.getElementById("clear").onclick = async () => {
  const all = await chrome.storage.session.get(null);
  const remove = Object.entries(all)
    .filter(([k, v]) => k.startsWith("job:") && (v.status === "done" || v.status === "error"))
    .map(([k, v]) => (cards.get(v.id)?.el.remove(), cards.delete(v.id), k));
  if (remove.length) await chrome.storage.session.remove(remove);
  if (!jobsEl.children.length) emptyEl.style.display = "block";
};

// Register this tab so the popup focuses it instead of opening duplicates.
chrome.tabs.getCurrent().then((t) => {
  if (t) chrome.storage.session.set({ managerTabId: t.id });
});

loadAll();
