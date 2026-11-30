const state = {
  importedClips: [],
  clips: [],
  selectedIdx: -1,
  cropOverlayVisible: false,
  pollTimers: new Map(),
};

const statusBar = document.getElementById("statusBar");
const nativeFileInput = document.getElementById("nativeFileInput");
const clipPathInput = document.getElementById("clipPathInput");
const browserBox = document.getElementById("browserBox");
const footageGrid = document.getElementById("footageGrid");
const footageCount = document.getElementById("footageCount");
const videoPlayer = document.getElementById("videoPlayer");
const monitorWrap = document.getElementById("monitorWrap");
const cropBox = document.getElementById("cropBox");
const timecodeLabel = document.getElementById("timecodeLabel");
const previewLabel = document.getElementById("previewLabel");
const timelineTrack = document.getElementById("timelineTrack");
const clipCount = document.getElementById("clipCount");
const modeBadge = document.getElementById("modeBadge");
const logBox = document.getElementById("logBox");

const inspectorEmpty = document.getElementById("inspectorEmpty");
const inspectorBody = document.getElementById("inspectorBody");
const inspFile = document.getElementById("inspFile");
const inspStart = document.getElementById("inspStart");
const inspEnd = document.getElementById("inspEnd");
const inspSpeed = document.getElementById("inspSpeed");
const inspVolume = document.getElementById("inspVolume");
const inspMute = document.getElementById("inspMute");
const inspTransition = document.getElementById("inspTransition");
const inspTransDur = document.getElementById("inspTransDur");
const cropX = document.getElementById("cropX");
const cropY = document.getElementById("cropY");
const cropW = document.getElementById("cropW");
const cropH = document.getElementById("cropH");

function log(msg) {
  const stamp = new Date().toLocaleTimeString();
  logBox.textContent = `[${stamp}] ${msg}\n` + logBox.textContent;
}

async function apiGet(url) {
  const res = await fetch(url);
  return res.json();
}

async function apiPost(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return res.json();
}

function selectedClip() {
  return state.clips[state.selectedIdx] || null;
}

function isCropped(crop) {
  if (!crop) return false;
  return crop.x > 0.001 || crop.y > 0.001 || crop.w < 0.999 || crop.h < 0.999;
}

function computeExportMode() {
  if (state.clips.length === 0) return "No clips";
  const base = state.clips[0].probe;
  for (let i = 0; i < state.clips.length; i++) {
    const c = state.clips[i];
    if (
      c.stabilize ||
      c.muted ||
      Math.abs((c.volume ?? 1) - 1) > 1e-4 ||
      Math.abs((c.speed || 1) - 1) > 1e-4 ||
      isCropped(c.crop)
    ) {
      return "Hardware/Thermal Render";
    }
    if (i > 0 && c.transition && c.transition !== "none") {
      return "Hardware/Thermal Render";
    }
    if (
      c.probe.v_codec !== base.v_codec ||
      c.probe.width !== base.width ||
      c.probe.height !== base.height ||
      c.probe.r_frame_rate !== base.r_frame_rate
    ) {
      return "Hardware/Thermal Render";
    }
  }
  return "Instant Lossless (-c copy)";
}

function pollJob(jobId, onDone) {
  if (state.pollTimers.has(jobId)) return;
  const timer = setInterval(async () => {
    try {
      const res = await apiGet(`/api/jobs/${jobId}`);
      if (!res.ok) {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        log(`Job ${jobId} error: ${res.error}`);
        return;
      }
      if (res.job.status === "completed") {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        onDone(null, res.job);
      } else if (res.job.status === "failed") {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        onDone(res.job.error || "Job failed", res.job);
      }
    } catch (err) {
      clearInterval(timer);
      state.pollTimers.delete(jobId);
      log(`Polling error: ${err.message}`);
    }
  }, 1000);
  state.pollTimers.set(jobId, timer);
}

