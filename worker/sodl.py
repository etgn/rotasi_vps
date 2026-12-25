import os
import sys
import subprocess
import requests

YTDLP = "/data/home/venv/bin/yt-dlp"
FFMPEG = "/usr/bin/ffmpeg"
FFPROBE = "/usr/bin/ffprobe"


def build_env():
    env = os.environ.copy()
    env["PATH"] = "/usr/bin:/bin:/usr/local/bin:" + env.get("PATH", "")
    env.setdefault("TMPDIR", "/data/tmp")
    return env


def find_output(output_dir, prefix="downloaded_media."):
    for f in sorted(os.listdir(output_dir)):
        if f.startswith(prefix) and not f.endswith(".part"):
            p = os.path.join(output_dir, f)
            if os.path.isfile(p) and os.path.getsize(p) > 0:
                return p
    return None


def run_ytdlp(url, output_dir, media_type="video", resolution="best"):
    out_template = os.path.join(output_dir, "downloaded_media.%(ext)s")
    if media_type == "audio":
        cmd = [
            YTDLP, "-o", out_template, "--no-playlist",
            "-x", "--audio-format", "mp3", url
        ]
    else:
        if resolution == "1080p":
            fmt = "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best"
        elif resolution == "720p":
            fmt = "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/best[height<=720][ext=mp4]/best"
        elif resolution == "480p":
            fmt = "bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best"
        else:
            fmt = "best[ext=mp4]/best"
        cmd = [
            YTDLP, "-o", out_template, "--no-playlist",
            "-f", fmt, "--merge-output-format", "mp4", url
        ]
    try:
        r = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                           timeout=240, text=True, env=build_env())
        if r.returncode != 0:
            sys.stderr.write("yt-dlp failed:\n" + (r.stderr or "")[-600:] + "\n")
    except Exception as e:
        sys.stderr.write("yt-dlp exception: %s\n" % e)
    return find_output(output_dir)


def tikwm_download(url, output_dir):
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}
    r = requests.get("https://www.tikwm.com/api/", params={"url": url, "hd": 1},
                     timeout=30, headers=headers)
    r.raise_for_status()
    payload = r.json()
    if payload.get("code") != 0 or not payload.get("data"):
        raise RuntimeError("tikwm error: %s" % payload.get("msg"))
    data = payload["data"]
    candidates = [data.get("hdplay"), data.get("play"), data.get("wmplay")]
    for link in candidates:
        if not link:
            continue
        if link.startswith("/"):
            link = "https://www.tikwm.com" + link
        try:
            resp = requests.get(link, timeout=120, headers=headers, stream=True)
            resp.raise_for_status()
            out = os.path.join(output_dir, "downloaded_media.mp4")
            with open(out, "wb") as f:
                for chunk in resp.iter_content(chunk_size=256 * 1024):
                    if chunk:
                        f.write(chunk)
            if os.path.getsize(out) > 1024:
                return out
        except Exception as e:
            sys.stderr.write("tikwm download attempt failed: %s\n" % e)
    raise RuntimeError("tikwm: no downloadable link")


def convert_audio(video_path, output_dir):
    mp3 = os.path.join(output_dir, "downloaded_media.mp3")
    subprocess.run(
        [FFMPEG, "-y", "-i", video_path, "-vn", "-acodec", "libmp3lame", "-q:a", "2", mp3],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, env=build_env()
    )
    try:
        os.remove(video_path)
    except OSError:
        pass
    return mp3


def limit_resolution(video_path, output_dir, resolution):
    limits = {"1080p": 1080, "720p": 720, "480p": 480}
    limit = limits.get(resolution)
    if not limit:
        return video_path
    height = 0
    try:
        probe = subprocess.run(
            [FFPROBE, "-v", "error", "-select_streams", "v:0", "-show_entries",
             "stream=height", "-of", "default=noprint_wrappers=1:nokey=1", video_path],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, env=build_env()
        )
        height = int((probe.stdout or "0").strip().splitlines()[0])
    except Exception:
        return video_path
    if not height or height <= limit:
        return video_path
    out = os.path.join(output_dir, "downloaded_media_scaled.mp4")
    try:
        subprocess.run(
            [FFMPEG, "-y", "-i", video_path, "-vf", "scale=-2:%d" % limit,
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
             "-c:a", "copy", "-movflags", "+faststart", out],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, env=build_env()
        )
        os.replace(out, video_path)
    except Exception as e:
        sys.stderr.write("scale failed: %s\n" % e)
        try:
            os.remove(out)
        except OSError:
            pass
    return video_path


def download_media(url, output_dir, media_type="video", resolution="best"):
    os.makedirs(output_dir, exist_ok=True)
    media_type = (media_type or "video").lower()
    resolution = (resolution or "best").lower()

    path = run_ytdlp(url, output_dir, media_type, resolution)
    if not path and "tiktok.com" in url.lower():
        sys.stderr.write("yt-dlp failed, trying tikwm fallback...\n")
        try:
            path = tikwm_download(url, output_dir)
            if path and media_type == "audio":
                path = convert_audio(path, output_dir)
        except Exception as e:
            sys.stderr.write("tikwm fallback failed: %s\n" % e)
            path = None
    if path and media_type == "video" and resolution in ("480p", "720p", "1080p"):
        path = limit_resolution(path, output_dir, resolution)
    return path


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: python3 sodl.py <url> <output_dir> [audio|video] [resolution]")
        sys.exit(1)
    media_url = sys.argv[1]
    out_dir = sys.argv[2]
    m_type = sys.argv[3] if len(sys.argv) > 3 else "video"
    res = sys.argv[4] if len(sys.argv) > 4 else "best"
    result = download_media(media_url, out_dir, m_type, res)
    if result:
        print(result)
    else:
        sys.exit(1)
