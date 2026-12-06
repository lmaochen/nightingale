"""Song request worker for Nightingale, built on spotDL.

Commands (one JSON object per stdout line):

    serve --ffmpeg PATH
        Answers lookups until stdin closes. Each stdin line is
        {"query": TEXT, "limit": N}: search text, or a Spotify
        track/album/playlist/artist link. Each answer is one line:
        -> {"kind", "title", "total", "tracks": [{"id", "title", "artists",
           "album", "duration_ms"}]}
        -> {"event": "error", "message": TEXT}

    download --id TRACK_ID --out-dir DIR --ffmpeg PATH [--video] [--cookies FILE]
        -> {"event": "stage", "stage": "matching" | "downloading"}
        -> {"event": "done", "file": PATH_RELATIVE_TO_OUT_DIR}
        -> {"event": "error", "message": TEXT}

A failed download is reported as {"event": "error", ...} with exit code 1.

Song audio comes from a slskd (Soulseek) instance first when
NIGHTINGALE_SLSKD_URL, NIGHTINGALE_SLSKD_API_KEY and NIGHTINGALE_SLSKD_DOWNLOADS
(slskd's download folder as seen here) are set, and from YouTube otherwise.
Music videos always come from YouTube.
"""

import argparse
import json
import logging
import os
import re
import shutil
import subprocess
import shlex
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

TRACK_ID_RE = re.compile(r"^[A-Za-z0-9]{22}$")
LINK_RE = re.compile(
    r"^(?:https?://open\.spotify\.com/(?:intl-[a-z-]+/)?|spotify:)"
    r"(track|album|playlist|artist)[/:]([A-Za-z0-9]{22})"
)
SEARCH_LIMIT = 15
ALBUM_PAGE = 343
MAX_VIDEO_HEIGHT = 1080
LENGTH_SLACK_SECONDS = 45
OFFICIAL_VIDEO_TYPE = "MUSIC_VIDEO_TYPE_OMV"
OTHER_VERSION_RE = re.compile(
    r"\b(live|lyrics?|cover|karaoke|reaction|remix|instrumental|slowed|audio|"
    r"sped[ -]?up|nightcore|8d|visuali[sz]er|tutorial|teaser|trailer|"
    r"shorts?|acoustic|performance|session|re-?fix|mashup|bootleg|extended)\b",
    re.IGNORECASE,
)
DECORATION_RE = re.compile(
    r"\s*[\(\[][^\)\]]*\b(official|video|clip|mv|hd|4k|hq|remaster(?:ed)?)\b"
    r"[^\)\]]*[\)\]]",
    re.IGNORECASE,
)
TITLE_SUFFIX_RE = re.compile(
    r"\s*(?:[\(\[](?:feat\.?|ft\.?|with)\s[^\)\]]*[\)\]]|-\s.*)$",
    re.IGNORECASE,
)
UNSAFE_NAME_RE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')
SOULSEEK_SEARCH_MS = 15000
SOULSEEK_CANDIDATES = 3
SOULSEEK_QUEUE_SECONDS = 120
SOULSEEK_TRANSFER_SECONDS = 300
SOULSEEK_LENGTH_SLACK_SECONDS = 7
SOULSEEK_MP3_BITRATE = 320
SOULSEEK_MAX_BYTES = 250 * 1024 * 1024
SOULSEEK_START_ATTEMPTS = 6
COOKIE_REFRESH_SECONDS = 15 * 60
VPN_ROTATIONS = 3
VPN_IDLE_WAIT_SECONDS = 180
VPN_CONNECT_SECONDS = 150
COOKIE_ACCOUNT_NAMES = {"SID", "__Secure-1PSID", "__Secure-3PSID", "SAPISID", "LOGIN_INFO"}
BROWSER_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
BOT_CHECK_RE = re.compile(
    r"confirm you(?:'|’)?re (?:not a bot|human)|sign in to confirm", re.IGNORECASE
)


UNAVAILABLE_RE = re.compile(r"video unavailable|not available", re.IGNORECASE)

PROTOCOL_OUT = sys.stdout
SPOTIFY_CLIENT = None


class RequestError(Exception):
    pass


def emit(payload):
    PROTOCOL_OUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    PROTOCOL_OUT.flush()


def env_url(name, schemes):
    value = os.environ.get(name, "").strip()
    if value and not re.match(rf"^(?:{schemes})://[^\s/]+(?:/\S*)?$", value):
        raise RequestError(f"{name} must be a {schemes.replace('|', '/')} URL")
    return value or None


def youtube_proxy():
    return env_url("NIGHTINGALE_YOUTUBE_PROXY", "http|https|socks5|socks5h")


def youtube_pot_url():
    return env_url("NIGHTINGALE_YOUTUBE_POT_URL", "http|https")


