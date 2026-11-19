import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  Gamepad2,
  Maximize,
  Mic,
  Minimize,
  Pause,
  Play,
  Scissors,
  Volume1,
  Volume2,
  VolumeX,
  Image as ImageIcon
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn, formatSize } from '@/lib/utils'

export interface PlayerFile {
  name: string
  fullPath: string
  size: number
  modifiedAt: number
}

export interface PlayerState {
  /** The folder's clips in the order the grid showed them. */
  siblings: PlayerFile[]
  index: number
}

/**
 * Chromium only exposes `audioTracks` with the AudioVideoTracks Blink feature,
 * which the main process turns on. lib.dom has no types for it.
 */
interface AudioTrackLike {
  enabled: boolean
}
type VideoWithTracks = HTMLVideoElement & { audioTracks?: ArrayLike<AudioTrackLike> }

const FRAME_COUNT = 20
const SEEK_STEP = 5
const VOLUME_STEP = 0.1
const IDLE_HIDE_MS = 2000

// Per-machine preferences: losing them is harmless, so localStorage will do.
function loadNumber(key: string, fallback: number): number {
  try {
    const v = Number(localStorage.getItem(key))
    return localStorage.getItem(key) !== null && Number.isFinite(v) ? v : fallback
  } catch {
    return fallback
  }
}
function save(key: string, value: string | number | boolean): void {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    /* private mode or storage full: the preference just isn't remembered */
  }
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = Math.floor(sec % 60)
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`
}

function isGifName(name: string): boolean {
  return name.toLowerCase().endsWith('.gif')
}

/** Enable audio track `want` (clamped) and disable the rest. */
function selectAudioTrack(video: VideoWithTracks | null, want: number): void {
  const tracks = video?.audioTracks
  if (!tracks || tracks.length < 2) return
  const i = Math.min(want, tracks.length - 1)
  // Enable first: a moment with no enabled track would drop the audio.
  tracks[i].enabled = true
  for (let k = 0; k < tracks.length; k++) if (k !== i) tracks[k].enabled = false
}

function trackLabel(i: number): string {
  if (i === 0) return 'Game'
  if (i === 1) return 'Mic'
  return `Track ${i + 1}`
}

// ── Draggable bar (seek and volume) ───────────────────────────────────────────

function Bar({
  value,
  onChange,
  onHover,
  className,
  children
}: {
  /** 0..1 */
  value: number
  onChange: (v: number) => void
  onHover?: (v: number | null, x: number, width: number) => void
  className?: string
  children?: React.ReactNode
}): React.JSX.Element {
  const [dragging, setDragging] = useState(false)

  const at = (e: React.PointerEvent): [number, number, number] => {
    const r = e.currentTarget.getBoundingClientRect()
    const x = Math.min(Math.max(e.clientX - r.left, 0), r.width)
    return [r.width ? x / r.width : 0, x, r.width]
  }

  return (
    <div
      className={cn(
        'group/bar relative h-4 flex items-center cursor-pointer touch-none',
        className
      )}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        setDragging(true)
        onChange(at(e)[0])
      }}
      onPointerMove={(e) => {
        const [v, x, w] = at(e)
        if (dragging) onChange(v)
        onHover?.(v, x, w)
      }}
      onPointerUp={() => setDragging(false)}
      onPointerLeave={() => !dragging && onHover?.(null, 0, 0)}
    >
      <div
        className={cn(
          'relative w-full rounded-full bg-white/25 transition-[height]',
          dragging ? 'h-1.5' : 'h-1 group-hover/bar:h-1.5'
        )}
      >
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-primary"
          style={{ width: `${value * 100}%` }}
        />
      </div>
      <div
        className={cn(
          'absolute top-1/2 w-3 h-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow transition-opacity',
          dragging ? 'opacity-100' : 'opacity-0 group-hover/bar:opacity-100'
        )}
        style={{ left: `${value * 100}%` }}
      />
      {children}
    </div>
  )
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function Player(): React.JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const state = location.state as PlayerState | null
  const siblings = useMemo(() => state?.siblings ?? [], [state])
  const index = Math.min(Math.max(state?.index ?? 0, 0), Math.max(siblings.length - 1, 0))
  const file = siblings[index] ?? null
  const gif = file ? isGifName(file.name) : false

  const [mediaPort, setMediaPort] = useState(0)
  useEffect(() => {
    window.api.mediaPort().then(setMediaPort)
  }, [])
  const url = (p: string): string => `http://127.0.0.1:${mediaPort}/${encodeURIComponent(p)}`

  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<VideoWithTracks>(null)

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(() =>
    Math.min(Math.max(loadNumber('player.volume', 1), 0), 1)
  )
  const [muted, setMuted] = useState(() => loadNumber('player.muted', 0) === 1)
  const [trackCount, setTrackCount] = useState(1)
  const [track, setTrack] = useState(() => loadNumber('player.audioTrack', 0))
  const [fullscreen, setFullscreen] = useState(false)
  const [controlsVisible, setControlsVisible] = useState(true)
  const [overControls, setOverControls] = useState(false)

  const [frames, setFrames] = useState<{ path: string; urls: string[] } | null>(null)
  const framesRequested = useRef<string | null>(null)
  /** Seek-bar hover: fraction, and where to centre the preview (already clamped). */
  const [hover, setHover] = useState<{ v: number; left: number } | null>(null)

  // ── Navigation ──

  const go = useCallback(
    (i: number) => {
      if (i < 0 || i >= siblings.length || i === index) return
      // Replace, so Back leaves the player instead of stepping through clips,
      // and returning from the editor reopens the clip that was showing.
      navigate('/player', { replace: true, state: { siblings, index: i } satisfies PlayerState })
    },
    [navigate, siblings, index]
  )

  const openIn = (route: '/editor' | '/gif'): void => {
    if (!file) return
    navigate(route, { state: { file: { path: file.fullPath, name: file.name, size: file.size } } })
  }

  // ── Per-clip reset ──

  // Reset per-clip state when the clip changes (React's "adjust state while
  // rendering" pattern, rather than an effect that renders twice).
  const [shownPath, setShownPath] = useState(file?.fullPath)
  if (file?.fullPath !== shownPath) {
    setShownPath(file?.fullPath)
    setTime(0)
    setDuration(0)
    setTrackCount(1)
    setHover(null)
    setControlsVisible(true)
  }

  // ── Video wiring ──

  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    v.volume = volume
    v.muted = muted
  }, [volume, muted, file?.fullPath])

  const applyTrack = (want: number): void => selectAudioTrack(videoRef.current, want)

  const onLoadedMetadata = (): void => {
    const v = videoRef.current
    if (!v) return
    setDuration(v.duration)
    const n = v.audioTracks?.length ?? 1
    setTrackCount(n)
    applyTrack(track)
  }

  const chooseTrack = (i: number): void => {
    setTrack(i)
    save('player.audioTrack', i)
    applyTrack(i)
  }

  // timeupdate fires ~4x a second, which makes the playhead step; follow the
  // video every frame while it plays instead.
  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = (): void => {
      const v = videoRef.current
      if (v) setTime(v.currentTime)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing])

  const togglePlay = useCallback(() => {
    const v = videoRef.current
    if (!v) return
    if (v.paused || v.ended) v.play().catch(() => {})
    else v.pause()
  }, [])

  const seekTo = useCallback((t: number) => {
    const v = videoRef.current
    if (!v || !Number.isFinite(v.duration)) return
    v.currentTime = Math.min(Math.max(t, 0), v.duration)
    setTime(v.currentTime)
  }, [])

  const changeVolume = useCallback((vol: number) => {
    const clamped = Math.min(Math.max(vol, 0), 1)
    setVolume(clamped)
    save('player.volume', clamped.toFixed(2))
    if (clamped > 0) {
      setMuted(false)
      save('player.muted', 0)
    }
  }, [])

  const toggleMute = useCallback(() => {
    setMuted((m) => {
      save('player.muted', m ? 0 : 1)
      return !m
    })
  }, [])

  // ── Fullscreen ──

  const lastFullscreenExit = useRef(0)
  useEffect(() => {
    const onChange = (): void => {
      const on = document.fullscreenElement === stageRef.current
      if (!on) lastFullscreenExit.current = performance.now()
      setFullscreen(on)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    else stageRef.current?.requestFullscreen().catch(() => {})
  }, [])

  // ── Auto-hiding controls ──

  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const poke = useCallback(() => {
    setControlsVisible(true)
    if (idleTimer.current) clearTimeout(idleTimer.current)
    idleTimer.current = setTimeout(() => setControlsVisible(false), IDLE_HIDE_MS)
  }, [])
  useEffect(
    () => () => {
      if (idleTimer.current) clearTimeout(idleTimer.current)
    },
    []
  )
  // Controls stay up while paused or while the seek preview is open.
  const showControls = controlsVisible || overControls || !playing || hover !== null || gif

  // ── Keyboard ──

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.ctrlKey || e.altKey || e.metaKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return

      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          if (gif) return
          e.preventDefault()
          togglePlay()
          break
        case 'ArrowLeft':
          if (gif) return
          e.preventDefault()
          seekTo((videoRef.current?.currentTime ?? 0) - SEEK_STEP)
          break
        case 'ArrowRight':
          if (gif) return
          e.preventDefault()
          seekTo((videoRef.current?.currentTime ?? 0) + SEEK_STEP)
          break
        case 'ArrowUp':
          e.preventDefault()
          changeVolume(volume + VOLUME_STEP)
          break
        case 'ArrowDown':
          e.preventDefault()
          changeVolume(volume - VOLUME_STEP)
          break
        case 'm':
        case 'M':
          toggleMute()
          break
        case 'f':
        case 'F':
          toggleFullscreen()
          break
        case 'PageUp':
          e.preventDefault()
          go(index - 1)
          break
        case 'PageDown':
          e.preventDefault()
          go(index + 1)
          break
        case 'Escape':
          // Chromium may also deliver the Esc that just left fullscreen;
          // that one must not leave the page too.
          if (document.fullscreenElement) return
          if (performance.now() - lastFullscreenExit.current < 300) return
          navigate(-1)
          break
        default:
          return
      }
      poke()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    gif,
    togglePlay,
    seekTo,
    changeVolume,
    volume,
    toggleMute,
    toggleFullscreen,
    go,
    index,
    navigate,
    poke
  ])

  // ── Seek preview frames ──

  const requestFrames = (): void => {
    if (!file || gif || !mediaPort || framesRequested.current === file.fullPath) return
    framesRequested.current = file.fullPath
    const path = file.fullPath
    window.api
      .getFrames(path, FRAME_COUNT)
      .then((paths) => setFrames({ path, urls: paths.map(url) }))
      .catch(() => {
        framesRequested.current = null
      })
  }

  const previewFrame = (v: number): string | null => {
    const urls = frames && frames.path === file?.fullPath ? frames.urls : []
    if (urls.length === 0) return null
    // Frame i was taken at the middle of slice i (see main/frames.ts).
    return urls[Math.min(Math.floor(v * urls.length), urls.length - 1)]
  }

  // ── Render ──

  if (!file) {
    return (
      <div className="flex flex-col h-full items-center justify-center gap-4">
        <p className="text-muted-foreground text-sm">No clip selected</p>
        <Button variant="outline" size="sm" onClick={() => navigate('/hub')}>
          Back to Library
        </Button>
      </div>
    )
  }

  const progress = duration > 0 ? time / duration : 0
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="px-4 py-3 border-b flex items-center gap-3 shrink-0">
        <button
          onClick={() => navigate(-1)}
          className="p-1.5 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors shrink-0"
          title="Back (Esc)"
        >
          <ArrowLeft className="w-4 h-4" />
        </button>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold truncate">{file.name}</p>
          <p className="text-xs text-muted-foreground">
            {formatSize(file.size)} &bull;{' '}
            {new Date(file.modifiedAt).toLocaleString(undefined, {
              month: 'short',
              day: 'numeric',
              hour: '2-digit',
              minute: '2-digit'
            })}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => window.api.showInFolder(file.fullPath)}
          className="h-8 px-2 shrink-0 text-muted-foreground"
          title="Show in folder"
        >
          <FolderOpen className="w-4 h-4" />
        </Button>
        {!gif && (
          <>
            <Button
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 shrink-0"
              onClick={() => openIn('/gif')}
            >
              <ImageIcon className="w-3.5 h-3.5" />
              GIF
            </Button>
            <Button size="sm" className="h-8 gap-1.5 shrink-0" onClick={() => openIn('/editor')}>
              <Scissors className="w-3.5 h-3.5" />
              Edit
            </Button>
          </>
        )}
      </div>

      {/* Stage */}
      <div
        ref={stageRef}
        className={cn(
          'relative flex-1 min-h-0 bg-black select-none',
          !showControls && 'cursor-none'
        )}
        onPointerMove={poke}
      >
        {gif ? (
          <img
            key={file.fullPath}
            src={mediaPort ? url(file.fullPath) : undefined}
            alt=""
            className="absolute inset-0 w-full h-full object-contain"
          />
        ) : (
          <video
            key={file.fullPath}
            ref={videoRef}
            src={mediaPort ? url(file.fullPath) : undefined}
            autoPlay
            className="absolute inset-0 w-full h-full object-contain"
            onLoadedMetadata={onLoadedMetadata}
            onPlay={() => setPlaying(true)}
            onPause={() => {
              setPlaying(false)
              setTime(videoRef.current?.currentTime ?? 0)
            }}
            onEnded={() => setPlaying(false)}
            onSeeked={() => setTime(videoRef.current?.currentTime ?? 0)}
            onClick={togglePlay}
            onDoubleClick={toggleFullscreen}
          />
        )}

        {/* Big play button while paused */}
        {!gif && !playing && duration > 0 && (
          <button
            onClick={togglePlay}
            className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 p-4 rounded-full bg-black/50 backdrop-blur-sm text-white hover:bg-black/70 transition-colors"
          >
            <Play className="w-7 h-7 fill-current" />
          </button>
        )}

        {/* Controls */}
        {!gif && (
          <div
            className={cn(
              'absolute inset-x-0 bottom-0 px-4 pb-3 pt-10 bg-gradient-to-t from-black/80 via-black/40 to-transparent transition-opacity duration-200',
              showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
            )}
            onPointerEnter={() => setOverControls(true)}
            onPointerLeave={() => setOverControls(false)}
          >
            <div onPointerEnter={requestFrames}>
              <Bar
                value={progress}
                onChange={(v) => seekTo(v * duration)}
                onHover={(v, x, w) =>
                  setHover(
                    v === null ? null : { v, left: Math.min(Math.max(x, 80), Math.max(w - 80, 80)) }
                  )
                }
              >
                {hover && duration > 0 && (
                  <div
                    className="absolute bottom-5 -translate-x-1/2 flex flex-col items-center gap-1 pointer-events-none"
                    style={{ left: hover.left }}
                  >
                    {previewFrame(hover.v) && (
                      <img
                        src={previewFrame(hover.v)!}
                        alt=""
                        className="w-40 aspect-video object-cover rounded-md border border-white/20 shadow-lg bg-black"
                      />
                    )}
                    <span className="text-[11px] font-medium text-white tabular-nums px-1.5 py-0.5 rounded bg-black/70">
                      {formatTime(hover.v * duration)}
                    </span>
                  </div>
                )}
              </Bar>
            </div>

            <div className="mt-2 flex items-center gap-3 text-white">
              <button
                onClick={togglePlay}
                className="p-1 rounded-md hover:bg-white/10"
                title="Play/Pause (Space)"
              >
                {playing ? (
                  <Pause className="w-5 h-5 fill-current" />
                ) : (
                  <Play className="w-5 h-5 fill-current" />
                )}
              </button>

              <span className="text-xs tabular-nums text-white/80">
                {formatTime(time)} / {formatTime(duration)}
              </span>

              <div className="flex-1" />

              {trackCount > 1 && (
                <div className="flex items-center rounded-lg bg-white/10 p-0.5" title="Audio track">
                  {Array.from({ length: trackCount }, (_, i) => {
                    const Icon = i === 0 ? Gamepad2 : i === 1 ? Mic : null
                    const active = Math.min(track, trackCount - 1) === i
                    return (
                      <button
                        key={i}
                        onClick={() => chooseTrack(i)}
                        className={cn(
                          'flex items-center gap-1 px-2 py-1 rounded-md text-xs transition-colors',
                          active
                            ? 'bg-white text-black font-medium'
                            : 'text-white/80 hover:text-white'
                        )}
                      >
                        {Icon && <Icon className="w-3.5 h-3.5" />}
                        {trackLabel(i)}
                      </button>
                    )
                  })}
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <button
                  onClick={toggleMute}
                  className="p-1 rounded-md hover:bg-white/10"
                  title="Mute (M)"
                >
                  <VolumeIcon className="w-5 h-5" />
                </button>
                <Bar value={muted ? 0 : volume} onChange={changeVolume} className="w-20" />
              </div>

              <button
                onClick={toggleFullscreen}
                className="p-1 rounded-md hover:bg-white/10"
                title="Fullscreen (F)"
              >
                {fullscreen ? <Minimize className="w-5 h-5" /> : <Maximize className="w-5 h-5" />}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Previous / next */}
      {siblings.length > 1 && (
        <div className="px-4 py-2 border-t flex items-center justify-between shrink-0">
          <Button
            variant="ghost"
            size="sm"
            className="h-8 gap-1"
            disabled={index === 0}
            onClick={() => go(index - 1)}
            title="Previous (PageUp)"
          >
            <ChevronLeft className="w-4 h-4" />
            Previous
          </Button>
          <span className="text-xs text-muted-foreground tabular-nums">
            {index + 1} / {siblings.length}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 gap-1"
            disabled={index === siblings.length - 1}
            onClick={() => go(index + 1)}
            title="Next (PageDown)"
          >
            Next
            <ChevronRight className="w-4 h-4" />
          </Button>
        </div>
      )}
    </div>
  )
}
