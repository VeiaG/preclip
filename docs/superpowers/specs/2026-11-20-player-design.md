# Clip player

## Why

Clips are sometimes opened just to watch them or show them to someone. Today a
click on a clip opens the trim/compress editor, and the only way to simply watch
is the system player. Finding the moment to cut stays in the editor; the player
is for watching.

## Goals

- A click on a clip in a game folder opens a player, not the editor.
- Own controls in the app's style. Chromium's native `<video controls>` is not
  used.
- Captures with a separate mic track: switch between them (one at a time).
  Hearing both at once is not a goal; merging is what the editor is for.

## Non-goals

- Trimming, markers, or any editing in the player.
- Mixing several audio tracks during playback.

## Approaches considered (audio tracks)

1. **Chromium's audio track switch** (chosen). Enable the Blink feature
   `AudioVideoTracks`; `video.audioTracks[i].enabled` switches tracks.
   Verified in Electron 39 on a two-track NVIDIA capture: both tracks are
   listed and switching is exclusive. One track at a time, which is all that is
   wanted.
2. Extract the mic track to a side file and play it in a synced `<audio>`.
   Both at once with separate volumes, but sync code to write and maintain.
   Rejected: hearing both is not wanted.
3. Remux a preview with mixed audio. Perfect sync, but a full-size copy per
   clip and a delay before playback. Rejected.

## Design

**Route** `/player`, state `{ file, siblings }` where `siblings` is the
current folder's list in its current sort/filter order, for next/previous.

**Layout**: top bar with back, clip name, date and size, and buttons
`Edit` (to `/editor`) and `GIF` (to `/gif`) — the same targets the context menu
uses. Video fills the rest, letterboxed on black. Bottom overlay: play/pause,
time, seek bar, audio track switch (only when the file has 2+ tracks), volume,
fullscreen. Under it: previous / `3 / 41` / next.

**Seek bar**: click or drag to seek. Hovering shows a frame preview from the
existing frame-strip cache (`frames:get`), nearest frame to the hovered time.

**Audio tracks**: labelled by order: 1 "Game", 2 "Mic", more "Track N".
The choice is kept when moving to the next clip.

**Keys**: Space or K play/pause; ←/→ seek 5 s; ↑/↓ volume; M mute;
F or double-click fullscreen; PageUp/PageDown previous/next clip; Esc leaves
fullscreen, then goes back.

**Behaviour**: click on the video toggles play; controls hide after 2 s
without mouse movement while playing; volume and mute persist across clips
and restarts (localStorage is enough, it is a per-machine preference); a clip
starts playing on open.

**GIFs** open in the player too (as an `<img>`, no controls besides
next/previous and the top bar) instead of the system viewer.

**Context menu** keeps "Open in editor"; adds "Play" as the first item.

## Left to the builder

Exact styling (follow the existing shadcn/Tailwind look), icons (lucide),
how the media URL is built (reuse the existing media server).
