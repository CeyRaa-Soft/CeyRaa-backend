import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import { requireBotAuth, requireBotRole } from '../lib/auth'
import { generateId } from '../lib/crypto'
import type { BotAdProductMapping } from '../types'
import { inspectAdInput } from '../services/ad-mappings.service'
import { catalogService } from '../services/catalog.service'

const router = Router()

router.use(requireBotAuth)

const mappingSchema = z.object({
  name: z.string().min(1, 'Mapping name is required'),
  platform: z.enum(['FACEBOOK', 'INSTAGRAM', 'META', 'OTHER']).default('META'),
  adId: z.string().trim().optional().nullable(),
  campaignId: z.string().trim().optional().nullable(),
  campaignName: z.string().trim().optional().nullable(),
  adSetId: z.string().trim().optional().nullable(),
  referralSourceUrl: z.string().trim().optional().nullable(),
  headlineKeywords: z.array(z.string()).default([]),
  primaryDesignId: z.string().min(1, 'Primary CeyRaa design is required'),
  primaryDesignCode: z.string().min(1, 'Primary design code is required'),
  primaryDesignName: z.string().min(1, 'Primary design name is required'),
  secondaryDesignIds: z.array(z.string()).default([]),
  freeDelivery: z.boolean().default(false),
  discountText: z.string().optional().nullable(),
  multiBuyOfferText: z.string().optional().nullable(),
  customGreeting: z.string().optional().nullable(),
  promoNotes: z.string().optional().nullable(),
  defaultFollowupRuleId: z.string().optional().nullable(),
  isActive: z.boolean().default(true)
})

router.get('/', async (req, res, next) => {
  try {
    const search = ((req.query.search as string) || '').trim().toLowerCase()
    const activeOnly = req.query.activeOnly === 'true'
    const [col, leadsCol] = await Promise.all([
      getBotCollection('adMappings'),
      getBotCollection('leads')
    ])

    let mappings = cleanMongoDocs<BotAdProductMapping>(
      await col
        .find(activeOnly ? { isActive: true } : {})
        .sort({ createdAt: -1 })
        .toArray()
    )

    if (search) {
      mappings = mappings.filter((m) =>
        [m.name, m.adId || '', m.campaignName || '', m.primaryDesignName, m.primaryDesignCode]
          .join(' ')
          .toLowerCase()
          .includes(search)
      )
    }

    const enriched = await Promise.all(
      mappings.map(async (m) => ({
        ...m,
        _count: { leads: await leadsCol.countDocuments({ adMappingId: m.id }) }
      }))
    )

    return res.json(enriched)
  } catch (err) {
    return next(err)
  }
})

// Step 1 of Ad-to-Product Mapping: Fetch & Identify pasted Ad ID, Post URL, or Post Description
router.post('/inspect-input', async (req, res, next) => {
  try {
    const parsed = z.object({ input: z.string().min(3, 'Paste an Ad ID, Post URL, or Post Description') }).safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Input required' })
    }
    const inspected = await inspectAdInput(parsed.data.input)
    return res.json(inspected)
  } catch (err) {
    return next(err)
  }
})

router.get('/:id', async (req, res, next) => {
  try {
    const col = await getBotCollection('adMappings')
    const mapping = cleanMongoDoc<BotAdProductMapping>(await col.findOne({ id: req.params.id }))
    if (!mapping) return res.status(404).json({ error: 'Ad mapping not found' })

    const liveProduct = await catalogService.getProductByIdOrCode(mapping.primaryDesignId)
    return res.json({ ...mapping, liveProduct })
  } catch (err) {
    return next(err)
  }
})

router.post('/', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = mappingSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const now = new Date().toISOString()
    const doc: BotAdProductMapping = {
      id: generateId('admap'),
      ...parsed.data,
      adId: parsed.data.adId || null,
      campaignId: parsed.data.campaignId || null,
      campaignName: parsed.data.campaignName || null,
      adSetId: parsed.data.adSetId || null,
      referralSourceUrl: parsed.data.referralSourceUrl || null,
      freeDelivery: Boolean(parsed.data.freeDelivery),
      discountText: parsed.data.discountText || null,
      multiBuyOfferText: parsed.data.multiBuyOfferText || null,
      customGreeting: parsed.data.customGreeting || null,
      promoNotes: parsed.data.promoNotes || null,
      defaultFollowupRuleId: parsed.data.defaultFollowupRuleId || null,
      createdAt: now,
      updatedAt: now
    }

    const col = await getBotCollection('adMappings')
    await col.insertOne(doc)

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'CREATE_AD_MAPPING',
      entityType: 'AdProductMapping',
      entityId: doc.id,
      details: { name: doc.name, adId: doc.adId, designCode: doc.primaryDesignCode },
      ipAddress: req.ip
    })

    return res.status(201).json(doc)
  } catch (err) {
    return next(err)
  }
})

router.put('/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const col = await getBotCollection('adMappings')
    const existing = cleanMongoDoc<BotAdProductMapping>(await col.findOne({ id: req.params.id }))
    if (!existing) return res.status(404).json({ error: 'Ad mapping not found' })

    const parsed = mappingSchema.partial().safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }

    const updatedData = {
      ...parsed.data,
      ...(parsed.data.adId === '' ? { adId: null } : {}),
      updatedAt: new Date().toISOString()
    }
    await col.updateOne({ id: req.params.id }, { $set: updatedData })
    const updated = cleanMongoDoc<BotAdProductMapping>(await col.findOne({ id: req.params.id }))

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'UPDATE_AD_MAPPING',
      entityType: 'AdProductMapping',
      entityId: req.params.id,
      details: { name: updated?.name, designCode: updated?.primaryDesignCode },
      ipAddress: req.ip
    })

    return res.json(updated)
  } catch (err) {
    return next(err)
  }
})

router.delete('/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const col = await getBotCollection('adMappings')
    const existing = cleanMongoDoc<BotAdProductMapping>(await col.findOne({ id: req.params.id }))
    if (!existing) return res.status(404).json({ error: 'Ad mapping not found' })

    await col.deleteOne({ id: req.params.id })
    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'DELETE_AD_MAPPING',
      entityType: 'AdProductMapping',
      entityId: req.params.id,
      details: { name: existing.name },
      ipAddress: req.ip
    })

    return res.json({ success: true })
  } catch (err) {
    return next(err)
  }
})

export default router
