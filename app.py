import asyncio
import hashlib
import json
import os
import re
import tempfile
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import quote_plus

import certifi
import httpx
import truststore
import yt_dlp

truststore.inject_into_ssl()
from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from mutagen.id3 import APIC, ID3, TALB, TCON, TDRC, TIT2, TPE1, ID3NoHeaderError
from mutagen.mp3 import MP3
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
LIBRARY_DIR = BASE_DIR / "library"
MP3_DIR = LIBRARY_DIR / "mp3"
VIDEO_DIR = LIBRARY_DIR / "videos"
COVER_DIR = LIBRARY_DIR / "covers"
DB_PATH = LIBRARY_DIR / "library.json"

for d in (STATIC_DIR, LIBRARY_DIR, MP3_DIR, VIDEO_DIR, COVER_DIR):
    d.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="VinylVault - YouTube MP3/Video & Vinyl Player")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

db_lock = threading.Lock()
tasks_lock = threading.Lock()
download_tasks: Dict[str, Dict[str, Any]] = {}

SPINE_PALETTE = [
    "#1e293b", "#7c2d12", "#14532d", "#312e81", "#581c87",
    "#831843", "#1e3a5f", "#3f3f46", "#713f12", "#0f4c5c",
    "#4a1d1f", "#1b4332", "#2b2d42", "#5f0f40", "#3d405b",
]


