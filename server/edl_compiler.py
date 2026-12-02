import hashlib
import json
import subprocess
from dataclasses import dataclass
from pathlib import Path

from hw_profile import EncoderProfile


@dataclass
class ClipSegment:
    source_path: Path
    start_sec: float | None = None
    end_sec: float | None = None
    stabilize: bool = False
    speed: float = 1.0
    crop: dict | None = None  # {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0} normalized 0..1
    transition: str = "none"  # none, fade, wipeleft, wiperight, slideleft, dissolve
    transition_sec: float = 0.5
    volume: float = 1.0
    muted: bool = False
    track: int = 0
    timeline_start_sec: float | None = None
    pip: dict | None = None  # {"x": 0.68, "y": 0.68, "w": 0.28} normalized 0..1


def probe_media(path: Path) -> dict:
    cmd = [
        "ffprobe",
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True)
    data = json.loads(res.stdout)
    video = next((s for s in data.get("streams", []) if s.get("codec_type") == "video"), {})
    audio = next((s for s in data.get("streams", []) if s.get("codec_type") == "audio"), {})
    return {
        "v_codec": video.get("codec_name"),
        "a_codec": audio.get("codec_name"),
        "width": int(video.get("width") or 0),
        "height": int(video.get("height") or 0),
        "r_frame_rate": video.get("r_frame_rate") or "30/1",
        "duration": float(data.get("format", {}).get("duration", 0.0) or 0.0),
    }


def proxy_path_for(source_path: Path, proxies_dir: Path) -> Path:
    stat = source_path.stat()
    key = f"{source_path.resolve()}:{stat.st_size}:{int(stat.st_mtime)}".encode("utf-8")
    digest = hashlib.sha256(key).hexdigest()[:16]
    return proxies_dir / f"{source_path.stem}_{digest}_480p.mp4"


def build_proxy_command(source_path: Path, proxy_out: Path, profile: EncoderProfile) -> list[str]:
    # Lightweight 480p proxy for zero-freeze scrubbing of 1080p/4K sources on 8 GB RAM
    if profile.name in ("h264_qsv", "hevc_qsv"):
        enc = ["-c:v", "h264_qsv", "-global_quality", "26", "-preset", "veryfast"]
    elif profile.name == "h264_videotoolbox":
        enc = ["-c:v", "h264_videotoolbox", "-q:v", "55"]
    elif profile.name == "h264_nvenc":
        enc = ["-c:v", "h264_nvenc", "-cq", "26", "-preset", "p2"]
    else:
        enc = ["-c:v", "libx264", "-crf", "26", "-preset", "ultrafast", "-threads", "2"]

    return [
        "ffmpeg",
        "-y",
        *profile.hwaccel_args,
        "-i",
        str(source_path),
        "-vf",
        "scale=-2:480,format=yuv420p",
        *enc,
        "-c:a",
        "aac",
        "-b:a",
        "96k",
        "-movflags",
        "+faststart",
        str(proxy_out),
    ]


def resolve_cross_platform_path(raw_path: str, search_dirs: list[Path] | None = None) -> Path:
    cleaned = (raw_path or "").strip().replace("\\", "/")
    candidate = Path(cleaned)
    if candidate.exists():
        return candidate.resolve()

    base_name = Path(cleaned).name
    if base_name and search_dirs:
        for d in search_dirs:
            if d and d.exists():
                direct = d / base_name
                if direct.exists():
                    return direct.resolve()
                for found in d.rglob(base_name):
                    if found.is_file():
                        return found.resolve()

    return candidate


def normalize_crop(crop: dict | None) -> dict:
    if not crop:
        return {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}
    w = max(0.05, min(1.0, float(crop.get("w", 1.0))))
    h = max(0.05, min(1.0, float(crop.get("h", 1.0))))
    x = max(0.0, min(1.0 - w, float(crop.get("x", 0.0))))
    y = max(0.0, min(1.0 - h, float(crop.get("y", 0.0))))
    return {"x": round(x, 4), "y": round(y, 4), "w": round(w, 4), "h": round(h, 4)}


