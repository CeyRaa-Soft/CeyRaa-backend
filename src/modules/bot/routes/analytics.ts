import { Router } from 'express'
import { cleanMongoDocs, getBotCollection } from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import type {
  BotAdProductMapping,
  BotConversation,
  BotCustomer,
  BotFollowUpJob,
  BotLead,
  BotOrder
} from '../types'
import { ALL_LEAD_STATUSES } from '../types'

const router = Router()

router.use(requireBotAuth)

function parseDateRange(fromParam?: string, toParam?: string) {
  const to = toParam ? new Date(toParam) : new Date()
  const from = fromParam
    ? new Date(fromParam)
    : new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000)
  return { fromIso: from.toISOString(), toIso: to.toISOString() }
}

router.get('/overview', async (req, res, next) => {
  try {
    const { fromIso, toIso } = parseDateRange(
      req.query.from as string | undefined,
      req.query.to as string | undefined
    )
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const todayIso = todayStart.toISOString()

    const [leadsCol, ordersCol, jobsCol, convsCol] = await Promise.all([
      getBotCollection('leads'),
      getBotCollection('orders'),
      getBotCollection('followUpJobs'),
      getBotCollection('conversations')
    ])

    const [leads, confirmedOrders, pendingFollowUps, convs, newLeadsToday] = await Promise.all([
      leadsCol
        .find({ createdAt: { $gte: fromIso, $lte: toIso } })
        .toArray()
        .then((d) => cleanMongoDocs<BotLead>(d)),
      ordersCol
        .find({ status: 'CONFIRMED', createdAt: { $gte: fromIso, $lte: toIso } })
        .toArray()
        .then((d) => cleanMongoDocs<BotOrder>(d)),
      jobsCol.countDocuments({ status: 'SCHEDULED' }),
      convsCol.find({}).toArray().then((d) => cleanMongoDocs<BotConversation>(d)),
      leadsCol.countDocuments({ createdAt: { $gte: todayIso } })
    ])

    const totalLeads = leads.length
    const interestedAndQualified = leads.filter(
      (l) => l.status === 'INTERESTED' || l.status === 'QUALIFIED'
    ).length
    const lostLeads = leads.filter((l) => l.status === 'LOST').length
    const ordersConfirmed = confirmedOrders.length
    const totalRevenue = confirmedOrders.reduce((s, o) => s + Number(o.totalAmount || 0), 0)
    const conversionRate =
      totalLeads > 0 ? Number(((ordersConfirmed / totalLeads) * 100).toFixed(1)) : 0
    const aiHandledConversations = convs.filter((c) => c.handlerMode === 'AI').length
    const humanHandledConversations = convs.filter((c) => c.handlerMode === 'HUMAN').length

    const dailyMap = new Map<string, { date: string; leads: number; orders: number; revenue: number }>()
    for (const l of leads) {
      const key = l.createdAt.slice(0, 10)
      const curr = dailyMap.get(key) || { date: key, leads: 0, orders: 0, revenue: 0 }
      curr.leads++
      dailyMap.set(key, curr)
    }
    for (const o of confirmedOrders) {
      const key = o.createdAt.slice(0, 10)
      const curr = dailyMap.get(key) || { date: key, leads: 0, orders: 0, revenue: 0 }
      curr.orders++
      curr.revenue += Number(o.totalAmount || 0)
      dailyMap.set(key, curr)
    }

    const statusCounts: Record<string, number> = {}
    for (const s of ALL_LEAD_STATUSES) statusCounts[s] = 0
    for (const l of leads) statusCounts[l.status] = (statusCounts[l.status] || 0) + 1

    return res.json({
      dateRange: { from: fromIso, to: toIso },
      kpis: {
        totalLeads,
        newLeadsToday,
        interestedAndQualified,
        pendingFollowUps,
        ordersConfirmed,
        lostLeads,
        totalRevenue,
        conversionRate,
        aiHandledConversations,
        humanHandledConversations
      },
      dailyTrend: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
      statusBreakdown: Object.entries(statusCounts).map(([status, count]) => ({ status, count }))
    })
  } catch (err) {
    return next(err)
  }
})

