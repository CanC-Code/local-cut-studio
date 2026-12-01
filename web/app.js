const state = {
  importedClips: [],
  clips: [],
  selectedIdx: -1,
  trackCount: 2,
  activeTrack: 0,
  pxPerSec: 24,
  cropOverlayVisible: false,
  pollTimers: new Map(),
  stabStatus: "",
  stabDonePath: "",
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
  if (!logBox) return;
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
  return (
    Number(crop.x || 0) > 0.001 ||
    Number(crop.y || 0) > 0.001 ||
    Number(crop.w ?? 1) < 0.999 ||
    Number(crop.h ?? 1) < 0.999
  );
}

function computeExportMode() {
  if (state.clips.length === 0) return "No clips";
  const base = state.clips[0].probe || {};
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
    const p = c.probe || {};
    if (
      p.v_codec !== base.v_codec ||
      p.width !== base.width ||
      p.height !== base.height ||
      p.r_frame_rate !== base.r_frame_rate
    ) {
      return "Hardware/Thermal Render";
    }
  }
  return "Instant Lossless (-c copy)";
}

function pollJob(jobId, onDone, onProgress = null) {
  if (state.pollTimers.has(jobId)) return;
  let ticks = 0;
  let netErrors = 0;
  const timer = setInterval(async () => {
    ticks += 1;
    try {
      const res = await apiGet(`/api/jobs/${jobId}`);
      netErrors = 0;
      if (!res.ok) {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        log(`Job ${jobId} error: ${res.error}`);
        onDone(res.error || "Job lookup error", null);
        return;
      }
      const job = res.job || {};
      if (job.status === "completed") {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        onDone(null, job);
        return;
      }
      if (job.status === "failed") {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        onDone(job.error || "Job failed", job);
        return;
      }
      if (typeof onProgress === "function") {
        onProgress(job, ticks);
      }
    } catch (err) {
      netErrors += 1;
      if (netErrors >= 25) {
        clearInterval(timer);
        state.pollTimers.delete(jobId);
        log(`Polling error after ${netErrors} retries: ${err.message}`);
        onDone(err.message, null);
      }
    }
  }, 1000);
  state.pollTimers.set(jobId, timer);
}

async function refreshStatus() {
  try {
    const data = await apiGet("/api/status");
    if (!data.ok) return;
    if (statusBar) {
      statusBar.innerHTML = `
        <span class="pill">FFmpeg: <strong>${data.ffmpeg_available ? "Ready" : "Missing"}</strong></span>
        <span class="pill">Encoder: <strong>${data.encoder}</strong></span>
        <span class="pill">480p Proxy: <strong>Ready</strong></span>
      `;
    }
  } catch (err) {
    if (statusBar) {
      statusBar.innerHTML = `<span class="pill">Server offline: ${err.message}</span>`;
    }
  }
}

function markSourceProxyReady(sourcePath, proxyUrl = "") {
  const normTarget = String(sourcePath || "").replace(/\\/g, "/");
  let updated = false;
  for (const item of state.importedClips) {
    const normItem = String(item.source_path || "").replace(/\\/g, "/");
    if (normTarget && normItem === normTarget) {
      item.proxy_ready = true;
      if (proxyUrl) item.proxy_url = proxyUrl;
      updated = true;
    }
  }
  for (const clip of state.clips) {
    const normClip = String(clip.source_path || "").replace(/\\/g, "/");
    if (normTarget && normClip === normTarget) {
      clip.proxy_ready = true;
      if (proxyUrl) clip.proxy_url = proxyUrl;
      updated = true;
    }
  }
  if (updated) {
    renderFootageBin();
  }
}

