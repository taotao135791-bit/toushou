import { mkdtemp, mkdir, writeFile, symlink, readFile, rm, rename, link, stat, readdir, realpath } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { chatAttachment } from '../../shared/chatAttachment'
const openInFinder = vi.hoisted(() => vi.fn((_cmd, _args, _opts, done) => done(null)))
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(), execFile: openInFinder }))
vi.mock('electron', () => ({ shell: { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn() }, dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true })), showSaveDialog: vi.fn() } }))
import { shell, dialog } from 'electron'
import { handleChatAttachment, openChatAttachmentFolder, resolveChatAttachment, resolveChatMediaSource, transcriptReferencesAttachment, transcriptReferencesFile } from '../chatAttachment'
import { attachmentPathFromReply } from '../attachmentMentions'
import type { ChatMessage } from '../../shared/types'

describe('chat attachments', () => {
  it('generates local media previews only for granted or explicitly selected files', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-chat-media-'))
    try {
      const project = path.join(base, 'project')
      const downloads = path.join(base, 'downloads')
      await Promise.all([mkdir(project), mkdir(downloads)])
      const staged = path.join(project, 'staged.mp4')
      const outside = path.join(base, 'outside.mp4')
      const delivered = path.join(downloads, 'delivered.mov')
      await Promise.all([staged, outside, delivered].map(file => writeFile(file, 'synthetic fixture')))
      const grant = { directory: downloads, isReferenced: async (target: string) => target === delivered }
      vi.mocked(dialog.showOpenDialog).mockClear()
      expect(await resolveChatMediaSource(project, 'staged.mp4', grant, 'session', false)).toBe(await realpath(staged))
      expect(await resolveChatMediaSource(project, delivered, grant, 'session', false)).toBe(await realpath(delivered))
      expect(await resolveChatMediaSource(project, outside, grant, 'session', false)).toBeUndefined()
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [await realpath(outside)] })
      expect(await resolveChatMediaSource(project, outside, grant, 'session', true)).toBe(await realpath(outside))
      expect(await resolveChatMediaSource(project, 'https://example.com/clip.mp4', grant, 'session', true)).toBeUndefined()
    } finally { await rm(base, { recursive: true, force: true }) }
  })

  it('recognizes local, cloud and web files without accepting launch instructions', () => {
    expect(chatAttachment('sandbox:/mnt/data/%E6%8A%A5%E5%91%8A.mp4')).toMatchObject({ name: '报告.mp4', kind: 'video', sandbox: true })
    expect(chatAttachment('https://example.com/data.csv?v=1')).toMatchObject({ kind: 'xlsx', remote: true })
    expect(chatAttachment('客户周报.HTML')).toMatchObject({ kind: 'txt', revealOnly: true })
    expect(chatAttachment('https://example.com/guide.html')).toBeNull()
    expect(chatAttachment('C:\\Reports\\review.pptx')).toMatchObject({ kind: 'pptx' })
    for (const raw of ['report.exe', '../outside.pdf', '//server/f.pdf', 'file://server/f.pdf', 'javascript:test.pdf', 'app.lnk']) expect(chatAttachment(raw)).toBeNull()
  })

  it('binds delivery names to the explicit directory in that reply and reveals only the actual file', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-delivery-dir-'))
    try {
      const project = path.join(base, 'project'), downloads = path.join(base, 'Downloads')
      const dated = path.join(downloads, 'nov-25'), other = path.join(downloads, 'nov-24')
      await Promise.all([mkdir(project), mkdir(dated, { recursive: true }), mkdir(other, { recursive: true })])
      const name = '示例周报.html'
      const file = path.join(dated, name), decoy = path.join(other, name)
      await Promise.all([writeFile(file, '<p>new</p>'), writeFile(decoy, '<p>old</p>')])
      const messages = [{ role: 'assistant', content: '周报 `' + name + '`。\n\n输出目录：`' + dated + '`' }]
      const grant = { directory: downloads, isReferenced: (target: string, kind: 'folder' | 'file') => transcriptReferencesAttachment(messages, target, kind) }
      expect(await grant.isReferenced(file, 'file')).toBe(true)
      expect(await grant.isReferenced(decoy, 'file')).toBe(false)
      expect(await grant.isReferenced(dated, 'folder')).toBe(true)
      expect(await transcriptReferencesAttachment([{ role: 'assistant', content:
        '[阅读](示例%20周报.html)\n\n输出目录：`' + dated + '`'
      }], path.join(dated, '示例 周报.html'), 'file')).toBe(true)
      expect(await transcriptReferencesAttachment([
        { role: 'assistant', content: '文件：`' + name + '`' },
        { role: 'assistant', content: '目录：`' + dated + '`' }
      ], file, 'file')).toBe(false)
      vi.mocked(shell.openPath).mockClear()
      vi.mocked(shell.showItemInFolder).mockClear()
      expect(await handleChatAttachment(project, file, 'open', grant)).toBe('ok')
      expect(await handleChatAttachment(project, file, 'reveal', grant)).toBe('ok')
      expect(shell.showItemInFolder).toHaveBeenCalledTimes(2)
      expect(path.basename(vi.mocked(shell.showItemInFolder).mock.calls[0][0])).toBe(name)
      // revealOnly（HTML）的 open 与 reveal 都走 showItemInFolder，不走 openPath
      expect(shell.openPath).not.toHaveBeenCalled()
      // Windows 信任模型：decoy 是确实存在的文件，按用户给的路径直接显示
      // （macOS 策略下未授权引用仍要经选择器，见下一条按平台分流的用例）。
      expect(await handleChatAttachment(project, decoy, 'reveal', grant, undefined, 'win32')).toBe('ok')
      expect(await handleChatAttachment(project, path.join(dated, 'fig1.png'), 'reveal', grant)).toBe('cancelled')
      expect(shell.showItemInFolder).toHaveBeenCalledTimes(3)
      expect(await openChatAttachmentFolder(project, dated, grant)).toBe('ok')
      expect(await openChatAttachmentFolder(project, other, grant)).toBe('unavailable')
      expect(await openChatAttachmentFolder(project, file, grant)).toBe('unavailable')
      expect(await openChatAttachmentFolder(project, path.join(dated, '..', 'nov-24'), grant)).toBe('unavailable')
    } finally { await rm(base, { recursive: true, force: true }) }
  })

  it('rejects a different selected filename and Downloads links outside the allowed directory', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-reveal-links-'))
    try {
      const project = path.join(base, 'project'), downloads = path.join(base, 'Downloads')
      await Promise.all([mkdir(project), mkdir(downloads)])
      const unrelated = path.join(base, 'something-else.csv')
      await writeFile(unrelated, 'other')
      vi.mocked(shell.showItemInFolder).mockClear()
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [unrelated] })
      expect(await handleChatAttachment(project, path.join(downloads, 'report.csv'), 'reveal')).toBe('unavailable')
      const external = path.join(base, 'external')
      await mkdir(external)
      await symlink(external, path.join(downloads, 'delivery'), process.platform === 'win32' ? 'junction' : 'dir')
      const grant = { directory: downloads, isReferenced: async () => true }
      expect(await openChatAttachmentFolder(project, path.join(downloads, 'delivery'), grant)).toBe('unavailable')
      if (process.platform !== 'win32') {
        await symlink(unrelated, path.join(downloads, 'linked.csv'))
        // 平台分流：macOS/Linux 维持守卫（选择器取消 → cancelled）；
        // Windows 信任模型——链接指向的真实文件存在即直接显示。
        expect(await handleChatAttachment(project, path.join(downloads, 'linked.csv'), 'reveal', grant)).toBe('cancelled')
        expect(await handleChatAttachment(project, path.join(downloads, 'linked.csv'), 'reveal', grant, undefined, 'win32')).toBe('ok')
        expect(shell.showItemInFolder).toHaveBeenCalledTimes(1)
        expect(shell.showItemInFolder).toHaveBeenCalledWith(await realpath(unrelated))
      } else {
        expect(shell.showItemInFolder).not.toHaveBeenCalled()
      }
    } finally { await rm(base, { recursive: true, force: true }) }
  })

  it('opens just the exact referenced folder selected in the native picker and preserves renamed sandbox copies', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-explicit-folder-'))
    try {
      const project = path.join(base, 'project'), downloads = path.join(base, 'Downloads')
      const real = path.join(base, 'external', 'reports'), twin = path.join(base, 'other', 'reports')
      await Promise.all([project, downloads, real, twin].map(p => mkdir(p, { recursive: true })))
      const messages = [{ role: 'assistant', content: '输出目录：`' + real + '`' }]
      const grant = { directory: downloads, isReferenced: (target: string, kind: 'folder' | 'file') => transcriptReferencesAttachment(messages, target, kind) }
      vi.mocked(dialog.showOpenDialog).mockClear()
      expect(await openChatAttachmentFolder(project, twin, grant, 'darwin')).toBe('unavailable')
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [twin] })
      expect(await openChatAttachmentFolder(project, real, grant, 'darwin')).toBe('unavailable')
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [real] })
      expect(await openChatAttachmentFolder(project, real, grant, 'darwin')).toBe('ok')
      expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: real, properties: ['openDirectory'] }))

      const renamed = path.join(twin, 'renamed.pdf')
      await writeFile(renamed, '%PDF-1.4')
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [renamed] })
      expect(await handleChatAttachment(project, 'sandbox:/mnt/data/report.pdf', 'open', grant)).toBe('ok')
    } finally { await rm(base, { recursive: true, force: true }) }
  })
  it('opens a referenced existing folder directly on Windows without the picker', async () => {
    // Canonical base: on macOS os.tmpdir() sits behind the /var -> /private/var symlink,
    // while the Windows trust check compares the path with its realpath.
    const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ts-folder-win-')))
    try {
      const project = path.join(base, 'project'), downloads = path.join(base, 'Downloads')
      const real = path.join(base, 'external', 'reports')
      await Promise.all([project, downloads, real].map(p => mkdir(p, { recursive: true })))
      const messages = [{ role: 'assistant', content: '输出目录：`' + real + '`' }]
      const grant = { directory: downloads, isReferenced: (target: string, kind: 'folder' | 'file') => transcriptReferencesAttachment(messages, target, kind) }
      vi.mocked(dialog.showOpenDialog).mockReset()
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] })
      vi.mocked(shell.openPath).mockClear()
      expect(await openChatAttachmentFolder(project, real, grant, 'win32')).toBe('ok')
      expect(shell.openPath).toHaveBeenCalledWith(await realpath(real))
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      // 目录链接不能被直接打开，仍回落到（已取消的）选择器。
      const link = path.join(downloads, 'linked-folder')
      await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
      const linkGrant = { directory: downloads, isReferenced: async () => true }
      expect(await openChatAttachmentFolder(project, link, linkGrant, 'win32')).toBe('unavailable')
      expect(dialog.showOpenDialog).toHaveBeenCalled()
    } finally { await rm(base, { recursive: true, force: true }) }
  })
  it('routes attachment reveal by platform policy: Windows trusts existing paths, macOS keeps the picker gate', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-selection-'))
    try {
      const project = path.join(base, 'project')
      const external = path.join(base, 'external')
      await Promise.all([mkdir(project), mkdir(external)])
      const file = path.join(external, 'report.csv')
      await writeFile(file, 'impressions,clicks')
      // 清空可能的残留排队返回值，固定"用户取消选择"的默认响应。
      vi.mocked(dialog.showOpenDialog).mockReset()
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] })
      vi.mocked(shell.showItemInFolder).mockClear()
      expect(await handleChatAttachment(project, file, 'reveal', undefined, undefined, 'darwin')).toBe('cancelled')
      expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
      expect(shell.showItemInFolder).not.toHaveBeenCalled()
      // Windows 策略：目标真实存在即直接显示，不弹选择器。
      expect(await handleChatAttachment(project, file, 'reveal', undefined, undefined, 'win32')).toBe('ok')
      expect(shell.showItemInFolder).toHaveBeenCalledTimes(1)
      expect(shell.showItemInFolder).toHaveBeenCalledWith(await realpath(file))
      expect(dialog.showOpenDialog).toHaveBeenCalledTimes(1)
      // 两种策略下，路径不存在都回落到定位框；取消即 cancelled。
      expect(await handleChatAttachment(project, path.join(external, 'moved.csv'), 'reveal', undefined, undefined, 'win32')).toBe('cancelled')
      expect(dialog.showOpenDialog).toHaveBeenCalledTimes(2)
    } finally { await rm(base, { recursive: true, force: true }) }
  })
  it('binds Windows attachment actions to the correct completed reply and confirms a save source outside the workspace', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-mentioned-attachment-'))
    try {
      const project = path.join(base, 'project')
      const roots = [path.join(base, 'old'), path.join(base, 'new')]
      await Promise.all([project, ...roots].map(dir => mkdir(dir)))
      const name = '文案库.xlsx'
      const files = await Promise.all(roots.map(dir => realpath(dir)))
      const [oldFile, newFile] = files.map(dir => path.join(dir, name))
      await Promise.all([writeFile(oldFile, 'first report'), writeFile(newFile, 'second report')])
      const keys = ['a'.repeat(64), 'b'.repeat(64)]
      const messages = [oldFile, newFile].flatMap((file, i): ChatMessage[] => [
        { id: 'q' + i, role: 'user', content: '生成第 ' + i + ' 份报告' },
        { id: 'tool' + i, role: 'assistant', content: '', toolCall: { tool: 'eval', input: { code: "wb.save(r'" + file + "')" }, isError: false } },
        { id: 'reply' + i, role: 'assistant', content: '[报告](' + name + ')', replyKey: keys[i] }
      ])
      const downloadsFor = (replyKey: string) => ({
        directory: path.join(base, 'Downloads'),
        isReferenced: async () => false,
        replyPath: (target: string) => attachmentPathFromReply(messages, replyKey, target)
      })
      const first = downloadsFor(keys[0]), second = downloadsFor(keys[1])
      vi.mocked(dialog.showOpenDialog).mockReset()
      vi.mocked(dialog.showOpenDialog).mockResolvedValue({ canceled: true, filePaths: [] })
      vi.mocked(shell.showItemInFolder).mockClear()
      vi.mocked(shell.openPath).mockClear()
      expect(await handleChatAttachment(project, name, 'open', first, keys[0], 'win32')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(oldFile)
      expect(await handleChatAttachment(project, name, 'reveal', second, keys[1], 'win32')).toBe('ok')
      expect(shell.showItemInFolder).toHaveBeenLastCalledWith(newFile)
      expect(await resolveChatAttachment(project, name, first, 'win32', keys[0])).toBe(oldFile)
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      expect(await handleChatAttachment(project, name, 'reveal', first, keys[0], 'darwin')).toBe('cancelled')
      expect(await handleChatAttachment(project, 'archive/' + name, 'open', first, keys[0], 'win32')).toBe('cancelled')
      expect(await handleChatAttachment(project, name, 'reveal', downloadsFor('f'.repeat(64)), undefined, 'win32')).toBe('cancelled')

      const saved = path.join(base, 'saved.xlsx')
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [oldFile] })
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: saved })
      expect(await handleChatAttachment(project, name, 'save', first, keys[0], 'win32')).toBe('ok')
      expect(dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: oldFile }))
      expect(await readFile(saved, 'utf8')).toBe('first report')
      expect(await resolveChatAttachment(project, name, first, 'win32', keys[0])).toBe(await realpath(saved))
      expect(await resolveChatAttachment(project, name, second, 'win32', keys[1])).toBe(newFile)
    } finally { await rm(base, { recursive: true, force: true }) }
  })

  it('resolves only authorized copy paths and refuses a workspace directory with a file suffix', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'ts-resolve-attachment-'))
    try {
      const project = path.join(base, 'project'), library = path.join(base, 'library')
      await Promise.all([mkdir(project), mkdir(library)])
      const outside = path.join(await realpath(library), 'report.xlsx')
      const inside = path.join(project, 'inside.xlsx')
      await Promise.all([writeFile(outside, 'synthetic'), writeFile(inside, 'synthetic'), mkdir(path.join(project, 'folder.xlsx'))])
      const downloads = { directory: path.join(base, 'Downloads'), isReferenced: async () => false }
      expect(await resolveChatAttachment(project, outside, downloads, 'win32')).toBeUndefined()
      expect(await resolveChatAttachment(project, inside, downloads, 'win32')).toBe(await realpath(inside))
      expect(await resolveChatAttachment(project, inside, downloads, 'darwin')).toBe(await realpath(inside))
      expect(await resolveChatAttachment(project, 'folder.xlsx', downloads, 'darwin')).toBeUndefined()
      expect(await resolveChatAttachment(project, 'sandbox:/mnt/data/report.pdf', downloads, 'win32')).toBeUndefined()
      expect(await resolveChatAttachment(project, 'https://example.com/a.xlsx', downloads, 'win32')).toBeUndefined()
      const key = 'a'.repeat(64)
      const messages: ChatMessage[] = [{ id: 'reply', role: 'assistant', content: '`' + outside + '`', replyKey: key }]
      const confirmed = { ...downloads, replyPath: (target: string) => attachmentPathFromReply(messages, key, target) }
      expect(await resolveChatAttachment(project, outside, confirmed, 'win32')).toBe(outside)
      expect(await resolveChatAttachment(project, outside, confirmed, 'darwin')).toBeUndefined()
    } finally { await rm(base, { recursive: true, force: true }) }
  })
  it('opens a delivered download only for a matching transcript and download directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-delivery-'))
    try {
      const project = path.join(root, 'project')
      const downloads = path.join(root, 'Downloads')
      await Promise.all([mkdir(project), mkdir(downloads)])
      const file = path.join(downloads, '客户 Report 50%.csv')
      await writeFile(file, 'impressions,clicks')
      const messages = [{ role: 'assistant', content: '交付： `' + file + '`' }]
      const reference = (target: string) => Promise.resolve(transcriptReferencesFile(messages, target))
      expect(transcriptReferencesFile(messages, file.slice(0, -4))).toBe(false)
      const before = vi.mocked(shell.openPath).mock.calls.length
      expect(await handleChatAttachment(project, file, 'open', { directory: downloads, isReferenced: reference })).toBe('ok')
      expect(vi.mocked(shell.openPath).mock.calls.length).toBe(before + 1)
      // Windows 信任模型：Downloads 里存在即打开；macOS/Linux 下未授权引用回落到选择器。
      expect(await handleChatAttachment(project, file, 'open', { directory: downloads, isReferenced: async () => false }, undefined, 'win32')).toBe('ok')
      expect(await handleChatAttachment(project, file, 'open', { directory: downloads, isReferenced: async () => false }, undefined, 'darwin')).toBe('cancelled')
    } finally { await rm(root, { recursive: true, force: true }) }
  })
  it('saves the selected source revision when another report takes its name during the dialog', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-revision-'))
    const source = path.join(dir, 'report.csv'), dest = path.join(dir, 'saved.csv')
    try {
      const original = 'original,row\n'.repeat(40_000) // cross multiple read chunks
      await writeFile(source, original)
      await writeFile(dest, 'previous export')
      vi.mocked(dialog.showSaveDialog).mockImplementationOnce(async () => {
        await rename(source, path.join(dir, 'original.csv'))
        await writeFile(source, 'new revision')
        return { canceled: false, filePath: dest }
      })
      expect(await handleChatAttachment(dir, source, 'save')).toBe('ok')
      expect(await readFile(dest, 'utf8')).toBe(original)
      expect(await readFile(source, 'utf8')).toBe('new revision')

      vi.mocked(dialog.showSaveDialog).mockImplementationOnce(async () => {
        await writeFile(source, 'updated source in place')
        return { canceled: false, filePath: dest }
      })
      expect(await handleChatAttachment(dir, source, 'save')).toBe('unavailable')
      expect(await readFile(dest, 'utf8')).toBe(original)
      expect((await readdir(dir)).filter(file => file.startsWith('.toushou-'))).toEqual([])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('keeps the original inode and contents when saving to a hard link of the source', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ts-report-links-'))
    const source = path.join(dir, 'report.csv'), alias = path.join(dir, 'alias.csv')
    try {
      await writeFile(source, 'same file')
      await link(source, alias)
      const original = await stat(source, { bigint: true })
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: alias })
      expect(await handleChatAttachment(dir, source, 'save')).toBe('ok')
      expect(await readFile(alias, 'utf8')).toBe('same file')
      const after = await stat(alias, { bigint: true })
      expect([after.ino, after.dev, after.ctimeNs]).toEqual([original.ino, original.dev, original.ctimeNs])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('opens a workspace file, saves a separate copy, and requires selection outside the grant', async () => {
    vi.mocked(shell.openPath).mockClear()
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-'))
    const dir = path.join(root, 'project'), file = path.join(dir, 'report.csv'), dest = path.join(root, 'copy.csv')
    try {
      await mkdir(dir); await writeFile(file, 'a,b')
      expect(await handleChatAttachment(dir, './report.csv', 'open')).toBe('ok')
      expect(shell.openPath).toHaveBeenCalledTimes(1)
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({canceled:false, filePath:dest})
      expect(await handleChatAttachment(dir, file, 'save')).toBe('ok')
      expect(await readFile(dest, 'utf8')).toBe('a,b')
      // 平台分流：Windows 直接打开已保存副本；macOS 未带会话作用域的
      // 工作区外路径回落到原生选择器（取消即 cancelled）。
      expect(await handleChatAttachment(dir, dest, 'open', undefined, undefined, 'win32')).toBe('ok')
      expect(await handleChatAttachment(dir, dest, 'open', undefined, undefined, 'darwin')).toBe('cancelled')
      if (process.platform !== 'win32') {
        await symlink(dest, path.join(dir,'link.csv'))
        // 平台分流：macOS/Linux 维持守卫（选择器取消 → cancelled）；
        // Windows 信任模型直接打开链接指向的真实文件（扩展名核对仍生效）。
        expect(await handleChatAttachment(dir, './link.csv', 'open')).toBe('cancelled')
        expect(await handleChatAttachment(dir, './link.csv', 'open', undefined, undefined, 'win32')).toBe('ok')
        expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(dest))
      }
      expect(shell.openPath).toHaveBeenCalledTimes(process.platform !== 'win32' ? 3 : 2)
    } finally { await rm(root, {recursive:true, force:true}) }
  })

  it('uses the last saved copy only for the original workspace, conversation and attachment', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-copy-scope-'))
    try {
      const first = path.join(root, 'first'), second = path.join(root, 'second')
      const name = 'report.csv', initial = path.join(root, 'first-copy.csv'), latest = path.join(root, 'last-copy.csv')
      await Promise.all([mkdir(first), mkdir(second)])
      await Promise.all([writeFile(path.join(first, name), 'first'), writeFile(path.join(second, name), 'second')])
      await writeFile(latest, 'previous file')
      vi.mocked(dialog.showSaveDialog)
        .mockResolvedValueOnce({ canceled: false, filePath: initial })
        .mockResolvedValueOnce({ canceled: false, filePath: latest })
        .mockResolvedValueOnce({ canceled: true, filePath: '' })
      expect(await handleChatAttachment(first, name, 'save', undefined, 'one')).toBe('ok')
      expect(await handleChatAttachment(first, name, 'save', undefined, 'one')).toBe('ok')
      expect(await handleChatAttachment(first, name, 'save', undefined, 'one')).toBe('cancelled')
      expect(await handleChatAttachment(first, './' + name, 'open', undefined, 'one')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(latest))
      expect(await handleChatAttachment(first, name, 'open', undefined, 'two')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(path.join(first, name)))
      expect(await handleChatAttachment(second, name, 'open', undefined, 'one')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(path.join(second, name)))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reveals a saved HTML report without opening it or asking for a moved original', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-copy-html-'))
    try {
      const source = path.join(root, 'report.html'), destination = path.join(root, 'saved.html')
      await writeFile(source, '<p>Sample report</p>')
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: destination })
      expect(await handleChatAttachment(root, source, 'save', undefined, 'session')).toBe('ok')
      await rename(source, path.join(root, 'moved.html'))
      vi.mocked(dialog.showOpenDialog).mockClear()
      vi.mocked(shell.openPath).mockClear()
      expect(await handleChatAttachment(root, source, 'open', undefined, 'session')).toBe('ok')
      expect(await handleChatAttachment(root, source, 'reveal', undefined, 'session')).toBe('ok')
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      expect(shell.openPath).not.toHaveBeenCalled()
      expect(shell.showItemInFolder).toHaveBeenLastCalledWith(await realpath(destination))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('uses the copy of a sandbox attachment picked by the user without re-opening the picker', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-copy-sandbox-'))
    try {
      const target = 'sandbox:/mnt/data/report.pdf'
      const source = path.join(root, 'user-export.pdf'), destination = path.join(root, 'saved.pdf')
      await writeFile(source, '%PDF-1.4')
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [source] })
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: destination })
      expect(await handleChatAttachment(root, target, 'save', undefined, 'session')).toBe('ok')
      vi.mocked(dialog.showOpenDialog).mockClear()
      expect(await handleChatAttachment(root, target, 'open', undefined, 'session')).toBe('ok')
      expect(dialog.showOpenDialog).not.toHaveBeenCalled()
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(destination))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('returns to the original attachment when the source revision or saved file identity changes', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'ts-attachment-copy-revision-'))
    try {
      const source = path.join(root, 'report.csv'), destination = path.join(root, 'saved.csv')
      await writeFile(source, 'original')
      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: destination })
      expect(await handleChatAttachment(root, source, 'save', undefined, 'session')).toBe('ok')
      await writeFile(source, 'new revision with a different size')
      expect(await handleChatAttachment(root, source, 'open', undefined, 'session')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(source))

      vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: destination })
      expect(await handleChatAttachment(root, source, 'save', undefined, 'session')).toBe('ok')
      const decoy = path.join(root, 'decoy.csv')
      await rename(destination, decoy)
      // Windows tests may lack permission to create file symlinks.
      if (process.platform === 'win32') await writeFile(destination, 'replacement')
      else await symlink(decoy, destination)
      expect(await handleChatAttachment(root, source, 'open', undefined, 'session')).toBe('ok')
      expect(shell.openPath).toHaveBeenLastCalledWith(await realpath(source))
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