def route_through_proxy():
    """Send everything this worker fetches through the configured proxy, so
    no lookup or download leaves from the server's own address. Only the
    local services the worker talks to directly are exempt."""
    from urllib.parse import urlsplit

    proxy = youtube_proxy()
    if not proxy:
        return
    local = {"localhost", "127.0.0.1", "::1"}
    for name in (
        "NIGHTINGALE_SLSKD_URL",
        "NIGHTINGALE_GLUETUN_URL",
        "NIGHTINGALE_YOUTUBE_POT_URL",
    ):
        host = urlsplit(os.environ.get(name, "").strip()).hostname
        if host:
            local.add(host)
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"):
        os.environ[name] = proxy
        os.environ[name.lower()] = proxy
    os.environ["NO_PROXY"] = os.environ["no_proxy"] = ",".join(sorted(local))


def youtube_options():
    """yt-dlp options that send YouTube traffic through the configured proxy
    and PO token provider."""
    options = {}
    proxy = youtube_proxy()
    if proxy:
        options["proxy"] = proxy
    pot_url = youtube_pot_url()
    if pot_url:
        options["extractor_args"] = {"youtubepot-bgutilhttp": {"base_url": [pot_url]}}
    return options


def youtube_args():
    """The same settings as yt-dlp command-line arguments, for spotDL."""
    args = []
    proxy = youtube_proxy()
    if proxy:
        args += ["--proxy", proxy]
    pot_url = youtube_pot_url()
    if pot_url:
        args += ["--extractor-args", f"youtubepot-bgutilhttp:base_url={pot_url}"]
    return shlex.join(args) or None


def refresh_cookies(path):
    """Keep a signed-in YouTube cookie jar alive the way a browser tab does:
    ask Google to rotate the session cookies, load YouTube once, and save
    every cookie that changed. Returns whether YouTube still sees the
    session as signed in, or None when that could not be checked."""
    import requests
    from http.cookiejar import MozillaCookieJar

    path = Path(path)
    if not path.is_file():
        return None
    jar = MozillaCookieJar(str(path))
    jar.load(ignore_discard=True, ignore_expires=True)
    domains = {
        cookie.domain.lstrip(".")
        for cookie in jar
        if cookie.name in COOKIE_ACCOUNT_NAMES
    }
    if not domains:
        return None

    session = requests.Session()
    session.cookies = jar
    session.headers.update(
        {"User-Agent": BROWSER_USER_AGENT, "Accept-Language": "en-US,en;q=0.9"}
    )
    proxy = youtube_proxy()
    if proxy:
        session.proxies = {"http": proxy, "https": proxy}
    for host, domain in (
        ("accounts.google.com", "google.com"),
        ("accounts.youtube.com", "youtube.com"),
    ):
        if any(d.endswith(domain) for d in domains):
            try:
                session.post(
                    f"https://{host}/RotateCookies",
                    data='[000,"-0000000000000000000"]',
                    headers={"Content-Type": "application/json", "Origin": f"https://{host}"},
                    timeout=20,
                )
            except requests.RequestException:
                pass
    page = session.get("https://www.youtube.com/", timeout=20).text

    handle, staging = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    os.close(handle)
    try:
        os.chmod(staging, 0o600)
        jar.save(staging, ignore_discard=True, ignore_expires=True)
        os.replace(staging, path)
    finally:
        Path(staging).unlink(missing_ok=True)

    signed_in = re.search(r'"LOGGED_IN"\s*:\s*(true|false)', page)
    return None if signed_in is None else signed_in.group(1) == "true"


def keep_cookies_fresh(path):
    while True:
        try:
            refresh_cookies(path)
        except Exception:
            logging.getLogger(__name__).warning("YouTube cookie refresh failed")
        time.sleep(COOKIE_REFRESH_SECONDS)


def init_spotdl(ffmpeg, downloader_settings=None):
    from spotdl import Spotdl
    from spotdl.utils.config import SPOTIFY_OPTIONS

    return Spotdl(
        client_id=SPOTIFY_OPTIONS["client_id"],
        client_secret=SPOTIFY_OPTIONS["client_secret"],
        headless=True,
        downloader_settings={**(downloader_settings or {}), "ffmpeg": ffmpeg},
    )


def track_payload(track_id, title, artists, album, duration_seconds):
    duration_ms = None
    if isinstance(duration_seconds, (int, float)) and duration_seconds > 0:
        duration_ms = int(duration_seconds * 1000)
    return {
        "id": track_id,
        "title": str(title or "").strip(),
        "artists": [str(a).strip() for a in artists or [] if str(a).strip()],
        "album": str(album).strip() if album else None,
        "duration_ms": duration_ms,
    }


def song_payload(song):
    track_id = getattr(song, "song_id", None) or ""
    if not TRACK_ID_RE.match(track_id):
        return None
    return track_payload(
        track_id,
        getattr(song, "name", ""),
        getattr(song, "artists", []),
        getattr(song, "album_name", None),
        getattr(song, "duration", None),
    )


def search_payload(item):
    track_id = item.get("id") or ""
    if not TRACK_ID_RE.match(track_id):
        return None
    duration_ms = item.get("duration_ms")
    return track_payload(
        track_id,
        item.get("name"),
        [a.get("name") for a in item.get("artists") or [] if isinstance(a, dict)],
        (item.get("album") or {}).get("name"),
        duration_ms / 1000 if isinstance(duration_ms, (int, float)) else None,
    )


