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
        "width": video.get("width"),
        "height": video.get("height"),
        "r_frame_rate": video.get("r_frame_rate"),
        "duration": float(data.get("format", {}).get("duration", 0.0) or 0.0),
    }


def can_stream_copy_stitch(segments: list[ClipSegment], probes: list[dict]) -> bool:
    """True only when every segment avoids pixel/time filters and shares stream properties."""
    if not segments or len(segments) != len(probes):
        return False

    for seg in segments:
        if seg.stabilize or abs(seg.speed - 1.0) > 1e-6:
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
        str(output_path),
    ]


def build_stabilize_pass1_command(
    input_path: Path,
    transforms_path: Path,
    shakiness: int = 5,
    accuracy: int = 10,
) -> list[str]:
    return [
        "ffmpeg",
        "-y",
        "-i",
        str(input_path),
        "-vf",
        f"vidstabdetect=shakiness={shakiness}:accuracy={accuracy}:result='{transforms_path}'",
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
    vf = f"vidstabtransform=input='{transforms_path}':smoothing={smoothing}:optzoom=1:interpol=bicubic"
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
        str(output_path),
    ]