function renderFootageBin() {
  if (!footageGrid || !footageCount) return;
  footageCount.textContent = String(state.importedClips.length);
  if (state.importedClips.length === 0) {
    footageGrid.innerHTML = `<div class="meta">No videos imported yet. Tap "Select Video File" or "Browse Server Folders".</div>`;
    return;
  }
  footageGrid.innerHTML = state.importedClips
    .map((item, idx) => {
      const name = (item.source_path || "").split("/").pop();
      const probe = item.probe || {};
      const res = (probe.width || 0) >= 3840 ? "4K" : `${probe.height || 720}p`;
      const dur = `${Number(probe.duration || 0).toFixed(1)}s`;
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

function getTrackEndSec(trackIdx) {
  let maxEnd = 0;
  for (const c of state.clips) {
    const t = Number(c.track || 0);
    if (t !== Number(trackIdx)) continue;
    const dur = Math.max(0.1, Number(c.end_sec ?? ((c.probe && c.probe.duration) || 5)) - Number(c.start_sec ?? 0));
    const sp = Number(c.speed || 1) || 1;
    const effDur = dur / sp;
    const startAt = c.timeline_start_sec != null ? Number(c.timeline_start_sec) : maxEnd;
    maxEnd = Math.max(maxEnd, startAt + effDur);
  }
  return Number(maxEnd.toFixed(2));
}

function syncTrackSelectOptions() {
  const sel = document.getElementById("inspTrack");
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = "";
  for (let i = 0; i < Math.max(1, state.trackCount || 1); i++) {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = i === 0 ? "V1 (Base)" : `V${i + 1} (Overlay)`;
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function makeTimelineClipFromImported(item) {
  const dur = Number((item.probe && item.probe.duration) || 0);
  return {
    source_path: item.source_path,
    probe: item.probe || {},
    proxy_ready: Boolean(item.proxy_ready),
    proxy_url: item.proxy_url,
    start_sec: 0,
    end_sec: dur > 0 ? Number(dur.toFixed(2)) : null,
    speed: 1.0,
    volume: 1.0,
    muted: false,
    crop: { x: 0, y: 0, w: 1, h: 1 },
    transition: "none",
    transition_sec: 0.5,
    stabilize: false,
    track: Number(state.activeTrack || 0),
    timeline_start_sec: getTrackEndSec(Number(state.activeTrack || 0)),
    pip: Number(state.activeTrack || 0) > 0 ? { x: 0.68, y: 0.68, w: 0.28 } : { x: 0, y: 0, w: 1 },
  };
}

function upsertImportedClip(entry) {
  const normPath = String(entry.source_path || "").replace(/\\/g, "/");
  const existingIdx = state.importedClips.findIndex(
    (x) => String(x.source_path || "").replace(/\\/g, "/") === normPath
  );
  if (existingIdx >= 0) {
    state.importedClips[existingIdx] = {
      ...state.importedClips[existingIdx],
      ...entry,
      source_path: normPath,
    };
    return existingIdx;
  }
  Array.prototype.push.call(state.importedClips, { ...entry, source_path: normPath });
  return state.importedClips.length - 1;
}

window.addImportedToTimeline = (idx) => {
  const item = state.importedClips[idx];
  if (!item) return;
  state.clips.push(makeTimelineClipFromImported(item));
  state.selectedIdx = state.clips.length - 1;
  renderTimeline();
  loadSelectedClipIntoMonitor();
  log(`Added ${(item.source_path || "").split("/").pop()} to timeline`);
};

window.previewImported = (idx) => {
  const item = state.importedClips[idx];
  if (!item || !item.proxy_url) return;
  videoPlayer.src = item.proxy_url;
  if (previewLabel) previewLabel.textContent = `(previewing ${(item.source_path || "").split("/").pop()})`;
};

async function importClipByPath(p, autoTimeline = true) {
  const normPath = String(p || "").trim().replace(/\\/g, "/");
  if (!normPath) return;
  window.__recentImports = window.__recentImports || new Map();
  const prevAt = window.__recentImports.get(normPath) || 0;
  if (Date.now() - prevAt < 2500) {
    return;
  }
  window.__recentImports.set(normPath, Date.now());

  if (!p) return;
  log(`Probing ${p}...`);
  const res = await apiPost("/api/probe", { path: p });
  if (!res.ok) {
    log(`Import failed: ${res.error}`);
    return;
  }
  const item = {
    source_path: p,
    probe: res.probe || {},
    proxy_ready: Boolean(res.proxy_ready),
    proxy_url: res.proxy_url,
  };
  upsertImportedClip(item);
  renderFootageBin();

  if (autoTimeline) {
    state.clips.push(makeTimelineClipFromImported(item));
    state.selectedIdx = state.clips.length - 1;
    renderTimeline();
    loadSelectedClipIntoMonitor();
  }

  if (!item.proxy_ready && res.proxy_job_id) {
    log(`Generating 480p proxy (${res.proxy_job_id})...`);
    pollJob(res.proxy_job_id, (err) => {
      if (err) {
        log(`Proxy failed: ${err}`);
        return;
      }
      markSourceProxyReady(item.source_path, item.proxy_url);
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
    log(`Imported ${p.split("/").pop()} (${item.probe.width || "?"}x${item.probe.height || "?"})`);
  }
}

["selectFileBtn", "pickFileBtn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => nativeFileInput.click());
});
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
  for (const d of data.dirs || []) {
    const label = d.split("/").pop();
    rows.push(`<div class="browse-item"><span>📁 ${label}</span><button class="secondary" onclick="browseDirectory(${JSON.stringify(d)})">Open</button></div>`);
  }
  for (const f of data.files || []) {
    rows.push(`<div class="browse-item"><span>🎬 ${f.name} <span class="meta">(${f.size_mb} MB)</span></span><button onclick="pickVideoFile(${JSON.stringify(f.path)})">Select</button></div>`);
  }
  if ((data.dirs || []).length === 0 && (data.files || []).length === 0) {
    rows.push(`<div class="meta" style="padding:6px 0;">No subfolders or video files in this folder.</div>`);
  }
  browserBox.innerHTML = rows.join("");
}

window.browseDirectory = browseDirectory;
window.pickVideoFile = (filePath) => {
  clipPathInput.value = filePath;
  importClipByPath(filePath, true);
};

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
  const portrait = aspectMode === "9:16" || (aspectMode === "auto" && clip && isPortraitProbe(clip.probe));
  if (portrait) {
    monitorWrap.style.aspectRatio = "9 / 16";
    monitorWrap.style.maxWidth = "220px";
  } else {
    monitorWrap.style.aspectRatio = "16 / 9";
    monitorWrap.style.maxWidth = "100%";
  }
}

function syncCropSlidersFromClip(clip) {
  const c = (clip && clip.crop) || { x: 0, y: 0, w: 1, h: 1 };
  const xPct = Math.round(Number(c.x || 0) * 100);
  const yPct = Math.round(Number(c.y || 0) * 100);
  const wPct = Math.round(Number(c.w ?? 1) * 100);
  const hPct = Math.round(Number(c.h ?? 1) * 100);
  if (typeof cropX !== "undefined" && cropX) cropX.value = xPct;
  if (typeof cropY !== "undefined" && cropY) cropY.value = yPct;
  if (typeof cropW !== "undefined" && cropW) cropW.value = wPct;
  if (typeof cropH !== "undefined" && cropH) cropH.value = hPct;
const xLbl = document.getElementById("cropXVal");
  const yLbl = document.getElementById("cropYVal");
  const wLbl = document.getElementById("cropWVal");
  const hLbl = document.getElementById("cropHVal");
  if (xLbl) xLbl.textContent = `${xPct}%`;
  if (yLbl) yLbl.textContent = `${yPct}%`;
  if (wLbl) wLbl.textContent = `${wPct}%`;
  if (hLbl) hLbl.textContent = `${hPct}%`;

  const badge = document.getElementById("cropSummaryBadge");
  if (badge) {
    badge.textContent = `Crop ${wPct}%×${hPct}% @ (${xPct}%,${yPct}%)`;
  }
}

function updateCropBoxOverlay() {
  const clip = selectedClip();
  if (!clip || !state.cropOverlayVisible) {
    cropBox.classList.remove("active");
    videoPlayer.style.clipPath = "none";
    return;
  }
  const c = clip.crop || { x: 0, y: 0, w: 1, h: 1 };
  const x = Math.max(0, Math.min(0.85, Number(c.x || 0)));
  const y = Math.max(0, Math.min(0.85, Number(c.y || 0)));
  const w = Math.max(0.15, Math.min(1 - x, Number(c.w ?? 1)));
  const h = Math.max(0.15, Math.min(1 - y, Number(c.h ?? 1)));
  clip.crop = { x, y, w, h };

  cropBox.classList.add("active");
  cropBox.style.left = `${x * 100}%`;
  cropBox.style.top = `${y * 100}%`;
  cropBox.style.width = `${w * 100}%`;
  cropBox.style.height = `${h * 100}%`;
  syncCropSlidersFromClip({ ...clip, crop: { x, y, w, h } });

  const topPct = (y * 100).toFixed(1);
  const rightPct = ((1 - (x + w)) * 100).toFixed(1);
  const bottomPct = ((1 - (y + h)) * 100).toFixed(1);
  const leftPct = (x * 100).toFixed(1);
  videoPlayer.style.clipPath = `inset(${topPct}% ${rightPct}% ${bottomPct}% ${leftPct}%)`;
}

function loadSelectedClipIntoMonitor() {
  const clip = selectedClip();
  if (!clip) {
    videoPlayer.removeAttribute("src");
    videoPlayer.load();
    if (previewLabel) previewLabel.textContent = "(no clip selected)";
    applyMonitorAspect(null);
    updateCropBoxOverlay();
    return;
  }
  if (clip.proxy_ready && clip.proxy_url) {
    if (!videoPlayer.src.endsWith(clip.proxy_url)) {
      videoPlayer.src = clip.proxy_url;
    }
    const probe = clip.probe || {};
    const tag = (probe.width || 0) >= 3840 ? "4K -> 480p proxy" : `${probe.height || 720}p -> 480p proxy`;
    if (previewLabel) previewLabel.textContent = `(${tag})`;
    videoPlayer.onloadedmetadata = () => {
      if (clip.start_sec != null) {
        videoPlayer.currentTime = Number(clip.start_sec);
      }
    };
    if (videoPlayer.readyState > 0 && clip.start_sec != null) {
      videoPlayer.currentTime = Number(clip.start_sec);
    }
  } else {
    if (previewLabel) previewLabel.textContent = "(building 480p proxy...)";
  }
  applyMonitorAspect(clip);
  updateCropBoxOverlay();
}

function ensureStabStatusEl() {
  let el = document.getElementById("stabStatusBanner");
  if (!el && inspectorBody) {
    el = document.createElement("div");
    el.id = "stabStatusBanner";
    el.className = "meta";
    el.style.marginTop = "8px";
    el.style.padding = "6px 8px";
    el.style.borderRadius = "6px";
    el.style.border = "1px solid var(--border)";
    el.style.background = "var(--bg)";
    inspectorBody.appendChild(el);
  }
  if (el) {
    el.style.display = state.stabStatus ? "block" : "none";
    el.textContent = state.stabStatus;
  }
}

function updatePipPreviewOverlay() {
  const box = document.getElementById("pipPreviewBox");
  const lbl = document.getElementById("pipPreviewLabel");
  if (!box) return;
  const clip = selectedClip();
  const trk = Number((clip && clip.track) || 0);
  if (!clip || trk <= 0) {
    box.style.display = "none";
    return;
  }
  const pip = clip.pip || { x: 0.68, y: 0.68, w: 0.28 };
  const wPct = Math.max(10, Math.min(100, Number(pip.w ?? 0.28) * 100));
  const xPct = Math.max(0, Math.min(100 - wPct, Number(pip.x ?? 0.68) * 100));
  const yPct = Math.max(0, Math.min(90, Number(pip.y ?? 0.68) * 100));
  box.style.display = "block";
  box.style.left = `${xPct}%`;
  box.style.top = `${yPct}%`;
  box.style.width = `${wPct}%`;
  box.style.height = `${Math.max(16, Math.min(85, wPct * 0.62))}%`;
  if (lbl) lbl.textContent = `V${trk + 1} PiP (${Math.round(wPct)}%)`;
}

function renderInspector() {
  if (modeBadge) modeBadge.textContent = computeExportMode();
  const clip = selectedClip();
  if (!clip) {
    if (inspectorEmpty) inspectorEmpty.style.display = "block";
    if (inspectorBody) inspectorBody.style.display = "none";
    return;
  }
  if (inspectorEmpty) inspectorEmpty.style.display = "none";
  if (inspectorBody) inspectorBody.style.display = "block";

  const probe = clip.probe || {};
  if (inspFile) {
    inspFile.textContent = `${clip.source_path} (${probe.width || "?"}x${probe.height || "?"})`;
  }
  if (inspStart) inspStart.value = clip.start_sec ?? 0;
  if (inspEnd) inspEnd.value = clip.end_sec ?? Number(probe.duration || 0).toFixed(2);
  if (inspSpeed) inspSpeed.value = clip.speed ?? 1.0;
  if (inspVolume) inspVolume.value = clip.volume ?? 1.0;
  if (inspMute) inspMute.checked = Boolean(clip.muted);
  if (inspTransition) inspTransition.value = clip.transition || "none";
  if (inspTransDur) inspTransDur.value = clip.transition_sec ?? 0.5;
  syncTrackSelectOptions();
  const cTrack = Number(clip.track || 0);
  const elTrack = document.getElementById("inspTrack");
  const elOffset = document.getElementById("inspOffset");
  const elPipW = document.getElementById("inspPipW");
  const elPipX = document.getElementById("inspPipX");
  const elPipY = document.getElementById("inspPipY");
  if (elTrack) elTrack.value = String(cTrack);
  if (elOffset) elOffset.value = Number(clip.timeline_start_sec ?? 0).toFixed(1);
  const pip = clip.pip || (cTrack > 0 ? { x: 0.68, y: 0.68, w: 0.28 } : { x: 0, y: 0, w: 1 });
  if (elPipW) elPipW.value = String(Math.round((pip.w ?? 1) * 100));
  if (elPipX) elPipX.value = String(Math.round((pip.x ?? 0) * 100));
  if (elPipY) elPipY.value = String(Math.round((pip.y ?? 0) * 100));

  const c = clip.crop || { x: 0, y: 0, w: 1, h: 1 };
  if (cropX) cropX.value = Math.round((c.x || 0) * 100);
  if (cropY) cropY.value = Math.round((c.y || 0) * 100);
  if (cropW) cropW.value = Math.round((c.w ?? 1) * 100);
  if (cropH) cropH.value = Math.round((c.h ?? 1) * 100);

  ensureStabStatusEl();
  updatePipPreviewOverlay();
}

let moveClipDrag = null;

window.cycleClipTrack = (e, idx) => {
  e.stopPropagation();
  const clip = state.clips[idx];
  if (!clip) return;
  const totalTracks = Math.max(2, Number(state.trackCount || 2));
  const nextTrack = (Number(clip.track || 0) + 1) % totalTracks;
  clip.track = nextTrack;
  state.activeTrack = nextTrack;
  state.selectedIdx = idx;
  if (nextTrack > 0 && (!clip.pip || clip.pip.w >= 0.99)) {
    clip.pip = { x: 0.68, y: 0.68, w: 0.28 };
  }
  renderTimeline();
  log(`Moved clip #${idx + 1} to track V${nextTrack + 1}`);
};

window.startClipMoveDrag = (e, idx) => {
  if (e.target.closest(".trim-handle") || e.target.closest("button")) return;
  const clip = state.clips[idx];
  if (!clip) return;
  state.selectedIdx = idx;
  const origStart = Number(clip.timeline_start_sec ?? 0);
  const origTrack = Math.max(0, Number(clip.track || 0));
  moveClipDrag = {
    idx,
    el: e.currentTarget,
    startX: e.clientX,
    startY: e.clientY,
    origStart,
    origTrack,
    previewStart: origStart,
    previewTrack: origTrack,
  };
  e.currentTarget.setPointerCapture(e.pointerId);
};

window.addEventListener("pointermove", (e) => {
  if (!moveClipDrag) return;
  const deltaSec = (e.clientX - moveClipDrag.startX) / 24;
  const snapped = Math.max(0, Math.round((moveClipDrag.origStart + deltaSec) * 4) / 4);
  moveClipDrag.previewStart = Number(snapped.toFixed(2));

  const totalTracks = Math.max(2, Number(state.trackCount || 2));
  const laneDelta = Math.round((e.clientY - moveClipDrag.startY) / 84);
  const nextTrack = Math.max(0, Math.min(totalTracks - 1, moveClipDrag.origTrack + laneDelta));
  moveClipDrag.previewTrack = nextTrack;

  if (moveClipDrag.el) {
    moveClipDrag.el.style.left = `${Math.round(moveClipDrag.previewStart * 24)}px`;
    const b = moveClipDrag.el.querySelector(`[data-start-badge="${moveClipDrag.idx}"]`);
    if (b) b.textContent = `@${moveClipDrag.previewStart.toFixed(1)}s`;
  }
});

window.addEventListener("pointerup", () => {
  if (!moveClipDrag) return;
  const clip = state.clips[moveClipDrag.idx];
  if (clip) {
    clip.timeline_start_sec = moveClipDrag.previewStart;
    clip.track = moveClipDrag.previewTrack;
    state.activeTrack = moveClipDrag.previewTrack;
    if (clip.track > 0 && (!clip.pip || clip.pip.w >= 0.99)) {
      clip.pip = { x: 0.68, y: 0.68, w: 0.28 };
    }
    renderTimeline();
    log(`Clip #${moveClipDrag.idx + 1} → V${clip.track + 1} at ${clip.timeline_start_sec.toFixed(2)}s`);
  }
  moveClipDrag = null;
});

window.seekTimelineSec = (sec) => {
  const target = Math.max(0, Number(sec || 0));
  if (videoPlayer) {
    if (videoPlayer.readyState > 0 && videoPlayer.duration) {
      videoPlayer.currentTime = Math.min(videoPlayer.duration, target);
    } else {
      videoPlayer.currentTime = target;
    }
  }
  const line = document.getElementById("tlPlayheadLine");
  if (line) {
    line.style.left = `${Math.round(target * 24)}px`;
  }
};

function syncProxyReadyByUrl(proxyUrl) {
  if (!proxyUrl) return;
  let changed = false;
  for (const item of state.importedClips) {
    if (item.proxy_url === proxyUrl && !item.proxy_ready) {
      item.proxy_ready = true;
      changed = true;
    }
  }
  if (changed) renderFootageBin();
}

function renderTimeline() {
  if (!timelineTrack || !clipCount) return;
  clipCount.textContent = String(state.clips.length);
  const totalEditSec = state.clips.reduce((acc, c) => {
    const p = c.probe || {};
    const tot = Math.max(0.2, Number(p.duration || 10));
    const s = Math.max(0, Number(c.start_sec ?? 0));
    const e = c.end_sec != null ? Math.min(tot, Number(c.end_sec)) : tot;
    const sp = Number(c.speed || 1) || 1;
    const dur = Math.max(0.1, (e - s) / sp);
    const off = Math.max(0, Number(c.timeline_start_sec || 0));
    return Math.max(acc, off + dur);
  }, 0);
  if (clipCount.parentElement) {
    let durSpan = document.getElementById("tlTotalDurBadge");
    if (!durSpan) {
      durSpan = document.createElement("span");
      durSpan.id = "tlTotalDurBadge";
      durSpan.className = "badge";
      durSpan.style.marginLeft = "6px";
      clipCount.parentElement.appendChild(durSpan);
    }
    durSpan.textContent = `${totalEditSec.toFixed(1)}s`;
  }
  syncTrackSelectOptions();
  if (state.clips.length === 0) {
    timelineTrack.innerHTML = `<div class="meta">Add imported footage to the timeline to cut, trim, stitch, and export.</div>`;
    renderInspector();
    return;
  }

  const pxPerSec = Number(state.pxPerSec || 24);
  const tracksCount = Math.max(2, Number(state.trackCount || 2));

  // Compute sequential defaults for track 0 if timeline_start_sec is unset
  let runningBaseSec = 0;
  const clipPlacements = state.clips.map((clip, idx) => {
    const probe = clip.probe || {};
    const total = Math.max(0.2, Number(probe.duration || 10));
    const s = Math.max(0, Number(clip.start_sec ?? 0));
    const e = clip.end_sec != null ? Math.min(total, Number(clip.end_sec)) : total;
    const speed = Number(clip.speed || 1) || 1;
    const activeDur = Math.max(0.1, (e - s) / speed);
    const trk = Math.max(0, Number(clip.track || 0));
    if (clip.timeline_start_sec == null) {
      clip.timeline_start_sec = trk === 0 ? Number(runningBaseSec.toFixed(2)) : 0;
    }
    if (trk === 0) {
      runningBaseSec += activeDur;
    }
    return { clip, idx, s, e, activeDur, trk, startAt: Math.max(0, Number(clip.timeline_start_sec || 0)) };
  });

  const maxEndSec = Math.max(
    10,
    ...clipPlacements.map((p) => p.startAt + p.activeDur + 2)
  );
  const laneWidthPx = Math.max(460, Math.ceil(maxEndSec * pxPerSec));

  const ticks = [];
  for (let sec = 0; sec <= Math.ceil(maxEndSec); sec += 5) {
    ticks.push(
      `<button type="button" style="position:absolute;left:${sec * pxPerSec}px;transform:translateX(-50%);background:none;border:none;padding:0;font-size:0.72rem;color:var(--muted);cursor:pointer;" onclick="seekTimelineSec(${sec})">${sec}s</button>`
    );
  }

  const lanesHtml = Array.from({ length: tracksCount }, (_, tIdx) => {
    const isActiveLane = Number(state.activeTrack || 0) === tIdx;
    const laneClips = clipPlacements
      .filter((p) => p.trk === tIdx)
      .map(({ clip, idx, s, e, activeDur, startAt }) => {
        const sel = idx === state.selectedIdx ? "selected" : "";
        const leftPx = Math.round(startAt * pxPerSec);
        const widthPx = Math.max(130, Math.round(activeDur * pxPerSec));
        const badges = [`<span data-start-badge="${idx}">@${startAt.toFixed(1)}s</span>`, `${activeDur.toFixed(1)}s`];
        if (tIdx > 0) badges.push("PiP");
        if (isCropped(clip.crop)) badges.push("crop");
        if (clip.speed !== 1) badges.push(`${clip.speed}x`);
        if (clip.muted) badges.push("muted");
        const name = (clip.source_path || "").split("/").pop();
        return `
          <div class="tl-clip ${sel}" style="position:absolute;left:${leftPx}px;width:${widthPx}px;top:6px;bottom:6px;touch-action:none;"
               onclick="selectClip(${idx})" onpointerdown="startClipMoveDrag(event, ${idx})">
            <div class="trim-handle start" title="Drag left/right to trim start" onpointerdown="startTrimDrag(event, ${idx}, 'start')">[</div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:4px;">
              <span style="font-size:0.8rem;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">#${idx + 1} ${name}</span>
              <button type="button" class="secondary" style="padding:2px 6px;font-size:0.7rem;" onclick="cycleClipTrack(event, ${idx})" title="Switch track">V${tIdx + 1}⇄</button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;">
              ${badges.map((b) => `<span class="badge">${b}</span>`).join("")}
            </div>
            <div class="trim-handle end" title="Drag left/right to trim end" onpointerdown="startTrimDrag(event, ${idx}, 'end')">]</div>
          </div>
        `;
      })
      .join("");

    return `
      <div style="display:flex;align-items:stretch;gap:8px;margin-bottom:8px;">
        <button type="button" class="${isActiveLane ? "" : "secondary"}"
                style="min-width:54px;padding:6px;font-size:0.78rem;align-self:stretch;"
                onclick="state.activeTrack=${tIdx};renderTimeline();">
          V${tIdx + 1}
        </button>
        <div style="position:relative;flex:1;min-height:76px;width:${laneWidthPx}px;background:var(--bg);border:1px solid ${isActiveLane ? "var(--accent)" : "var(--border)"};border-radius:8px;overflow:visible;">
          ${laneClips}
        </div>
      </div>
    `;
  }).join("");

  const curPlayheadSec = Number((videoPlayer && videoPlayer.currentTime) || 0);
  timelineTrack.innerHTML = `
    <div style="overflow-x:auto;padding-bottom:4px;">
      <div style="position:relative;height:20px;margin-left:62px;margin-bottom:4px;width:${laneWidthPx}px;">
        ${ticks.join("")}
      </div>
      <div style="position:relative;margin-left:62px;width:${laneWidthPx}px;">
        <div id="tlPlayheadLine" style="position:absolute;top:0;bottom:0;left:${Math.round(curPlayheadSec * pxPerSec)}px;width:2px;background:#ef4444;pointer-events:none;z-index:5;"></div>
        ${lanesHtml.replaceAll('style="display:flex;align-items:stretch;gap:8px;margin-bottom:8px;"', 'style="display:flex;align-items:stretch;gap:8px;margin-bottom:8px;margin-left:-62px;"')}
      </div>
    </div>
  `;

  renderInspector();
}

window.selectClip = (idx) => {
  state.selectedIdx = idx;
  renderTimeline();
  loadSelectedClipIntoMonitor();
};

let trimDrag = null;
window.startTrimDrag = (e, idx, edge) => {
  e.stopPropagation();
  const clip = state.clips[idx];
  if (!clip) return;
  state.selectedIdx = idx;
  const maxDur = Math.max(0.2, Number((clip.probe && clip.probe.duration) || 10));
  trimDrag = {
    idx,
    edge,
    startX: e.clientX,
    origStart: Number(clip.start_sec ?? 0),
    origEnd: Number(clip.end_sec ?? maxDur),
    maxDur,
  };
  e.target.setPointerCapture(e.pointerId);
};

window.addEventListener("pointermove", (e) => {
  if (!trimDrag) return;
  const clip = state.clips[trimDrag.idx];
  if (!clip) return;
  const deltaSec = (e.clientX - trimDrag.startX) / 18;
  if (trimDrag.edge === "start") {
    clip.start_sec = Number(
      Math.max(0, Math.min(trimDrag.origEnd - 0.2, trimDrag.origStart + deltaSec)).toFixed(2)
    );
  } else {
    clip.end_sec = Number(
      Math.max(trimDrag.origStart + 0.2, Math.min(trimDrag.maxDur, trimDrag.origEnd + deltaSec)).toFixed(2)
    );
  }
  renderTimeline();
});

window.addEventListener("pointerup", () => {
  if (trimDrag) {
    const clip = state.clips[trimDrag.idx];
    if (clip && videoPlayer.readyState > 0) {
      videoPlayer.currentTime =
        trimDrag.edge === "start" ? Number(clip.start_sec ?? 0) : Math.max(0, Number(clip.end_sec ?? 1) - 0.2);
    }
    trimDrag = null;
  }
});

videoPlayer.addEventListener("timeupdate", () => {
  const cur = videoPlayer.currentTime || 0;
  const dur = videoPlayer.duration || 0;
  if (timecodeLabel) timecodeLabel.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
  const phLine = document.getElementById("tlPlayheadLine");
  if (phLine) phLine.style.left = `${Math.round(cur * 24)}px`;
  const clip = selectedClip();
  if (clip && clip.end_sec != null && cur >= Number(clip.end_sec) && !videoPlayer.paused) {
    videoPlayer.pause();
  }
});

document.getElementById("addClipBtn")?.addEventListener("click", async () => {
  const p = clipPathInput.value.trim();
  if (!p) return;
  await importClipByPath(p, true);
  clipPathInput.value = "";
});

document.getElementById("toggleBrowseBtn")?.addEventListener("click", async () => {
  browserBox.classList.toggle("open");
  if (browserBox.classList.contains("open")) {
    await browseDirectory(clipPathInput.value.trim());
  }
});

document.getElementById("clearCacheBtn")?.addEventListener("click", async () => {
  const res = await apiPost("/api/cache/clear", {});
  if (res.ok) log(`Cleared ${res.removed_files} cached proxy/temp files.`);
});

document.getElementById("setInBtn")?.addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  const t = Number(videoPlayer.currentTime.toFixed(2));
  const endLimit = clip.end_sec != null ? Number(clip.end_sec) - 0.2 : t + 1000;
  clip.start_sec = Math.max(0, Math.min(endLimit, t));
  renderTimeline();
  log(`Set clip #${state.selectedIdx + 1} start to ${clip.start_sec.toFixed(2)}s`);
});

document.getElementById("setOutBtn")?.addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  const t = Number(videoPlayer.currentTime.toFixed(2));
  const startLimit = Number(clip.start_sec ?? 0) + 0.2;
  clip.end_sec = Math.max(startLimit, t);
  renderTimeline();
  log(`Set clip #${state.selectedIdx + 1} end to ${clip.end_sec.toFixed(2)}s`);
});