def spotify_client():
    global SPOTIFY_CLIENT
    from spotapi.song import Song as SpotifySong

    if SPOTIFY_CLIENT is None:
        SPOTIFY_CLIENT = SpotifySong()
    return SPOTIFY_CLIENT


def search_tracks(query):
    from SpotipyFree.Formatter import SpotifyFormatter

    raw = spotify_client().query_songs(query, limit=SEARCH_LIMIT)
    items = raw["data"]["searchV2"]["tracksV2"]["items"]
    tracks = []
    for item in items:
        data = (item.get("item") or {}).get("data") or {}
        if data.get("__typename") != "Track":
            continue
        artists = SpotifyFormatter.formatArtists(data["artists"]["items"])
        payload = search_payload(SpotifyFormatter.formatTrack(data, artists))
        if payload:
            tracks.append(payload)
    return tracks


def artist_entries(items):
    entries = []
    for item in items or []:
        name = str(((item or {}).get("profile") or {}).get("name") or "").strip()
        if name:
            entries.append((name, str(item.get("uri") or "").rsplit(":", 1)[-1] or None))
    return entries


def release_date(album):
    date = album.get("date") or {}
    iso = str(date.get("isoString") or "")
    length = {"YEAR": 4, "MONTH": 7}.get(date.get("precision"), 10)
    return iso[:length] or str(date.get("year") or "")


def album_disc(client, album_id, track_uri):
    from spotapi.album import PublicAlbum

    album_client = PublicAlbum(album_id)
    album_client.base = client.base
    album = None
    offset = 0
    while True:
        page = album_client.get_album_info(limit=ALBUM_PAGE, offset=offset)["data"]["albumUnion"]
        album = album or page
        items = page["tracksV2"]["items"]
        for item in items:
            track = item.get("track") or {}
            linked = ((track.get("relinkingInformation") or {}).get("linkedTrack") or {}).get("uri")
            if track_uri in (track.get("uri"), linked):
                return album, int(track.get("discNumber") or 1)
        offset += ALBUM_PAGE
        if not items or offset >= int(page["tracksV2"].get("totalCount") or 0):
            return album, 1


def track_details(track_id):
    if not TRACK_ID_RE.match(track_id):
        raise RequestError("Invalid track id")
    client = spotify_client()
    track = client.get_track_info(track_id)["data"]["trackUnion"]
    duration_ms = int(((track or {}).get("duration") or {}).get("totalMilliseconds") or 0)
    name = str((track or {}).get("name") or "").strip()
    if duration_ms <= 0 or not name:
        raise RequestError("This track is no longer on Spotify")

    artists = artist_entries(track["firstArtist"]["items"] + track["otherArtists"]["items"])
    if not artists:
        raise RequestError("This track has no artist on Spotify")
    album_id = track["albumOfTrack"]["id"]
    album, disc_number = album_disc(client, album_id, track["uri"])
    album_artists = artist_entries((album.get("artists") or {}).get("items"))
    covers = (album.get("coverArt") or {}).get("sources") or []
    copyrights = (album.get("copyright") or {}).get("items") or []
    date = release_date(album)
    return {
        "name": name,
        "artists": [artist for artist, _ in artists],
        "artist": artists[0][0],
        "genres": [],
        "disc_number": disc_number,
        "disc_count": int((album.get("discs") or {}).get("totalCount") or 1),
        "album_name": album["name"],
        "album_artist": (album_artists or artists)[0][0],
        "duration": duration_ms // 1000,
        "year": int(date[:4]) if date[:4].isdigit() else 0,
        "date": date,
        "track_number": int(track.get("trackNumber") or 1),
        "tracks_count": int(album["tracksV2"].get("totalCount") or 0),
        "song_id": track_id,
        "explicit": (track.get("contentRating") or {}).get("label") == "EXPLICIT",
        "publisher": str(album.get("label") or ""),
        "url": f"https://open.spotify.com/track/{track_id}",
        "isrc": "",
        "cover_url": (
            max(covers, key=lambda c: (c.get("width") or 0) * (c.get("height") or 0))["url"]
            if covers
            else None
        ),
        "copyright_text": copyrights[0].get("text") if copyrights else None,
        "album_id": album_id,
        "artist_id": artists[0][1],
        "album_type": str(album.get("type") or "").lower() or None,
    }


def lookup(query, limit):
    from spotdl.types.album import Album
    from spotdl.types.artist import Artist
    from spotdl.types.playlist import Playlist
    from spotdl.types.song import Song

    link = LINK_RE.match(query)

    if link is None:
        tracks = search_tracks(query)
        return {"kind": "search", "id": None, "title": None, "total": len(tracks), "tracks": tracks}

    kind, entity_id = link.groups()
    url = f"https://open.spotify.com/{kind}/{entity_id}"

    if kind == "track":
        payload = song_payload(Song.from_dict(track_details(entity_id)))
        tracks = [payload] if payload else []
        return {"kind": "track", "id": None, "title": None, "total": len(tracks), "tracks": tracks}

    list_type = {"album": Album, "playlist": Playlist, "artist": Artist}[kind]
    song_list = list_type.from_url(url, fetch_songs=False)
    tracks = []
    seen = set()
    for song in song_list.songs:
        payload = song_payload(song)
        if payload is None or payload["id"] in seen:
            continue
        seen.add(payload["id"])
        tracks.append(payload)
    return {
        "kind": kind,
        "id": entity_id,
        "title": getattr(song_list, "name", None),
        "total": len(tracks),
        "tracks": tracks[:limit],
    }


