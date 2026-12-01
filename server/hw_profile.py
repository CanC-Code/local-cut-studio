import platform
import shutil
import subprocess
from dataclasses import dataclass


@dataclass
class EncoderProfile:
    name: str
    video_args: list[str]
    hwaccel_args: list[str]


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


def _supports_encoder(encoder: str) -> bool:
    if not ffmpeg_available():
        return False
    try:
        res = subprocess.run(
            ["ffmpeg", "-hide_banner", "-encoders"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        return encoder in res.stdout
    except Exception:
        return False


def detect_encoder_profile(prefer_hevc: bool = False) -> EncoderProfile:
    sys_name = platform.system().lower()

    if prefer_hevc and _supports_encoder("hevc_qsv"):
        return EncoderProfile(
            name="hevc_qsv",
            hwaccel_args=["-hwaccel", "qsv"],
            video_args=["-c:v", "hevc_qsv", "-global_quality", "18", "-look_ahead", "1"],
        )

    if _supports_encoder("h264_qsv"):
        return EncoderProfile(
            name="h264_qsv",
            hwaccel_args=["-hwaccel", "qsv"],
            video_args=["-c:v", "h264_qsv", "-global_quality", "18", "-look_ahead", "1"],
        )

    if sys_name == "darwin" and _supports_encoder("h264_videotoolbox"):
        return EncoderProfile(
            name="h264_videotoolbox",
            hwaccel_args=[],
            video_args=["-c:v", "h264_videotoolbox", "-q:v", "75"],
        )

    if _supports_encoder("h264_nvenc"):
        return EncoderProfile(
            name="h264_nvenc",
            hwaccel_args=["-hwaccel", "cuda"],
            video_args=["-c:v", "h264_nvenc", "-cq", "18", "-preset", "p4"],
        )

    return EncoderProfile(
        name="libx264_thermal_safe",
        hwaccel_args=[],
        video_args=["-c:v", "libx264", "-crf", "17", "-preset", "medium", "-threads", "2"],
    )


def lossless_master_profile() -> EncoderProfile:
    # Mathematically lossless H.264 (-crf 0) with 2-thread cap for Termux & cross-platform parity
    return EncoderProfile(
        name="libx264_lossless",
        hwaccel_args=[],
        video_args=["-c:v", "libx264", "-crf", "0", "-preset", "ultrafast", "-threads", "2"],
    )