document.getElementById("cutInPlaceBtn")?.addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  const t = Number(videoPlayer.currentTime.toFixed(2));
  const minT = Number(clip.start_sec ?? 0);
  const maxT = Number(clip.end_sec ?? (clip.probe && clip.probe.duration) ?? 0);
  if (t <= minT + 0.1 || t >= maxT - 0.1) {
    log("Move playhead inside the selected clip before tapping Cut at Playhead.");
    return;
  }
  const rightPart = JSON.parse(JSON.stringify(clip));
  clip.end_sec = t;
  rightPart.start_sec = t;
  rightPart.transition = "none";
  state.clips.splice(state.selectedIdx + 1, 0, rightPart);
  state.selectedIdx += 1;
  renderTimeline();
  loadSelectedClipIntoMonitor();
  log(`Cut clip in place at ${t.toFixed(2)}s → two segments created.`);
});

document.getElementById("toggleCropBtn")?.addEventListener("click", () => {
  state.cropOverlayVisible = !state.cropOverlayVisible;
  updateCropBoxOverlay();
});

const aspectBtn = document.getElementById("toggleAspectBtn");
if (aspectBtn) {
  aspectBtn.addEventListener("click", () => {
    const order = ["auto", "16:9", "9:16"];
    aspectMode = order[(order.indexOf(aspectMode) + 1) % order.length];
    applyMonitorAspect(selectedClip());
  });
}

