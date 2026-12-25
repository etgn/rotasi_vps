import os
import sys
import subprocess

def auto_clip(input_path, output_dir, segment_duration=60):
    os.makedirs(output_dir, exist_ok=True)
    cmd_probe = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", input_path]
    result = subprocess.run(cmd_probe, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        total_duration = float(result.stdout.strip())
    except:
        total_duration = 60.0

    clips = []
    start = 0
    idx = 1
    while start < total_duration:
        out_name = f"clip_{idx}.mp4"
        out_path = os.path.join(output_dir, out_name)
        cmd_ffmpeg = [
            "ffmpeg", "-y", "-ss", str(start), "-i", input_path, "-t", str(segment_duration),
            "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920",
            "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-c:a", "aac", out_path
        ]
        subprocess.run(cmd_ffmpeg, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if os.path.exists(out_path) and os.path.getsize(out_path) > 0:
            clips.append(out_path)
        start += segment_duration
        idx += 1
    return clips

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python3 autoclip.py <input_video> <output_dir>")
        sys.exit(1)
    input_vid = sys.argv[1]
    out_dir = sys.argv[2]
    result_clips = auto_clip(input_vid, out_dir)
    print("Generated clips:", result_clips)
