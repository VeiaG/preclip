import { app, shell, BrowserWindow, ipcMain, dialog, Menu } from 'electron'
import { join } from 'path'
import path from 'path'
import fs from 'fs'
import http from 'http'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { addJob, cancelJob, removeJob, clearFinishedJobs, getAllJobs, getRunningJobs } from './jobQueue'
import { getSettings, setSettings } from './settings'
import { generateThumbnail, clearThumbnailCache, getThumbnailCacheSize, getThumbnailCacheDir } from './thumbnails'
import { generateFrames, clearFramesCache, probeAudioTracks } from './frames'
import {
  getGameCover,
  searchSteamCovers,
  setSteamAppId,
  setCustomCover,
  setCustomCoverFromClipboard,
  clearCustomCover,
  hasCustomCover,
} from './covers'
import { getMarks } from './clipmarks'
import { generateGifPreview, clearGifPreviewCache } from './gif'

const MEDIA_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.wmv': 'video/x-ms-wmv',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
}

// Local HTTP media server — avoids all Electron protocol.handle quirks.
// fs.createReadStream().pipe(res) handles backpressure correctly and has
// been battle-tested for video streaming for years.
let mediaServerPort = 0

// Exposes HTMLMediaElement.audioTracks, which the player uses to switch between
// the game and mic tracks of a capture. Must be set before the app is ready.
app.commandLine.appendSwitch('enable-blink-features', 'AudioVideoTracks')

const mediaServer = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Range')
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length')

  if (!req.url || req.url === '/') {
    res.writeHead(400)
    res.end()
    return
  }

  // Strip the query first — cover URLs carry a ?v= cache-buster, and leaving it
  // on would make it part of the filename.
  const filePath = decodeURIComponent(req.url.slice(1).split('?')[0])
  const contentType = MEDIA_MIME[path.extname(filePath).toLowerCase()] ?? 'video/mp4'

  let stat: fs.Stats
  try {
    stat = fs.statSync(filePath)
  } catch {
    res.writeHead(404)
    res.end('Not found')
    return
  }

  const fileSize = stat.size
  const rangeHeader = req.headers.range

  if (rangeHeader) {
    const startByte = parseInt(rangeHeader.match(/(\d+)-/)?.[1] ?? '0', 10)
    const endStr = rangeHeader.match(/-(\d+)/)?.[1]
    const endByte = endStr ? Math.min(parseInt(endStr, 10), fileSize - 1) : fileSize - 1

    if (startByte >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` })
      res.end()
      return
    }

    console.log(`[media] ${path.basename(filePath)} | ${startByte}-${endByte}/${fileSize}`)

    res.writeHead(206, {
      'Content-Range': `bytes ${startByte}-${endByte}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(endByte - startByte + 1),
      'Content-Type': contentType,
    })

    fs.createReadStream(filePath, { start: startByte, end: endByte }).pipe(res)
  } else {
    console.log(`[media] ${path.basename(filePath)} | full ${fileSize}`)

    res.writeHead(200, {
      'Content-Length': String(fileSize),
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    })

    fs.createReadStream(filePath).pipe(res)
  }
})

mediaServer.listen(0, '127.0.0.1', () => {
  const addr = mediaServer.address()
  if (addr && typeof addr === 'object') {
    mediaServerPort = addr.port
    console.log(`[media-server] http://127.0.0.1:${mediaServerPort}`)
  }
})

let mainWindow: BrowserWindow