function syncCropFromSliders() {
  const clip = selectedClip();
  if (!clip) return;
  const x = Number(cropX.value) / 100;
  const y = Number(cropY.value) / 100;
  const w = Math.min(1 - x, Number(cropW.value) / 100);
  const h = Math.min(1 - y, Number(cropH.value) / 100);
  clip.crop = { x, y, w, h };
  state.cropOverlayVisible = true;
  updateCropBoxOverlay();
  renderTimeline();
}

[cropX, cropY, cropW, cropH].forEach((el) => {
  if (el) el.addEventListener("input", syncCropFromSliders);
});

document.getElementById("resetCropBtn")?.addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  clip.crop = { x: 0, y: 0, w: 1, h: 1 };
  syncCropSlidersFromClip(clip);
  renderTimeline();
  updateCropBoxOverlay();
});

inspStart.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.start_sec = inspStart.value === "" ? 0 : Math.max(0, Number(inspStart.value));
    renderTimeline();
  }
});
inspEnd.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    const dur = Number((c.probe && c.probe.duration) || 0);
    c.end_sec = inspEnd.value === "" ? dur : Math.max(Number(c.start_sec ?? 0) + 0.1, Number(inspEnd.value));
    renderTimeline();
  }
});
inspSpeed.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.speed = Math.max(0.25, Math.min(4, Number(inspSpeed.value) || 1));
    renderTimeline();
  }
});
inspVolume.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.volume = Math.max(0, Math.min(2, Number(inspVolume.value) || 1));
    renderTimeline();
  }
});
inspMute.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.muted = inspMute.checked;
    renderTimeline();
  }
});
inspTransition.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.transition = inspTransition.value;
    renderTimeline();
  }
});
inspTransDur.addEventListener("change", () => {
  const c = selectedClip();
  if (c) {
    c.transition_sec = Math.max(0.1, Number(inspTransDur.value) || 0.5);
    renderTimeline();
  }
});

