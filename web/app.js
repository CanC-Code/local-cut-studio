const state = {
  clips: [],
  activeJobId: null,
  pollTimer: null,
};

const statusBar = document.getElementById("statusBar");
const clipPathInput = document.getElementById("clipPathInput");
const exportNameInput = document.getElementById("exportNameInput");
const timelineList = document.getElementById("timelineList");
const clipCount = document.getElementById("clipCount");
const logBox = document.getElementById("logBox");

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

async function refreshStatus() {
  try {
    const data = await apiGet("/api/status");
    if (!data.ok) {
      statusBar.innerHTML = `<span>Status error: ${data.error}</span>`;
      return;
    }
    statusBar.innerHTML = `
      <span>FFmpeg: <strong>${data.ffmpeg_available ? "Ready" : "Missing"}</strong></span>
      <span>Encoder: <strong>${data.encoder}</strong></span>
      <span>Cache: <code>${data.cache_dir}</code></span>
      <span>Exports: <code>${data.exports_dir}</code></span>
    `;
  } catch (err) {
    statusBar.innerHTML = `<span>Backend unreachable: ${err.message}</span>`;
  }
}

function renderTimeline() {
  clipCount.textContent = String(state.clips.length);
  if (state.clips.length === 0) {
    timelineList.innerHTML = `<div class="meta">No clips on timeline yet.</div>`;
    return;
  }

  timelineList.innerHTML = state.clips
    .map((clip, idx) => {
      const p = clip.probe || {};
      const dims = p.width && p.height ? `${p.width}x${p.height}` : "unknown res";
      const dur = typeof p.duration === "number" ? `${p.duration.toFixed(2)}s` : "";
      const codecs = [p.v_codec, p.a_codec].filter(Boolean).join("/") || "unknown";
      return `
        <div class="clip-card" data-idx="${idx}">
          <div style="flex: 1; min-width: 220px;">
            <div><strong>#${idx + 1}</strong> <code>${clip.source_path}</code></div>
            <div class="meta">${codecs} · ${dims} ${dur ? "· " + dur : ""}</div>
            <div class="row" style="margin-top: 8px; margin-bottom: 0;">
              <label class="meta">Start(s): <input type="number" step="0.1" min="0" value="${clip.start_sec ?? ""}" onchange="updateTrim(${idx}, 'start_sec', this.value)" /></label>
              <label class="meta">End(s): <input type="number" step="0.1" min="0" value="${clip.end_sec ?? ""}" onchange="updateTrim(${idx}, 'end_sec', this.value)" /></label>
            </div>
          </div>
          <div class="row" style="margin: 0;">
            <button class="secondary" onclick="moveClip(${idx}, -1)" ${idx === 0 ? "disabled" : ""}>Up</button>
            <button class="secondary" onclick="moveClip(${idx}, 1)" ${idx === state.clips.length - 1 ? "disabled" : ""}>Down</button>
            <button class="secondary" onclick="stabilizeClip(${idx})">Stabilize</button>
            <button class="danger" onclick="removeClip(${idx})">Delete</button>
          </div>
        </div>
      `;
    })
    .join("");
}

window.updateTrim = (idx, field, val) => {
  const num = val === "" ? null : Number(val);
  state.clips[idx][field] = Number.isFinite(num) ? num : null;
};

window.moveClip = (idx, delta) => {
  const target = idx + delta;
  if (target < 0 || target >= state.clips.length) return;
  const [item] = state.clips.splice(idx, 1);
  state.clips.splice(target, 0, item);
  renderTimeline();
};

window.removeClip = (idx) => {
  const removed = state.clips.splice(idx, 1)[0];
  log(`Removed clip from timeline: ${removed.source_path}`);
  renderTimeline();
};

function startJobPolling(jobId, outputPath) {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.activeJobId = jobId;
  log(`Job ${jobId} queued -> ${outputPath}`);

  state.pollTimer = setInterval(async () => {
    const res = await apiGet(`/api/jobs/${jobId}`);
    if (!res.ok) {
      log(`Job poll error: ${res.error}`);
      clearInterval(state.pollTimer);
      return;
    }
    const job = res.job;
    if (job.status === "completed") {
      clearInterval(state.pollTimer);
      log(`Job ${job.id} (${job.kind}) completed: ${outputPath}`);
    } else if (job.status === "failed") {
      clearInterval(state.pollTimer);
      log(`Job ${job.id} (${job.kind}) failed: ${job.error || "unknown error"}`);
    }
  }, 1000);
}

window.stabilizeClip = async (idx) => {
  const clip = state.clips[idx];
  if (!clip) return;
  log(`Requesting stabilization for ${clip.source_path}...`);
  const res = await apiPost("/api/stabilize", { path: clip.source_path });
  if (!res.ok) {
    log(`Stabilize failed: ${res.error}`);
    return;
  }
  startJobPolling(res.job_id, res.output);
};

document.getElementById("addClipBtn").addEventListener("click", async () => {
  const p = clipPathInput.value.trim();
  if (!p) return;
  const probeRes = await apiPost("/api/probe", { path: p });
  if (!probeRes.ok) {
    log(`Probe failed for ${p}: ${probeRes.error}`);
    return;
  }
  state.clips.push({
    source_path: p,
    start_sec: null,
    end_sec: null,
    stabilize: false,
    speed: 1.0,
    probe: probeRes.probe,
  });
  clipPathInput.value = "";
  renderTimeline();
  log(`Added clip: ${p}`);
});

document.getElementById("stitchBtn").addEventListener("click", async () => {
  if (state.clips.length === 0) {
    log("Add at least one clip before stitching.");
    return;
  }
  const payload = {
    output_name: exportNameInput.value.trim() || "stitched_output.mp4",
    segments: state.clips.map((c) => ({
      source_path: c.source_path,
      start_sec: c.start_sec,
      end_sec: c.end_sec,
      stabilize: c.stabilize,
      speed: c.speed,
    })),
  };
  const res = await apiPost("/api/stitch", payload);
  if (!res.ok) {
    log(`Stitch error: ${res.error}`);
    return;
  }
  startJobPolling(res.job_id, res.output);
});

document.getElementById("clearBtn").addEventListener("click", () => {
  state.clips = [];
  renderTimeline();
  log("Cleared timeline.");
});

refreshStatus();
renderTimeline();
