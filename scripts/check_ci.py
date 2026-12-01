import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

from edl_compiler import (
    ClipSegment,
    build_filtered_concat_command,
    build_stabilize_pass1_command,
    build_stabilize_pass2_command,
    can_stream_copy_stitch,
    normalize_crop,
    resolve_cross_platform_path,
)
from hw_profile import lossless_master_profile


def main() -> None:
    prof = lossless_master_profile()
    assert prof.name == "libx264_lossless"
    assert "-crf" in prof.video_args and "0" in prof.video_args

    # Cross-platform Windows/Termux path normalization check
    win_style = "C:\\Users\\editor\\Videos\\sample_clip.mp4"
    resolved = resolve_cross_platform_path(win_style, search_dirs=[ROOT / "exports", ROOT])
    assert resolved.name == "sample_clip.mp4"

    # Stream copy stitch check
    segs = [
        ClipSegment(source_path=ROOT / "exports" / "a.mp4", start_sec=0.0, end_sec=2.0),
        ClipSegment(source_path=ROOT / "exports" / "b.mp4", start_sec=0.0, end_sec=3.0),
    ]
    probes = [
        {"v_codec": "h264", "a_codec": "aac", "width": 1920, "height": 1080, "r_frame_rate": "30/1"},
        {"v_codec": "h264", "a_codec": "aac", "width": 1920, "height": 1080, "r_frame_rate": "30/1"},
    ]
    assert can_stream_copy_stitch(segs, probes) is True

    # Filtered lossless render command check
    cropped_segs = [
        ClipSegment(
            source_path=ROOT / "exports" / "a.mp4",
            start_sec=0.0,
            end_sec=2.0,
            crop={"x": 0.1, "y": 0.1, "w": 0.8, "h": 0.8},
        )
    ]
    assert can_stream_copy_stitch(cropped_segs, probes[:1]) is False
    f_cmd = build_filtered_concat_command(cropped_segs, probes[:1], ROOT / "exports" / "out.mp4", prof)
    assert "-crf" in f_cmd and "0" in f_cmd

    # Two-pass stabilization command check
    trf = ROOT / ".cache" / "sample.trf"
    p1 = build_stabilize_pass1_command(ROOT / "exports" / "a.mp4", trf)
    p2 = build_stabilize_pass2_command(ROOT / "exports" / "a.mp4", trf, ROOT / "exports" / "a_stab.mp4", prof)
    assert "vidstabdetect" in " ".join(p1)
    assert "vidstabtransform" in " ".join(p2) and "-crf" in p2 and "0" in p2

    # Cross-platform startup scripts & frontend semantic checks
    assert (ROOT / "scripts" / "start.ps1").exists()
    assert (ROOT / "scripts" / "start.sh").exists()
    assert "/storage/emulated/0" not in (ROOT / "web" / "app.js").read_text(encoding="utf-8")

    html_text = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
    required_ids = [
        "nativeFileInput",
        "clipPathInput",
        "addClipBtn",
        "cropX",
        "cropY",
        "cropW",
        "cropH",
        "inspectorEmpty",
        "losslessMasterChk",
        "stabilizeClipBtn",
        "exportBtn",
    ]
    missing_ids = [rid for rid in required_ids if f'id="{rid}"' not in html_text]
    assert not missing_ids, f"Missing required IDs in web/index.html: {missing_ids}"

    nc = normalize_crop({"x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5})
    assert nc["x"] + nc["w"] <= 1.0 + 1e-6 and nc["y"] + nc["h"] <= 1.0 + 1e-6
    print("check_ci.py passed")


if __name__ == "__main__":
    main()
