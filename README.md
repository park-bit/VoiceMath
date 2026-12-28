# VoiceMath

Run `node build.js` and open the generated VoiceMath.html in a recent Edge or Chrome browser for solo dubbing. The standalone file embeds the scripts, styles, illustration and six synthetic voice clips. Microphone permission is needed only to record. Sessions use browser storage, so export a session ZIP before clearing browser data or moving the file.

- Press Space to listen, R to record or stop, and arrow keys to navigate. New takes replace the previous take on that line.
- Preview and exports fill unrecorded lines with the original audio. Mix line changes timing and volume for the mix.
- Import a VoiceMath session or a ZIP with numbered audio clips and matching text and image filenames. Put the speaker before a colon in each text file. Loose clips play sequentially. Optional backing audio can be named backing.wav.
- Pack maker extracts cue audio from a browser-decodable video. It does not separate speech from music. WebM rendering runs in real time through the cue or backing timeline. Keep the tab visible.
- ZIP media is limited to 256 MB with a 15-minute cue timeline. Use short projects because media is processed in memory.

## Development

Run `npm start` with Node 24 or later and open http://127.0.0.1:8040 for accounts and multiplayer. Create a username and password in Account, then create a room from the active pack. Share the invite and have each player open the same pack. Choose roles and ready up before the host starts. Once players record their assigned lines, everyone can preview or export the shared dub.

The server stores account records and login sessions in SQLite under .voicemath. Rooms and shared takes are held in memory for up to 24 hours and cleared when the host closes the room or the server restarts. Export the shared dub or a session ZIP before leaving. Original pack media and solo sessions stay on each device. For players on separate devices, run a shared instance behind an HTTPS reverse proxy preserving the Host header and set VOICEMATH_HTTPS=1. VOICEMATH_HOST, PORT and VOICEMATH_DATA configure the bind address, port and database directory.

Run `node build.js` after edits to regenerate VoiceMath.html. Run `npm test` for pack tests. The optional `python check.py` and `python tests/rooms-smoke.py` use Playwright, Edge, simulated microphone input and isolated browser profiles.

## Sample assets and dependencies

VoiceMath includes original sample artwork, synthetic speech generated with Microsoft Zira, and vendored fflate. See vendor/fflate/LICENSE for the fflate license.

The two-browser room test verifies account registration, sign-out and sign-in, creating and joining a room, choosing roles, readiness, start, recording permissions, take sharing, and returning to a solo session after the host closes the room.

## Import from GameBanana

Sign in, open **Import a pack ZIP**, and paste a GameBanana mod page URL. Select **Find ZIP files**, pick an enabled ZIP, then select **Open in studio**. VoiceMath fetches and unpacks the archive on the server. Your browser receives the extracted media for playback, recording, and local saving. Local ZIP uploads still work.

Set `VOICEMATH_GAMEBANANA_FILES` on the server to a comma-separated list of specific `modId:fileId` pairs for packs you created or have permission to import and serve. The file picker shows the pair for unapproved files. A mod listing by itself does not grant rights to its audio or video. The importer handles ZIPs compatible with VoiceMath up to 64 MiB compressed and 96 MiB unpacked. The most recent pack is cached on the server for 15 minutes after its last import.

## Temporary hosting on Render

The included `render.yaml` configures a free Node web service. Connect a Git repository containing the VoiceMath source through **New → Blueprint** and supply the approved GameBanana file pairs when prompted. Render sets the service port and provides an HTTPS URL. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

Free web services spin down after 15 minutes without traffic. GameBanana’s server cache, active rooms, shared takes, and SQLite accounts will be lost when the service sleeps, restarts, or redeploys. Recordings saved in the browser remain available. Export multiplayer work before ending the session. Serving pack media uses the service’s outbound bandwidth. [Render free-tier limits](https://render.com/docs/free)