document.getElementById("moveLeftBtn")?.addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i <= 0) return;
  [state.clips[i - 1], state.clips[i]] = [state.clips[i], state.clips[i - 1]];
  state.selectedIdx = i - 1;
  renderTimeline();
});

document.getElementById("moveRightBtn")?.addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i < 0 || i >= state.clips.length - 1) return;
  [state.clips[i + 1], state.clips[i]] = [state.clips[i], state.clips[i + 1]];
  state.selectedIdx = i + 1;
  renderTimeline();
});

document.getElementById("duplicateClipBtn")?.addEventListener("click", () => {
  const i = state.selectedIdx;
  const clip = selectedClip();
  if (i < 0 || !clip) return;
  const copy = JSON.parse(JSON.stringify(clip));
  state.clips.splice(i + 1, 0, copy);
  state.selectedIdx = i + 1;
  renderTimeline();
  loadSelectedClipIntoMonitor();
  log(`Duplicated clip #${i + 1} → #${state.selectedIdx + 1}`);
});

document.getElementById("deleteClipBtn")?.addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i < 0) return;
  state.clips.splice(i, 1);
  state.selectedIdx = Math.min(i, state.clips.length - 1);
  renderTimeline();
  loadSelectedClipIntoMonitor();
});

document.getElementById("stabilizeBtn")?.addEventListener("click", async () => {
  const clip = selectedClip();
  if (!clip) return;
  const shortName = (clip.source_path || "").split("/").pop();
  const clipDur = Math.max(1, Number((clip.probe && clip.probe.duration) || 30));
  const estTotalSec = Math.max(10, Math.round(clipDur * 2.0));

  state.stabStatus = `Stabilizing ${shortName} — Pass 1/2 starting (est. ~${estTotalSec}s total)...`;
  ensureStabStatusEl();
  log(`Running two-pass stabilization on ${shortName} (est. ~${estTotalSec}s)...`);

  const res = await apiPost("/api/stabilize", { path: clip.source_path });
  if (!res.ok) {
    state.stabStatus = `Stabilization error: ${res.error}`;
    ensureStabStatusEl();
    log(`Stabilize error: ${res.error}`);
    return;
  }

  pollJob(
    res.job_id,
    async (err, job) => {
      if (err) {
        const expectedOut = (clip.source_path || "")
          .replace(/^.*\//, "/storage/emulated/0/git/local-cut-studio/exports/")
          .replace(/\.[^.]+$/, "_stabilized.mp4");
        const checkProbe = await apiPost("/api/probe", { path: expectedOut });
        if (checkProbe && checkProbe.ok) {
          state.stabStatus = `Found completed stabilization: ${expectedOut.split("/").pop()}`;
          ensureStabStatusEl();
          log(`Recovered completed stabilization: ${expectedOut}`);
          clip.source_path = expectedOut;
          clip.probe = checkProbe.probe || clip.probe;
          clip.proxy_ready = Boolean(checkProbe.proxy_ready);
          clip.proxy_url = checkProbe.proxy_url;
          renderTimeline();
          loadSelectedClipIntoMonitor();
          return;
        }
        state.stabStatus = `Stabilization interrupted (${err}). If already rendered in exports/, re-select or probe it.`;
        ensureStabStatusEl();
        log(`Stabilize interrupted: ${err}`);
        return;
      }
      const outPath = (job && job.output) || res.output;
      state.stabStatus = `Stabilization complete! Saved: ${(outPath || "").split("/").pop()}`;
      refreshExportsShelf();
      ensureStabStatusEl();
      log(`Stabilization completed: ${outPath}`);
      if (outPath) {
        const probeRes = await apiPost("/api/probe", { path: outPath });
        if (probeRes.ok) {
          clip.source_path = outPath;
          clip.probe = probeRes.probe || clip.probe;
          clip.proxy_ready = Boolean(probeRes.proxy_ready);
          clip.proxy_url = probeRes.proxy_url;
          renderTimeline();
          loadSelectedClipIntoMonitor();
        }
      }
    },
    (job, ticks) => {
      const hasBackendPct = job && typeof job.progress === "number";
      const approxPct = hasBackendPct
        ? Math.min(99, Math.round(job.progress))
        : Math.min(99, Math.round((ticks / estTotalSec) * 100));
      const passLabel = ticks <= estTotalSec * 0.45 ? "Pass 1/2: Motion detect" : "Pass 2/2: Smooth & encode";
      const remPart = ticks < estTotalSec
        ? `~${Math.max(1, estTotalSec - ticks)}s left`
        : `over est. by ${ticks - estTotalSec}s (still ${job.status || "running"})`;
      const detail = job && job.message ? ` — ${job.message}` : "";
      state.stabStatus = `Stabilizing ${shortName} · ${approxPct}% (${passLabel})${detail} · ${ticks}s elapsed, ${remPart}`;
      ensureStabStatusEl();
    }
  );
});

document.getElementById("saveProjectBtn")?.addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ clips: state.clips }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "project.edl.json";
  a.click();
  URL.revokeObjectURL(a.href);
  log("Saved project.edl.json");
});