def load_db() -> Dict[str, Any]:
    with db_lock:
        if not DB_PATH.exists():
            return {"tracks": []}
        try:
            with open(DB_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
                if "tracks" not in data:
                    data["tracks"] = []
                return data
        except Exception:
            return {"tracks": []}


def save_db(data: Dict[str, Any]) -> None:
    with db_lock:
        tmp = DB_PATH.with_suffix(".tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, DB_PATH)


def clean_search_title(raw_title: str) -> str:
    cleaned = re.sub(
        r"[\(\[\{].*?(official|video|audio|lyrics|lyric|hd|4k|remastered|live|mv|visualizer|music video|clip oficial|video oficial|audio oficial).*?[\)\]\}]",
        "",
        raw_title,
        flags=re.IGNORECASE,
    )
    cleaned = re.sub(r"\b(official video|official audio|music video|lyric video|hd|4k)\b", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip(" -|")
    return cleaned or raw_title


def guess_artist_and_title(raw_title: str, uploader: str = "") -> tuple[str, str]:
    cleaned = clean_search_title(raw_title)
    if " - " in cleaned:
        parts = cleaned.split(" - ", 1)
        return parts[0].strip(), parts[1].strip()
    if " – " in cleaned:
        parts = cleaned.split(" – ", 1)
        return parts[0].strip(), parts[1].strip()
    artist = re.sub(r"\s*-\s*Topic$", "", uploader or "", flags=re.IGNORECASE).strip()
    artist = re.sub(r"VEVO$", "", artist, flags=re.IGNORECASE).strip()
    return (artist or "Artista Desconocido"), cleaned


def safe_filename(text: str, max_len: int = 80) -> str:
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", text).strip()
    s = re.sub(r"\s+", " ", s)
    return (s[:max_len].strip() or "track")


def pick_spine_color(key: str) -> str:
    digest = int(hashlib.md5(key.encode("utf-8")).hexdigest(), 16)
    return SPINE_PALETTE[digest % len(SPINE_PALETTE)]


async def search_itunes_covers(query: str, limit: int = 12) -> List[Dict[str, Any]]:
    results: List[Dict[str, Any]] = []
    seen = set()
    cleaned_q = clean_search_title(query)
    if not cleaned_q:
        return results

    async with httpx.AsyncClient(timeout=10.0) as client:
        for entity in ("album", "song"):
            try:
                url = f"https://itunes.apple.com/search?term={quote_plus(cleaned_q)}&media=music&entity={entity}&limit={limit}"
                resp = await client.get(url)
                if resp.status_code != 200:
                    continue
                payload = resp.json()
                for item in payload.get("results", []):
                    art = item.get("artworkUrl100") or item.get("artworkUrl60")
                    if not art:
                        continue
                    hd_art = re.sub(r"\d+x\d+bb", "600x600bb", art)
                    album_name = item.get("collectionName") or item.get("trackName") or ""
                    artist_name = item.get("artistName") or ""
                    key = (album_name.lower(), artist_name.lower())
                    if key in seen:
                        continue
                    seen.add(key)
                    release_date = item.get("releaseDate") or ""
                    year = release_date[:4] if len(release_date) >= 4 else ""
                    results.append({
                        "cover_url": hd_art,
                        "album": album_name,
                        "artist": artist_name,
                        "track": item.get("trackName") or "",
                        "genre": item.get("primaryGenreName") or "Pop",
                        "year": year,
                        "track_count": item.get("trackCount") or 1,
                    })
            except Exception:
                continue
            if len(results) >= limit:
                break
    return results[:limit]


def download_cover_sync(cover_url: str, target_stem: str) -> Optional[str]:
    if not cover_url:
        return None
    try:
        with httpx.Client(timeout=15.0, follow_redirects=True) as client:
            resp = client.get(cover_url)
            if resp.status_code != 200 or not resp.content:
                return None
            ctype = resp.headers.get("content-type", "").lower()
            ext = ".png" if "png" in ctype else ".webp" if "webp" in ctype else ".jpg"
            filename = f"{target_stem}{ext}"
            out_path = COVER_DIR / filename
            out_path.write_bytes(resp.content)
            return filename
    except Exception:
        return None


def embed_mp3_tags(mp3_path: Path, title: str, artist: str, album: str, genre: str, year: str, cover_path: Optional[Path]) -> None:
    try:
        try:
            tags = ID3(str(mp3_path))
        except ID3NoHeaderError:
            tags = ID3()
        tags.delall("TIT2")
        tags.delall("TPE1")
        tags.delall("TALB")
        tags.delall("TCON")
        tags.delall("TDRC")
        tags.add(TIT2(encoding=3, text=title))
        tags.add(TPE1(encoding=3, text=artist))
        tags.add(TALB(encoding=3, text=album))
        if genre:
            tags.add(TCON(encoding=3, text=genre))
        if year:
            tags.add(TDRC(encoding=3, text=str(year)))
        if cover_path and cover_path.exists():
            mime = "image/png" if cover_path.suffix.lower() == ".png" else "image/jpeg"
            tags.delall("APIC")
            tags.add(
                APIC(
                    encoding=3,
                    mime=mime,
                    type=3,
                    desc="Cover",
                    data=cover_path.read_bytes(),
                )
            )
        tags.save(str(mp3_path), v2_version=3)
    except Exception:
        pass


def build_albums_from_tracks(tracks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    albums_map: Dict[str, Dict[str, Any]] = {}
    for t in tracks:
        album_name = (t.get("album") or t.get("title") or "Singles").strip()
        artist_name = (t.get("artist") or "Artista Desconocido").strip()
        key = f"{artist_name.lower()}::{album_name.lower()}"
        if key not in albums_map:
            albums_map[key] = {
                "id": hashlib.md5(key.encode("utf-8")).hexdigest()[:12],
                "album": album_name,
                "artist": artist_name,
                "genre": t.get("genre") or "General",
                "year": t.get("year") or "",
                "cover_file": t.get("cover_file"),
                "spine_color": t.get("spine_color") or pick_spine_color(key),
                "added_at": t.get("added_at") or "",
                "tracks": [],
            }
        entry = albums_map[key]
        if not entry["cover_file"] and t.get("cover_file"):
            entry["cover_file"] = t["cover_file"]
        if not entry["year"] and t.get("year"):
            entry["year"] = t["year"]
        if (t.get("added_at") or "") > (entry["added_at"] or ""):
            entry["added_at"] = t.get("added_at") or entry["added_at"]
        entry["tracks"].append(t)

    albums = list(albums_map.values())
    for alb in albums:
        alb["tracks"].sort(key=lambda x: (x.get("track_number") or 999, x.get("added_at") or ""))
        alb["cover_url"] = f"/media/covers/{alb['cover_file']}" if alb.get("cover_file") else None
        alb["has_video"] = any(bool(tr.get("video_file")) for tr in alb["tracks"])
        alb["has_mp3"] = any(bool(tr.get("mp3_file")) for tr in alb["tracks"])
        alb["total_duration"] = sum(int(tr.get("duration") or 0) for tr in alb["tracks"])
        for idx, tr in enumerate(alb["tracks"], start=1):
            tr["index"] = idx
            tr["mp3_url"] = f"/media/mp3/{tr['mp3_file']}" if tr.get("mp3_file") else None
            tr["video_url"] = f"/media/videos/{tr['video_file']}" if tr.get("video_file") else None
            tr["cover_url"] = f"/media/covers/{tr['cover_file']}" if tr.get("cover_file") else alb["cover_url"]

    albums.sort(key=lambda x: x.get("added_at") or "", reverse=True)
    return albums


class DownloadRequest(BaseModel):
    url: str
    title: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    genre: Optional[str] = None
    year: Optional[str] = None
    cover_url: Optional[str] = None
    download_mp3: bool = True
    download_video: bool = True
    google_access_token: Optional[str] = None
    drive_folders: Optional[Dict[str, str]] = None
    client_id: Optional[str] = None


def upload_file_to_google_drive(
    file_path: Path,
    mime_type: str,
    folder_id: str,
    access_token: str,
) -> Optional[str]:
    if not file_path or not file_path.exists() or not folder_id or not access_token:
        return None
    boundary = f"vv_boundary_{uuid.uuid4().hex}"
    meta = json.dumps({"name": file_path.name, "parents": [folder_id]}, ensure_ascii=False).encode("utf-8")
    file_bytes = file_path.read_bytes()
    body = (
        f"--{boundary}\r\n"
        f"Content-Type: application/json; charset=UTF-8\r\n\r\n"
    ).encode("utf-8") + meta + (
        f"\r\n--{boundary}\r\n"
        f"Content-Type: {mime_type}\r\n\r\n"
    ).encode("utf-8") + file_bytes + f"\r\n--{boundary}--".encode("utf-8")

    headers = {
        "Authorization": f"Bearer {access_token}",
        "Content-Type": f"multipart/related; boundary={boundary}",
    }
    with httpx.Client(timeout=300.0) as client:
        resp = client.post(
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
            headers=headers,
            content=body,
        )
        if resp.status_code >= 300:
            raise RuntimeError(f"Error subiendo {file_path.name} a Google Drive ({resp.status_code}): {resp.text[:160]}")
        return resp.json().get("id")


class UpdateTrackRequest(BaseModel):
    title: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    genre: Optional[str] = None
    year: Optional[str] = None
    cover_url: Optional[str] = None


class UpdateAlbumCoverRequest(BaseModel):
    artist: str
    album: str
    cover_url: str
    new_album: Optional[str] = None
    new_artist: Optional[str] = None
    new_genre: Optional[str] = None
    new_year: Optional[str] = None


def update_task(task_id: str, **kwargs: Any) -> None:
    with tasks_lock:
        if task_id in download_tasks:
            download_tasks[task_id].update(kwargs)


def append_track_to_drive_library(track: Dict[str, Any], root_folder_id: str, access_token: str) -> None:
    if not root_folder_id or not access_token:
        return
    headers = {"Authorization": f"Bearer {access_token}"}
    with db_lock:
        try:
            with httpx.Client(timeout=30.0) as client:
                q = f"name='library.json' and '{root_folder_id}' in parents and trashed=false"
                r = client.get(
                    f"https://www.googleapis.com/drive/v3/files?q={quote_plus(q)}&fields=files(id,name)",
                    headers=headers,
                )
                files = r.json().get("files", []) if r.status_code == 200 else []
                lib_id = files[0]["id"] if files else None
                tracks_list: List[Dict[str, Any]] = []
                if lib_id:
                    dl = client.get(
                        f"https://www.googleapis.com/drive/v3/files/{lib_id}?alt=media",
                        headers=headers,
                    )
                    if dl.status_code == 200:
                        tracks_list = dl.json().get("tracks", []) or []

                replaced = False
                for i, existing in enumerate(tracks_list):
                    if (track.get("youtube_id") and existing.get("youtube_id") == track.get("youtube_id")) or existing.get("id") == track.get("id"):
                        tracks_list[i] = {**existing, **track}
                        replaced = True
                        break
                if not replaced:
                    tracks_list.append(track)

                payload_bytes = json.dumps({"tracks": tracks_list}, ensure_ascii=False, indent=2).encode("utf-8")
                if lib_id:
                    client.patch(
                        f"https://www.googleapis.com/upload/drive/v3/files/{lib_id}?uploadType=media",
                        headers={**headers, "Content-Type": "application/json"},
                        content=payload_bytes,
                    )
                else:
                    boundary = f"vv_lib_{uuid.uuid4().hex}"
                    meta = json.dumps({"name": "library.json", "parents": [root_folder_id]}).encode("utf-8")
                    body = (
                        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n".encode("utf-8")
                        + meta
                        + f"\r\n--{boundary}\r\nContent-Type: application/json\r\n\r\n".encode("utf-8")
                        + payload_bytes
                        + f"\r\n--{boundary}--".encode("utf-8")
                    )
                    client.post(
                        "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
                        headers={**headers, "Content-Type": f"multipart/related; boundary={boundary}"},
                        content=body,
                    )
        except Exception:
            pass


YOUTUBE_COOKIE_FILE: Optional[Path] = None


def get_yt_cookie_file() -> Optional[str]:
    global YOUTUBE_COOKIE_FILE
    raw = os.environ.get("YOUTUBE_COOKIES", "").strip()
    if not raw:
        for candidate in (Path("/etc/secrets/cookies.txt"), BASE_DIR / "cookies.txt"):
            if candidate.exists():
                return str(candidate)
        return None
    if YOUTUBE_COOKIE_FILE and YOUTUBE_COOKIE_FILE.exists():
        return str(YOUTUBE_COOKIE_FILE)
    try:
        normalized = raw.replace("\\r\\n", "\n").replace("\\n", "\n")
        ck_path = Path(tempfile.gettempdir()) / "tocadisco_yt_cookies.txt"
        ck_path.write_text(normalized, encoding="utf-8")
        YOUTUBE_COOKIE_FILE = ck_path
        return str(ck_path)
    except Exception:
        return None


def base_ydl_opts(**extra: Any) -> Dict[str, Any]:
    opts: Dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "nocheckcertificate": True,
        "js_runtimes": {"deno": {}, "node": {}},
        "remote_components": ["ejs:github"],
    }
    ck = get_yt_cookie_file()
    if ck:
        opts["cookiefile"] = ck
    opts.update(extra)
    return opts


def run_download_worker(task_id: str, req: DownloadRequest) -> None:
    try:
        update_task(task_id, status="downloading", progress=5, message="Obteniendo información de YouTube...")

        ydl_info_opts = base_ydl_opts(skip_download=True, ignore_no_formats_error=True)
        with yt_dlp.YoutubeDL(ydl_info_opts) as ydl:
            info = ydl.extract_info(req.url, download=False)

        yt_id = info.get("id") or uuid.uuid4().hex[:11]
        raw_title = info.get("title") or "Sin título"
        uploader = info.get("uploader") or info.get("channel") or ""
        duration = int(info.get("duration") or 0)
        yt_thumb = info.get("thumbnail") or ""
        upload_year = (info.get("upload_date") or "")[:4]

        guessed_artist, guessed_title = guess_artist_and_title(raw_title, uploader)
        title = (req.title or "").strip() or guessed_title
        artist = (req.artist or "").strip() or guessed_artist
        album = (req.album or "").strip()
        genre = (req.genre or "").strip()
        year = (req.year or "").strip() or upload_year
        cover_url = (req.cover_url or "").strip()

        # Auto-search high-res album cover & metadata on iTunes if missing
        if not cover_url or not album or not genre:
            update_task(task_id, progress=12, message="Buscando carátula oficial del álbum...")
            try:
                itunes_hits = asyncio.run(search_itunes_covers(f"{artist} {title}", limit=5))
                if not itunes_hits:
                    itunes_hits = asyncio.run(search_itunes_covers(title, limit=5))
                if itunes_hits:
                    best = itunes_hits[0]
                    if not cover_url:
                        cover_url = best["cover_url"]
                    if not album:
                        album = best["album"] or title
                    if not genre:
                        genre = best["genre"] or "Pop"
                    if not year and best.get("year"):
                        year = best["year"]
            except Exception:
                pass

        if not album:
            album = title
        if not genre:
            genre = "General"
        if not cover_url:
            cover_url = yt_thumb

        # Use isolated temp directories per download when uploading directly to user's Google Drive
        use_drive = bool(req.google_access_token and req.drive_folders)
        tmp_dir_obj = tempfile.TemporaryDirectory(prefix="tdi_") if use_drive else None
        work_mp3_dir = Path(tmp_dir_obj.name) if tmp_dir_obj else MP3_DIR
        work_vid_dir = Path(tmp_dir_obj.name) if tmp_dir_obj else VIDEO_DIR
        work_cov_dir = Path(tmp_dir_obj.name) if tmp_dir_obj else COVER_DIR

        # Download cover locally / temp
        cover_stem = f"{safe_filename(artist, 30)}_{safe_filename(album, 30)}_{yt_id}"
        cover_file = None
        cover_path = None
        try:
            if cover_url:
                with httpx.Client(timeout=15.0, follow_redirects=True) as client:
                    resp = client.get(cover_url)
                    if resp.status_code == 200 and resp.content:
                        ctype = resp.headers.get("content-type", "").lower()
                        ext = ".png" if "png" in ctype else ".webp" if "webp" in ctype else ".jpg"
                        cover_file = f"{cover_stem}{ext}"
                        cover_path = work_cov_dir / cover_file
                        cover_path.write_bytes(resp.content)
            if not cover_file and yt_thumb and cover_url != yt_thumb:
                with httpx.Client(timeout=15.0, follow_redirects=True) as client:
                    resp = client.get(yt_thumb)
                    if resp.status_code == 200 and resp.content:
                        cover_file = f"{cover_stem}.jpg"
                        cover_path = work_cov_dir / cover_file
                        cover_path.write_bytes(resp.content)
        except Exception:
            cover_file = None
            cover_path = None

        base_name = safe_filename(f"{artist} - {title} [{yt_id}]", 95)
        mp3_filename: Optional[str] = None
        video_filename: Optional[str] = None

        steps_total = (1 if req.download_mp3 else 0) + (1 if req.download_video else 0)
        steps_total = max(steps_total, 1)
        step_idx = 0

        # Download MP3
        if req.download_mp3:
            step_idx += 1
            base_pct = 15
            span_pct = int(75 / steps_total)
            update_task(task_id, progress=base_pct, message="Descargando audio MP3...")

            def mp3_hook(d: Dict[str, Any]) -> None:
                if d.get("status") == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    downloaded = d.get("downloaded_bytes") or 0
                    if total > 0:
                        pct = base_pct + int((downloaded / total) * span_pct * 0.85)
                        update_task(task_id, progress=min(pct, 92), message=f"Descargando MP3 ({int(downloaded * 100 / total)}%)...")
                elif d.get("status") == "finished":
                    update_task(task_id, progress=base_pct + int(span_pct * 0.9), message="Convirtiendo a MP3 y embebiendo carátula...")

            mp3_template = str(work_mp3_dir / f"{base_name}.%(ext)s")
            ydl_mp3_opts = base_ydl_opts(
                format="bestaudio[ext=m4a]/bestaudio/best",
                outtmpl=mp3_template,
                progress_hooks=[mp3_hook],
                postprocessors=[
                    {
                        "key": "FFmpegExtractAudio",
                        "preferredcodec": "mp3",
                        "preferredquality": "192",
                    }
                ],
            )
            with yt_dlp.YoutubeDL(ydl_mp3_opts) as ydl:
                ydl.download([req.url])

            expected_mp3 = work_mp3_dir / f"{base_name}.mp3"
            if expected_mp3.exists():
                mp3_filename = expected_mp3.name
                embed_mp3_tags(expected_mp3, title, artist, album, genre, year, cover_path)
                if duration == 0:
                    try:
                        duration = int(MP3(str(expected_mp3)).info.length)
                    except Exception:
                        pass

        # Download Video MP4
        if req.download_video:
            base_pct = 15 + int(75 / steps_total) * step_idx
            span_pct = int(75 / steps_total)
            update_task(task_id, progress=base_pct, message="Descargando video MP4...")

            def vid_hook(d: Dict[str, Any]) -> None:
                if d.get("status") == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    downloaded = d.get("downloaded_bytes") or 0
                    if total > 0:
                        pct = base_pct + int((downloaded / total) * span_pct * 0.9)
                        update_task(task_id, progress=min(pct, 95), message=f"Descargando Video MP4 ({int(downloaded * 100 / total)}%)...")
                elif d.get("status") == "finished":
                    update_task(task_id, progress=min(base_pct + span_pct, 96), message="Procesando video MP4...")

            vid_template = str(work_vid_dir / f"{base_name}.%(ext)s")
            ydl_vid_opts = base_ydl_opts(
                format="bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best",
                merge_output_format="mp4",
                outtmpl=vid_template,
                progress_hooks=[vid_hook],
            )
            with yt_dlp.YoutubeDL(ydl_vid_opts) as ydl:
                ydl.download([req.url])

            expected_vid = work_vid_dir / f"{base_name}.mp4"
            if expected_vid.exists():
                video_filename = expected_vid.name
            else:
                for f in work_vid_dir.glob(f"{base_name}.*"):
                    if f.suffix.lower() in (".mp4", ".mkv", ".webm"):
                        video_filename = f.name
                        break

        # Upload directly to user's Google Drive if token & folders were provided
        if use_drive:
            update_task(task_id, progress=88, message="Subiendo archivos a tu Google Drive...")
            cover_drive_id = None
            mp3_drive_id = None
            video_drive_id = None

            if cover_path and cover_path.exists() and req.drive_folders.get("covers"):
                mime = "image/png" if cover_path.suffix.lower() == ".png" else "image/jpeg"
                cover_drive_id = upload_file_to_google_drive(
                    cover_path, mime, req.drive_folders["covers"], req.google_access_token
                )
            if mp3_filename and req.drive_folders.get("mp3"):
                mp3_p = work_mp3_dir / mp3_filename
                if mp3_p.exists():
                    update_task(task_id, progress=92, message="Subiendo MP3 a tu Google Drive...")
                    mp3_drive_id = upload_file_to_google_drive(
                        mp3_p, "audio/mpeg", req.drive_folders["mp3"], req.google_access_token
                    )
            if video_filename and req.drive_folders.get("videos"):
                vid_p = work_vid_dir / video_filename
                if vid_p.exists():
                    update_task(task_id, progress=96, message="Subiendo Video MP4 a tu Google Drive...")
                    video_drive_id = upload_file_to_google_drive(
                        vid_p, "video/mp4", req.drive_folders["videos"], req.google_access_token
                    )

            if tmp_dir_obj:
                try:
                    tmp_dir_obj.cleanup()
                except Exception:
                    pass

            drive_track = {
                "id": uuid.uuid4().hex[:12],
                "youtube_id": yt_id,
                "youtube_url": req.url,
                "title": title,
                "artist": artist,
                "album": album,
                "genre": genre,
                "year": year,
                "duration": duration,
                "mp3_drive_id": mp3_drive_id,
                "video_drive_id": video_drive_id,
                "cover_drive_id": cover_drive_id,
                "cover_url": cover_url,
                "spine_color": pick_spine_color(f"{artist.lower()}::{album.lower()}"),
                "added_at": datetime.now().isoformat(),
            }
            if req.drive_folders.get("root"):
                append_track_to_drive_library(drive_track, req.drive_folders["root"], req.google_access_token)

            update_task(
                task_id,
                status="done",
                progress=100,
                message=f"¡Listo! '{title}' guardado en tu Google Drive.",
                track=drive_track,
            )
            return

        # Save or merge into local library DB (fallback when not using Google Drive)
        db = load_db()
        existing = None
        for t in db["tracks"]:
            if t.get("youtube_id") == yt_id:
                existing = t
                break

        now_iso = datetime.now().isoformat()
        if existing:
            if mp3_filename:
                existing["mp3_file"] = mp3_filename
            if video_filename:
                existing["video_file"] = video_filename
            if cover_file:
                existing["cover_file"] = cover_file
            existing["title"] = title
            existing["artist"] = artist
            existing["album"] = album
            existing["genre"] = genre
            existing["year"] = year
            existing["duration"] = duration or existing.get("duration") or 0
            track_record = existing
        else:
            track_record = {
                "id": uuid.uuid4().hex[:12],
                "youtube_id": yt_id,
                "youtube_url": req.url,
                "title": title,
                "artist": artist,
                "album": album,
                "genre": genre,
                "year": year,
                "duration": duration,
                "mp3_file": mp3_filename,
                "video_file": video_filename,
                "cover_file": cover_file,
                "spine_color": pick_spine_color(f"{artist.lower()}::{album.lower()}"),
                "added_at": now_iso,
            }
            db["tracks"].append(track_record)

        save_db(db)
        update_task(
            task_id,
            status="done",
            progress=100,
            message=f"¡Listo! '{title}' añadido a tu colección.",
            track=track_record,
        )
    except Exception as exc:
        update_task(
            task_id,
            status="error",
            progress=0,
            message=f"Error en descarga: {str(exc)[:220]}",
        )


@app.get("/", response_class=HTMLResponse)
async def root():
    index_path = BASE_DIR / "index.html"
    if not index_path.exists():
        index_path = STATIC_DIR / "index.html"
    if not index_path.exists():
        return HTMLResponse("<h1>VinylVault</h1><p>Falta index.html</p>")
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


@app.get("/{asset_name}")
async def root_assets(asset_name: str):
    if asset_name in ("styles.css", "app.js", "drive.js", "config.js", "manifest.json", "sw.js", "icon-192.png", "icon-512.png", "TocaDiscoIngeniero.apk", "VinylVault.apk"):
        p = BASE_DIR / asset_name
        if p.exists():
            if asset_name.endswith(".apk"):
                return FileResponse(p, media_type="application/vnd.android.package-archive", filename=asset_name)
            return FileResponse(p)
    raise HTTPException(status_code=404, detail="Not found")


@app.get("/api/library")
async def get_library():
    db = load_db()
    albums = build_albums_from_tracks(db["tracks"])
    genres = sorted({a["genre"] for a in albums if a.get("genre")})
    return {
        "albums": albums,
        "genres": genres,
        "stats": {
            "albums": len(albums),
            "tracks": len(db["tracks"]),
            "mp3s": sum(1 for t in db["tracks"] if t.get("mp3_file")),
            "videos": sum(1 for t in db["tracks"] if t.get("video_file")),
        },
    }


@app.get("/api/search/youtube")
async def search_youtube(q: str = Query(..., min_length=1), limit: int = Query(30, ge=5, le=60)):
    query = q.strip()
    is_url = bool(re.match(r"^https?://", query, flags=re.IGNORECASE))

    def _search() -> List[Dict[str, Any]]:
        opts = {
            "quiet": True,
            "no_warnings": True,
            "extract_flat": "in_playlist",
            "skip_download": True,
            "nocheckcertificate": True,
        }
        target = query if is_url else f"ytsearch{limit}:{query}"
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target, download=False)

        entries = info.get("entries") if isinstance(info, dict) and "entries" in info else [info]
        out: List[Dict[str, Any]] = []
        for e in entries or []:
            if not e:
                continue
            vid_id = e.get("id")
            url = e.get("url") or e.get("webpage_url") or (f"https://www.youtube.com/watch?v={vid_id}" if vid_id else "")
            if url and not url.startswith("http"):
                url = f"https://www.youtube.com/watch?v={url}"
            raw_title = e.get("title") or "Sin título"
            uploader = e.get("uploader") or e.get("channel") or ""
            artist, clean_title = guess_artist_and_title(raw_title, uploader)
            thumbs = e.get("thumbnails") or []
            thumb = e.get("thumbnail") or (thumbs[-1]["url"] if thumbs else f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg")
            out.append({
                "id": vid_id,
                "url": url,
                "raw_title": raw_title,
                "title": clean_title,
                "artist": artist,
                "channel": uploader,
                "duration": int(e.get("duration") or 0),
                "thumbnail": thumb,
            })
        return out

    try:
        items = await asyncio.to_thread(_search)
        return {"results": items}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Error buscando en YouTube: {exc}")


@app.get("/api/search/covers")
async def search_covers(q: str = Query(..., min_length=1)):
    results = await search_itunes_covers(q, limit=12)
    return {"results": results}


@app.post("/api/download")
async def start_download(req: DownloadRequest):
    if not req.download_mp3 and not req.download_video:
        raise HTTPException(status_code=400, detail="Selecciona al menos MP3 o Video MP4")
    task_id = uuid.uuid4().hex[:10]
    with tasks_lock:
        download_tasks[task_id] = {
            "id": task_id,
            "client_id": req.client_id or "",
            "title": req.title or req.url,
            "artist": req.artist or "",
            "status": "queued",
            "progress": 0,
            "message": "En cola...",
            "created_at": time.time(),
            "download_mp3": req.download_mp3,
            "download_video": req.download_video,
        }
    t = threading.Thread(target=run_download_worker, args=(task_id, req), daemon=True)
    t.start()
    return {"task_id": task_id}


@app.get("/api/debug/test")
async def debug_test(url: str = Query("https://www.youtube.com/watch?v=ZjwCEVLn8V0")):
    import shutil
    import subprocess

    deno_bin = shutil.which("deno")
    deno_ver = None
    if deno_bin:
        try:
            deno_ver = subprocess.check_output([deno_bin, "--version"], text=True, timeout=5).splitlines()[0]
        except Exception as e:
            deno_ver = str(e)

    ck = get_yt_cookie_file()
    ck_lines = 0
    if ck and Path(ck).exists():
        ck_lines = len(Path(ck).read_text(encoding="utf-8", errors="ignore").splitlines())

    def _probe():
        warnings_list: List[str] = []

        class _Logger:
            def debug(self, msg):
                pass
            def warning(self, msg):
                warnings_list.append(str(msg))
            def error(self, msg):
                warnings_list.append("ERR: " + str(msg))

        opts = base_ydl_opts(skip_download=True, ignore_no_formats_error=True, logger=_Logger(), quiet=False, no_warnings=False)
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        fmts = info.get("formats") or []
        audio_fmts = [f for f in fmts if f.get("acodec") and f.get("acodec") != "none"]
        video_fmts = [f for f in fmts if f.get("vcodec") and f.get("vcodec") != "none"]
        return {
            "title": info.get("title"),
            "total_formats": len(fmts),
            "audio_formats": len(audio_fmts),
            "video_formats": len(video_fmts),
            "sample_audio": [f"{f.get('format_id')}:{f.get('ext')}:{f.get('acodec')}" for f in audio_fmts[:5]],
            "sample_video": [f"{f.get('format_id')}:{f.get('ext')}:{f.get('height')}p" for f in video_fmts[:5]],
            "warnings": warnings_list[:15],
        }

    probe = await asyncio.to_thread(_probe)
    return {
        "yt_dlp_version": yt_dlp.version.__version__,
        "deno": deno_ver,
        "cookies_loaded": bool(ck),
        "cookie_lines": ck_lines,
        "probe": probe,
    }


@app.get("/api/tasks")
async def get_tasks(client_id: Optional[str] = None):
    with tasks_lock:
        tasks = list(download_tasks.values())
        if client_id:
            tasks = [t for t in tasks if t.get("client_id") == client_id]
        tasks.sort(key=lambda x: x["created_at"], reverse=True)
        return {"tasks": tasks[:20]}


@app.put("/api/tracks/{track_id}")
async def update_track(track_id: str, req: UpdateTrackRequest):
    db = load_db()
    target = next((t for t in db["tracks"] if t["id"] == track_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Canción no encontrada")

    if req.title is not None:
        target["title"] = req.title.strip() or target["title"]
    if req.artist is not None:
        target["artist"] = req.artist.strip() or target["artist"]
    if req.album is not None:
        target["album"] = req.album.strip() or target["album"]
    if req.genre is not None:
        target["genre"] = req.genre.strip() or target["genre"]
    if req.year is not None:
        target["year"] = req.year.strip()
    if req.cover_url:
        stem = f"custom_{track_id}_{int(time.time())}"
        cover_file = await asyncio.to_thread(download_cover_sync, req.cover_url, stem)
        if cover_file:
            target["cover_file"] = cover_file
            if target.get("mp3_file"):
                mp3_path = MP3_DIR / target["mp3_file"]
                if mp3_path.exists():
                    embed_mp3_tags(
                        mp3_path,
                        target["title"],
                        target["artist"],
                        target["album"],
                        target.get("genre", ""),
                        target.get("year", ""),
                        COVER_DIR / cover_file,
                    )

    save_db(db)
    return {"ok": True, "track": target}


@app.put("/api/albums/update")
async def update_album(req: UpdateAlbumCoverRequest):
    db = load_db()
    matched = [
        t for t in db["tracks"]
        if (t.get("artist") or "").strip().lower() == req.artist.strip().lower()
        and (t.get("album") or t.get("title") or "").strip().lower() == req.album.strip().lower()
    ]
    if not matched:
        raise HTTPException(status_code=404, detail="Álbum no encontrado")

    new_cover_file = None
    if req.cover_url:
        stem = f"alb_{uuid.uuid4().hex[:8]}"
        new_cover_file = await asyncio.to_thread(download_cover_sync, req.cover_url, stem)

    for t in matched:
        if req.new_album:
            t["album"] = req.new_album.strip()
        if req.new_artist:
            t["artist"] = req.new_artist.strip()
        if req.new_genre:
            t["genre"] = req.new_genre.strip()
        if req.new_year is not None and req.new_year != "":
            t["year"] = req.new_year.strip()
        if new_cover_file:
            t["cover_file"] = new_cover_file
        if t.get("mp3_file"):
            mp3_path = MP3_DIR / t["mp3_file"]
            if mp3_path.exists():
                c_path = (COVER_DIR / t["cover_file"]) if t.get("cover_file") else None
                embed_mp3_tags(
                    mp3_path,
                    t["title"],
                    t["artist"],
                    t["album"],
                    t.get("genre", ""),
                    t.get("year", ""),
                    c_path,
                )

    save_db(db)
    return {"ok": True, "updated": len(matched)}


@app.delete("/api/tracks/{track_id}")
async def delete_track(track_id: str, delete_files: bool = True):
    db = load_db()
    target = next((t for t in db["tracks"] if t["id"] == track_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Canción no encontrada")

    db["tracks"] = [t for t in db["tracks"] if t["id"] != track_id]
    save_db(db)

    if delete_files:
        if target.get("mp3_file"):
            p = MP3_DIR / target["mp3_file"]
            if p.exists():
                try:
                    p.unlink()
                except Exception:
                    pass
        if target.get("video_file"):
            p = VIDEO_DIR / target["video_file"]
            if p.exists():
                try:
                    p.unlink()
                except Exception:
                    pass
    return {"ok": True}


@app.post("/api/library/scan")
async def scan_local_files():
    """Importa archivos MP3/MP4 colocados manualmente en library/mp3 o library/videos."""
    db = load_db()
    known_mp3 = {t.get("mp3_file") for t in db["tracks"] if t.get("mp3_file")}
    known_vid = {t.get("video_file") for t in db["tracks"] if t.get("video_file")}
    added = 0

    for mp3_path in MP3_DIR.glob("*.mp3"):
        if mp3_path.name in known_mp3:
            continue
        title = mp3_path.stem
        artist = "Artista Desconocido"
        album = title
        genre = "General"
        year = ""
        duration = 0
        cover_file = None
        try:
            audio = MP3(str(mp3_path))
            duration = int(audio.info.length)
            tags = ID3(str(mp3_path))
            if "TIT2" in tags:
                title = str(tags["TIT2"])
            if "TPE1" in tags:
                artist = str(tags["TPE1"])
            if "TALB" in tags:
                album = str(tags["TALB"])
            if "TCON" in tags:
                genre = str(tags["TCON"])
            if "TDRC" in tags:
                year = str(tags["TDRC"])[:4]
            for k in tags.keys():
                if k.startswith("APIC"):
                    apic = tags[k]
                    ext = ".png" if "png" in (apic.mime or "") else ".jpg"
                    cover_file = f"local_{uuid.uuid4().hex[:8]}{ext}"
                    (COVER_DIR / cover_file).write_bytes(apic.data)
                    break
        except Exception:
            artist, title = guess_artist_and_title(mp3_path.stem)
            album = title

        if not cover_file:
            hits = await search_itunes_covers(f"{artist} {title}", limit=2)
            if hits:
                cover_file = await asyncio.to_thread(download_cover_sync, hits[0]["cover_url"], f"scan_{uuid.uuid4().hex[:8]}")
                if album == title and hits[0].get("album"):
                    album = hits[0]["album"]
                if genre == "General" and hits[0].get("genre"):
                    genre = hits[0]["genre"]

        db["tracks"].append({
            "id": uuid.uuid4().hex[:12],
            "youtube_id": None,
            "youtube_url": None,
            "title": title,
            "artist": artist,
            "album": album,
            "genre": genre,
            "year": year,
            "duration": duration,
            "mp3_file": mp3_path.name,
            "video_file": None,
            "cover_file": cover_file,
            "spine_color": pick_spine_color(f"{artist.lower()}::{album.lower()}"),
            "added_at": datetime.now().isoformat(),
        })
        added += 1

    for vid_path in VIDEO_DIR.glob("*.mp4"):
        if vid_path.name in known_vid:
            continue
        artist, title = guess_artist_and_title(vid_path.stem)
        cover_file = None
        album = title
        genre = "Video"
        hits = await search_itunes_covers(f"{artist} {title}", limit=2)
        if hits:
            cover_file = await asyncio.to_thread(download_cover_sync, hits[0]["cover_url"], f"scan_{uuid.uuid4().hex[:8]}")
            album = hits[0].get("album") or title
            genre = hits[0].get("genre") or "Video"

        db["tracks"].append({
            "id": uuid.uuid4().hex[:12],
            "youtube_id": None,
            "youtube_url": None,
            "title": title,
            "artist": artist,
            "album": album,
            "genre": genre,
            "year": "",
            "duration": 0,
            "mp3_file": None,
            "video_file": vid_path.name,
            "cover_file": cover_file,
            "spine_color": pick_spine_color(f"{artist.lower()}::{album.lower()}"),
            "added_at": datetime.now().isoformat(),
        })
        added += 1

    if added > 0:
        save_db(db)
    return {"ok": True, "added": added}


@app.get("/media/mp3/{filename}")
async def serve_mp3(filename: str):
    path = (MP3_DIR / filename).resolve()
    if not str(path).startswith(str(MP3_DIR.resolve())) or not path.exists():
        raise HTTPException(status_code=404, detail="Archivo MP3 no encontrado")
    return FileResponse(path, media_type="audio/mpeg")


@app.get("/media/videos/{filename}")
async def serve_video(filename: str):
    path = (VIDEO_DIR / filename).resolve()
    if not str(path).startswith(str(VIDEO_DIR.resolve())) or not path.exists():
        raise HTTPException(status_code=404, detail="Archivo de video no encontrado")
    return FileResponse(path, media_type="video/mp4")


@app.get("/media/covers/{filename}")
async def serve_cover(filename: str):
    path = (COVER_DIR / filename).resolve()
    if not str(path).startswith(str(COVER_DIR.resolve())) or not path.exists():
        raise HTTPException(status_code=404, detail="Carátula no encontrada")
    return FileResponse(path)


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("PORT", "8765"))
    host = "0.0.0.0" if os.environ.get("PORT") else "127.0.0.1"
    uvicorn.run(app, host=host, port=port)