def safe_name(text, fallback):
    name = UNSAFE_NAME_RE.sub("_", str(text or "")).strip(" .")
    return name[:180] or fallback


def song_folder(out_dir, song):
    album_artist = getattr(song, "album_artist", None) or (
        song.artists[0] if song.artists else ""
    )
    return (
        out_dir
        / safe_name(album_artist, "Unknown Artist")
        / safe_name(song.album_name, "Unknown Album")
    )


def track_stem(song):
    title = safe_name(song.name, "Untitled")
    number = getattr(song, "track_number", None)
    if not isinstance(number, int) or number <= 0:
        return title
    prefix = f"{number:02d}"
    disc = getattr(song, "disc_number", None)
    discs = getattr(song, "disc_count", None)
    if isinstance(disc, int) and isinstance(discs, int) and discs > 1:
        prefix = f"{disc}-{prefix}"
    return f"{prefix} - {title}"


def remove_empty_parents(folder, out_dir):
    while folder != out_dir and folder.is_relative_to(out_dir):
        try:
            folder.rmdir()
        except OSError:
            return
        folder = folder.parent


def probe_youtube(url, cookies):
    """Ask YouTube for the video's details, raising yt-dlp's own error, so a
    failed spotDL download can be told apart from a bot check."""
    from yt_dlp import YoutubeDL

    options = {"quiet": True, "no_warnings": True, "skip_download": True}
    if cookies:
        options["cookiefile"] = cookies
    options.update(youtube_options())
    with YoutubeDL(options) as ydl:
        ydl.extract_info(url, download=False)


def fetch_audio(spotdl, song, cookies):
    spotdl.downloader.errors.clear()
    _, path = spotdl.download(song)
    if path is not None and Path(path).is_file():
        return path
    errors = spotdl.downloader.errors
    message = errors[-1] if errors else "The YouTube download failed"
    if "YT-DLP" in message:
        try:
            probe_youtube(song.download_url, cookies)
        except Exception as error:
            raise RequestError(message) from error
    raise RequestError(message)


def is_unavailable(error):
    return any(UNAVAILABLE_RE.search(cause) for cause in error_causes(error))


def other_youtube_match(spotdl, song):
    """A match from regular YouTube, for when the YouTube Music upload cannot
    be played from where the download leaves (region or licence blocks)."""
    from spotdl.providers.audio import YouTube

    settings = spotdl.downloader.settings
    provider = YouTube(
        output_format=settings["format"],
        cookie_file=settings["cookie_file"],
        search_query=settings["search_query"],
        filter_results=settings["filter_results"],
        yt_dlp_args=settings["yt_dlp_args"],
    )
    try:
        url = provider.search(song, settings["only_verified_results"])
    except Exception:
        return None
    return url if url and url != song.download_url else None


def download_audio(spotdl, song, out_dir, cookies):
    if not song.download_url:
        try:
            song.download_url = spotdl.downloader.search(song)
        except LookupError:
            song.download_url = other_youtube_match(spotdl, song)
        if not song.download_url:
            raise RequestError("No matching audio was found on YouTube")
    emit({"event": "stage", "stage": "downloading"})
    try:
        path = fetch_audio(spotdl, song, cookies)
    except RequestError as error:
        other = other_youtube_match(spotdl, song) if is_unavailable(error) else None
        if other is None:
            raise
        song.download_url = other
        path = fetch_audio(spotdl, song, cookies)
    source = Path(path)
    target = song_folder(out_dir, song) / f"{track_stem(song)}{source.suffix.lower()}"
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        source.unlink(missing_ok=True)
    else:
        source.replace(target)
    remove_empty_parents(source.parent, out_dir)
    return target


def video_views(row):
    text = str(row.get("views") or "").strip().upper().replace(",", "")
    match = re.match(r"^([0-9]+(?:\.[0-9]+)?)([KMB]?)", text)
    if match is None:
        return 0.0
    scale = {"": 1, "K": 1e3, "M": 1e6, "B": 1e9}[match.group(2)]
    return float(match.group(1)) * scale


def video_seconds(row):
    value = row.get("duration_seconds")
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    return None


