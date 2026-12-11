import { describe, it, expect } from 'vitest'
import { defaultThinkingOptionsFor, sessionThinkingOptionsFor, supportedSessionThinking } from './thinking'

describe('sessionThinkingOptionsFor', () => {
  it('offers only the model-supported levels (plus off) on current profile', () => {
    expect(sessionThinkingOptionsFor('current', { thinking: ['medium', 'high'] })).toEqual([
      'off',
      'medium',
      'high'
    ])
    expect(sessionThinkingOptionsFor('current', { thinking: ['low', 'high', 'max'] })).toEqual([
      'off',
      'low',
      'high',
      'max'
    ])
  })

  it('orders by the canonical intensity order, not the catalog order', () => {
    expect(sessionThinkingOptionsFor('current', { thinking: ['max', 'low'] })).toEqual([
      'off',
      'low',
      'max'
    ])
  })

  it('falls back to the full session set when the model is unknown to the catalog', () => {
    expect(sessionThinkingOptionsFor('current', undefined)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
    expect(sessionThinkingOptionsFor('current', { thinking: [] })).toHaveLength(7)
  })

  it('does not mistake off, auto or unknown values for a full capability list', () => {
    expect(sessionThinkingOptionsFor('current', { reasoning: true, thinking: ['off', 'auto', 'future'] })).toEqual([
      'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'
    ])
    expect(sessionThinkingOptionsFor('current', { reasoning: false, thinking: ['off'] })).toEqual(['off'])
  })

  it('uses the live model capabilities ahead of a stale or incomplete catalog', () => {
    expect(sessionThinkingOptionsFor('current', { reasoning: false, thinking: ['off'] }, {
      reasoning: true, thinking: ['high', 'max']
    })).toEqual(['off', 'high', 'max'])
    expect(sessionThinkingOptionsFor('current', { reasoning: true, thinking: ['high'] }, {
      reasoning: false, thinking: []
    })).toEqual(['off'])
    expect(sessionThinkingOptionsFor('current', { reasoning: false, thinking: ['off'] }, {
      reasoning: true, thinking: []
    })).toContain('high')
  })

  it('keeps exact session limits even when the model catalog offers more levels', () => {
    const catalog = { reasoning: true, thinking: ['low', 'high'] }
    expect(sessionThinkingOptionsFor('current', catalog, { reasoning: true, thinking: [], effortsReported: true }))
      .toEqual(['off'])
    expect(sessionThinkingOptionsFor('current', catalog, { reasoning: true, thinking: ['low'], effortsReported: true }))
      .toEqual(['off', 'low'])
  })

  it('offers no off for required thinking and keeps exact live efforts', () => {
    const catalog = { reasoning: true, thinkingRequired: true, thinking: ['low', 'high', 'max'] }
    expect(sessionThinkingOptionsFor('current', catalog)).toEqual(['low', 'high', 'max'])
    expect(sessionThinkingOptionsFor('current', catalog, { reasoning: true, thinking: ['low'], effortsReported: true }))
      .toEqual(['low'])
    expect(sessionThinkingOptionsFor('current', catalog, { reasoning: true, thinking: [], effortsReported: true }))
      .toEqual([])
    expect(sessionThinkingOptionsFor('current', { ...catalog, thinking: [] })).toEqual([])
  })

  it('legacy profile never offers max', () => {
    expect(sessionThinkingOptionsFor('legacy', undefined)).toEqual([
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh'
    ])
    expect(sessionThinkingOptionsFor('legacy', { thinking: ['max'] })).not.toContain('max')
  })
})

describe('supportedSessionThinking', () => {
  it('moves a stale off choice to the lowest available effort or follows the model', () => {
    expect(supportedSessionThinking('off', ['low', 'high', 'max'])).toBe('low')
    expect(supportedSessionThinking('off', [])).toBe('auto')
    expect(supportedSessionThinking('off', ['off', 'low'])).toBe('off')
  })
})

describe('defaultThinkingOptionsFor', () => {
  it('offers the config enum (auto..max, no off) for an unknown model', () => {
    expect(defaultThinkingOptionsFor(undefined)).toEqual([
      'auto',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
  })

  it('filters to the model-supported levels but always keeps auto', () => {
    expect(defaultThinkingOptionsFor({ thinking: ['medium', 'high'] })).toEqual([
      'auto',
      'medium',
      'high'
    ])
  })

  it('only offers auto for a confirmed model without thinking', () => {
    expect(defaultThinkingOptionsFor({ reasoning: false, thinking: [] })).toEqual(['auto'])
    expect(defaultThinkingOptionsFor({ reasoning: true, thinkingRequired: true, thinking: [] })).toEqual(['auto'])
  })

  it('never includes off (not a legal config default)', () => {
    expect(defaultThinkingOptionsFor({ thinking: ['off', 'max'] })).toEqual(['auto', 'max'])
  })

  it('keeps configurable defaults available when the catalog only lists sentinel values', () => {
    expect(defaultThinkingOptionsFor({ reasoning: true, thinking: ['off', 'auto'] })).toContain('high')
  })
})