def _has_active_crop(crop: dict | None) -> bool:
    if not crop:
        return False
    x = float(crop.get("x", 0.0))
    y = float(crop.get("y", 0.0))
    w = float(crop.get("w", 1.0))
    h = float(crop.get("h", 1.0))
    return abs(x) > 1e-4 or abs(y) > 1e-4 or abs(w - 1.0) > 1e-4 or abs(h - 1.0) > 1e-4


def can_stream_copy_stitch(segments: list[ClipSegment], probes: list[dict]) -> bool:
    """True only when every segment avoids pixel/time/transition filters and shares stream properties."""
    if not segments or len(segments) != len(probes):
        return False

    for idx, seg in enumerate(segments):
        if (
            int(getattr(seg, "track", 0) or 0) > 0
            or seg.stabilize
            or abs(seg.speed - 1.0) > 1e-6
            or _has_active_crop(seg.crop)
            or seg.muted
            or abs((seg.volume if seg.volume is not None else 1.0) - 1.0) > 1e-4
        ):
            return False
        if idx > 0 and seg.transition and seg.transition != "none":
            return False

    base = probes[0]
    if not base.get("v_codec"):
        return False

    for info in probes[1:]:
        if (
            info.get("v_codec") != base.get("v_codec")
            or info.get("a_codec") != base.get("a_codec")
            or info.get("width") != base.get("width")
            or info.get("height") != base.get("height")
            or info.get("r_frame_rate") != base.get("r_frame_rate")
        ):
            return False

    return True


def build_stream_copy_concat_command(
    segments: list[ClipSegment],
    concat_list_path: Path,
    output_path: Path,
) -> list[str]:
    lines: list[str] = []
    for seg in segments:
        escaped = str(seg.source_path.resolve()).replace("'", "'\\''")
        lines.append(f"file '{escaped}'")
        if seg.start_sec is not None:
            lines.append(f"inpoint {seg.start_sec:.3f}")
        if seg.end_sec is not None:
            lines.append(f"outpoint {seg.end_sec:.3f}")

    concat_list_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return [
        "ffmpeg",
        "-y",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        str(concat_list_path),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        str(output_path),
    ]


def _effective_duration(seg: ClipSegment, probe: dict) -> float:
    total = float(probe.get("duration") or 0.0)
    start = float(seg.start_sec) if seg.start_sec is not None else 0.0
    end = float(seg.end_sec) if seg.end_sec is not None else total
    raw = max(0.1, end - start)
    speed = seg.speed if seg.speed and seg.speed > 0 else 1.0
    return raw / speed