def pick_music_video(rows, song):
    from rapidfuzz import fuzz

    wanted_versions = {w.lower() for w in OTHER_VERSION_RE.findall(song.name)}
    base_title = TITLE_SUFFIX_RE.sub("", song.name).strip().lower() or song.name.lower()
    song_artists = {a.lower() for a in song.artists}
    duration = float(song.duration) if song.duration else None
    best = None

    for row in rows:
        if not isinstance(row, dict) or not row.get("videoId"):
            continue
        if row.get("videoType") != OFFICIAL_VIDEO_TYPE:
            continue
        raw_title = str(row.get("title") or "")
        versions = {w.lower() for w in OTHER_VERSION_RE.findall(raw_title)}
        if versions - wanted_versions:
            continue
        clean_title = DECORATION_RE.sub("", raw_title).strip()
        if fuzz.partial_ratio(base_title, clean_title.lower()) < 85:
            continue
        row_artists = {
            str(a.get("name", "")).lower()
            for a in row.get("artists") or []
            if isinstance(a, dict)
        }
        if song_artists and not any(
            fuzz.ratio(a, b) >= 85 for a in song_artists for b in row_artists
        ):
            continue
        length = video_seconds(row)
        if duration and length:
            if length < duration - LENGTH_SLACK_SECONDS:
                continue
            if length > duration * 2 + LENGTH_SLACK_SECONDS:
                continue
        views = video_views(row)
        if best is None or views > best[0]:
            best = (views, row)

    return best[1] if best else None