router.get('/insights', async (req, res, next) => {
  try {
    const { fromIso, toIso } = parseDateRange(
      req.query.from as string | undefined,
      req.query.to as string | undefined
    )

    const [leadsCol, ordersCol, jobsCol, adMapCol] = await Promise.all([
      getBotCollection('leads'),
      getBotCollection('orders'),
      getBotCollection('followUpJobs'),
      getBotCollection('adMappings')
    ])

    const [leads, orders, followUps, adMappings] = await Promise.all([
      leadsCol
        .find({ createdAt: { $gte: fromIso, $lte: toIso } })
        .toArray()
        .then((d) => cleanMongoDocs<BotLead>(d)),
      ordersCol
        .find({ createdAt: { $gte: fromIso, $lte: toIso } })
        .toArray()
        .then((d) => cleanMongoDocs<BotOrder>(d)),
      jobsCol
        .find({ createdAt: { $gte: fromIso, $lte: toIso } })
        .toArray()
        .then((d) => cleanMongoDocs<BotFollowUpJob>(d)),
      adMapCol.find({}).toArray().then((d) => cleanMongoDocs<BotAdProductMapping>(d))
    ])

    const adMap = new Map(adMappings.map((a) => [a.id, a]))
    const ordersByLead = new Map<string, BotOrder[]>()
    for (const o of orders) {
      if (!o.leadId) continue
      const list = ordersByLead.get(o.leadId) || []
      list.push(o)
      ordersByLead.set(o.leadId, list)
    }

    const campaignMap = new Map<
      string,
      { campaign: string; leads: number; qualified: number; orders: number; revenue: number }
    >()
    const productMap = new Map<
      string,
      { code: string; name: string; inquiries: number; orders: number; revenue: number }
    >()
    const sizeCounts = new Map<string, number>()
    const colorCounts = new Map<string, number>()
    const lostReasons = new Map<string, number>()

    let totalRespSec = 0
    let respSamples = 0
    let totalConvHours = 0
    let convSamples = 0

    for (const l of leads) {
      const mapping = l.adMappingId ? adMap.get(l.adMappingId) : undefined
      const campName = l.campaignName || mapping?.campaignName || mapping?.name || l.sourceType
      const cEntry = campaignMap.get(campName) || {
        campaign: campName,
        leads: 0,
        qualified: 0,
        orders: 0,
        revenue: 0
      }
      cEntry.leads++
      if (['QUALIFIED', 'ORDER_PENDING', 'ORDER_CONFIRMED'].includes(l.status)) {
        cEntry.qualified++
      }
      const confirmed = (ordersByLead.get(l.id) || []).filter((o) => o.status === 'CONFIRMED')
      const rev = confirmed.reduce((s, o) => s + Number(o.totalAmount || 0), 0)
      cEntry.orders += confirmed.length
      cEntry.revenue += rev
      campaignMap.set(campName, cEntry)

      for (const p of l.interestedProducts || []) {
        const key = p.code || p.name
        if (!key) continue
        const pe = productMap.get(key) || {
          code: p.code || key,
          name: p.name || key,
          inquiries: 0,
          orders: 0,
          revenue: 0
        }
        pe.inquiries++
        if (confirmed.length > 0) {
          pe.orders++
          pe.revenue += rev
        }
        productMap.set(key, pe)
      }

      for (const s of l.requestedSizes || []) sizeCounts.set(s, (sizeCounts.get(s) || 0) + 1)
      for (const c of l.requestedColors || []) colorCounts.set(c, (colorCounts.get(c) || 0) + 1)
      if (l.status === 'LOST') {
        const reason = l.lostReason || 'Unspecified'
        lostReasons.set(reason, (lostReasons.get(reason) || 0) + 1)
      }
      if (l.firstResponseTimeSec != null) {
        totalRespSec += l.firstResponseTimeSec
        respSamples++
      }
      if (l.convertedAt) {
        totalConvHours +=
          (new Date(l.convertedAt).getTime() - new Date(l.createdAt).getTime()) / (1000 * 60 * 60)
        convSamples++
      }
    }

    const leadMap = new Map(leads.map((l) => [l.id, l]))
    const sentFollowUps = followUps.filter((f) => f.status === 'SENT')
    const followUpConverted = sentFollowUps.filter(
      (f) => leadMap.get(f.leadId)?.status === 'ORDER_CONFIRMED'
    ).length

    return res.json({
      campaignPerformance: Array.from(campaignMap.values())
        .map((c) => ({
          ...c,
          conversionRate: c.leads > 0 ? Number(((c.orders / c.leads) * 100).toFixed(1)) : 0
        }))
        .sort((a, b) => b.leads - a.leads),
      productPerformance: Array.from(productMap.values())
        .map((p) => ({
          ...p,
          conversionRate: p.inquiries > 0 ? Number(((p.orders / p.inquiries) * 100).toFixed(1)) : 0
        }))
        .sort((a, b) => b.inquiries - a.inquiries),
      topSizes: Array.from(sizeCounts.entries())
        .map(([size, count]) => ({ size, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      topColors: Array.from(colorCounts.entries())
        .map(([color, count]) => ({ color, count }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 10),
      lostLeadAnalysis: Array.from(lostReasons.entries()).map(([reason, count]) => ({
        reason,
        count
      })),
      avgFirstResponseTimeSec: respSamples > 0 ? Math.round(totalRespSec / respSamples) : 0,
      avgTimeToConversionHours:
        convSamples > 0 ? Number((totalConvHours / convSamples).toFixed(1)) : 0,
      aiVsHuman: {
        aiOrdersConfirmed: orders.filter((o) => o.status === 'CONFIRMED' && o.createdByType === 'AI')
          .length,
        humanOrdersConfirmed: orders.filter(
          (o) => o.status === 'CONFIRMED' && o.createdByType === 'HUMAN'
        ).length
      },
      followUpEffectiveness: {
        totalScheduled: followUps.length,
        totalSent: sentFollowUps.length,
        convertedAfterFollowUp: followUpConverted,
        conversionRate:
          sentFollowUps.length > 0
            ? Number(((followUpConverted / sentFollowUps.length) * 100).toFixed(1))
            : 0
      }
    })
  } catch (err) {
    return next(err)
  }
})

router.get('/export/leads.csv', async (req, res, next) => {
  try {
    const { fromIso, toIso } = parseDateRange(
      req.query.from as string | undefined,
      req.query.to as string | undefined
    )
    const [leadsCol, custCol, adMapCol] = await Promise.all([
      getBotCollection('leads'),
      getBotCollection('customers'),
      getBotCollection('adMappings')
    ])
    const [leads, customers, adMappings] = await Promise.all([
      leadsCol
        .find({ createdAt: { $gte: fromIso, $lte: toIso } })
        .sort({ createdAt: -1 })
        .toArray()
        .then((d) => cleanMongoDocs<BotLead>(d)),
      custCol.find({}).toArray().then((d) => cleanMongoDocs<BotCustomer>(d)),
      adMapCol.find({}).toArray().then((d) => cleanMongoDocs<BotAdProductMapping>(d))
    ])

    const custMap = new Map(customers.map((c) => [c.id, c]))
    const adMap = new Map(adMappings.map((a) => [a.id, a]))
    const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`

    const header = [
      'Lead ID',
      'Customer Name',
      'Phone',
      'Status',
      'Priority',
      'Intent Score',
      'Source',
      'Ad ID',
      'Campaign',
      'Mapped Product',
      'Sizes',
      'Colors',
      'Created At'
    ].join(',')

    const rows = leads.map((l) => {
      const cust = custMap.get(l.customerId)
      const map = l.adMappingId ? adMap.get(l.adMappingId) : undefined
      return [
        l.id,
        cust?.name || cust?.profileName || '',
        cust?.phone || '',
        l.status,
        l.priority,
        l.intentScore,
        l.sourceType,
        l.adId || '',
        l.campaignName || map?.campaignName || '',
        map?.primaryDesignCode || '',
        (l.requestedSizes || []).join('|'),
        (l.requestedColors || []).join('|'),
        l.createdAt
      ]
        .map(esc)
        .join(',')
    })

    res.setHeader('Content-Type', 'text/csv; charset=utf-8')
    res.setHeader('Content-Disposition', 'attachment; filename="ceybot-leads-export.csv"')
    return res.send([header, ...rows].join('\n'))
  } catch (err) {
    return next(err)
  }
})

export default router
