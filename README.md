# VoiceMath

Browser-based voice recording and dubbing studio for solo sessions and multiplayer rooms.

## Features

- **Solo dubbing studio:** Load a voice pack, listen to each original line, record takes with automatic cue stop, compare waveforms, adjust mix volume and timing per line, preview the full dub, and export WAV, session ZIP, or WebM video.
- **GameBanana Dub Mode browser (`/packs/`):** Browse, search, and sort packs from [GameBanana Dub Mode](https://gamebanana.com/mods/cats/44064), open pack detail pages (`/packs/<modId>/`) with screenshots and file info, and download archives directly on the server without downloading ZIPs to your device.
- **Per-character downloads:** Choose which character(s) to download before opening the studio. Backing tracks and selected lines transfer in a single streaming bundle; cue images and unselected lines lazy-load on demand. The studio auto-filters the script and Next/Previous navigation to your selected characters.
- **Video streaming:** Streams MP4, WebM, MOV, and OGV videos over HTTP `Range` requests. Ogg Theora (`.ogv`) videos play client-side through vendored `ogv.js` WASM decoding.
- **Role-first multiplayer rooms:** Create a room from any pack, share the invite link (`?room=CODE`), pick character roles in the lobby, and let guests download only their assigned characters' lines. Takes sync automatically while the room is open.
- **Pack maker:** Build new voice packs directly from a browser-decodable video.
- **Local sessions:** Solo sessions save in browser storage (IndexedDB). Export a session ZIP before clearing browser data or switching devices.

## Controls

- `Space`: play the original line
- `R`: start or stop recording
- `Left` / `Right` arrows: move to the previous or next line (filtered to your selected character or assigned role)

## Requirements

- Node.js 24 or later (for the server and tests)
- Optional: `bsdtar` (`libarchive-tools`) or `7z` (`7zip`) for `.rar` and `.7z` extraction (included in the `Dockerfile`; `.zip` needs no extra tools)

## Running locally

```bash
npm start
```

Open `http://127.0.0.1:8040`.

To build the standalone offline HTML file (`VoiceMath.html`) for solo local ZIP dubbing:

```bash
node build.js
```

Open the generated `VoiceMath.html` in a recent Edge or Chrome browser.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8040` | Server port |
| `VOICEMATH_HOST` | `127.0.0.1` (`0.0.0.0` on Render) | Bind address |
| `VOICEMATH_HTTPS` | `0` (`1` on Render) | Set `1` behind an HTTPS reverse proxy |
| `VOICEMATH_MAX_PACK_MB` | `1024` | Max compressed archive size (MiB) |
| `VOICEMATH_MAX_EXPANDED_MB` | `1280` | Max extracted pack size (MiB) |
| `VOICEMATH_CACHE_MB` | `1536` | Local temp cache budget before LRU eviction (MiB) |
| `VOICEMATH_CACHE_DIR` | OS temp folder | Directory for extracted pack cache |
| `VOICEMATH_GAMEBANANA_FILES` | empty | Optional comma-separated `modId:fileId` allowlist |

### Optional S3-compatible persistent pack cache (Backblaze B2 or Cloudflare R2)

Set these environment variables to keep extracted packs cached across server restarts:

- `R2_ENDPOINT`: S3-compatible endpoint (for Backblaze B2, e.g. `https://s3.us-west-004.backblazeb2.com`; region is inferred automatically). For Cloudflare R2, `R2_ACCOUNT_ID` can be set instead.
- `R2_REGION`: Optional region override for other S3-compatible providers.
- `R2_BUCKET`: Bucket name.
- `R2_ACCESS_KEY_ID`: Scoped key ID with Read and Write access to the bucket (do not use a master key).
- `R2_SECRET_ACCESS_KEY`: Corresponding secret key.
- `R2_PUBLIC_URL`: Optional public HTTPS base URL for direct downloads with CORS enabled.
- `R2_DIRECT`: Optional; set `1` to serve SigV4 presigned GET URLs directly from object storage (requires bucket CORS).

Without object storage configured, VoiceMath uses the 30-minute local temp disk cache.

## Testing

```bash
npm test
```

Optional Playwright smoke scripts (`python check.py` and `python tests/rooms-smoke.py`) require Playwright and Edge.

## Deployment (Render)

`render.yaml` and `Dockerfile` configure a Docker web service on Node 24 with `libarchive-tools` and `7zip` installed for `.zip`, `.rar`, and `.7z` packs. Static assets are pre-compressed with Brotli and gzip and served with `ETag` revalidation.

Rooms, shared takes, and temporary browser session cookies live in memory for up to 24 hours and reset when the server restarts or sleeps (Render's free tier spins down after 15 minutes of inactivity). Export finished dubs or session ZIPs before ending a session.

## Third-party assets

VoiceMath includes original artwork, synthetic sample speech, and the following vendored third-party components, each under its own license:

- `vendor/fflate/LICENSE` (fflate)
- `vendor/ogv/COPYING*` (ogv.js, libogg, libtheora, libvorbis)
- `vendor/fonts/OFL-bricolagegrotesque.txt` and `vendor/fonts/OFL-figtree.txt` (Bricolage Grotesque and Figtree, SIL Open Font License 1.1)

## License

Copyright (c) 2026 park-bit. All Rights Reserved.

This repository is public for viewing and reference only. You may **not** copy, modify, redistribute, rebrand, resell, or publicly/commercially host VoiceMath or its original assets without prior written permission. See [LICENSE](LICENSE) for full terms. Third-party files in `vendor/` remain under their respective licenses.