def build_filtered_concat_command(
    segments: list[ClipSegment],
    probes: list[dict],
    output_path: Path,
    profile: EncoderProfile,
    target_resolution: tuple[int, int] = (1920, 1080),
) -> list[str]:
    """Compiles crop, speed, scaling (e.g., 4K -> 1080p), and xfade transitions."""
    target_w, target_h = target_resolution
    fps = probes[0].get("r_frame_rate") or "30/1"

    cmd: list[str] = ["ffmpeg", "-y", *profile.hwaccel_args]
    for seg in segments:
        if seg.start_sec is not None:
            cmd.extend(["-ss", f"{seg.start_sec:.3f}"])
        if seg.end_sec is not None:
            cmd.extend(["-to", f"{seg.end_sec:.3f}"])
        cmd.extend(["-i", str(seg.source_path)])

    filters: list[str] = []
    has_audio = all(bool(p.get("a_codec")) for p in probes)
    durations: list[float] = []

    for idx, (seg, prb) in enumerate(zip(segments, probes)):
        speed = seg.speed if seg.speed and seg.speed > 0 else 1.0
        durations.append(_effective_duration(seg, prb))

        v_steps = [f"fps={fps}"]
        if _has_active_crop(seg.crop):
            cw = max(0.05, min(1.0, float(seg.crop.get("w", 1.0))))
            ch = max(0.05, min(1.0, float(seg.crop.get("h", 1.0))))
            cx = max(0.0, min(1.0 - cw, float(seg.crop.get("x", 0.0))))
            cy = max(0.0, min(1.0 - ch, float(seg.crop.get("y", 0.0))))
            v_steps.append(f"crop=trunc(iw*{cw:.4f}/2)*2:trunc(ih*{ch:.4f}/2)*2:trunc(iw*{cx:.4f}/2)*2:trunc(ih*{cy:.4f}/2)*2")

        v_steps.extend(
            [
                f"scale={target_w}:{target_h}:force_original_aspect_ratio=decrease",
                f"pad={target_w}:{target_h}:(ow-iw)/2:(oh-ih)/2",
                "setsar=1",
                f"setpts={1.0 / speed:.6f}*PTS" if abs(speed - 1.0) > 1e-6 else "setpts=PTS-STARTPTS",
            ]
        )
        filters.append(f"[{idx}:v]{','.join(v_steps)}[v{idx}]")

        if has_audio:
            vol = 0.0 if seg.muted else max(0.0, float(seg.volume if seg.volume is not None else 1.0))
            a_steps: list[str] = []
            if abs(vol - 1.0) > 1e-4:
                a_steps.append(f"volume={vol:.3f}")
            if abs(speed - 1.0) > 1e-6:
                rem = speed
                while rem > 2.0:
                    a_steps.append("atempo=2.0")
                    rem /= 2.0
                while rem < 0.5:
                    a_steps.append("atempo=0.5")
                    rem /= 0.5
                a_steps.append(f"atempo={rem:.6f}")
            a_steps.append("asetpts=PTS-STARTPTS")
            filters.append(f"[{idx}:a]{','.join(a_steps)}[a{idx}]")

    cur_v = "[v0]"
    cur_a = "[a0]"
    timeline_cursor = durations[0]

    for idx in range(1, len(segments)):
        seg = segments[idx]
        trans = seg.transition if seg.transition and seg.transition != "none" else "none"
        tdur = min(float(seg.transition_sec or 0.5), durations[idx - 1] * 0.45, durations[idx] * 0.45)

        if trans != "none" and tdur >= 0.05:
            offset = max(0.0, timeline_cursor - tdur)
            next_v = f"[vx{idx}]"
            filters.append(f"{cur_v}[v{idx}]xfade=transition={trans}:duration={tdur:.3f}:offset={offset:.3f}{next_v}")
            cur_v = next_v

            if has_audio:
                next_a = f"[ax{idx}]"
                filters.append(f"{cur_a}[a{idx}]acrossfade=d={tdur:.3f}{next_a}")
                cur_a = next_a

            timeline_cursor += durations[idx] - tdur
        else:
            next_v = f"[vc{idx}]"
            if has_audio:
                next_a = f"[ac{idx}]"
                filters.append(f"{cur_v}{cur_a}[v{idx}][a{idx}]concat=n=2:v=1:a=1{next_v}{next_a}")
                cur_a = next_a
            else:
                filters.append(f"{cur_v}[v{idx}]concat=n=2:v=1:a=0{next_v}")
            cur_v = next_v
            timeline_cursor += durations[idx]

    # Overlay upper tracks (track > 0) onto base track (track == 0) in ascending track order
    overlay_indices = sorted(
        [i for i, s in enumerate(segments) if int(getattr(s, "track", 0) or 0) > 0],
        key=lambda i: (int(getattr(segments[i], "track", 1) or 1), float(getattr(segments[i], "timeline_start_sec", 0.0) or 0.0)),
    )
    if overlay_indices:
        # Rebuild base chain using only track == 0 clips
        base_indices = [i for i, s in enumerate(segments) if int(getattr(s, "track", 0) or 0) == 0]
        if base_indices:
            b0 = base_indices[0]
            cur_v = f"[v{b0}]"
            cur_a = f"[a{b0}]"
            b_cursor = durations[b0]
            for pos in range(1, len(base_indices)):
                idx = base_indices[pos]
                seg = segments[idx]
                trans = seg.transition if seg.transition and seg.transition != "none" else "none"
                tdur = min(float(seg.transition_sec or 0.5), durations[base_indices[pos - 1]] * 0.45, durations[idx] * 0.45)
                if trans != "none" and tdur >= 0.05:
                    offset = max(0.0, b_cursor - tdur)
                    nv = f"[vbx{idx}]"
                    filters.append(f"{cur_v}[v{idx}]xfade=transition={trans}:duration={tdur:.3f}:offset={offset:.3f}{nv}")
                    cur_v = nv
                    if has_audio:
                        na = f"[abx{idx}]"
                        filters.append(f"{cur_a}[a{idx}]acrossfade=d={tdur:.3f}{na}")
                        cur_a = na
                    b_cursor += durations[idx] - tdur
                else:
                    nv = f"[vbc{idx}]"
                    if has_audio:
                        na = f"[abc{idx}]"
                        filters.append(f"{cur_v}{cur_a}[v{idx}][a{idx}]concat=n=2:v=1:a=1{nv}{na}")
                        cur_a = na
                    else:
                        filters.append(f"{cur_v}[v{idx}]concat=n=2:v=1:a=0{nv}")
                    cur_v = nv
                    b_cursor += durations[idx]

        audio_mix_pads = [cur_a] if has_audio else []
        for idx in overlay_indices:
            seg = segments[idx]
            pip = seg.pip or {"x": 0.68, "y": 0.68, "w": 0.28}
            pw = max(0.1, min(1.0, float(pip.get("w", 0.28))))
            px = max(0.0, min(0.95, float(pip.get("x", 0.68))))
            py = max(0.0, min(0.95, float(pip.get("y", 0.68))))
            t_off = max(0.0, float(seg.timeline_start_sec if seg.timeline_start_sec is not None else 0.0))
            ovr_scaled = f"[ovrs{idx}]"
            ovr_out = f"[ovro{idx}]"
            filters.append(
                f"[v{idx}]scale=trunc({target_w}*{pw:.4f}/2)*2:-2,setsar=1,"
                f"setpts=PTS-STARTPTS+{t_off:.3f}/TB{ovr_scaled}"
            )
            filters.append(
                f"{cur_v}{ovr_scaled}overlay=x=trunc({target_w}*{px:.4f}):y=trunc({target_h}*{py:.4f}):"
                f"enable='gte(t,{t_off:.3f})':eof_action=pass{ovr_out}"
            )
            cur_v = ovr_out
            if has_audio and not seg.muted:
                delay_ms = int(round(t_off * 1000))
                ap = f"[ovra{idx}]"
                filters.append(f"[a{idx}]adelay={delay_ms}|{delay_ms}{ap}")
                audio_mix_pads.append(ap)

        if has_audio and len(audio_mix_pads) > 1:
            mixed = "[amixed]"
            filters.append(f"{''.join(audio_mix_pads)}amix=inputs={len(audio_mix_pads)}:duration=first:normalize=0{mixed}")
            cur_a = mixed

    if profile.name in ("libx264_thermal_safe", "libx264_lossless"):
        filters.append(f"{cur_v}format=yuv420p[vout]")
        cur_v = "[vout]"

    map_args = ["-map", cur_v]
    if has_audio:
        map_args.extend(["-map", cur_a, "-c:a", "aac", "-b:a", "192k"])

    cmd.extend(
        [
            "-filter_complex",
            ";".join(filters),
            *map_args,
            *profile.video_args,
            "-movflags",
            "+faststart",
            str(output_path),
        ]
    )
    return cmd


