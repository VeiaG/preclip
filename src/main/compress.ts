import ffmpeg from 'fluent-ffmpeg'
import ffmpegStatic from 'ffmpeg-static'
import { execFile } from 'child_process'
import fs from 'fs'
import path from 'path'
import type { CompressMetadata } from '../shared/types'
import { CLIP_TAG } from './clipmarks'

const ffmpegPath = ffmpegStatic?.replace('app.asar', 'app.asar.unpacked')
if (ffmpegPath) {
  ffmpeg.setFfmpegPath(ffmpegPath)
}

/**
 * NVENC only. AMF and Quick Sync were measured too, but on an integrated GPU
 * they came out slower than libx264, and the encoder list can't tell an iGPU
 * from a discrete card.
 */
export type HwEncoder = 'h264_nvenc'

let hwEncoder: Promise<HwEncoder | null> | null = null

/**
 * Whether NVENC actually works here. The bundled ffmpeg lists it whether or
 * not there is an NVIDIA card, so it is tried with a tiny test encode, once.
 */
export function detectHwEncoder(): Promise<HwEncoder | null> {
  hwEncoder ??= new Promise((resolve) => {
    if (!ffmpegPath) return resolve(null)
    execFile(
      ffmpegPath,
      ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.1',
        '-frames:v', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
      { timeout: 10_000, windowsHide: true },
      (err) => {
        console.log('[compress] encoder:', err ? 'libx264' : 'h264_nvenc')
        resolve(err ? null : 'h264_nvenc')
      },
    )
  })
  return hwEncoder
}

/**
 * H.264 codec options for a libx264 CRF. NVENC's -cq at CRF+6 gives the same
 * file size as libx264 at that CRF (measured on 1080p60 captures from 18 to
 * 35), so the size estimates in the editor still hold. Preset p4 is about
 * twice as fast as libx264 -preset fast; p5 and up cost time for ~1% size.
 */
function h264Options(encoder: HwEncoder | null, crf: number): string[] {
  if (encoder === 'h264_nvenc') {
    return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr',
      '-cq', String(crf + 6), '-b:v', '0', '-pix_fmt', 'yuv420p']
  }
  return ['-c:v', 'libx264', '-preset', 'fast', '-crf', String(crf)]
}

function qualityToCrf(quality: number, isVp9: boolean): number {
  if (isVp9) return Math.round(50 - (quality / 100) * 35)
  return Math.round(35 - (quality / 100) * 17)
}

export function buildOutputPath(
  inputPath: string,
  format: string,
  outputDir: string | null,
  suffix = 'compressed',
): string {
  const dir = outputDir ?? path.dirname(inputPath)
  const ext = path.extname(inputPath)
  const base = path.basename(inputPath, ext)
  const stem = suffix ? `${base}_${suffix}` : base
  const candidate = path.join(dir, `${stem}.${format}`)
  if (!fs.existsSync(candidate)) return candidate
  let counter = 2
  while (true) {
    const next = path.join(dir, `${stem}_${counter}.${format}`)
    if (!fs.existsSync(next)) return next
    counter++
  }
}

export function runCompress(
  inputPath: string,
  outputPath: string,
  metadata: CompressMetadata,
  onProgress: (percent: number) => void,
  onCommand: (cmd: ffmpeg.FfmpegCommand) => void,
  encoder: HwEncoder | null = null,
): Promise<void> {
  const { quality, scale, format, mergeAudioTracks, audioTrackCount } = metadata
  const isVp9 = format === 'webm'
  const crf = qualityToCrf(quality, isVp9)
  const shouldMerge = mergeAudioTracks === true && (audioTrackCount ?? 1) > 1
  const n = audioTrackCount ?? 1

  return new Promise((resolve, reject) => {
    const { trimStart, trimEnd } = metadata

    const cmd = ffmpeg(inputPath)

    if (trimStart !== undefined && trimStart > 0) {
      cmd.seekInput(trimStart)
    }

    if (trimEnd !== undefined) {
      const clipDuration = trimEnd - (trimStart ?? 0)
      cmd.outputOption('-t', String(clipDuration))
    }

    if (isVp9) {
      cmd.videoCodec('libvpx-vp9').addOption('-crf', String(crf)).addOption('-b:v', '0')
    } else {
      cmd.outputOptions([...h264Options(encoder, crf), '-movflags', '+faststart'])
    }

    if (shouldMerge) {
      const filters: string[] = []
      if (scale !== 1) {
        filters.push(`[0:v:0]scale=trunc(iw*${scale}/2)*2:trunc(ih*${scale}/2)*2[vout]`)
      }
      const ains = Array.from({ length: n }, (_, i) => `[0:a:${i}]`).join('')
      filters.push(`${ains}amerge=inputs=${n},aformat=sample_rates=44100:channel_layouts=stereo[aout]`)
      cmd.addOption('-filter_complex', filters.join(';'))
      cmd.outputOptions(['-map', scale !== 1 ? '[vout]' : '0:v:0', '-map', '[aout]'])
    } else {
      if (scale !== 1) {
        cmd.videoFilter(`scale=trunc(iw*${scale}/2)*2:trunc(ih*${scale}/2)*2`)
      }
    }

    onCommand(cmd)

    cmd
      .audioCodec(isVp9 ? 'libopus' : 'aac')
      // Stamped so the library can tell our output from an original capture
      // even after the file is renamed or moved.
      .outputOptions(['-metadata', `comment=${CLIP_TAG}`])
      .output(outputPath)
      .on('progress', ({ percent }) => onProgress(Math.min(percent ?? 0, 99)))
      .on('end', () => resolve())
      .on('error', (err) => reject(err))
      .run()
  })
}