const loadEdlFile = document.getElementById("loadEdlFile");
document.getElementById("loadProjectBtn")?.addEventListener("click", () => loadEdlFile.click());
loadEdlFile.addEventListener("change", async () => {
  const file = loadEdlFile.files && loadEdlFile.files[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (Array.isArray(parsed.clips)) {
      state.clips = parsed.clips.map((c) => {
        const raw = String(c.source_path || "");
        const norm = raw.replace(/\\/g, "/");
        return { ...c, source_path: norm };
      });
      state.selectedIdx = state.clips.length > 0 ? 0 : -1;
      renderTimeline();
      loadSelectedClipIntoMonitor();
      log(`Loaded ${state.clips.length} clips from ${file.name}`);
    }
  } catch (err) {
    log(`Invalid EDL file: ${err.message}`);
  }
  loadEdlFile.value = "";
});

document.getElementById("exportBtn")?.addEventListener("click", async () => {
  if (state.clips.length === 0) {
    log("Add at least one clip to export.");
    return;
  }
  const [w, h] = document.getElementById("targetResSelect").value.split("x").map(Number);
  const payload = {
    output_name: (document.getElementById("exportNameInput")?.value || "").trim() || "final_edit.mp4",
    target_resolution: [w, h],
    segments: state.clips.map((c) => ({
      source_path: c.source_path,
      start_sec: c.start_sec,
      end_sec: c.end_sec,
      speed: c.speed,
      volume: c.volume,
      muted: c.muted,
      crop: c.crop,
      transition: c.transition,
      transition_sec: c.transition_sec,
    })),
  };
  const res = await apiPost("/api/stitch", payload);
  if (!res.ok) {
    log(`Export error: ${res.error}`);
    return;
  }
  log(`Export started (${res.mode}) -> ${res.output}`);
  const totalSegDur = state.clips.reduce((acc, c) => {
    const s = Number(c.start_sec ?? 0);
    const e = c.end_sec != null ? Number(c.end_sec) : Number((c.probe && c.probe.duration) || 10);
    return acc + Math.max(0.2, (e - s) / (c.speed || 1));
  }, 0);
  const estExportSec = Math.max(5, Math.round(totalSegDur * (res.mode && res.mode.includes("Lossless") ? 0.15 : 1.1)));

  pollJob(
    res.job_id,
    (err, job) => {
      if (err) {
        log(`Export failed: ${err}`);
        return;
      }
      const outFile = (job && job.output) || res.output;
      log(`Export finished! Saved at ${outFile}`);
      refreshExportsShelf();
      if (res.export_url) {
        videoPlayer.src = res.export_url;
        if (previewLabel) previewLabel.textContent = "(previewing final export)";
      }
    },
    (job, ticks) => {
      if (ticks % 5 === 0) {
        const pct = Math.min(99, Math.round((ticks / estExportSec) * 100));
        const rem = Math.max(1, estExportSec - ticks);
        log(`Exporting... ${pct}% (${ticks}s elapsed, ~${rem}s left)`);
      }
    }
  );
});

