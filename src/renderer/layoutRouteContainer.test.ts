import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('app route layout container', () => {
  it('flexes below top banners instead of forcing 100% height', () => {
    const source = readFileSync('src/renderer/App.tsx', 'utf8')
    // Layout renders BridgeBanner / UpdateBanner above the route container.
    // h-full ignores that banner height and pushes page bottoms below the
    // window (cutting off inputs); the route container must flex instead.
    expect(source).toContain('className="page-enter flex min-h-0 flex-1 flex-col overflow-hidden"')
    expect(source).not.toContain('className="page-enter h-full"')
  })
})