def tag_video(ffmpeg, source, target, song):
    command = [
        ffmpeg,
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-map",
        "0",
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-metadata",
        f"title={song.name}",
        "-metadata",
        f"artist={', '.join(song.artists)}",
        "-metadata",
        f"album={song.album_name or ''}",
        "-metadata:s:a:0",
        f"title={song.name}",
        str(target),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RequestError("Could not tag the downloaded video")


def download_video(song, out_dir, ffmpeg, cookies):
    from ytmusicapi import YTMusic
    from yt_dlp import YoutubeDL

    emit({"event": "stage", "stage": "matching"})
    artist = song.artists[0] if song.artists else ""
    title = TITLE_SUFFIX_RE.sub("", song.name).strip() or song.name
    rows = YTMusic().search(f"{artist} {title}", filter="videos", limit=10)
    row = pick_music_video(rows, song)
    if row is None:
        return None

    folder = song_folder(out_dir, song)
    stem = safe_name(song.name, "Untitled")
    target = folder / f"{stem}.mp4"
    if target.exists():
        return target

    folder.mkdir(parents=True, exist_ok=True)
    staging = folder / f".{stem}.download"
    height = f"[height<={MAX_VIDEO_HEIGHT}]"
    options = {
        "format": (
            f"bv*{height}[vcodec^=avc1]+ba[ext=m4a]/b{height}[ext=mp4]/"
            f"bv*{height}+ba/b{height}/b"
        ),
        "merge_output_format": "mp4",
        "outtmpl": str(staging) + ".%(ext)s",
        "ffmpeg_location": ffmpeg,
        "noplaylist": True,
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
    }
    if cookies:
        options["cookiefile"] = cookies
    options.update(youtube_options())

    emit({"event": "stage", "stage": "downloading"})
    try:
        with YoutubeDL(options) as ydl:
            ydl.download([f"https://www.youtube.com/watch?v={row['videoId']}"])
        downloaded = Path(str(staging) + ".mp4")
        if not downloaded.is_file():
            raise RequestError("The music video download did not produce a file")
        tag_video(ffmpeg, downloaded, target, song)
    finally:
        for leftover in folder.glob(f"{glob_escape(staging.name)}*"):
            leftover.unlink(missing_ok=True)
        if not target.exists():
            remove_empty_parents(folder, out_dir)
    return target


def glob_escape(name):
    return re.sub(r"([\[\]*?])", r"[\1]", name)


class SlskdBusy(RequestError):
    pass


class Slskd:
    def __init__(self, url, api_key, downloads):
        import requests

        self.base = url.rstrip("/") + "/api/v0"
        self.downloads = Path(downloads)
        self.session = requests.Session()
        self.session.headers["X-API-Key"] = api_key

    @staticmethod
    def from_env():
        url = os.environ.get("NIGHTINGALE_SLSKD_URL", "").strip()
        api_key = os.environ.get("NIGHTINGALE_SLSKD_API_KEY", "").strip()
        downloads = os.environ.get("NIGHTINGALE_SLSKD_DOWNLOADS", "").strip()
        if not (url and api_key and downloads):
            return None
        if not re.match(r"^https?://", url):
            raise RequestError("NIGHTINGALE_SLSKD_URL must be an http(s) URL")
        return Slskd(url, api_key, downloads)

    def call(self, method, path, body=None):
        response = self.session.request(
            method, self.base + path, json=body, timeout=15
        )
        if response.status_code == 429:
            raise SlskdBusy()
        if response.status_code >= 400:
            raise RequestError(f"Soulseek answered {response.status_code}")
        return response.json() if response.content else None

    def search(self, text):
        search_id = str(uuid.uuid4())
        body = {
            "id": search_id,
            "searchText": text,
            "searchTimeout": SOULSEEK_SEARCH_MS,
            "filterResponses": True,
        }
        for attempt in range(SOULSEEK_START_ATTEMPTS):
            try:
                self.call("POST", "/searches", body)
                break
            except SlskdBusy:
                if attempt == SOULSEEK_START_ATTEMPTS - 1:
                    raise RequestError("Soulseek is busy")
                time.sleep(1 + attempt)
        try:
            deadline = time.monotonic() + SOULSEEK_SEARCH_MS / 1000 + 15
            while time.monotonic() < deadline:
                state = self.call("GET", f"/searches/{search_id}") or {}
                if "Completed" in str(state.get("state", "")):
                    break
                time.sleep(1)
            return self.call("GET", f"/searches/{search_id}/responses") or []
        finally:
            try:
                self.call("DELETE", f"/searches/{search_id}")
            except Exception:
                pass

    def fetch(self, username, remote, size):
        batch_id = str(uuid.uuid4())
        destination = f"nightingale-{batch_id}"
        batch = self.call(
            "POST",
            "/transfers/downloads/batches",
            {
                "id": batch_id,
                "username": username,
                "files": [{"filename": remote, "size": size}],
                "options": {"destination": destination},
            },
        ) or {}
        if batch.get("failures"):
            raise RequestError("The Soulseek peer refused the download")

        folder = self.downloads / destination
        started = time.monotonic()
        transfer = {}
        try:
            while True:
                found = self.call("GET", f"/transfers/downloads/batches/{batch_id}")
                transfers = (found or {}).get("transfers") or []
                transfer = transfers[0] if transfers else {}
                state = str(transfer.get("state", ""))
                if "Succeeded" in state:
                    break
                if "Completed" in state:
                    raise RequestError("The Soulseek transfer failed")
                waited = time.monotonic() - started
                queued = "Queued" in state or not state
                if queued and waited > SOULSEEK_QUEUE_SECONDS:
                    raise RequestError("The Soulseek peer is busy")
                if waited > SOULSEEK_TRANSFER_SECONDS:
                    raise RequestError("The Soulseek transfer took too long")
                time.sleep(2)
            files = list(folder.iterdir()) if folder.is_dir() else []
            if len(files) != 1 or files[0].is_symlink() or not files[0].is_file():
                raise RequestError("The Soulseek download is missing")
            if files[0].stat().st_size > SOULSEEK_MAX_BYTES:
                raise RequestError("The Soulseek download is too large")
            return files[0], folder
        except Exception:
            self.cancel(username, transfer.get("id"))
            shutil.rmtree(folder, ignore_errors=True)
            raise

    def wait_until_idle(self, timeout):
        """Wait until no Soulseek download is transferring."""
        deadline = time.monotonic() + timeout
        while True:
            users = self.call("GET", "/transfers/downloads") or []
            busy = any(
                "InProgress" in str(file.get("state", ""))
                or "Initializing" in str(file.get("state", ""))
                for user in users
                for directory in user.get("directories") or []
                for file in directory.get("files") or []
            )
            if not busy:
                return True
            if time.monotonic() > deadline:
                return False
            time.sleep(5)

    def cancel(self, username, transfer_id):
        if not transfer_id:
            return
        from urllib.parse import quote

        try:
            self.call(
                "DELETE",
                f"/transfers/downloads/{quote(username, safe='')}/{transfer_id}?remove=true",
            )
        except Exception:
            pass


def remote_name(remote):
    return re.split(r"[\\/]", remote)[-1]


def soulseek_format(file):
    """The accepted format named by the file name itself, or None."""
    extension = Path(remote_name(str(file.get("filename") or ""))).suffix.lower()
    if extension == ".flac":
        return "flac"
    if extension == ".mp3" and (file.get("bitRate") or 0) >= SOULSEEK_MP3_BITRATE:
        return "mp3"
    return None


def soulseek_candidates(responses, song):
    from rapidfuzz import fuzz

    wanted_versions = {w.lower() for w in OTHER_VERSION_RE.findall(song.name)}
    base_title = TITLE_SUFFIX_RE.sub("", song.name).strip().lower() or song.name.lower()
    artists = [a.lower() for a in song.artists]
    duration = float(song.duration) if song.duration else None
    ranked = []

    for response in responses:
        if not isinstance(response, dict) or not response.get("username"):
            continue
        for file in response.get("files") or []:
            remote = str(file.get("filename") or "")
            size = file.get("size")
            audio_format = soulseek_format(file)
            if not remote or audio_format is None:
                continue
            if not isinstance(size, int) or not 0 < size <= SOULSEEK_MAX_BYTES:
                continue
            name = remote_name(remote).lower()
            versions = {w.lower() for w in OTHER_VERSION_RE.findall(name)}
            if versions - wanted_versions:
                continue
            if fuzz.partial_ratio(base_title, name) < 90:
                continue
            if artists and not any(
                fuzz.partial_ratio(a, remote.lower()) >= 85 for a in artists
            ):
                continue
            length = file.get("length")
            if duration and isinstance(length, (int, float)):
                if abs(length - duration) > SOULSEEK_LENGTH_SLACK_SECONDS:
                    continue
            ranked.append(
                (
                    (
                        not response.get("hasFreeUploadSlot"),
                        audio_format != "mp3",
                        not isinstance(length, (int, float)),
                        response.get("queueLength") or 0,
                        -(response.get("uploadSpeed") or 0),
                    ),
                    response["username"],
                    remote,
                    size,
                    audio_format,
                )
            )

    ranked.sort(key=lambda item: item[0])
    return [item[1:] for item in ranked[:SOULSEEK_CANDIDATES]]


def tag_audio(ffmpeg, source, target, song):
    command = [
        ffmpeg,
        "-nostdin",
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(source),
        "-map",
        "0:a:0",
        "-map",
        "0:v?",
        "-c",
        "copy",
        "-metadata",
        f"title={song.name}",
        "-metadata",
        f"artist={', '.join(song.artists)}",
        "-metadata",
        f"album={song.album_name or ''}",
        str(target),
    ]
    result = subprocess.run(command, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise RequestError("Could not tag the Soulseek download")


def verify_audio(path, audio_format, song):
    from mutagen.flac import FLAC
    from mutagen.mp3 import MP3

    try:
        audio = FLAC(path) if audio_format == "flac" else MP3(path)
    except Exception:
        raise RequestError(f"The Soulseek download is not {audio_format.upper()} audio")
    info = audio.info
    if audio_format == "mp3" and info.bitrate < SOULSEEK_MP3_BITRATE * 1000:
        raise RequestError("The Soulseek download is below 320 kbps")
    duration = float(song.duration) if song.duration else None
    if duration and abs(info.length - duration) > SOULSEEK_LENGTH_SLACK_SECONDS:
        raise RequestError("The Soulseek download has the wrong length")


def download_soulseek(slskd, song, out_dir, ffmpeg):
    emit({"event": "stage", "stage": "matching"})
    artist = song.artists[0] if song.artists else ""
    title = TITLE_SUFFIX_RE.sub("", song.name).strip() or song.name
    candidates = []
    search_error = None
    for text in dict.fromkeys(filter(None, [f"{artist} {title}".strip(), title])):
        try:
            candidates = soulseek_candidates(slskd.search(text), song)
            search_error = None
        except RequestError as error:
            search_error = error
            continue
        if candidates:
            break
    if not candidates:
        raise search_error or RequestError("no MP3 320 or FLAC match")

    emit({"event": "stage", "stage": "downloading"})
    folder = song_folder(out_dir, song)
    stem = track_stem(song)
    last_error = None
    for username, remote, size, audio_format in candidates:
        try:
            source, transfer_folder = slskd.fetch(username, remote, size)
        except RequestError as error:
            last_error = error
            continue
        target = folder / f"{stem}.{audio_format}"
        staging = out_dir / f".{stem}.soulseek.{audio_format}"
        try:
            tag_audio(ffmpeg, source, staging, song)
            verify_audio(staging, audio_format, song)
            folder.mkdir(parents=True, exist_ok=True)
            staging.replace(target)
        except RequestError as error:
            last_error = error
            continue
        finally:
            staging.unlink(missing_ok=True)
            shutil.rmtree(transfer_folder, ignore_errors=True)
        return target
    raise last_error or RequestError("no peer could send the song")


class Gluetun:
    """The gluetun VPN container's control API, used to switch exits."""

    def __init__(self, url, api_key):
        import requests

        self.base = url.rstrip("/") + "/v1"
        self.session = requests.Session()
        self.session.headers["X-API-Key"] = api_key

    @staticmethod
    def from_env():
        url = env_url("NIGHTINGALE_GLUETUN_URL", "http|https")
        api_key = os.environ.get("NIGHTINGALE_GLUETUN_API_KEY", "").strip()
        return Gluetun(url, api_key) if url and api_key else None

    def call(self, method, path, body=None):
        response = self.session.request(method, self.base + path, json=body, timeout=15)
        if response.status_code >= 400:
            raise RequestError(f"The VPN answered {response.status_code}")
        return response.json() if response.content else {}

    def reconnect(self):
        """Reconnect the VPN, which picks another random server, and wait
        until traffic leaves from a new address. A server that does not
        connect is replaced by gluetun's own health check, so this waits
        long enough for that, then settles for a working tunnel."""
        before = proxy_exit_ip()
        self.call("PUT", "/vpn/status", {"status": "stopped"})
        self.call("PUT", "/vpn/status", {"status": "running"})
        deadline = time.monotonic() + VPN_CONNECT_SECONDS
        while time.monotonic() < deadline:
            time.sleep(3)
            current = proxy_exit_ip()
            if current and current != before:
                return
        if not youtube_reachable():
            raise RequestError("The VPN did not reconnect")


def proxied(url):
    import requests

    proxy = youtube_proxy()
    proxies = {"http": proxy, "https": proxy} if proxy else None
    return requests.get(url, proxies=proxies, timeout=10)


def proxy_exit_ip():
    """The public address YouTube traffic currently leaves from."""
    try:
        response = proxied("https://api.ipify.org")
        return response.text.strip() if response.status_code == 200 else ""
    except Exception:
        return ""


def youtube_reachable():
    try:
        return proxied("https://www.youtube.com/generate_204").status_code == 204
    except Exception:
        return False


def error_causes(error):
    causes = []
    while error is not None and len(causes) < 5:
        causes.append(str(error))
        error = error.__cause__ or error.__context__
    return causes


def is_bot_check(error):
    return any(BOT_CHECK_RE.search(cause) for cause in error_causes(error))


def switch_vpn_exit(slskd, tried_since):
    """Move the VPN to another exit after YouTube blocked the current one.
    Parallel downloads share one switch: whoever finds that the exit already
    changed since its own attempt began simply tries again. The switch waits
    for running Soulseek transfers, which a reconnect would cut off."""
    import fcntl

    gluetun = Gluetun.from_env()
    if gluetun is None:
        return False
    runtime = Path(__file__).resolve().parent
    with open(runtime / ".vpn-switch.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        stamp = runtime / ".vpn-switched"
        if stamp.exists() and stamp.stat().st_mtime > tried_since:
            return True
        if slskd is not None and not slskd.wait_until_idle(VPN_IDLE_WAIT_SECONDS):
            return False
        gluetun.reconnect()
        stamp.touch()
        return True


def with_fresh_exit(step, slskd):
    """Run a YouTube step, switching VPN exits when YouTube blocks it."""
    for attempt in range(VPN_ROTATIONS + 1):
        started = time.time()
        try:
            return step()
        except Exception as error:
            if attempt == VPN_ROTATIONS or not is_bot_check(error):
                raise
            if not switch_vpn_exit(slskd, started):
                raise


def youtube_problem(error, cookies):
    message = error_message(error)
    if not is_bot_check(error):
        return message
    if youtube_proxy():
        return "YouTube blocked the download through the proxy; try again later"
    if cookies:
        return "YouTube rejected the download; the YouTube cookies have expired, replace them"
    return "YouTube blocked the download from this server; add YouTube cookies to allow it"


def download(details, out_dir, ffmpeg, video, cookies):
    from spotdl.types.song import Song

    song = Song.from_dict(json.loads(details))
    if not TRACK_ID_RE.match(song.song_id):
        raise RequestError("Invalid track id")
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    spotdl = init_spotdl(
        ffmpeg,
        {
            "output": str(out_dir / ".incoming" / "{artists} - {title}.{output-ext}"),
            "format": "mp3",
            "overwrite": "skip",
            "threads": 1,
            "simple_tui": True,
            "log_level": "ERROR",
            "cookie_file": cookies,
            "yt_dlp_args": youtube_args(),
        },
    )
    emit({"event": "stage", "stage": "matching"})

    path = None
    youtube_error = None
    soulseek_error = None
    slskd = Slskd.from_env()
    if video:
        try:
            path = with_fresh_exit(
                lambda: download_video(song, out_dir, ffmpeg, cookies), slskd
            )
        except Exception as error:
            youtube_error = error
    if path is None and slskd is not None:
        try:
            path = download_soulseek(slskd, song, out_dir, ffmpeg)
        except Exception as error:
            soulseek_error = error
    if path is None:
        try:
            path = with_fresh_exit(
                lambda: download_audio(spotdl, song, out_dir, cookies), slskd
            )
        except Exception as error:
            youtube_error = error
    if path is None:
        problem = youtube_problem(youtube_error, cookies)
        if soulseek_error is None:
            raise RequestError(problem)
        raise RequestError(
            f"Soulseek: {error_message(soulseek_error)[:140]}. YouTube: {problem[:140]}"
        )
    return path.relative_to(out_dir).as_posix()


def serve(ffmpeg, cookies):
    init_spotdl(ffmpeg)
    if cookies:
        threading.Thread(target=keep_cookies_fresh, args=(cookies,), daemon=True).start()
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
            if "track_id" in request:
                emit({"event": "details", "song": track_details(str(request["track_id"]))})
                continue
            query = str(request["query"]).strip()
            emit(lookup(query, max(1, int(request["limit"]))))
        except Exception as error:
            emit({"event": "error", "message": error_message(error)})


def error_message(error):
    return (str(error).strip() or type(error).__name__)[:300]


def main():
    sys.stdout = sys.stderr
    logging.basicConfig(level=logging.ERROR, stream=sys.stderr)
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest="command", required=True)

    serve_cmd = commands.add_parser("serve")
    serve_cmd.add_argument("--ffmpeg", required=True)
    serve_cmd.add_argument("--cookies")

    download_cmd = commands.add_parser("download")
    download_cmd.add_argument("--song", required=True)
    download_cmd.add_argument("--out-dir", required=True)
    download_cmd.add_argument("--ffmpeg", required=True)
    download_cmd.add_argument("--video", action="store_true")
    download_cmd.add_argument("--cookies")

    args = parser.parse_args()
    try:
        route_through_proxy()
        if args.command == "serve":
            serve(args.ffmpeg, args.cookies)
        else:
            name = download(
                args.song, args.out_dir, args.ffmpeg, args.video, args.cookies
            )
            emit({"event": "done", "file": name})
    except Exception as error:
        emit({"event": "error", "message": error_message(error)})
        sys.exit(1)


if __name__ == "__main__":
    main()
