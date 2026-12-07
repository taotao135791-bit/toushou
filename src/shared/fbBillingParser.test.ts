import { describe, expect, it } from 'vitest'
import { parseFbAccountBalanceSnapshot } from './fbBillingParser'

const URL =
  'https://adsmanager.facebook.com/adsmanager/billing_hub/payment_settings/?asset_id=9000000000000102&business_id=9000000000000201'
const OVERVIEW_URL =
  'https://adsmanager.facebook.com/adsmanager/manage/accounts?act=9000000000000102&business_id=9000000000000201'

describe('parseFbAccountBalanceSnapshot', () => {
  it('reads a labeled Chinese account balance adjacent to its amount', () => {
    const result = parseFbAccountBalanceSnapshot(
      {
        url: URL,
        text: ['DEMO-ADS-ANDROID (9000000000000102)', '账户余额', '$1,234.56'].join('\n'),
        observedAt: Date.parse('2026-09-19T06:00:00.000Z')
      },
      '9000000000000102'
    )
    expect(result).toMatchObject({
      kind: 'ok',
      balance: {
        kind: 'available',
        amount: 1234.56,
        currency: 'USD',
        amountText: '$1,234.56',
        label: '账户余额'
      }
    })
  })

  it('reads an English prepaid balance after the amount and identifies the account from the URL', () => {
    const result = parseFbAccountBalanceSnapshot(
      { url: URL, text: ['Billing', 'US$2,345.67', 'Prepaid balance'].join('\n') },
      '9000000000000102'
    )
    expect(result).toMatchObject({ kind: 'ok', balance: { amount: 2345.67, currency: 'USD', kind: 'available' } })
  })

  it('derives Account Overview available spend from its labeled limit and spend', () => {
    const result = parseFbAccountBalanceSnapshot(
      {
        url: OVERVIEW_URL,
        text: [
          'DEMO-ADS-ANDROID',
          '账户花费限额:',
          '$4,000.01',
          '| 已花费$3,044.69 过去 7 天的已花费金额 : $1,137.39'
        ].join('\n')
      },
      '9000000000000102'
    )
    expect(result).toMatchObject({
      kind: 'ok',
      balance: {
        kind: 'available',
        amount: 955.32,
        currency: 'USD',
        amountText: '$955.32',
        label: '账户花费限额剩余'
      }
    })
  })

  it('refuses a page for another ad account', () => {
    const result = parseFbAccountBalanceSnapshot(
      { url: URL, text: ['广告账户编号：9000000000000101', '账户余额', '$10.00'].join('\n') },
      '9000000000000102'
    )
    expect(result).toEqual({ kind: 'account-mismatch' })
  })

  it('refuses unlabeled or ambiguous numbers', () => {
    expect(parseFbAccountBalanceSnapshot({ url: URL, text: '$99.00' }, '9000000000000102')).toEqual({
      kind: 'balance-not-found'
    })
    expect(
      parseFbAccountBalanceSnapshot({ url: URL, text: ['账户消费限额', '$500.00'].join('\n') }, '9000000000000102')
    ).toEqual({ kind: 'balance-not-found' })
  })
})
