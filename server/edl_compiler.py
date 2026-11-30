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


def build_filtered_concat_command(
    segments: list[ClipSegment],
    probes: list[dict],
    output_path: Path,
    profile: EncoderProfile,
) -> list[str]:
    """Fallback filtergraph stitch for mixed streams or speed changes using hardware/thermal-safe encode."""
    base = probes[0]
    target_w = int(base.get("width") or 1280)
    target_h = int(base.get("height") or 720)
    fps = base.get("r_frame_rate") or "30/1"

    cmd: list[str] = ["ffmpeg", "-y", *profile.hwaccel_args]
    for seg in segments:
        if seg.start_sec is not None:
            cmd.extend(["-ss", f"{seg.start_sec:.3f}"])
        if seg.end_sec is not None:
            cmd.extend(["-to", f"{seg.end_sec:.3f}"])
        cmd.extend(["-i", str(seg.source_path)])

    filters: list[str] = []
    concat_inputs: list[str] = []
    has_audio = all(bool(p.get("a_codec")) for p in probes)

    for idx, seg in enumerate(segments):
        speed = seg.speed if seg.speed and seg.speed > 0 else 1.0
        v_chain = [
            f"[{idx}:v]",
            f"fps={fps}",
            f"scale={target_w}:{target_h}:force_original_aspect_ratio=decrease",
            f"pad={target_w}:{target_h}:(ow-iw)/2:(oh-ih)/2",
            "setsar=1",
        ]
        if abs(speed - 1.0) > 1e-6:
            v_chain.append(f"setpts={1.0 / speed:.6f}*PTS")
        else:
            v_chain.append("setpts=PTS-STARTPTS")
        v_label = f"v{idx}"
        filters.append(f"{v_chain[0]}{','.join(v_chain[1:])}[{v_label}]")

        if has_audio:
            a_chain = [f"[{idx}:a]"]
            if abs(speed - 1.0) > 1e-6:
                rem = speed
                atempo_parts: list[str] = []
                while rem > 2.0:
                    atempo_parts.append("atempo=2.0")
                    rem /= 2.0
                while rem < 0.5:
                    atempo_parts.append("atempo=0.5")
                    rem /= 0.5
                atempo_parts.append(f"atempo={rem:.6f}")
                a_chain.extend(atempo_parts)
            a_chain.append("asetpts=PTS-STARTPTS")
            a_label = f"a{idx}"
            filters.append(f"{a_chain[0]}{','.join(a_chain[1:])}[{a_label}]")
            concat_inputs.extend([f"[{v_label}]", f"[{a_label}]"])
        else:
            concat_inputs.append(f"[{v_label}]")

    n = len(segments)
    if has_audio:
        filters.append(f"{''.join(concat_inputs)}concat=n={n}:v=1:a=1[vout][aout]")
        map_args = ["-map", "[vout]", "-map", "[aout]", "-c:a", "aac", "-b:a", "192k"]
    else:
        filters.append(f"{''.join(concat_inputs)}concat=n={n}:v=1:a=0[vout]")
        map_args = ["-map", "[vout]"]

    if profile.name == "libx264_thermal_safe":
        filters[-1] = filters[-1].replace("[vout]", "[vpre]")
        filters.append("[vpre]format=yuv420p[vout]")

    cmd.extend(
        [
            "-filter_complex",
            ";".join(filters),
            *map_args,
            *profile.video_args,
            str(output_path),
        ]
    )
    return cmd
