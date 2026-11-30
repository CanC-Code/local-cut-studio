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
  const portrait = aspectMode === "9:16" || (aspectMode === "auto" && clip && isPortraitProbe(clip.probe));
  if (portrait) {
    monitorWrap.style.aspectRatio = "9 / 16";
    monitorWrap.style.maxWidth = "220px";
  } else {
    monitorWrap.style.aspectRatio = "16 / 9";
    monitorWrap.style.maxWidth = "100%";
  }
}

function loadSelectedClipIntoMonitor() {
  const clip = selectedClip();
  if (!clip) {
    videoPlayer.removeAttribute("src");
    videoPlayer.load();
    previewLabel.textContent = "(no clip selected)";
    updateCropBoxOverlay();
    return;
  }
  if (clip.proxy_ready && clip.proxy_url) {
    if (!videoPlayer.src.endsWith(clip.proxy_url)) {
      videoPlayer.src = clip.proxy_url;
    }
    const tag = clip.probe.width >= 3840 ? "4K -> 480p proxy" : `${clip.probe.height}p -> 480p proxy`;
    previewLabel.textContent = `(${tag})`;
    videoPlayer.onloadedmetadata = () => {
      if (clip.start_sec != null) videoPlayer.currentTime = clip.start_sec;
    };
  } else {
    previewLabel.textContent = "(building 480p proxy...)";
  }
  applyMonitorAspect(clip);
  updateCropBoxOverlay();
}

function renderInspector() {
  modeBadge.textContent = computeExportMode();
  const clip = selectedClip();
  if (!clip) {
    inspectorEmpty.style.display = "block";
    inspectorBody.style.display = "none";
    return;
  }
  inspectorEmpty.style.display = "none";
  inspectorBody.style.display = "block";

  inspFile.textContent = `${clip.source_path} (${clip.probe.width}x${clip.probe.height})`;
  inspStart.value = clip.start_sec ?? 0;
  inspEnd.value = clip.end_sec ?? Number(clip.probe.duration || 0).toFixed(2);
  inspSpeed.value = clip.speed ?? 1.0;
  inspVolume.value = clip.volume ?? 1.0;
  inspMute.checked = Boolean(clip.muted);
  inspTransition.value = clip.transition || "none";
  inspTransDur.value = clip.transition_sec ?? 0.5;

  const c = clip.crop || { x: 0, y: 0, w: 1, h: 1 };
  cropX.value = Math.round(c.x * 100);
  cropY.value = Math.round(c.y * 100);
  cropW.value = Math.round(c.w * 100);
  cropH.value = Math.round(c.h * 100);
}

function renderTimeline() {
  clipCount.textContent = String(state.clips.length);
  if (state.clips.length === 0) {
    timelineTrack.innerHTML = `<div class="meta">Add imported footage to the timeline to cut, trim, stitch, and export.</div>`;
    renderInspector();
    return;
  }

  timelineTrack.innerHTML = state.clips
    .map((clip, idx) => {
      const sel = idx === state.selectedIdx ? "selected" : "";
      const total = Math.max(0.2, Number(clip.probe.duration || 10));
      const s = Math.max(0, Number(clip.start_sec ?? 0));
      const e = Math.min(total, Number(clip.end_sec ?? total));
      const activeDur = Math.max(0.1, e - s);
      const widthPx = Math.max(145, Math.min(460, Math.round(activeDur * 18)));
      const badges = [`${s.toFixed(1)}s–${e.toFixed(1)}s`, `${activeDur.toFixed(1)}s`];
      if (clip.transition && clip.transition !== "none" && idx > 0) badges.push(clip.transition);
      if (isCropped(clip.crop)) badges.push("crop");
      if (clip.speed !== 1) badges.push(`${clip.speed}x`);
      if (clip.muted) badges.push("muted");
      const name = clip.source_path.split("/").pop();
      return `
        <div class="tl-clip ${sel}" style="width: ${widthPx}px;" onclick="selectClip(${idx})">
          <div class="trim-handle start" title="Drag left/right to trim start" onpointerdown="startTrimDrag(event, ${idx}, 'start')">[</div>
          <div style="font-size: 0.82rem; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">
            #${idx + 1} ${name}
          </div>
          <div style="display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px;">
            ${badges.map((b) => `<span class="badge">${b}</span>`).join("")}
          </div>
          <div class="trim-handle end" title="Drag left/right to trim end" onpointerdown="startTrimDrag(event, ${idx}, 'end')">]</div>
        </div>
      `;
    })
    .join("");

  renderInspector();
}

window.selectClip = (idx) => {
  state.selectedIdx = idx;
  renderTimeline();
  loadSelectedClipIntoMonitor();
};

