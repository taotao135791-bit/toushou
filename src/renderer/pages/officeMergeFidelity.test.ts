import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'
import { univerToSheetJs, type OfficeWorkbookSnapshot } from '../../shared/officeWorkbook'
import { mergeOfficeFidelity } from './OfficePage'

function snapshot(w: { a1: { v: number; w: string }; b1: { v: number; w: string } }): OfficeWorkbookSnapshot {
  return {
    id: 'wb', name: 'Data', sheetOrder: ['s0'],
    sheets: {
      s0: {
        id: 's0', name: 'Data', hidden: 0, rowCount: 2, columnCount: 2, mergeData: [],
        cellData: { 0: { 0: { ...w.a1, t: 2 }, 1: { ...w.b1, t: 2 } } }
      }
    }
  }
}

describe('mergeOfficeFidelity display cache', () => {
  it('drops stale formatted display text when a cell value changed so CSV export writes the new number', () => {
    const baseline = snapshot({ a1: { v: 1, w: '1.00' }, b1: { v: 5, w: '5.00' } })
    const current = snapshot({ a1: { v: 2, w: '' } as { v: number; w: string }, b1: { v: 5, w: '5.00' } })
    const edited = mergeOfficeFidelity(baseline, current)
    expect(edited.sheets.s0.cellData[0][0].w).toBeUndefined()
    expect(edited.sheets.s0.cellData[0][1].w).toBe('5.00')
    const wb = univerToSheetJs(edited)
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]])
    expect(csv.trim().split(/\r?\n/)[0]).toBe('2,5.00')
  })
})
