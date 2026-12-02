import http.server
import json
import os
import re
import socketserver
import sys
from pathlib import Path
from urllib.parse import unquote, urlparse

from edl_compiler import (
    resolve_cross_platform_path,
    ClipSegment,
    build_filtered_concat_command,
    build_proxy_command,
    build_stabilize_pass1_command,
    build_stabilize_pass2_command,
    build_stream_copy_concat_command,
    can_stream_copy_stitch,
    probe_media,
    proxy_path_for,
)
from hw_profile import detect_encoder_profile, ffmpeg_available, lossless_master_profile
from job_queue import ThermalSafeJobQueue

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
CACHE_DIR = ROOT / ".cache"
PROXIES_DIR = CACHE_DIR / "proxies"
EXPORTS_DIR = ROOT / "exports"
CACHE_DIR.mkdir(parents=True, exist_ok=True)
PROXIES_DIR.mkdir(parents=True, exist_ok=True)
EXPORTS_DIR.mkdir(parents=True, exist_ok=True)

os.environ.setdefault("TMPDIR", str(CACHE_DIR))

PORT = int(os.environ.get("PORT", "8080"))
ENCODER_PROFILE = detect_encoder_profile()
JOB_QUEUE = ThermalSafeJobQueue(CACHE_DIR)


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

    def _stream_video_file(self, file_path: Path) -> None:
        if not file_path.exists() or not file_path.is_file():
            self.send_error(404, "Media not found")
            return

        file_size = file_path.stat().st_size
        range_header = self.headers.get("Range")
        start = 0
        end = file_size - 1
        status = 200

        if range_header:
            match = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
            if match:
                s_str, e_str = match.groups()
                if s_str:
                    start = int(s_str)
                if e_str:
                    end = min(int(e_str), file_size - 1)
                if start > end or start >= file_size:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{file_size}")
                    self.end_headers()
                    return
                status = 206

        length = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", "video/mp4")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
        self.end_headers()

        with file_path.open("rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    try:
                        self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError):
                        return
                except BrokenPipeError:
                    break
                remaining -= len(chunk)

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/browse":
            default_start = str(Path("/storage/emulated/0")) if Path("/storage/emulated/0").exists() else str(ROOT)
            raw_dir = unquote(parsed.query.split("path=", 1)[1].split("&", 1)[0]) if "path=" in parsed.query else default_start
            target = Path(raw_dir)
            if not target.exists() or not target.is_dir():
                target = ROOT
            video_exts = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".3gp"}
            dirs: list[str] = []
            files: list[dict] = []
            try:
                for entry in sorted(target.iterdir(), key=lambda p: p.name.lower()):
                    if entry.name.startswith("."):
                        continue
                    if entry.is_dir():
                        dirs.append(str(entry))
                    elif entry.is_file() and entry.suffix.lower() in video_exts:
                        files.append({"path": str(entry), "name": entry.name, "size_mb": round(entry.stat().st_size / (1024 * 1024), 1)})
            except PermissionError:
                pass
            parent = str(target.parent) if target.parent != target else None
            self._send_json({"ok": True, "current": str(target), "parent": parent, "dirs": dirs, "files": files})
            return

        if path == "/favicon.ico":
            svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#3b82f6"/><polygon points="12,9 24,16 12,23" fill="#fff"/></svg>'
            self.send_response(200)
            self.send_header("Content-Type", "image/svg+xml")
            self.send_header("Content-Length", str(len(svg)))
            self.end_headers()
            self.wfile.write(svg)
            return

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

        if path.startswith("/media/proxy/"):
            name = Path(unquote(path.split("/media/proxy/", 1)[1])).name
            self._stream_video_file(PROXIES_DIR / name)
            return

        if path == "/api/exports":
            items = []
            if EXPORTS_DIR.exists():
                exts = {".mp4", ".mov", ".mkv", ".webm", ".avi"}
                files = [
                    p for p in EXPORTS_DIR.iterdir()
                    if p.is_file() and p.suffix.lower() in exts
                ]
                files.sort(key=lambda p: p.stat().st_mtime, reverse=True)
                for p in files[:25]:
                    st = p.stat()
                    items.append(
                        {
                            "name": p.name,
                            "path": str(p.resolve()),
                            "size_bytes": st.st_size,
                            "mtime": st.st_mtime,
                        }
                    )
            self._send_json({"ok": True, "files": items})
            return

        if path.startswith("/media/export/"):
            name = Path(unquote(path.split("/media/export/", 1)[1])).name
            self._stream_video_file(EXPORTS_DIR / name)
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/upload":
            upload_dir = CACHE_DIR / "uploads"
            upload_dir.mkdir(parents=True, exist_ok=True)
            existing = sorted(
                [p for p in upload_dir.iterdir() if p.is_file()],
                key=lambda p: p.stat().st_mtime,
            )
            for old_f in existing[:-3]:
                try:
                    old_f.unlink()
                except OSError:
                    pass
            raw_name = unquote(self.headers.get("X-Filename", "imported_clip.mp4"))
            safe_name = Path(raw_name).name or "imported_clip.mp4"
            dest = upload_dir / safe_name
            length = int(self.headers.get("Content-Length", "0") or "0")
            remaining = max(0, length)
            with dest.open("wb") as out_f:
                while remaining > 0:
                    chunk = self.rfile.read(min(65536, remaining))
                    if not chunk:
                        break
                    out_f.write(chunk)
                    remaining -= len(chunk)
            self._send_json({"ok": True, "path": str(dest), "name": safe_name})
            return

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
            media_path = resolve_cross_platform_path(raw_path, search_dirs=[EXPORTS_DIR, PROXIES_DIR, CACHE_DIR, Path.cwd()])
            if not raw_path or not media_path.exists():
                self._send_json({"ok": False, "error": "File does not exist"}, status=400)
                return
            try:
                info = probe_media(media_path)
                p_out = proxy_path_for(media_path, PROXIES_DIR)
                if p_out.exists():
                    self._send_json(
                        {
                            "ok": True,
                            "probe": info,
                            "proxy_ready": True,
                            "proxy_url": f"/media/proxy/{p_out.name}",
                        }
                    )
                else:
                    cmd = build_proxy_command(media_path, p_out, ENCODER_PROFILE)
                    proxies_existing = sorted(
                    [p for p in PROXIES_DIR.iterdir() if p.is_file()],
                    key=lambda p: p.stat().st_mtime,
                    )
                    for old_p in proxies_existing[:-1]:
                        try:
                            old_p.unlink()
                        except OSError:
                            pass
                    job = JOB_QUEUE.submit("proxy_480p", cmd, cwd=CACHE_DIR)
                    self._send_json(
                        {
                            "ok": True,
                            "probe": info,
                            "proxy_ready": False,
                            "proxy_job_id": job.id,
                            "proxy_url": f"/media/proxy/{p_out.name}",
                        }
                    )
            except Exception as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=500)
            return

        if path == "/api/stitch":
            raw_segments = body.get("segments", [])
            output_name = Path(body.get("output_name", "stitched_output.mp4")).name
            if not output_name.endswith(".mp4"):
                output_name += ".mp4"
            out_path = EXPORTS_DIR / output_name
            target_res = body.get("target_resolution", [1920, 1080])
            res_tuple = (int(target_res[0]), int(target_res[1]))

            segments: list[ClipSegment] = []
            probes: list[dict] = []
            for item in raw_segments:
                src = resolve_cross_platform_path(item.get("source_path", ""), search_dirs=[EXPORTS_DIR, PROXIES_DIR, CACHE_DIR, Path.cwd()])
                if not src.exists():
                    self._send_json({"ok": False, "error": f"Missing clip: {src}"}, status=400)
                    return
                seg = ClipSegment(
                    source_path=src,
                    start_sec=item.get("start_sec"),
                    end_sec=item.get("end_sec"),
                    stabilize=bool(item.get("stabilize", False)),
                    speed=float(item.get("speed", 1.0)),
                    crop=item.get("crop"),
                    transition=str(item.get("transition", "none")),
                    transition_sec=float(item.get("transition_sec", 0.5)),
                    volume=float(item.get("volume", 1.0)),
                    muted=bool(item.get("muted", False)),
                    track=int(item.get("track", 0) or 0),
                    timeline_start_sec=item.get("timeline_start_sec"),
                    pip=item.get("pip"),
                )
                segments.append(seg)
                probes.append(probe_media(src))

            if can_stream_copy_stitch(segments, probes):
                concat_list = CACHE_DIR / "concat_list.txt"
                cmd = build_stream_copy_concat_command(segments, concat_list, out_path)
                job = JOB_QUEUE.submit("lossless_stitch", cmd, cwd=CACHE_DIR)
                self._send_json(
                    {
                        "ok": True,
                        "mode": "lossless_copy",
                        "job_id": job.id,
                        "output": str(out_path),
                        "export_url": f"/media/export/{out_path.name}",
                    }
                )
                return

            active_profile = lossless_master_profile() if bool(body.get("lossless", False)) else ENCODER_PROFILE
            cmd = build_filtered_concat_command(segments, probes, out_path, active_profile, target_resolution=res_tuple)
            job = JOB_QUEUE.submit("filtered_stitch", cmd, cwd=CACHE_DIR)
            self._send_json(
                {
                    "ok": True,
                    "mode": "filtered_encode",
                    "encoder": active_profile.name,
                    "job_id": job.id,
                    "output": str(out_path),
                    "export_url": f"/media/export/{out_path.name}",
                }
            )
            return

        if path == "/api/stabilize":
            raw_path = body.get("path", "")
            src = resolve_cross_platform_path(raw_path, search_dirs=[EXPORTS_DIR, PROXIES_DIR, CACHE_DIR, Path.cwd()])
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
            stab_profile = lossless_master_profile() if bool(body.get("lossless", False)) else ENCODER_PROFILE
            cmd2 = build_stabilize_pass2_command(src, trf_path, out_path, stab_profile, smoothing=smoothing)
            runner_code = (
                "import json, os, subprocess, sys\n"
                f"cmds = {json.dumps([cmd1, cmd2])}\n"
                f"trf_file = {json.dumps(str(trf_path))}\n"
                "try:\n"
                "    for c in cmds:\n"
                "        r = subprocess.run(c, capture_output=True, text=True, encoding='utf-8', errors='replace')\n"
                "        if r.returncode != 0:\n"
                "            err = (r.stderr or '').strip().splitlines()\n"
                "            raise RuntimeError(err[-1] if err else f'exit {r.returncode}')\n"
                "finally:\n"
                "    if os.path.exists(trf_file):\n"
                "        os.remove(trf_file)\n"
            )
            chained_cmd = [sys.executable, "-c", runner_code]
            job = JOB_QUEUE.submit("stabilize_two_pass", chained_cmd, cwd=CACHE_DIR)
            self._send_json(
                {
                    "ok": True,
                    "job_id": job.id,
                    "output": str(out_path),
                    "export_url": f"/media/export/{out_path.name}",
                    "encoder": stab_profile.name,
                }
            )
            return

        if path == "/api/cache/clear":
            removed = 0
            for sub in (PROXIES_DIR, CACHE_DIR / "uploads", CACHE_DIR):
                for item in sub.iterdir():
                    if item.is_file():
                        item.unlink(missing_ok=True)
                        removed += 1
            self._send_json({"ok": True, "removed_files": removed})
            return


        self._send_json({"ok": False, "error": "Unknown endpoint"}, status=404)


class ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


if __name__ == "__main__":
    with ThreadingTCPServer(("127.0.0.1", PORT), StudioHandler) as httpd:
        print(f"Serving local-cut-studio at http://127.0.0.1:{PORT} (encoder: {ENCODER_PROFILE.name})")
        httpd.serve_forever()
