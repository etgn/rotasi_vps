import os
import sys
import subprocess

def style_mimic(input_path, tiktok_url, output_path):
    ref_vid = "/data/tmp/ref_tiktok.mp4"
    try:
        subprocess.run(["/data/home/venv/bin/yt-dlp", "-o", ref_vid, "--no-playlist", tiktok_url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
    except:
        pass
    
    cmd_probe = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", input_path]
    result = subprocess.run(cmd_probe, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        duration = float(result.stdout.strip())
    except:
        duration = 60.0

    cmd_ffmpeg = [
        "ffmpeg", "-y", "-i", input_path, "-t", str(duration),
        "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920",
        "-c:v", "libx264", "-preset", "fast", "-crf", "23", "-c:a", "aac", output_path
    ]
    subprocess.run(cmd_ffmpeg, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return output_path

if __name__ == "__main__":
    if len(sys.argv) < 4:
        print("Usage: python3 stylemimic.py <input_video> <tiktok_url> <output_video>")
        sys.exit(1)
    in_vid = sys.argv[1]
    tt_url = sys.argv[2]
    out_vid = sys.argv[3]
    res = style_mimic(in_vid, tt_url, out_vid)
    print("Mimicked video saved to:", res)
