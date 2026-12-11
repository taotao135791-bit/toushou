import { describe, expect, it } from 'vitest'
import {
  fbAdsReadingRejection,
  fbAdsReadingRowsMatchCount,
  fbAdsReadingTotalsMatch,
  fbAdsReadingsConsistent,
  mergeFbAdsCampaignReadings,
  parseFbAdsCampaignsSnapshot,
  parseFbMetricNumber
} from './fbAdsParser'

/** Synthetic Ads Manager snapshot with virtualized columns and a matching spend total. */
export const SYNTHETIC_CAMPAIGNS_TEXT = `广告管理工具
​
48
账户概览
广告系列
广告报告
受众
广告设置
账单与支付
事件管理工具
所有工具
帮助
业务设置
​
搜索
​
报告问题
​
我们正在完善成效衡量方法
自 2026 年 3 月 17 日起，点击成效仅报告链接点击后产生的网站与店内转化（如购物），互动成效则报告所有其他广告操作后产生的此类转化。
关于本次更新
关闭
​
广告系列
DEMO-ADS-IOS (9000000000000101)
21
机会分数
更新时间：刚刚
刷新表格数据
​
放弃草稿
检查并发布(3)
菜单
​
全部广告
正在投放的广告
投放过
Actions
查看更多
创建视图
设置
​
搜索以按如下条件筛选：名称、编号或指标
广告系列
广告组
广告
过去 30 天：2026年8月12日 – 2026年9月10日
创建
复制
编辑
A/B 测试
更多
列：示例列
细分条件
报告
​
导出
​
打开下拉菜单
​
对比
​
关/开
广告系列
已花费金额
单次应用安装费用
CPM（千次展示费用）
成效
点击量（全部）
点击率（全部）
单次点击费用（全部）
应用安装量
移动应用安装量
投放
操作
归因设置
单次成效费用
预算
定制列...
demo_campaign_ios_sample_108
$0.00
—
—
—
应用内购买
—
—
—
—
demo_campaign_ios_sample_107
$123.45
$39.79
$39.95
—
应用内购买
167
8.95%
$0.26
11
demo_campaign_ios_sample_106
$236.91
$37.80
$22.52
—
应用内购买
207
6.61%
$0.87
19
demo_campaign_ios_sample_105
$175.28
$12.62
$24.88
—
应用内购买
109
1.37%
$0.26
8
demo_campaign_ios_sample_104
$87.46
$39.82
$40.23
5
应用内购买
283
6.61%
$0.81
27
demo_campaign_ios_sample_103
$208.23
$32.57
$16.70
—
应用内购买
64
5.12%
$2.66
9
demo_campaign_ios_sample_102
$346.12
$21.26
$21.35
7
应用内购买
512
1.95%
$9.52
32
demo_campaign_ios_sample_101
$401.53
$38.69
$20.43
32
应用内购买
761
3.67%
$0.48
40
8个广告系列的成效
​
$1,578.98
总花费
$15.46
每次动作
$17.13
每 1000 次展示
44
应用内购买
2,103
共计
6.46%
每次展示
$0.87
每次点击
146
共计`

export const SYNTHETIC_CAMPAIGNS_URL =
  'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101&business_id=9000000000000201'

describe('parseFbMetricNumber', () => {
  it('parses money, thousands, percentages, and dashes', () => {
    expect(parseFbMetricNumber('$1,578.98')).toBe(1578.98)
    expect(parseFbMetricNumber('$98.07')).toBe(98.07)
    expect(parseFbMetricNumber('1,761')).toBe(1761)
    expect(parseFbMetricNumber('8.95%')).toBe(8.95)
    expect(parseFbMetricNumber('—')).toBeNull()
    expect(parseFbMetricNumber('应用内购买')).toBeNull()
  })
})