let dragging = false;
let dragOffset = { x: 0, y: 0 };
cropBox.addEventListener("pointerdown", (e) => {
  const clip = selectedClip();
  if (!clip) return;
  dragging = true;
  const rect = monitorWrap.getBoundingClientRect();
  dragOffset.x = (e.clientX - rect.left) / rect.width - clip.crop.x;
  dragOffset.y = (e.clientY - rect.top) / rect.height - clip.crop.y;
  cropBox.setPointerCapture(e.pointerId);
});
cropBox.addEventListener("pointermove", (e) => {
  if (!dragging) return;
  const clip = selectedClip();
  if (!clip) return;
  const rect = monitorWrap.getBoundingClientRect();
  const nx = Math.max(0, Math.min(1 - clip.crop.w, (e.clientX - rect.left) / rect.width - dragOffset.x));
  const ny = Math.max(0, Math.min(1 - clip.crop.h, (e.clientY - rect.top) / rect.height - dragOffset.y));
  clip.crop.x = Number(nx.toFixed(3));
  clip.crop.y = Number(ny.toFixed(3));
  updateCropBoxOverlay();
  renderInspector();
});
cropBox.addEventListener("pointerup", () => {
  dragging = false;
});

refreshStatus();
renderFootageBin();
renderTimeline();


async function refreshExportsShelf() {
  const shelf = document.getElementById("exportsShelf");
  if (!shelf) return;
  try {
    const res = await apiGet("/api/exports");
    const items = (res && res.ok && Array.isArray(res.files)) ? res.files : [];
    if (!items.length) {
      shelf.innerHTML = '<span class="meta">No rendered files in exports/ yet.</span>';
      return;
    }
    shelf.innerHTML = "";
    for (const item of items) {
      const chip = document.createElement("div");
      chip.className = "export-chip";
      const mb = item.size_bytes ? `${(item.size_bytes / (1024 * 1024)).toFixed(1)} MB` : "";
      const label = document.createElement("span");
      label.textContent = `${item.name}${mb ? ` (${mb})` : ""}`;
      const btn = document.createElement("button");
      btn.className = "secondary";
      btn.textContent = "Add";
      btn.onclick = () => addClipByPath(item.path);
      chip.appendChild(label);
      chip.appendChild(btn);
      shelf.appendChild(chip);
    }
  } catch (err) {
    shelf.innerHTML = `<span class="meta">Could not list exports/: ${err.message}</span>`;
  }
}

document.getElementById("refreshExportsBtn")?.addEventListener("click", refreshExportsShelf);

function isLosslessMasterSelected() {
  const el = document.getElementById("losslessModeCheck");
  return Boolean(el && el.checked);
}

document.getElementById("addTrackBtn")?.addEventListener("click", () => {
  state.trackCount = Math.min(6, Number(state.trackCount || 1) + 1);
  state.activeTrack = state.trackCount - 1;
  syncTrackSelectOptions();
  const clip = selectedClip();
  if (clip) {
    clip.track = state.activeTrack;
    clip.timeline_start_sec = getTrackEndSec(state.activeTrack);
    if (!clip.pip || clip.pip.w >= 0.99) {
      clip.pip = { x: 0.68, y: 0.68, w: 0.28 };
    }
  }
  renderTimeline();
  log(`Added track V${state.trackCount} (active: V${state.activeTrack + 1})`);
});

