import { Router } from 'express'
import { z } from 'zod'
import { cleanMongoDoc, cleanMongoDocs, getBotCollection } from '../lib/db'
import { requireBotAuth, requireBotRole, verifyBotToken } from '../lib/auth'
import { generateId } from '../lib/crypto'
import type {
  BotCustomer,
  BotFollowUpJob,
  BotFollowUpRule,
  BotLead
} from '../types'
import { followUpsService } from '../services/followups.service'

const router = Router()

// Vercel Cron endpoint — accepts either `Authorization: Bearer <CRON_SECRET>` or an Admin JWT
router.get('/process-due', async (req, res, next) => {
  try {
    const cronSecret = process.env.CRON_SECRET
    const authHeader = req.headers.authorization || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''

    let authorized = false
    if (cronSecret && bearer === cronSecret) {
      authorized = true
    } else if (bearer) {
      try {
        verifyBotToken(bearer)
        authorized = true
      } catch {
        authorized = false
      }
    } else if (!cronSecret && process.env.NODE_ENV !== 'production') {
      authorized = true
    }

    if (!authorized) {
      return res.status(401).json({ error: 'Unauthorized cron trigger' })
    }

    const result = await followUpsService.processDueJobs(30)
    return res.json({ ok: true, ...result, timestamp: new Date().toISOString() })
  } catch (err) {
    return next(err)
  }
})

router.use(requireBotAuth)

router.get('/', async (req, res, next) => {
  try {
    const filter = (req.query.filter as string) || 'all'
    const nowIso = new Date().toISOString()

    const [jobsCol, rulesCol, custCol, leadsCol] = await Promise.all([
      getBotCollection('followUpJobs'),
      getBotCollection('followUpRules'),
      getBotCollection('customers'),
      getBotCollection('leads')
    ])

    const query: any = {}
    if (filter === 'upcoming') {
      query.status = 'SCHEDULED'
      query.scheduledFor = { $gt: nowIso }
    } else if (filter === 'overdue') {
      query.status = 'SCHEDULED'
      query.scheduledFor = { $lte: nowIso }
    } else if (filter === 'history') {
      query.status = { $in: ['SENT', 'CANCELLED', 'FAILED'] }
    }

    const [jobs, rules, customers, leads, upcoming, overdue, sentJobs] = await Promise.all([
      jobsCol
        .find(query)
        .sort({ scheduledFor: filter === 'history' ? -1 : 1 })
        .limit(100)
        .toArray()
        .then((d) => cleanMongoDocs<BotFollowUpJob>(d)),
      rulesCol
        .find({})
        .sort({ createdAt: 1 })
        .toArray()
        .then((d) => cleanMongoDocs<BotFollowUpRule>(d)),
      custCol.find({}).toArray().then((d) => cleanMongoDocs<BotCustomer>(d)),
      leadsCol.find({}).toArray().then((d) => cleanMongoDocs<BotLead>(d)),
      jobsCol.countDocuments({ status: 'SCHEDULED', scheduledFor: { $gt: nowIso } }),
      jobsCol.countDocuments({ status: 'SCHEDULED', scheduledFor: { $lte: nowIso } }),
      jobsCol
        .find({ status: 'SENT' })
        .toArray()
        .then((d) => cleanMongoDocs<BotFollowUpJob>(d))
    ])

    const custMap = new Map(customers.map((c) => [c.id, c]))
    const leadMap = new Map(leads.map((l) => [l.id, l]))
    const ruleMap = new Map(rules.map((r) => [r.id, r]))

    const convertedAfterFollowup = sentJobs.filter(
      (j) => leadMap.get(j.leadId)?.status === 'ORDER_CONFIRMED'
    ).length

    return res.json({
      jobs: jobs.map((j) => ({
        ...j,
        customer: custMap.get(j.customerId) || null,
        lead: leadMap.get(j.leadId) || null,
        rule: j.ruleId ? ruleMap.get(j.ruleId) || null : null
      })),
      rules,
      summary: {
        upcoming,
        overdue,
        sent: sentJobs.length,
        convertedAfterFollowup,
        conversionRate:
          sentJobs.length > 0
            ? Number(((convertedAfterFollowup / sentJobs.length) * 100).toFixed(1))
            : 0
      }
    })
  } catch (err) {
    return next(err)
  }
})

