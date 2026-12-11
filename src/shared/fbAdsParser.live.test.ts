import { describe, expect, it } from 'vitest'
import { fbAdsReadingRejection, fbAdsReadingTotalsMatch, parseFbAdsCampaignsSnapshot } from './fbAdsParser'
import { SYNTHETIC_CAMPAIGNS_TEXT } from './fbAdsParser.test'

const WITH_FILTER_CHIPS = SYNTHETIC_CAMPAIGNS_TEXT.replace(
  '搜索以按如下条件筛选：名称、编号或指标\n广告系列',
  '搜索以按如下条件筛选：名称、编号或指标\n投放状态\n目标\n花费\n操作\n名称、编号或指标\n广告系列'
)

describe('campaign snapshot layout variants', () => {
  it('parses the view with extra filter chips', () => {
    expect(WITH_FILTER_CHIPS).not.toBe(SYNTHETIC_CAMPAIGNS_TEXT)
    const reading = parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101',
      text: WITH_FILTER_CHIPS
    })
    expect(reading).not.toBeNull()
    expect(reading?.rows).toHaveLength(8)
    expect(reading?.totalSpend).toBe(1578.98)
    expect(fbAdsReadingTotalsMatch(reading as never)).toBe(true)
    const active = reading?.rows[1]
    expect(active?.spend).toBe(123.45)
    expect(active?.clicks).toBe(167)
    expect(active?.installs).toBe(11)
  })
})

// The last install cell is clipped while its header and the summary remain visible.
const STRETCHED_8CELL_TEXT = `广告管理工具
​
57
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
73
机会分数
更新时间：刚刚
刷新表格数据
​
放弃草稿
检查并发布(3)
菜单
​
全部广告
投放过
Actions
正在投放的广告
正在投放的广告
查看更多
创建视图
设置
​
搜索以按如下条件筛选：名称、编号或指标
广告系列
广告组
广告
过去 7 天：2026年9月10日 – 2026年9月16日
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
$623.41
$17.47
$31.23
47
应用内购买
3,201
5.05%
$0.19
demo_campaign_ios_sample_107
$282.17
$32.50
$36.45
—
应用内购买
455
8.07%
$0.39
demo_campaign_ios_sample_106
$0.00
—
—
—
应用内购买
—
—
—
demo_campaign_ios_sample_105
$0.00
—
—
—
应用内购买
—
—
—
demo_campaign_ios_sample_104
$0.00
—
—
—
应用内购买
—
—
—
demo_campaign_ios_sample_103
$0.00
—
—
—
应用内购买
—
—
—
demo_campaign_ios_sample_102
$0.00
—
—
—
应用内购买
—
—
—
demo_campaign_ios_sample_101
$0.00
—
—
—
应用内购买
—
—
—
8个广告系列的成效
​
$905.58
总花费
$35.17
每次动作
$22.92
每 1000 次展示
47
应用内购买
3,656
共计
8.16%
每次展示
$0.45
每次点击`

describe('stretched-panel snapshot with a banner and eight visible value cells', () => {
  it('parses with installs null and passes every strict gate', () => {
    const reading = parseFbAdsCampaignsSnapshot({
      url: 'https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=9000000000000101&business_id=9000000000000201&date=2026-09-10_2026-09-16,last_7d&insights_date=2026-09-10_2026-09-16,last_7d',
      text: STRETCHED_8CELL_TEXT
    })
    expect(reading).not.toBeNull()
    expect(reading?.rows).toHaveLength(8)
    expect(reading?.campaignCount).toBe(8)
    expect(reading?.totalSpend).toBe(905.58)
    expect(reading?.dateRangeLabel).toContain('2026年9月10日')
    const first = reading?.rows[0]
    expect(first?.name).toContain('sample_108')
    expect(first?.spend).toBe(623.41)
    expect(first?.costPerResult).toBe(17.47)
    expect(first?.cpm).toBe(31.23)
    expect(first?.results).toBe(47)
    expect(first?.resultType).toBe('应用内购买')
    expect(first?.clicks).toBe(3201)
    expect(first?.ctr).toBe(5.05)
    expect(first?.cpc).toBe(0.19)
    expect(first?.installs).toBeNull()
    expect(fbAdsReadingTotalsMatch(reading as never)).toBe(true)
    expect(fbAdsReadingRejection(reading as never)).toBeNull()
  })
})