async function refreshStatus() {
  try {
    const data = await apiGet("/api/status");
    if (!data.ok) return;
    statusBar.innerHTML = `
      <span class="pill">FFmpeg: <strong>${data.ffmpeg_available ? "Ready" : "Missing"}</strong></span>
      <span class="pill">Encoder: <strong>${data.encoder}</strong></span>
      <span class="pill">480p Proxy: <strong>Ready</strong></span>
    `;
  } catch (err) {
    statusBar.innerHTML = `<span class="pill">Server offline: ${err.message}</span>`;
  }
}

function renderFootageBin() {
  footageCount.textContent = String(state.importedClips.length);
  if (state.importedClips.length === 0) {
    footageGrid.innerHTML = `<div class="meta">No videos imported yet. Tap "Select Video File" or "Browse Server Folders".</div>`;
    return;
  }
  footageGrid.innerHTML = state.importedClips
    .map((item, idx) => {
      const name = item.source_path.split("/").pop();
      const res = item.probe.width >= 3840 ? "4K" : `${item.probe.height}p`;
      const dur = `${Number(item.probe.duration || 0).toFixed(1)}s`;
      const proxyStatus = item.proxy_ready ? "Proxy ready" : "Building proxy...";
      return `
        <div class="footage-card">
          <div style="font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${item.source_path}">${name}</div>
          <div class="meta" style="margin: 4px 0 8px;">${res} · ${dur} · ${proxyStatus}</div>
          <div class="row" style="margin-top: 0;">
            <button onclick="addImportedToTimeline(${idx})">+ Timeline</button>
            <button class="secondary" onclick="previewImported(${idx})">Preview</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function makeTimelineClipFromImported(item) {
  return {
    source_path: item.source_path,
    probe: item.probe,
    proxy_ready: Boolean(item.proxy_ready),
    proxy_url: item.proxy_url,
    start_sec: 0,
    end_sec: Number(item.probe.duration || 0),
    speed: 1.0,
    volume: 1.0,
    muted: false,
    crop: { x: 0, y: 0, w: 1, h: 1 },
    transition: "none",
    transition_sec: 0.5,
    stabilize: false,
  };
}

window.addImportedToTimeline = (idx) => {
  const item = state.importedClips[idx];
  if (!item) return;
  state.clips.push(makeTimelineClipFromImported(item));
  state.selectedIdx = state.clips.length - 1;
  renderTimeline();
  loadSelectedClipIntoMonitor();
  log(`Added ${item.source_path.split("/").pop()} to timeline`);
};

window.previewImported = (idx) => {
  const item = state.importedClips[idx];
  if (!item || !item.proxy_url) return;
  videoPlayer.src = item.proxy_url;
  previewLabel.textContent = `(previewing ${item.source_path.split("/").pop()})`;
};

async function importClipByPath(p, autoTimeline = true) {
  if (!p) return;
  log(`Probing ${p}...`);
  const res = await apiPost("/api/probe", { path: p });
  if (!res.ok) {
    log(`Import failed: ${res.error}`);
    return;
  }
  const item = {
    source_path: p,
    probe: res.probe,
    proxy_ready: Boolean(res.proxy_ready),
    proxy_url: res.proxy_url,
  };
  state.importedClips.push(item);
  renderFootageBin();

  if (autoTimeline) {
    state.clips.push(makeTimelineClipFromImported(item));
    state.selectedIdx = state.clips.length - 1;
    renderTimeline();
    loadSelectedClipIntoMonitor();
  }

  if (!item.proxy_ready && res.proxy_job_id) {
    log(`Generating 480p proxy for smooth playback (${res.proxy_job_id})...`);
    pollJob(res.proxy_job_id, (err) => {
      if (err) {
        log(`Proxy failed: ${err}`);
        return;
      }
      item.proxy_ready = true;
      for (const c of state.clips) {
        if (c.source_path === item.source_path) {
          c.proxy_ready = true;
          c.proxy_url = item.proxy_url;
        }
      }
      renderFootageBin();
      log(`480p proxy ready: ${p.split("/").pop()}`);
      if (selectedClip() && selectedClip().source_path === item.source_path) {
        loadSelectedClipIntoMonitor();
      }
    });
  } else {
    log(`Imported ${p.split("/").pop()} (${res.probe.width}x${res.probe.height})`);
  }
}

document.getElementById("pickFileBtn").addEventListener("click", () => nativeFileInput.click());
nativeFileInput.addEventListener("change", async () => {
  const file = nativeFileInput.files && nativeFileInput.files[0];
  if (!file) return;
  log(`Loading ${file.name} into local workspace...`);
  try {
    const res = await fetch("/api/upload", {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Filename": encodeURIComponent(file.name),
      },
      body: file,
    });
    const data = await res.json();
    if (!data.ok) {
      log(`File load failed: ${data.error}`);
    } else {
      await importClipByPath(data.path, true);
    }
  } catch (err) {
    log(`File load error: ${err.message}`);
  }
  nativeFileInput.value = "";
});

async function browseDirectory(dirPath = "") {
  const q = dirPath ? `?path=${encodeURIComponent(dirPath)}` : "";
  const data = await apiGet(`/api/browse${q}`);
  if (!data.ok) return;
  const rows = [];
  rows.push(`<div class="meta" style="padding-bottom:6px;">Folder: <code>${data.current}</code></div>`);
  if (data.parent) {
    rows.push(`<div class="browse-item"><span>.. (Parent Folder)</span><button class="secondary" onclick="browseDirectory(${JSON.stringify(data.parent)})">Open</button></div>`);
  }
  for (const d of data.dirs) {
    const label = d.split("/").pop();
    rows.push(`<div class="browse-item"><span>📁 ${label}</span><button class="secondary" onclick="browseDirectory(${JSON.stringify(d)})">Open</button></div>`);
  }
  for (const f of data.files) {
    rows.push(`<div class="browse-item"><span>🎬 ${f.name} <span class="meta">(${f.size_mb} MB)</span></span><button onclick="pickVideoFile(${JSON.stringify(f.path)})">Select</button></div>`);
  }
  if (data.dirs.length === 0 && data.files.length === 0) {
    rows.push(`<div class="meta" style="padding:6px 0;">No subfolders or video files in this folder.</div>`);
  }
  browserBox.innerHTML = rows.join("");
}

window.browseDirectory = browseDirectory;
window.pickVideoFile = (filePath) => {
  clipPathInput.value = filePath;
  importClipByPath(filePath, true);
};

function updateCropBoxOverlay() {
  const clip = selectedClip();
  if (!clip || !state.cropOverlayVisible) {
    cropBox.classList.remove("active");
    return;
  }
  const c = clip.crop || { x: 0, y: 0, w: 1, h: 1 };
  cropBox.classList.add("active");
  cropBox.style.left = `${c.x * 100}%`;
  cropBox.style.top = `${c.y * 100}%`;
  cropBox.style.width = `${c.w * 100}%`;
  cropBox.style.height = `${c.h * 100}%`;
}



function isPortraitProbe(probe) {
  if (!probe) return false;
  const rot = Math.abs(Number(probe.rotation || 0)) % 360;
  if (rot === 90 || rot === 270) return Number(probe.width || 0) > Number(probe.height || 0);
  return Number(probe.height || 0) > Number(probe.width || 0);
}

let aspectMode = "auto";
function applyMonitorAspect(clip) {
  const btn = document.getElementById("toggleAspectBtn");
  if (btn) btn.textContent = `Aspect: ${aspectMode.toUpperCase()}`;
  const wrap = document.getElementById("monitorWrap");
  if (!wrap) return;
  const portrait = aspectMode === "9:16" || (aspectMode === "auto" && clip && isPortraitProbe(clip.probe));
  if (portrait) {
    wrap.style.aspectRatio = "9 / 16";
    wrap.style.maxWidth = "220px";
  } else {
    wrap.style.aspectRatio = "16 / 9";
    wrap.style.maxWidth = "100%";
  }
}

const aspectBtn = document.getElementById("toggleAspectBtn");
if (aspectBtn) {
  aspectBtn.addEventListener("click", () => {
    const order = ["auto", "16:9", "9:16"];
    aspectMode = order[(order.indexOf(aspectMode) + 1) % order.length];
    const current = typeof selectedClip === "function" ? selectedClip() : null;
    applyMonitorAspect(current);
  });
}

if (typeof refreshStatus === "function") {
  refreshStatus();
}