document.getElementById("inspTrack")?.addEventListener("change", (ev) => {
  const clip = selectedClip();
  if (!clip) return;
  const nextTrack = Math.max(0, Number(ev.target.value || 0));
  state.activeTrack = nextTrack;
  clip.track = nextTrack;
  if (nextTrack > 0 && (!clip.pip || clip.pip.w >= 0.99)) {
    clip.pip = { x: 0.68, y: 0.68, w: 0.28 };
  }
  renderTimeline();
});

document.getElementById("inspOffset")?.addEventListener("change", (ev) => {
  const clip = selectedClip();
  if (!clip) return;
  clip.timeline_start_sec = Math.max(0, Number(ev.target.value || 0));
  renderTimeline();
});

["inspPipW", "inspPipX", "inspPipY"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => {
    const clip = selectedClip();
    if (!clip) return;
    const wPct = Math.max(10, Math.min(100, Number(document.getElementById("inspPipW")?.value || 28)));
    const xPct = Math.max(0, Math.min(90, Number(document.getElementById("inspPipX")?.value || 68)));
    const yPct = Math.max(0, Math.min(90, Number(document.getElementById("inspPipY")?.value || 68)));
    clip.pip = { x: xPct / 100, y: yPct / 100, w: wPct / 100 };
    renderTimeline();
  });
});

syncTrackSelectOptions();

document.querySelectorAll("#pipPresetRow button[data-pip]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const clip = selectedClip();
    if (!clip) return;
    const [x, y, w] = String(btn.dataset.pip || "0.68,0.68,0.28").split(",").map(Number);
    if (Number(clip.track || 0) === 0 && w < 0.99) {
      clip.track = Math.max(1, Number(state.activeTrack || 1));
    }
    clip.pip = { x, y, w };
    renderTimeline();
    log(`Applied PiP preset (${Math.round(x * 100)}%, ${Math.round(y * 100)}%, w=${Math.round(w * 100)}%)`);
  });
});

document.getElementById("alignToPlayheadBtn")?.addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  const cur = Number((videoPlayer && videoPlayer.currentTime) || 0);
  clip.timeline_start_sec = Number(Math.max(0, cur).toFixed(1));
  renderTimeline();
  log(`Aligned clip #${state.selectedIdx + 1} to playhead at ${clip.timeline_start_sec.toFixed(1)}s`);
});

document.getElementById("tlZoomSelect")?.addEventListener("change", (e) => {
  const val = Number(e.target.value || 24);
  state.pxPerSec = Math.max(10, Math.min(80, val));
  renderTimeline();
  log(`Timeline zoom set to ${state.pxPerSec}px/s`);
});

document.querySelectorAll("#cropPresetRow button[data-crop-ar]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const clip = selectedClip();
    if (!clip) return;
    const ar = String(btn.dataset.cropAr || "16:9");
    const [rw, rh] = ar.split(":").map(Number);
    const probe = clip.probe || {};
    const srcW = Math.max(1, Number(probe.width || 1280));
    const srcH = Math.max(1, Number(probe.height || 720));
    const targetRatio = (rw || 16) / (rh || 9);
    const srcRatio = srcW / srcH;
    let wNorm = 1.0;
    let hNorm = 1.0;
    if (srcRatio > targetRatio) {
      wNorm = Math.max(0.1, Math.min(1.0, targetRatio / srcRatio));
      hNorm = 1.0;
    } else {
      wNorm = 1.0;
      hNorm = Math.max(0.1, Math.min(1.0, srcRatio / targetRatio));
    }
    const xNorm = Number(((1.0 - wNorm) / 2).toFixed(3));
    const yNorm = Number(((1.0 - hNorm) / 2).toFixed(3));
    clip.crop = { x: xNorm, y: yNorm, w: Number(wNorm.toFixed(3)), h: Number(hNorm.toFixed(3)) };
    state.cropOverlayVisible = true;
    syncCropSlidersFromClip(clip);
    renderTimeline();
    updateCropBoxOverlay();
    log(`Applied ${ar} centered crop to clip #${state.selectedIdx + 1}`);
  });
});

// Studio Inspector Tabs & Collapsible Media Pool
document.querySelectorAll("#inspTabBar .insp-tab").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => {
    const target = tabBtn.dataset.inspTab;
    document.querySelectorAll("#inspTabBar .insp-tab").forEach((b) => {
      b.classList.toggle("active", b === tabBtn);
    });
    document.querySelectorAll(".insp-pane").forEach((pane) => {
      pane.classList.toggle("active", pane.dataset.inspPane === target);
    });
  });
});

document.getElementById("toggleMediaBinBtn")?.addEventListener("click", (e) => {
  const drawer = document.getElementById("mediaDrawerBody");
  if (!drawer) return;
  drawer.classList.toggle("collapsed");
  e.currentTarget.textContent = drawer.classList.contains("collapsed") ? "▸" : "▾";
});

(function initCropBoxPointerDrag() {
  const box = document.getElementById("cropBox");
  const xInput = document.getElementById("cropX");
  const yInput = document.getElementById("cropY");
  const wInput = document.getElementById("cropW");
  const hInput = document.getElementById("cropH");
  if (!box || !xInput || !yInput || !wInput || !hInput) return;

  let dragState = null;

  box.addEventListener("pointerdown", (ev) => {
    const parent = box.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    ev.preventDefault();
    box.setPointerCapture?.(ev.pointerId);
    dragState = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      rectW: rect.width,
      rectH: rect.height,
      origX: Number(xInput.value || 0),
      origY: Number(yInput.value || 0),
      wPct: Number(wInput.value || 100),
      hPct: Number(hInput.value || 100),
    };
  });

  box.addEventListener("pointermove", (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const dxPct = ((ev.clientX - dragState.startX) / dragState.rectW) * 100;
    const dyPct = ((ev.clientY - dragState.startY) / dragState.rectH) * 100;
    const maxX = Math.max(0, 100 - dragState.wPct);
    const maxY = Math.max(0, 100 - dragState.hPct);
    const nextX = Math.round(Math.max(0, Math.min(maxX, dragState.origX + dxPct)));
    const nextY = Math.round(Math.max(0, Math.min(maxY, dragState.origY + dyPct)));
    xInput.value = String(nextX);
    yInput.value = String(nextY);
    xInput.dispatchEvent(new Event("input", { bubbles: true }));
    yInput.dispatchEvent(new Event("input", { bubbles: true }));
  });

  const endDrag = (ev) => {
    if (!dragState || (ev && ev.pointerId !== dragState.pointerId)) return;
    dragState = null;
  };
  box.addEventListener("pointerup", endDrag);
  box.addEventListener("pointercancel", endDrag);
})();
