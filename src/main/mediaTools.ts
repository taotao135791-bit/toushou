import { existsSync } from 'node:fs'
import path from 'node:path'
import { app } from 'electron'

type MediaTool = 'ffmpeg' | 'ffprobe'

export function bundledMediaToolDirectory(): string | undefined {
  if (!app.isPackaged) return
  const directory = path.join(process.resourcesPath, 'media-tools')
  const suffix = process.platform === 'win32' ? '.exe' : ''
  if (existsSync(path.join(directory, 'ffmpeg' + suffix)) &&
      existsSync(path.join(directory, 'ffprobe' + suffix))) return directory
}

export function mediaToolCommand(tool: MediaTool): string | undefined {
  const directory = bundledMediaToolDirectory()
  if (directory) return path.join(directory, tool + (process.platform === 'win32' ? '.exe' : ''))
  return app.isPackaged ? undefined : tool
}