router.post('/:id/trigger-now', async (req, res, next) => {
  try {
    const jobsCol = await getBotCollection('followUpJobs')
    const job = cleanMongoDoc<BotFollowUpJob>(await jobsCol.findOne({ id: req.params.id }))
    if (!job) return res.status(404).json({ error: 'Follow-up job not found' })

    if (job.status === 'PAUSED') {
      await jobsCol.updateOne({ id: job.id }, { $set: { status: 'SCHEDULED' } })
    }
    const result = await followUpsService.executeFollowUpJob(job.id)
    return res.json(result)
  } catch (err) {
    return next(err)
  }
})

router.post('/:id/pause', async (req, res, next) => {
  try {
    const jobsCol = await getBotCollection('followUpJobs')
    await jobsCol.updateOne(
      { id: req.params.id },
      { $set: { status: 'PAUSED', updatedAt: new Date().toISOString() } }
    )
    return res.json(cleanMongoDoc(await jobsCol.findOne({ id: req.params.id })))
  } catch (err) {
    return next(err)
  }
})

router.post('/:id/cancel', async (req, res, next) => {
  try {
    const jobsCol = await getBotCollection('followUpJobs')
    await jobsCol.updateOne(
      { id: req.params.id },
      {
        $set: {
          status: 'CANCELLED',
          cancelReason: `Cancelled by ${req.botUser?.name || 'Admin'}`,
          updatedAt: new Date().toISOString()
        }
      }
    )
    return res.json(cleanMongoDoc(await jobsCol.findOne({ id: req.params.id })))
  } catch (err) {
    return next(err)
  }
})

const ruleSchema = z.object({
  name: z.string().min(1),
  triggerEvent: z.enum([
    'NO_REPLY_AFTER_SIZE_CHART',
    'NO_REPLY_AFTER_PHOTOS',
    'INTERESTED_NO_ORDER',
    'INCOMPLETE_ORDER',
    'GENERAL_INACTIVITY',
    'CUSTOM'
  ]),
  targetStatuses: z.array(z.string()).default(['INTERESTED']),
  delayMinutes: z.number().int().min(5).max(10080),
  maxAttempts: z.number().int().min(1).max(5).default(2),
  useAiPersonalization: z.boolean().default(true),
  messageTemplate: z.string().min(5),
  waTemplateName: z.string().optional().nullable(),
  waTemplateLanguage: z.string().default('en'),
  isActive: z.boolean().default(true)
})

router.post('/rules', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = ruleSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const now = new Date().toISOString()
    const rule: BotFollowUpRule = {
      id: generateId('frule'),
      ...(parsed.data as any),
      waTemplateName: parsed.data.waTemplateName || null,
      createdAt: now,
      updatedAt: now
    }
    const rulesCol = await getBotCollection('followUpRules')
    await rulesCol.insertOne(rule)
    return res.status(201).json(rule)
  } catch (err) {
    return next(err)
  }
})

router.put('/rules/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = ruleSchema.partial().safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const rulesCol = await getBotCollection('followUpRules')
    await rulesCol.updateOne(
      { id: req.params.id },
      { $set: { ...parsed.data, updatedAt: new Date().toISOString() } }
    )
    return res.json(cleanMongoDoc(await rulesCol.findOne({ id: req.params.id })))
  } catch (err) {
    return next(err)
  }
})

router.delete('/rules/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const rulesCol = await getBotCollection('followUpRules')
    await rulesCol.deleteOne({ id: req.params.id })
    return res.json({ success: true })
  } catch (err) {
    return next(err)
  }
})

export default router