def _escape_filter_path(path: Path) -> str:
    return str(path.resolve()).replace("\\", "/").replace(":", "\\:")


def build_stabilize_pass1_command(
    input_path: Path,
    transforms_path: Path,
    shakiness: int = 5,
    accuracy: int = 10,
) -> list[str]:
    esc = _escape_filter_path(transforms_path)
    return [
        "ffmpeg",
        "-y",
        "-i",
        str(input_path),
        "-vf",
        f"vidstabdetect=shakiness={shakiness}:accuracy={accuracy}:result='{esc}'",
        "-threads",
        "2",
        "-f",
        "null",
        "-",
    ]


def build_stabilize_pass2_command(
    input_path: Path,
    transforms_path: Path,
    output_path: Path,
    profile: EncoderProfile,
    smoothing: int = 10,
) -> list[str]:
    esc = _escape_filter_path(transforms_path)
    vf = f"vidstabtransform=input='{esc}':smoothing={smoothing}:optzoom=1:interpol=bicubic"
    if profile.name == "libx264_thermal_safe":
        vf += ",format=yuv420p"
    return [
        "ffmpeg",
        "-y",
        *profile.hwaccel_args,
        "-i",
        str(input_path),
        "-vf",
        vf,
        *profile.video_args,
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        str(output_path),
    ]
