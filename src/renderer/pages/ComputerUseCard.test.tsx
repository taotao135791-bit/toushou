import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ComputerUseStatus } from '@shared/types'
import { ComputerUseCard } from './PackagesPage'

function renderCard(platform: string, status: ComputerUseStatus): string {
  return renderToStaticMarkup(
    <ComputerUseCard platform={platform} readiness={status.readiness} status={status} pending={false} onAction={vi.fn()} />
  )
}

describe('Computer Use plugin platform guidance', () => {
  it('shows the Windows driver, observation and screenshot checks without macOS permissions', () => {
    const html = renderCard('win32', {
      readiness: 'observation-ready',
      windowsProbe: { driverResponding: true, windowEnumeration: 'verified' }
    })
    expect(html).toContain('Window listing verified')
    expect(html).toContain('Desktop driver')
    expect(html).toMatch(/Window capture<\/dt><dd[^>]*>Unverified/)
    expect(html).toContain('use the built-in browser')
    expect(html).not.toMatch(/Accessibility|Screen Recording|Open Settings|Reinstall component|Show in Finder/)
  })

  it('offers the packaged Windows app repair guidance when the driver is missing', () => {
    const html = renderCard('win32', { readiness: 'not-available', helperInstalled: false })
    expect(html).toContain('Update or reinstall TouShou')
    expect(html).not.toContain('Reinstall component')
  })

  it('retains macOS permission settings and the Finder recovery entry', () => {
    const html = renderCard('darwin', { readiness: 'permission-required', accessibilityGranted: false })
    expect(html).toContain('Accessibility')
    expect(html).toContain('Screen Recording')
    expect(html).toContain('Open Settings')
    expect(html).toContain('Show in Finder')
    expect(html).not.toContain('Window listing')
  })
})
