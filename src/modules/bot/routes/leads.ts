import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import { generateId } from '../lib/crypto'
import type {
  BotAdProductMapping,
  BotCustomer,
  BotLead,
  BotLeadNote,
  BotUser
} from '../types'

const router = Router()

router.use(requireBotAuth)

router.get('/', async (req, res, next) => {
  try {
    const search = ((req.query.search as string) || '').trim().toLowerCase()
    const status = (req.query.status as string) || undefined
    const product = ((req.query.product as string) || '').trim().toLowerCase()
    const sortBy = (req.query.sortBy as string) || 'lastInteractionAt'

    const [leadsCol, custCol, adMapCol, usersCol] = await Promise.all([
      getBotCollection('leads'),
      getBotCollection('customers'),
      getBotCollection('adMappings'),
      getBotCollection('users')
    ])

    const query: any = {}
    if (status) query.status = status

    const sortSpec: any =
      sortBy === 'priority'
        ? { intentScore: -1, lastInteractionAt: -1 }
        : { lastInteractionAt: -1 }

    const leads = cleanMongoDocs<BotLead>(
      await leadsCol.find(query).sort(sortSpec).limit(200).toArray()
    )

    const [customers, adMappings, users] = await Promise.all([
      custCol.find({}).toArray().then((d) => cleanMongoDocs<BotCustomer>(d)),
      adMapCol.find({}).toArray().then((d) => cleanMongoDocs<BotAdProductMapping>(d)),
      usersCol.find({}).toArray().then((d) => cleanMongoDocs<BotUser>(d))
    ])

    const custMap = new Map(customers.map((c) => [c.id, c]))
    const adMap = new Map(adMappings.map((a) => [a.id, a]))
    const userMap = new Map(users.map((u) => [u.id, { id: u.id, name: u.name, email: u.email }]))

    let enriched = leads.map((l) => ({
      ...l,
      customer: custMap.get(l.customerId) || null,
      adMapping: l.adMappingId ? adMap.get(l.adMappingId) || null : null,
      assignedTo: l.assignedToId ? userMap.get(l.assignedToId) || null : null
    }))

    if (search) {
      enriched = enriched.filter((l) =>
        [
          l.customer?.name || '',
          l.customer?.phone || '',
          l.campaignName || '',
          l.adId || ''
        ]
          .join(' ')
          .toLowerCase()
          .includes(search)
      )
    }

    if (product) {
      enriched = enriched.filter(
        (l) =>
          (l.interestedProducts || []).some(
            (p) =>
              p.name.toLowerCase().includes(product) || p.code.toLowerCase().includes(product)
          ) ||
          (l.adMapping?.primaryDesignName || '').toLowerCase().includes(product) ||
          (l.adMapping?.primaryDesignCode || '').toLowerCase().includes(product)
      )
    }

    return res.json(enriched)
  } catch (err) {
    return next(err)
  }
})

const updateLeadSchema = z.object({
  status: z
    .enum([
      'NEW_LEAD',
      'INTERESTED',
      'QUALIFIED',
      'CONSIDERING',
      'FOLLOW_UP_REQUIRED',
      'ORDER_PENDING',
      'ORDER_CONFIRMED',
      'LOST',
      'NO_RESPONSE'
    ])
    .optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  assignedToId: z.string().nullable().optional(),
  lostReason: z.string().nullable().optional(),
  intentSummary: z.string().nullable().optional()
})

router.patch('/:id', async (req, res, next) => {
  try {
    const parsed = updateLeadSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }

    const leadsCol = await getBotCollection('leads')
    const existing = cleanMongoDoc<BotLead>(await leadsCol.findOne({ id: req.params.id }))
    if (!existing) return res.status(404).json({ error: 'Lead not found' })

    const now = new Date().toISOString()
    await leadsCol.updateOne(
      { id: existing.id },
      {
        $set: {
          ...parsed.data,
          ...(parsed.data.status === 'ORDER_CONFIRMED' && !existing.convertedAt
            ? { convertedAt: now }
            : {}),
          updatedAt: now
        }
      }
    )

    if (parsed.data.status === 'LOST' || parsed.data.status === 'ORDER_CONFIRMED') {
      const jobsCol = await getBotCollection('followUpJobs')
      await jobsCol.updateMany(
        { leadId: existing.id, status: { $in: ['SCHEDULED', 'PAUSED'] } },
        { $set: { status: 'CANCELLED', cancelReason: `Lead marked ${parsed.data.status}`, updatedAt: now } }
      )
    }

    const updated = cleanMongoDoc<BotLead>(await leadsCol.findOne({ id: existing.id }))
    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'UPDATE_LEAD',
      entityType: 'Lead',
      entityId: existing.id,
      details: { previousStatus: existing.status, newStatus: updated?.status },
      ipAddress: req.ip
    })

    return res.json(updated)
  } catch (err) {
    return next(err)
  }
})

router.post('/:id/notes', async (req, res, next) => {
  try {
    const parsed = z.object({ content: z.string().min(1) }).safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Note content required' })

    const notesCol = await getBotCollection('leadNotes')
    const note: BotLeadNote = {
      id: generateId('note'),
      leadId: req.params.id,
      authorId: req.botUser?.userId || null,
      authorName: req.botUser?.name || 'Team',
      content: parsed.data.content,
      createdAt: new Date().toISOString()
    }
    await notesCol.insertOne(note)
    return res.status(201).json({ ...note, author: { name: note.authorName } })
  } catch (err) {
    return next(err)
  }
})

export default router
