# bilibili-transcript-mcp

[简体中文](README.md)

Read Bilibili subtitle tracks or extract timestamped images of burned-in subtitles. The CLI and stdio MCP server use Node.js 22+ built-ins. Extracting images also requires ffmpeg on PATH or a path in `BILIBILI_FFMPEG_BIN`.

## Quick start

Run from the repository root.

```sh
node bin/cli.mjs --status
node bin/cli.mjs "https://www.bilibili.com/video/BV1nJ411V7bd/?p=103" --format markdown --max-chars 0
node bin/cli.mjs BV1G3TDzYEEq --hardsub --mode sheets --end 30 --json
node bin/cli.mjs --help
```

The first example video may require login. Use `--open-login` with Chrome, Edge, Chromium or Brave, or set `BILIBILI_SESSDATA` or `BILIBILI_COOKIE`. The full cookie takes precedence. Use `--status --probe` to check the live session. A null `loggedIn` means verification is pending or unavailable.

## MCP and Skill

Set the absolute path in your client's stdio configuration.

```json
{
  "mcpServers": {
    "bilibili-transcript": {
      "command": "node",
      "args": ["/absolute/path/to/bin/mcp-server.mjs"]
    }
  }
}
```

Use `fetch_bilibili_transcript` for platform tracks and `extract_bilibili_hardsub` for video frames. Both accept a BV ID or video URL as `bvid` and an optional one-based `page`. Use `check_bilibili_status` for diagnostics and `open_bilibili_browser` for interactive login.

`format: "json"` returns one complete JSON document. For long text responses, use `offset` and `max_chars`. Follow `nextStartSec` with `start_sec` for the next video segment.

Run `npm run install-skill` for `~/.agents/skills/bili-transcript`, or `node tools/install-skill.mjs --target <empty-directory>`. Use a fresh directory for upgrades and review any local edits before replacing your old copy.

## Data and privacy

- Set environment variables in the launching process or use `node --env-file=.env bin/cli.mjs --status` with a local copy of [.env.example](.env.example). Keep credentials private.
- MCP resolves `save_path` and custom `output_dir` inside `BILIBILI_OUTPUT_DIR` (default `~/.bilibili-transcript/output`). Export to a new `.txt`, `.md`, `.srt` or `.json` file. CLI `--save` takes a local path. Each extraction creates its own subdirectory.
- The cache defaults to `~/.cache/bili-transcript` (`BILIBILI_CACHE_DIR`). Platform and vision results expire after 5 and 15 minutes respectively. Expiration controls reuse. Files and image sheets may stay on disk. Stop the server and remove the relevant cache files or sheet directories to clear them.
- The browser can attach to a running CDP session at `http://127.0.0.1:9222`. Local profiles use `BILIBILI_PROFILE_DIR`, an existing `~/.chrome-cdp`, or `~/.bilibili-transcript/browser-profile` in that order. Sign out in the browser to clear login state.
- In `auto` mode, setting `BILIBILI_VLM_API_KEY` sends image sheets, timing information and the video title to the configured vision service. Charges may apply. Choose `--mode sheets` for local extraction. Review your agent's own data policy before asking it to read images.

Run `npm test` for the offline suite. The ffmpeg integration test runs when ffmpeg is available. See [security reporting](SECURITY.md) and the [MIT license](LICENSE).
