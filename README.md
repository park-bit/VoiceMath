# VoiceMath

Run `node build.js` and open the generated VoiceMath.html in a recent Edge or Chrome browser for solo dubbing. The standalone file embeds the scripts, styles, illustration and six synthetic voice clips. Microphone permission is needed only to record. Sessions use browser storage, so export a session ZIP before clearing browser data or moving the file.

- Press Space to listen, R to record or stop, and arrow keys to navigate. New takes replace the previous take on that line.
- Preview and exports fill unrecorded lines with the original audio. Mix line changes timing and volume for the mix.
- Import a VoiceMath session or a ZIP with numbered audio clips and matching text and image filenames. Put the speaker before a colon in each text file. Loose clips play sequentially. Optional backing audio can be named backing.wav.
- Pack maker extracts cue audio from a browser-decodable video. It does not separate speech from music. WebM rendering runs in real time through the cue or backing timeline. Keep the tab visible.
- ZIP media is limited to 256 MB with a 15-minute cue timeline. Use short projects because media is processed in memory.

## Development

Run `npm start` with Node 24 or later and open http://127.0.0.1:8040 for multiplayer and GameBanana imports. Create a room from the active pack with an optional display name. Share the invite and have each player open the same pack. Choose roles and ready up before the host starts. Once players record their assigned lines, everyone can preview or export the shared dub.

Rooms, shared takes, and temporary browser session cookies are held in memory for up to 24 hours and cleared when the host closes the room or the server restarts. Export the shared dub or a session ZIP before leaving. Original pack media and solo sessions stay on each device. For players on separate devices, run a shared instance behind an HTTPS reverse proxy preserving the Host header and set VOICEMATH_HTTPS=1. VOICEMATH_HOST and PORT configure the bind address and port.

Run `node build.js` after edits to regenerate VoiceMath.html. Run `npm test` for pack tests. The optional `python check.py` and `python tests/rooms-smoke.py` use Playwright, Edge, simulated microphone input and isolated browser profiles.

## Sample assets and dependencies

VoiceMath includes original sample artwork, synthetic speech generated with Microsoft Zira, vendored fflate, and vendored ogv.js (Ogg Theora WASM video decoder). See `vendor/fflate/LICENSE` and `vendor/ogv/COPYING*` for license notices.

The two-browser room test verifies creating and joining a room, choosing roles, readiness, start, recording permissions, take sharing, and returning to a solo session after the host closes the room.

## GameBanana Dub Mode

Select **Browse GameBanana packs** (or **GameBanana** in the Packs drawer) to browse, search, and sort packs directly from [GameBanana Dub Mode](https://gamebanana.com/mods/cats/44064). Clicking a pack streams the archive directly to the VoiceMath server disk (no ZIP download required on your device), unpacks it entry by entry to keep memory usage low, and serves extracted files with HTTP `Range` support. Local ZIP uploads still work.

By default the server accepts archives up to 1024 MiB compressed and 1280 MiB unpacked, keeping up to 1536 MiB cached for 30 minutes (oldest entries are evicted first) so everyone in a multiplayer room shares the same server-side cache. Configure limits with `VOICEMATH_MAX_PACK_MB`, `VOICEMATH_MAX_EXPANDED_MB`, `VOICEMATH_CACHE_MB`, and `VOICEMATH_CACHE_DIR`. `.zip` works with no extra tools; `.rar` and `.7z` are enabled automatically when `bsdtar` (libarchive) or `7z` is installed (included in the `Dockerfile`). Optionally set `VOICEMATH_GAMEBANANA_FILES` to a comma-separated list of `modId:fileId` pairs to restrict server downloads to specific files.

## Persistent pack cache with Backblaze B2 or Cloudflare R2 (optional)

Set these environment variables on Render (or any host) to permanently cache extracted GameBanana packs in S3-compatible object storage such as **Backblaze B2** (10 GB free, no credit card required) or **Cloudflare R2** (10 GB free, zero egress):

- `R2_ENDPOINT`: S3-compatible endpoint (for Backblaze B2, the bucket's **Endpoint**, e.g. `https://s3.us-west-004.backblazeb2.com`; the SigV4 region is detected automatically). For Cloudflare R2, you can set `R2_ACCOUNT_ID` instead.
- `R2_REGION` (optional): Override the SigV4 region if using another S3-compatible provider.
- `R2_BUCKET`: Bucket name (for example `voicemath-packs`).
- `R2_ACCESS_KEY_ID`: Scoped application key ID with Read & Write access to that bucket (do not use a master key).
- `R2_SECRET_ACCESS_KEY`: Corresponding application key secret.
- `R2_PUBLIC_URL` (optional): Public HTTPS base URL for direct browser downloads with CORS enabled. Leave blank to stream through the server with signed `GET` and HTTP `Range` requests.

After a pack is downloaded once from GameBanana, it is uploaded in the background under `packs/<modId>-<fileId>/` (`manifest.json` last so partial uploads are ignored). Future loads skip GameBanana completely, even after Render sleeps or restarts. Without these variables, VoiceMath falls back to the 30-minute local temp disk cache.

## Hosting on Render

The included `render.yaml` and `Dockerfile` configure a free Docker web service on Node 24 with `libarchive-tools` and `7zip` installed for `.zip`, `.rar`, and `.7z` extraction. Connect the Git repository through **New → Blueprint**. Render sets the service port and provides an HTTPS URL. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

Free web services spin down after 15 minutes without traffic. Cached GameBanana packs, active rooms, and shared takes will be lost when the service sleeps, restarts, or redeploys. Recordings saved in the browser remain available. Export multiplayer work before ending the session. For always-on hosting with larger disk and memory, run the same Docker image on a small VPS (or Oracle Cloud Always Free) with persistent storage. [Render free-tier limits](https://render.com/docs/free)