// Direct drag on [ or ] timeline handles to trim start or end point
let trimDrag = null;
window.startTrimDrag = (e, idx, edge) => {
  e.stopPropagation();
  const clip = state.clips[idx];
  if (!clip) return;
  state.selectedIdx = idx;
  trimDrag = {
    idx,
    edge,
    startX: e.clientX,
    origStart: Number(clip.start_sec ?? 0),
    origEnd: Number(clip.end_sec ?? clip.probe.duration ?? 10),
    maxDur: Math.max(0.2, Number(clip.probe.duration || 10)),
  };
  e.target.setPointerCapture(e.pointerId);
};

window.addEventListener("pointermove", (e) => {
  if (!trimDrag) return;
  const clip = state.clips[trimDrag.idx];
  if (!clip) return;
  const deltaSec = (e.clientX - trimDrag.startX) / 18;
  if (trimDrag.edge === "start") {
    clip.start_sec = Number(Math.max(0, Math.min(trimDrag.origEnd - 0.2, trimDrag.origStart + deltaSec)).toFixed(2));
  } else {
    clip.end_sec = Number(Math.max(trimDrag.origStart + 0.2, Math.min(trimDrag.maxDur, trimDrag.origEnd + deltaSec)).toFixed(2));
  }
  renderTimeline();
});

window.addEventListener("pointerup", () => {
  if (trimDrag) {
    const clip = state.clips[trimDrag.idx];
    if (clip && videoPlayer.readyState > 0) {
      videoPlayer.currentTime = trimDrag.edge === "start" ? (clip.start_sec ?? 0) : Math.max(0, (clip.end_sec ?? 1) - 0.2);
    }
    trimDrag = null;
  }
});

videoPlayer.addEventListener("timeupdate", () => {
  const cur = videoPlayer.currentTime || 0;
  const dur = videoPlayer.duration || 0;
  timecodeLabel.textContent = `${cur.toFixed(2)}s / ${dur.toFixed(2)}s`;
  const clip = selectedClip();
  if (clip && clip.end_sec != null && cur >= clip.end_sec && !videoPlayer.paused) {
    videoPlayer.pause();
  }
});

document.getElementById("addClipBtn").addEventListener("click", async () => {
  const p = clipPathInput.value.trim();
  if (!p) return;
  await importClipByPath(p, true);
  clipPathInput.value = "";
});

document.getElementById("toggleBrowseBtn").addEventListener("click", async () => {
  browserBox.classList.toggle("open");
  if (browserBox.classList.contains("open")) {
    await browseDirectory(clipPathInput.value.trim());
  }
});

document.getElementById("clearCacheBtn").addEventListener("click", async () => {
  const res = await apiPost("/api/cache/clear", {});
  if (res.ok) log(`Cleared ${res.removed_files} cached proxy/temp files.`);
});

document.getElementById("setInBtn").addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  clip.start_sec = Number(videoPlayer.currentTime.toFixed(2));
  renderTimeline();
});

document.getElementById("setOutBtn").addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  clip.end_sec = Number(videoPlayer.currentTime.toFixed(2));
  renderTimeline();
});

// Cut clip in place at current playhead into two timeline segments
document.getElementById("cutInPlaceBtn").addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  const t = Number(videoPlayer.currentTime.toFixed(2));
  const minT = Number(clip.start_sec ?? 0);
  const maxT = Number(clip.end_sec ?? clip.probe.duration ?? 0);
  if (t <= minT + 0.1 || t >= maxT - 0.1) {
    log("Move playhead inside the selected clip to cut in place.");
    return;
  }
  const rightPart = JSON.parse(JSON.stringify(clip));
  clip.end_sec = t;
  rightPart.start_sec = t;
  rightPart.transition = "none";
  state.clips.splice(state.selectedIdx + 1, 0, rightPart);
  renderTimeline();
  log(`Cut clip #${state.selectedIdx + 1} in place at ${t.toFixed(2)}s`);
});

document.getElementById("toggleCropBtn").addEventListener("click", () => {
  state.cropOverlayVisible = !state.cropOverlayVisible;
  updateCropBoxOverlay();
});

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

[cropX, cropY, cropW, cropH].forEach((el) => el.addEventListener("input", syncCropFromSliders));

document.getElementById("resetCropBtn").addEventListener("click", () => {
  const clip = selectedClip();
  if (!clip) return;
  clip.crop = { x: 0, y: 0, w: 1, h: 1 };
  renderTimeline();
  updateCropBoxOverlay();
});

inspStart.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.start_sec = inspStart.value === "" ? 0 : Number(inspStart.value); renderTimeline(); }
});
inspEnd.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.end_sec = inspEnd.value === "" ? Number(c.probe.duration) : Number(inspEnd.value); renderTimeline(); }
});
inspSpeed.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.speed = Math.max(0.25, Number(inspSpeed.value) || 1); renderTimeline(); }
});
inspVolume.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.volume = Math.max(0, Math.min(2, Number(inspVolume.value) || 1)); renderTimeline(); }
});
inspMute.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.muted = inspMute.checked; renderTimeline(); }
});
inspTransition.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.transition = inspTransition.value; renderTimeline(); }
});
inspTransDur.addEventListener("change", () => {
  const c = selectedClip();
  if (c) { c.transition_sec = Math.max(0.1, Number(inspTransDur.value) || 0.5); renderTimeline(); }
});

