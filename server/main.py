import http.server
import json
import os
import socketserver
from pathlib import Path
from urllib.parse import urlparse

from edl_compiler import (
    ClipSegment,
    build_stabilize_pass1_command,
    build_stabilize_pass2_command,
    build_filtered_concat_command,
    build_stream_copy_concat_command,
    can_stream_copy_stitch,
    probe_media,
)
from hw_profile import detect_encoder_profile, ffmpeg_available
from job_queue import ThermalSafeJobQueue

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
CACHE_DIR = ROOT / ".cache"
EXPORTS_DIR = ROOT / "exports"
CACHE_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

os.environ.setdefault("TMPDIR", str(CACHE_DIR))

PORT = int(os.environ.get("PORT", "8080"))
ENCODER_PROFILE = detect_encoder_profile()
JOB_QUEUE = ThermalSafeJobQueue(CACHE_DIR)


def _is_within_root(target: Path) -> bool:
    try:
        target.resolve().relative_to(ROOT.resolve())
        return True
    except ValueError:
        return False


class StudioHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(WEB_DIR), **kwargs)

    def _send_json(self, payload: dict, status: int = 200) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/status":
            self._send_json(
                {
                    "ok": True,
                    "ffmpeg_available": ffmpeg_available(),
                    "encoder": ENCODER_PROFILE.name,
                    "cache_dir": str(CACHE_DIR),
                    "exports_dir": str(EXPORTS_DIR),
                }
            )
            return

        if path.startswith("/api/jobs/"):
            job_id = path.split("/api/jobs/", 1)[1].strip("/")
            job = JOB_QUEUE.get(job_id)
            if not job:
                self._send_json({"ok": False, "error": "Job not found"}, status=404)
                return
            self._send_json(
                {
                    "ok": True,
                    "job": {
                        "id": job.id,
                        "kind": job.kind,
                        "status": job.status,
                        "error": job.error,
                    },
                }
            )
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if not ffmpeg_available():
            self._send_json({"ok": False, "error": "ffmpeg/ffprobe not found in PATH"}, status=400)
            return

        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json({"ok": False, "error": f"Invalid JSON: {exc}"}, status=400)
            return

        if path == "/api/probe":
            raw_path = body.get("path", "")
            media_path = Path(raw_path)
            if not raw_path or not media_path.exists():
                self._send_json({"ok": False, "error": "File does not exist"}, status=400)
                return
            try:
                info = probe_media(media_path)
                self._send_json({"ok": True, "probe": info})
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if path == "/api/stitch":
            raw_segments = body.get("segments", [])
            output_name = Path(body.get("output_name", "stitched_output.mp4")).name
            if not output_name.endswith(".mp4"):
                output_name += ".mp4"
            out_path = EXPORTS_DIR / output_name

            segments: list[ClipSegment] = []
            probes: list[dict] = []
            for item in raw_segments:
                src = Path(item.get("source_path", ""))
                if not src.exists():
                    self._send_json({"ok": False, "error": f"Missing clip: {src}"}, status=400)
                    return
                seg = ClipSegment(
                    source_path=src,
                    start_sec=item.get("start_sec"),
                    end_sec=item.get("end_sec"),
                    stabilize=bool(item.get("stabilize", False)),
                    speed=float(item.get("speed", 1.0)),
                )
                segments.append(seg)
                probes.append(probe_media(src))

            if can_stream_copy_stitch(segments, probes):
                concat_list = CACHE_DIR / "concat_list.txt"
                cmd = build_stream_copy_concat_command(segments, concat_list, out_path)
                job = JOB_QUEUE.submit("lossless_stitch", cmd, cwd=CACHE_DIR)
                self._send_json({"ok": True, "mode": "lossless_copy", "job_id": job.id, "output": str(out_path)})
                return

            cmd = build_filtered_concat_command(segments, probes, out_path, ENCODER_PROFILE)
            job = JOB_QUEUE.submit("filtered_stitch", cmd, cwd=CACHE_DIR)
            self._send_json(
                {
                    "ok": True,
                    "mode": "filtered_encode",
                    "encoder": ENCODER_PROFILE.name,
                    "job_id": job.id,
                    "output": str(out_path),
                }
            )
            return

        if path == "/api/stabilize":
            raw_path = body.get("path", "")
            src = Path(raw_path)
            if not raw_path or not src.exists():
                self._send_json({"ok": False, "error": "Source video not found"}, status=400)
                return

            shakiness = int(body.get("shakiness", 5))
            accuracy = int(body.get("accuracy", 10))
            smoothing = int(body.get("smoothing", 10))

            stem = src.stem
            trf_path = CACHE_DIR / f"{stem}_transforms.trf"
            out_path = EXPORTS_DIR / f"{stem}_stabilized.mp4"

            cmd1 = build_stabilize_pass1_command(src, trf_path, shakiness=shakiness, accuracy=accuracy)
            cmd2 = build_stabilize_pass2_command(src, trf_path, out_path, ENCODER_PROFILE, smoothing=smoothing)
            chained_cmd = [
                "sh",
                "-c",
                f"{' '.join(json.dumps(x) for x in cmd1)} && {' '.join(json.dumps(x) for x in cmd2)}",
            ]
            job = JOB_QUEUE.submit("stabilize_two_pass", chained_cmd, cwd=CACHE_DIR)
            self._send_json({"ok": True, "job_id": job.id, "output": str(out_path), "encoder": ENCODER_PROFILE.name})
            return

        self._send_json({"ok": False, "error": "Unknown endpoint"}, status=404)


if __name__ == "__main__":
    with socketserver.TCPServer(("127.0.0.1", PORT), StudioHandler) as httpd:
        print(f"Serving local-cut-studio at http://127.0.0.1:{PORT} (encoder: {ENCODER_PROFILE.name})")
        httpd.serve_forever()