describe('parseFbAdsCampaignsSnapshot', () => {
  it('reads the observed CTR-ending viewport and ignores only the exact row hover action strip', () => {
    const text = SYNTHETIC_CAMPAIGNS_TEXT
      .replace(/(demo_campaign_[^\n]+\n)((?:[^\n]+\n){9})/g, (_match, name: string, values: string) =>
        name + values.split('\n').slice(0, 7).join('\n') + '\n')
      .replace('sample_101\n', 'sample_101\n图表\n编辑\n新建副本\n对比\n打开下拉菜单\n')
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text })
    expect(reading?.rows).toHaveLength(8)
    expect(reading?.rows[1].ctr).toBe(8.95)
    expect(reading?.rows[1].clicks).toBe(167)
    expect(reading?.rows[1].cpc).toBeNull()
    expect(reading?.rows[1].installs).toBeNull()
    expect(fbAdsReadingRejection(reading!)).toBeNull()
    // Unexpected text must still refuse the page, not be silently stripped.
    expect(parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: text.replace('图表\n编辑\n', '未知内容\n编辑\n') })).toBeNull()
  })

  it.each(['2026年8月12日 – 2026年9月10日', '2026年9月10日'])('recognizes a custom date label: %s', (label) => {
    const reading = parseFbAdsCampaignsSnapshot({
      url: SYNTHETIC_CAMPAIGNS_URL,
      text: SYNTHETIC_CAMPAIGNS_TEXT.replace('过去 30 天：2026年8月12日 – 2026年9月10日', label)
    })
    expect(reading?.dateRangeLabel).toBe(label)
    expect(fbAdsReadingRejection(reading!)).toBeNull()
  })

  it('parses the campaigns fixture exactly', () => {
    const reading = parseFbAdsCampaignsSnapshot({
      url: SYNTHETIC_CAMPAIGNS_URL,
      title: '(48) 广告管理工具 - 管理广告 - 广告系列',
      text: SYNTHETIC_CAMPAIGNS_TEXT
    })
    expect(reading).not.toBeNull()
    expect(reading?.accountId).toBe('9000000000000101')
    expect(reading?.accountName).toBe('DEMO-ADS-IOS')
    expect(reading?.dateRangeLabel).toBe('过去 30 天：2026年8月12日 – 2026年9月10日')
    expect(reading?.columns).toContain('已花费金额')
    expect(reading?.columns).toContain('应用安装量')
    expect(reading?.rows).toHaveLength(8)

    const idle = reading?.rows[0]
    expect(idle?.name).toBe('demo_campaign_ios_sample_108')
    expect(idle?.spend).toBe(0)
    expect(idle?.clicks).toBe(0)
    expect(idle?.resultType).toBe('应用内购买')

    const active = reading?.rows[1]
    expect(active?.name).toBe('demo_campaign_ios_sample_107')
    expect(active?.spend).toBe(123.45)
    expect(active?.costPerResult).toBe(39.79)
    expect(active?.cpm).toBe(39.95)
    expect(active?.results).toBe(0)
    expect(active?.clicks).toBe(167)
    expect(active?.ctr).toBe(8.95)
    expect(active?.cpc).toBe(0.26)
    expect(active?.installs).toBe(11)

    expect(reading?.totalSpend).toBe(1578.98)
    expect(fbAdsReadingTotalsMatch(reading as never)).toBe(true)
    expect(reading?.campaignCount).toBe(8)
    expect(fbAdsReadingRowsMatchCount(reading as never)).toBe(true)
    expect(fbAdsReadingRejection(reading as never)).toBeNull()
  })

  it('rejects when the view hides rows the summary still counts (hard gate)', () => {
    // A deleted campaign is absent from the visible rows but still contributes to the summary.
    const text = SYNTHETIC_CAMPAIGNS_TEXT.replace(/demo_campaign_ios_sample_101\n[\s\S]*?(?=8个广告系列的成效)/, '')
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text })
    expect(reading).not.toBeNull()
    expect(reading?.rows).toHaveLength(7)
    expect(reading?.campaignCount).toBe(8)
    expect(fbAdsReadingRowsMatchCount(reading as never)).toBe(false)
    expect(fbAdsReadingRejection(reading as never)).toBe('incomplete-view')
  })

  it('rejects when row sums drift from the page summary', () => {
    const text = SYNTHETIC_CAMPAIGNS_TEXT.replace('$123.45', '$123.44')
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text })
    expect(reading?.rows).toHaveLength(8)
    expect(fbAdsReadingRowsMatchCount(reading as never)).toBe(true)
    expect(fbAdsReadingRejection(reading as never)).toBe('totals-mismatch')
  })

  it('double-read consistency: identical pass, structure change fail, live tick pass', () => {
    const base = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: SYNTHETIC_CAMPAIGNS_TEXT })
    expect(fbAdsReadingsConsistent(base as never, base as never)).toBe(true)

    const renamed = parseFbAdsCampaignsSnapshot({
      url: SYNTHETIC_CAMPAIGNS_URL,
      text: SYNTHETIC_CAMPAIGNS_TEXT.replace('sample_101', 'sample_109')
    })
    expect(fbAdsReadingsConsistent(base as never, renamed as never)).toBe(false)

    // Live numbers tick between reads but each stays self-consistent.
    const ticked = parseFbAdsCampaignsSnapshot({
      url: SYNTHETIC_CAMPAIGNS_URL,
      text: SYNTHETIC_CAMPAIGNS_TEXT.replace('$123.45', '$124.12').replace('$1,578.98', '$1,579.65')
    })
    expect(fbAdsReadingsConsistent(base as never, ticked as never)).toBe(true)
    expect(fbAdsReadingRejection(ticked as never)).toBeNull()
  })

  it('handles the 今天 date-label variant and a small table', () => {
    const text = `广告系列
DEMO-ADS-IOS (9000000000000101)
今天：2026年9月10日
关/开
广告系列
已花费金额
单次应用安装费用
CPM（千次展示费用）
成效
点击量（全部）
点击率（全部）
单次点击费用（全部）
应用安装量
移动应用安装量
投放
操作
归因设置
单次成效费用
预算
定制列...
camp_a
$98.07
—
—
—
应用内购买
135
2.51%
$0.73
3
camp_b
$0.00
—
—
—
应用内购买
—
—
—
—
2个广告系列的成效
$98.07
总花费`
    const reading = parseFbAdsCampaignsSnapshot({ url: 'https://adsmanager.facebook.com/x?act=9000000000000101', text })
    expect(reading).not.toBeNull()
    expect(reading?.dateRangeLabel).toBe('今天：2026年9月10日')
    expect(reading?.rows).toHaveLength(2)
    expect(reading?.rows[0].spend).toBe(98.07)
    expect(reading?.rows[0].installs).toBe(3)
    expect(reading?.totalSpend).toBe(98.07)
    expect(fbAdsReadingTotalsMatch(reading as never)).toBe(true)
  })

  it('returns null for non-table pages instead of guessing', () => {
    expect(parseFbAdsCampaignsSnapshot({ text: '登录 Meta 业务工具\n邮箱\n密码' })).toBeNull()
    expect(parseFbAdsCampaignsSnapshot({ text: '' })).toBeNull()
    expect(parseFbAdsCampaignsSnapshot({ text: '关/开\n定制列...' })).toBeNull()
  })

  it('requires the date label; a missing summary total no longer blocks the gate', () => {
    const withoutDate = SYNTHETIC_CAMPAIGNS_TEXT.replace('过去 30 天：2026年8月12日 – 2026年9月10日\n', '')
    const dateMissing = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: withoutDate })
    expect(dateMissing).not.toBeNull()
    expect(fbAdsReadingRejection(dateMissing as never)).toBe('incomplete-view')

    // Policy 2026-09-18: announcement banners can push the summary block out
    // of the snapshot (seen on the AND account). Rows=count plus the
    // double-read consistency check still guard completeness; the totals
    // cross-check applies whenever the totals actually render.
    const withoutTotal = SYNTHETIC_CAMPAIGNS_TEXT.replace('$1,578.98\n总花费\n', '')
    const totalMissing = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: withoutTotal })
    expect(totalMissing).not.toBeNull()
    expect(fbAdsReadingRejection(totalMissing as never)).toBe(null)
  })

  it('records observation scope and refuses an unknown column layout', () => {
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, title: 'Ads', observedAt: Date.UTC(2026, 8, 15), text: SYNTHETIC_CAMPAIGNS_TEXT })
    expect(reading?.observation).toMatchObject({
      sourceUrl: SYNTHETIC_CAMPAIGNS_URL,
      sourceTitle: 'Ads',
      visibleRows: 8,
      readRows: 8,
      totalRows: 8,
      coverage: 'complete',
      columnMode: 'wide'
    })
    expect(parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: SYNTHETIC_CAMPAIGNS_TEXT.replace('已花费金额', 'Spend') })).toBeNull()
  })

  it('rejects an incomplete narrow-panel view with only three metric cells per row', () => {
    const text = [
      '广告管理工具',
      '52',
      'DEMO-ADS-IOS (9000000000000101)',
      '过去 30 天：2026年8月15日 – 2026年9月13日',
      '关/开',
      '广告系列',
      '已花费金额',
      '单次应用安装费用',
      'CPM（千次展示费用）',
      '成效',
      '点击量（全部）',
      '点击率（全部）',
      '单次点击费用（全部）',
      '应用安装量',
      '移动应用安装量',
      '投放',
      '操作',
      '归因设置',
      '单次成效费用',
      '预算',
      '定制列...',
      'demo_campaign_ios_sample_108',
      '$285.36',
      '$19.56',
      '$11.21',
      'demo_campaign_ios_sample_107',
      '$429.73',
      '$21.23',
      '$27.95',
      'demo_campaign_ios_sample_106',
      '$236.91',
      '$37.80',
      '$22.52',
      'demo_campaign_ios_sample_105',
      '$175.28',
      '$12.62',
      '$24.88',
      'demo_campaign_ios_sample_104',
      '$87.46',
      '$39.82',
      '$40.23',
      'demo_campaign_ios_sample_103',
      '$208.23',
      '$32.57',
      '$16.70',
      'demo_campaign_ios_sample_102',
      '$346.12',
      '$21.26',
      '$21.35',
      '8个广告系列的成效',
      '$2,170.62',
      '总花费',
      '$23.08',
      '每次动作',
      '$19.86',
      '每 1000 次展示'
    ].join('\n')
    const reading = parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101',
      text
    })
    expect(reading).not.toBeNull()
    expect(reading?.rows).toHaveLength(7)
    expect(reading?.rows[0].spend).toBe(285.36)
    expect(reading?.rows[0].costPerResult).toBe(19.56)
    expect(reading?.rows[0].cpm).toBe(11.21)
    expect(reading?.rows[0].clicks).toBeNull()
    expect(reading?.totalSpend).toBe(2170.62)
    expect(fbAdsReadingRowsMatchCount(reading as never)).toBe(false)
    // The page's own marker says 8 campaigns but the view renders 7 — a
    // deleted campaign is hidden while its spend stays in the summary. The
    // count gate fires first: refuse, never under-report.
    expect(fbAdsReadingRejection(reading as never)).toBe('incomplete-view')
  })

  it('parses iOS rows whose result-type label is missing on some campaigns', () => {
    const text = [
      '广告管理工具',
      '8',
      'DEMO-ADS-IOS (9000000000000101)',
      '2026年9月13日 – 2026年9月19日',
      '关/开',
      '广告系列',
      '成效',
      '已花费金额',
      '展示次数',
      '移动应用安装量',
      '点击量（全部）',
      '定制列...',
      'demo_campaign_ios_sample_113',
      '—',
      '$0.00',
      '—',
      'demo_campaign_ios_sample_108',
      '6',
      '应用内购买',
      '$535.42',
      '45,102',
      'demo_campaign_ios_sample_104',
      '—',
      '$0.00',
      '—',
      '13个广告系列的成效',
      '—',
      '多次转化',
      '$772.62',
      '总花费'
    ].join('\n')
    const reading = parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101',
      text
    })
    expect(reading).not.toBeNull()
    expect(reading?.rows).toHaveLength(3)
    expect(reading?.rows[0].spend).toBe(0)
    expect(reading?.rows[1].spend).toBe(535.42)
    expect(reading?.rows[1].resultType).toBe('应用内购买')
    expect(reading?.campaignCount).toBe(13)
    expect(fbAdsReadingRejection(reading as never)).toBe('incomplete-view')
  })

  it('maps metrics by header labels when the preset is reordered', () => {
    const reordered = SYNTHETIC_CAMPAIGNS_TEXT.replace(
      '单次应用安装费用\nCPM（千次展示费用）',
      'CPM（千次展示费用）\n单次应用安装费用'
    )
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: reordered })
    expect(reading).not.toBeNull()
    const row = reading?.rows.find((r) => r.name.includes('sample_106'))
    // The swapped headers carry their values with them: CPM reads the cell
    // under CPM, cost-per-install reads the cell under 单次应用安装费用.
    expect(row).toMatchObject({ spend: 236.91, cpm: 37.8, costPerResult: 22.52 })
    expect(fbAdsReadingRejection(reading as never)).toBe(null)
  })

  it('parses the AND account view (4 visible metric cells, no summary block)', () => {
    // This view puts results ahead of impressions and clips the totals and trailing cells.
    const AND_URL = 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000102&business_id=9000000000000201'
    const text = [
      '广告管理工具',
      'DEMO-ADS-ANDROID (9000000000000102)',
      '2026年9月15日 – 2026年9月17日',
      '关/开',
      '广告系列',
      '已花费金额',
      '单次应用安装费用',
      '成效',
      '展示次数',
      'CPM（千次展示费用）',
      '链接点击量',
      '链接点击率',
      '点击率（全部）',
      '应用安装量',
      '移动应用安装量',
      '投放',
      '操作',
      '归因设置',
      '覆盖人数',
      '频次',
      '单次成效费用',
      '预算',
      '结束日期',
      '店铺点击量',
      '单次链接点击费用',
      '点击量（全部）',
      '落地页浏览量',
      '落地页单次浏览费用',
      '定制列...',
      'demo_campaign_android_sample_107',
      '$204.75',
      '$2.29',
      '7',
      '应用内购买',
      'demo_campaign_android_sample_106',
      '$371.03',
      '$9.46',
      '16',
      '应用内购买',
      'demo_campaign_android_sample_105',
      '$0.00',
      '—',
      '—',
      '应用内购买',
      'demo_campaign_android_sample_104',
      '$0.00',
      '—',
      '—',
      '应用内购买',
      'demo_campaign_android_sample_103',
      '$0.00',
      '—',
      '—',
      '应用内购买',
      'demo_campaign_android_sample_102',
      '$0.00',
      '—',
      '—',
      '应用内购买',
      'demo_campaign_android_sample_101',
      '$0.00',
      '—',
      '—',
      '应用内购买',
      '7个广告系列的成效'
    ].join('\n')
    const reading = parseFbAdsCampaignsSnapshot({ url: AND_URL, text })
    expect(reading).not.toBeNull()
    expect(reading?.campaignCount).toBe(7)
    expect(reading?.rows).toHaveLength(7)
    expect(reading?.rows[0]).toMatchObject({
      spend: 204.75,
      costPerResult: 2.29,
      results: 7,
      resultType: '应用内购买',
      cpm: null,
      ctr: null
    })
    expect(reading?.totalSpend).toBeNull()
    // Totals were clipped by the banner: the rows=count gate plus the
    // consistency check still verify the read end to end.
    expect(fbAdsReadingRejection(reading as never)).toBe(null)
  })

  it('parses the English UI end to end (labels, dates, summary, totals)', () => {
    const EN_URL = 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000102&business_id=9000000000000201'
    const text = [
      'Ads Manager',
      'DEMO-ADS-ANDROID (9000000000000102)',
      'Last 3 days: Sep 15 – Sep 17, 2026',
      'Off / On',
      'Campaigns',
      'Amount spent',
      'Cost per app install',
      'Results',
      'Impressions',
      'CPM (cost per 1,000 impressions)',
      'Link clicks',
      'Link CTR',
      'CTR (all)',
      'App installs',
      'Mobile app installs',
      'Delivery',
      'Customize columns',
      'demo_campaign_android_sample_107',
      '$204.93',
      '$2.29',
      '7',
      'Purchases',
      '42,000',
      '$2.29',
      '931',
      '5.24%',
      '7.01%',
      '48',
      '48',
      'demo_campaign_android_sample_106',
      '$371.14',
      '$9.46',
      '16',
      'Purchases',
      '35,000',
      '$7.13',
      '756',
      '5.89%',
      '9.13%',
      '32',
      '32',
      'demo_campaign_android_sample_105',
      '$0.00',
      '—',
      '—',
      'Purchases',
      '16,000',
      '$0.00',
      '0',
      '0.00%',
      '0.00%',
      '—',
      '—',
      'Results from 3 campaigns',
      '$576.07',
      'Amount spent'
    ].join('\n')
    const reading = parseFbAdsCampaignsSnapshot({ url: EN_URL, text })
    expect(reading).not.toBeNull()
    expect(reading?.dateRangeLabel).toBe('Last 3 days: Sep 15 – Sep 17, 2026')
    expect(reading?.rows[0]).toMatchObject({
      spend: 204.93,
      costPerResult: 2.29,
      results: 7,
      resultType: 'Purchases',
      impressions: 42_000,
      clicks: 931,
      installs: 48
    })
    expect(reading?.totalSpend).toBe(576.07)
    expect(fbAdsReadingRejection(reading as never)).toBe(null)
  })

  it('auto-aligns an unknown column that renders a value', () => {
    // A column outside the dictionary (e.g. a rarely used metric) renders a
    // plain number. The solver must consume exactly one token for it and
    // keep every known field correctly typed.
    const withUnknown = SYNTHETIC_CAMPAIGNS_TEXT.replace(
      '成效\n点击量（全部）',
      '成效\n店铺收藏量\n点击量（全部）'
    ).replace(/应用内购买\n/g, '应用内购买\n355\n')
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: withUnknown })
    expect(reading).not.toBeNull()
    const row = reading?.rows.find((r) => r.name.includes('sample_107'))
    expect(row).toMatchObject({ spend: 123.45, clicks: 167, ctr: 8.95 })
    expect(fbAdsReadingRejection(reading as never)).toBe(null)
  })

  it('auto-aligns an unknown column that renders no text (icon-like)', () => {
    const withUnknown = SYNTHETIC_CAMPAIGNS_TEXT.replace(
      '成效\n点击量（全部）',
      '成效\n自定义状态\n点击量（全部）'
    )
    const reading = parseFbAdsCampaignsSnapshot({ url: SYNTHETIC_CAMPAIGNS_URL, text: withUnknown })
    expect(reading).not.toBeNull()
    const row = reading?.rows.find((r) => r.name.includes('sample_107'))
    expect(row).toMatchObject({ spend: 123.45, clicks: 167, ctr: 8.95 })
  })

  it('merges virtualized iOS pages until the footer campaign count is complete', () => {
    const header = [
      '广告管理工具',
      '8',
      'DEMO-ADS-IOS (9000000000000101)',
      '2026年9月20日',
      '关/开',
      '广告系列',
      '成效',
      '已花费金额',
      '展示次数',
      '移动应用安装量',
      '点击量（全部）',
      '定制列...'
    ]
    const footer = ['13个广告系列的成效', '$120.63', '总花费']
    const page = (rows: string[]) => parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101',
      text: [...header, ...rows, ...footer].join('\n')
    })
    const first = page([
      'camp_01', '—', '$10.00', '100',
      'camp_02', '—', '$20.00', '200',
      'camp_03', '—', '$30.00', '300'
    ])
    const second = page([
      'camp_04', '—', '$5.00', '50',
      'camp_05', '—', '$6.00', '60',
      'camp_06', '—', '$7.00', '70',
      'camp_07', '—', '$8.00', '80',
      'camp_08', '—', '$9.00', '90',
      'camp_09', '—', '$1.00', '10',
      'camp_10', '—', '$2.00', '20',
      'camp_11', '—', '$3.00', '30',
      'camp_12', '—', '$4.00', '40',
      'camp_13', '—', '$15.63', '163'
    ])
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(fbAdsReadingRejection(first as never)).toBe('incomplete-view')
    const merged = mergeFbAdsCampaignReadings([first!, second!])
    expect(merged?.rows).toHaveLength(13)
    expect(merged?.totalSpend).toBe(120.63)
    expect(fbAdsReadingRejection(merged as never)).toBe(null)
  })

  it('refuses to merge pages whose footer campaign counts disagree', () => {
    const header = [
      '广告管理工具',
      '8',
      'DEMO-ADS-IOS (9000000000000101)',
      '2026年9月20日',
      '关/开',
      '广告系列',
      '成效',
      '已花费金额',
      '展示次数',
      '移动应用安装量',
      '点击量（全部）',
      '定制列...'
    ]
    const page = (rows: string[], footer: string) => parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101',
      text: [...header, ...rows, footer, '$10.00', '总花费'].join('\n')
    })
    const first = page(['camp_01', '—', '$10.00', '100'], '10个广告系列的成效')
    const second = page(['camp_01', '—', '$10.00', '100'], '9个广告系列的成效')
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()
    expect(mergeFbAdsCampaignReadings([first!, second!])).toBeNull()
  })
})