document.getElementById("moveLeftBtn").addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i <= 0) return;
  [state.clips[i - 1], state.clips[i]] = [state.clips[i], state.clips[i - 1]];
  state.selectedIdx = i - 1;
  renderTimeline();
});

document.getElementById("moveRightBtn").addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i < 0 || i >= state.clips.length - 1) return;
  [state.clips[i + 1], state.clips[i]] = [state.clips[i], state.clips[i + 1]];
  state.selectedIdx = i + 1;
  renderTimeline();
});

document.getElementById("deleteClipBtn").addEventListener("click", () => {
  const i = state.selectedIdx;
  if (i < 0) return;
  state.clips.splice(i, 1);
  state.selectedIdx = Math.min(i, state.clips.length - 1);
  renderTimeline();
  loadSelectedClipIntoMonitor();
});

document.getElementById("stabilizeBtn").addEventListener("click", async () => {
  const clip = selectedClip();
  if (!clip) return;
  log(`Running two-pass stabilization on ${clip.source_path.split("/").pop()}...`);
  const res = await apiPost("/api/stabilize", { path: clip.source_path });
  if (!res.ok) {
    log(`Stabilize error: ${res.error}`);
    return;
  }
  pollJob(res.job_id, async (err) => {
    if (err) {
      log(`Stabilize failed: ${err}`);
      return;
    }
    log(`Stabilized file saved: ${res.output}`);
    const probeRes = await apiPost("/api/probe", { path: res.output });
    if (probeRes.ok) {
      clip.source_path = res.output;
      clip.probe = probeRes.probe;
      clip.proxy_ready = Boolean(probeRes.proxy_ready);
      clip.proxy_url = probeRes.proxy_url;
      renderTimeline();
      loadSelectedClipIntoMonitor();
    }
  });
});

document.getElementById("saveProjectBtn").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify({ clips: state.clips }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "project.edl.json";
  a.click();
  URL.revokeObjectURL(a.href);
  log("Saved project.edl.json");
});

const loadEdlFile = document.getElementById("loadEdlFile");
document.getElementById("loadProjectBtn").addEventListener("click", () => loadEdlFile.click());
loadEdlFile.addEventListener("change", async () => {
  const file = loadEdlFile.files && loadEdlFile.files[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    if (Array.isArray(parsed.clips)) {
      state.clips = parsed.clips;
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

document.getElementById("exportBtn").addEventListener("click", async () => {
  if (state.clips.length === 0) {
    log("Add at least one clip to export.");
    return;
  }
  const [w, h] = document.getElementById("targetResSelect").value.split("x").map(Number);
  const payload = {
    output_name: document.getElementById("exportNameInput").value.trim() || "final_edit.mp4",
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
  pollJob(res.job_id, (err) => {
    if (err) {
      log(`Export failed: ${err}`);
      return;
    }
    log(`Export finished! Saved at ${res.output}`);
    if (res.export_url) {
      videoPlayer.src = res.export_url;
      previewLabel.textContent = "(previewing final export)";
    }
  });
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
cropBox.addEventListener("pointerup", () => { dragging = false; });


let aspectMode = "auto";
document.getElementById("toggleAspectBtn").addEventListener("click", () => {
  const order = ["auto", "16:9", "9:16"];
  aspectMode = order[(order.indexOf(aspectMode) + 1) % order.length];
  applyMonitorAspect(selectedClip());
});
void (function _unused() {
  const order = ["auto", "16:9", "9:16"];
  aspectMode = order[(order.indexOf(aspectMode) + 1) % order.length];
  document.getElementById("toggleAspectBtn").textContent = `Aspect: ${aspectMode.toUpperCase()}`;
  if (aspectMode === "16:9") {
    monitorWrap.style.aspectRatio = "16 / 9";
    monitorWrap.style.maxWidth = "100%";
  } else if (aspectMode === "9:16") {
    monitorWrap.style.aspectRatio = "9 / 16";
    monitorWrap.style.maxWidth = "210px";
  } else {
    const clip = selectedClip();
    if (clip && clip.probe && clip.probe.height > clip.probe.width) {
      monitorWrap.style.aspectRatio = "9 / 16";
      monitorWrap.style.maxWidth = "210px";
    } else {
      monitorWrap.style.aspectRatio = "16 / 9";
      monitorWrap.style.maxWidth = "100%";
    }
  }
});

refreshStatus();
renderFootageBin();
renderTimeline();