function createWindow(): BrowserWindow {
  mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    minWidth: 600,
    minHeight: 480,
    backgroundColor: '#0a0a0a',
    frame: false,
    icon,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
    },
  })

  Menu.setApplicationMenu(null);

  mainWindow.on('ready-to-show', () => mainWindow.show())

  mainWindow.on('maximize', () => mainWindow.webContents.send('window:maximized', true))
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window:maximized', false))

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.on('close', async (e) => {
    const active = getRunningJobs()
    if (active.length === 0) return
    e.preventDefault()
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      buttons: ['Cancel', 'Quit Anyway'],
      defaultId: 0,
      cancelId: 0,
      message: `${active.length} job${active.length > 1 ? 's are' : ' is'} still running.`,
      detail: 'Quitting now will cancel all running conversions.',
    })
    if (response === 1) app.quit()
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return mainWindow
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.preclip.app')
  app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))

  // Window controls
  ipcMain.on('window:minimize', () => mainWindow.minimize())
  ipcMain.on('window:maximize', () => {
    if (mainWindow.isMaximized()) mainWindow.unmaximize()
    else mainWindow.maximize()
  })
  ipcMain.on('window:close', () => mainWindow.close())
  ipcMain.handle('window:isMaximized', () => mainWindow.isMaximized())

  // Jobs
  ipcMain.handle('jobs:add', (_, opts) => addJob(mainWindow, opts))
  ipcMain.on('jobs:cancel', (_, id: string) => cancelJob(mainWindow, id))
  ipcMain.on('jobs:remove', (_, id: string) => removeJob(mainWindow, id))
  ipcMain.on('jobs:clearFinished', () => clearFinishedJobs(mainWindow))
  ipcMain.handle('jobs:getAll', () => getAllJobs())

  // App
  ipcMain.handle('app:getVersion', () => app.getVersion())

  // Settings
  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:set', (_, partial) => setSettings(partial))

  // File system
  ipcMain.handle('dialog:openFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Videos', extensions: ['mp4', 'mov', 'avi', 'mkv', 'webm', 'flv', 'wmv'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const filePath = result.filePaths[0]
    return { path: filePath, name: path.basename(filePath), size: fs.statSync(filePath).size }
  })

  ipcMain.handle('dialog:openImage', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif', 'avif'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('dialog:openDir', async () => {
    const result = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.on('shell:showInFolder', (_, filePath: string) => shell.showItemInFolder(filePath))
  ipcMain.on('shell:openPath', (_, p: string) => shell.openPath(p))

  ipcMain.handle('fs:listDir', (_, dirPath: string) => {
    const exts = ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv']
    return fs.readdirSync(dirPath)
      .filter(f => exts.includes(path.extname(f).toLowerCase()))
      .map(f => ({ name: f, fullPath: path.join(dirPath, f) }))
  })

  ipcMain.handle('fs:listGames', (_, dirPath: string) => {
    const videoExts = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv'])
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true })
    } catch {
      return []
    }
    return entries
      .filter(e => e.isDirectory())
      .map(dir => {
        const fullPath = path.join(dirPath, dir.name)
        let videoCount = 0
        let totalSize = 0
        let lastModified = 0
        try {
          for (const f of fs.readdirSync(fullPath)) {
            if (videoExts.has(path.extname(f).toLowerCase())) {
              videoCount++
              try {
                const stat = fs.statSync(path.join(fullPath, f))
                totalSize += stat.size
                if (stat.mtimeMs > lastModified) lastModified = stat.mtimeMs
              } catch {}
            }
          }
        } catch {}
        return { name: dir.name, fullPath, videoCount, totalSize, lastModified }
      })
      .filter(g => g.videoCount > 0)
  })

  ipcMain.handle('fs:listVideos', (_, dirPath: string) => {
    // .gif is listed too — GIFs we produce live alongside the captures.
    const videoExts = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv', '.gif'])
    return fs.readdirSync(dirPath)
      .filter(f => videoExts.has(path.extname(f).toLowerCase()))
      .map(f => {
        const fullPath = path.join(dirPath, f)
        const stat = fs.statSync(fullPath)
        return { name: f, fullPath, size: stat.size, modifiedAt: stat.mtimeMs }
      })
      .sort((a, b) => b.modifiedAt - a.modifiedAt)
  })

  // Game covers (Steam art + user overrides)
  ipcMain.handle('covers:get', (_, gameName: string) => getGameCover(gameName))
  ipcMain.handle('covers:hasCustom', (_, gameName: string) => hasCustomCover(gameName))
  ipcMain.handle('covers:setCustom', (_, gameName: string, sourcePath: string) =>
    setCustomCover(gameName, sourcePath),
  )
  ipcMain.handle('covers:setCustomFromClipboard', (_, gameName: string) =>
    setCustomCoverFromClipboard(gameName),
  )
  ipcMain.handle('covers:clearCustom', async (_, gameName: string) => {
    clearCustomCover(gameName)
    return getGameCover(gameName)
  })
  ipcMain.handle('covers:searchSteam', (_, term: string) => searchSteamCovers(term))
  ipcMain.handle('covers:setSteamId', (_, gameName: string, appId: number) =>
    setSteamAppId(gameName, appId),
  )

  // Thumbnails
  ipcMain.handle('thumbnails:get', async (_, videoPath: string) => {
    try { return await generateThumbnail(videoPath) } catch { return null }
  })
  ipcMain.handle('thumbnails:clearCache', () => clearThumbnailCache())
  ipcMain.handle('thumbnails:cacheSize', () => getThumbnailCacheSize())
  ipcMain.handle('thumbnails:cacheDir', () => getThumbnailCacheDir())

  // Timeline frames (cleared on every startup — ephemeral editing cache)
  clearFramesCache()
  ipcMain.handle('frames:get', async (_, videoPath: string, count: number) => {
    try { return await generateFrames(videoPath, count) } catch { return [] }
  })
  ipcMain.handle('probe:audioTracks', async (_, videoPath: string) => {
    try { return await probeAudioTracks(videoPath) } catch { return 1 }
  })

  // Clip marks — which files in a folder were produced by PreClip
  ipcMain.handle('clipmarks:get', async (_, filePaths: string[]) => {
    try { return await getMarks(filePaths) } catch { return {} }
  })

  // GIF single-frame preview (ephemeral, like timeline frames)
  clearGifPreviewCache()
  ipcMain.handle(
    'gif:preview',
    async (_, videoPath: string, timeSec: number, opts: { width: number; colors: number; dither: 'none' | 'bayer' | 'sierra2_4a' }) => {
      try { return await generateGifPreview(videoPath, timeSec, opts) } catch { return null }
    },
  )

  // Delete folder (recursive)
  ipcMain.handle('fs:deleteFolder', (_, folderPath: string) => {
    fs.rmSync(folderPath, { recursive: true, force: true })
  })

  // Delete specific files
  ipcMain.handle('fs:deleteFiles', (_, filePaths: string[]) => {
    for (const fp of filePaths) {
      try { fs.unlinkSync(fp) } catch {}
    }
  })

  // Media server port — renderer fetches this once on load
  ipcMain.handle('media:port', () => mediaServerPort)

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => mediaServer.close())
