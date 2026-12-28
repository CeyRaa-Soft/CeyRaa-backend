import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import { encryptSecret, generateId } from '../lib/crypto'
import { requireBotAuth, requireBotRole } from '../lib/auth'
import type {
  BotAiSettings,
  BotAuditLog,
  BotKnowledgeBaseEntry,
  BotWhatsAppTemplate
} from '../types'

const router = Router()

router.use(requireBotAuth)

router.get('/ai', async (_req, res, next) => {
  try {
    const col = await getBotCollection('aiSettings')
    const settings = cleanMongoDoc<BotAiSettings>(await col.findOne({ id: 'default' }))
    if (!settings) return res.json(null)
    const { apiKeyEncrypted, ...safe } = settings
    return res.json({ ...safe, hasApiKey: Boolean(apiKeyEncrypted) })
  } catch (err) {
    return next(err)
  }
})

const aiSettingsSchema = z.object({
  provider: z.enum(['OPENAI', 'GEMINI', 'ANTHROPIC', 'MOCK']).optional(),
  model: z.string().min(1).optional(),
  apiKey: z.string().optional(),
  temperature: z.number().min(0).max(1.5).optional(),
  maxTokens: z.number().int().min(100).max(4096).optional(),
  brandName: z.string().min(1).optional(),
  brandPersonality: z.string().optional(),
  responseTone: z.string().optional(),
  supportedLanguages: z.array(z.string()).optional(),
  systemPrompt: z.string().min(10).optional(),
  autoSendAiReplies: z.boolean().optional(),
  enableReplySuggestions: z.boolean().optional(),
  maxFollowupAttempts: z.number().int().min(0).max(10).optional(),
  businessHoursEnabled: z.boolean().optional(),
  businessHoursTimezone: z.string().optional(),
  businessHoursJson: z.any().optional(),
  afterHoursMessage: z.string().nullable().optional(),
  escalationKeywords: z.array(z.string()).optional(),
  ignoredPhones: z.array(z.string()).optional(),
  handoverMessage: z.string().optional(),
  deliveryPolicyText: z.string().optional(),
  returnPolicyText: z.string().optional(),
  defaultDeliveryCost: z.number().min(0).optional()
})

router.put('/ai', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = aiSettingsSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const { apiKey, ...rest } = parsed.data
    const updateData: Record<string, any> = { ...rest, updatedAt: new Date().toISOString() }
    if (apiKey && apiKey.trim()) {
      updateData.apiKeyEncrypted = encryptSecret(apiKey.trim())
    }

    const col = await getBotCollection('aiSettings')
    await col.updateOne({ id: 'default' }, { $set: updateData })
    const updated = cleanMongoDoc<BotAiSettings>(await col.findOne({ id: 'default' }))

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'UPDATE_AI_SETTINGS',
      entityType: 'AiSettings',
      entityId: 'default',
      details: { provider: updated?.provider, model: updated?.model },
      ipAddress: req.ip
    })

    if (!updated) return res.json(null)
    const { apiKeyEncrypted, ...safe } = updated
    return res.json({ ...safe, hasApiKey: Boolean(apiKeyEncrypted) })
  } catch (err) {
    return next(err)
  }
})

// Knowledge Base
router.get('/knowledge-base', async (_req, res, next) => {
  try {
    const col = await getBotCollection('kbEntries')
    const entries = cleanMongoDocs<BotKnowledgeBaseEntry>(
      await col.find({}).sort({ category: 1, updatedAt: -1 }).toArray()
    )
    return res.json(entries)
  } catch (err) {
    return next(err)
  }
})

const kbSchema = z.object({
  category: z.enum(['FAQ', 'POLICY', 'DELIVERY', 'SIZING', 'PROMOTION', 'SCRIPT', 'OTHER']).default('FAQ'),
  title: z.string().min(2),
  content: z.string().min(5),
  language: z.string().default('en'),
  tags: z.array(z.string()).default([]),
  isActive: z.boolean().default(true)
})

router.post('/knowledge-base', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = kbSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const now = new Date().toISOString()
    const doc: BotKnowledgeBaseEntry = {
      id: generateId('kb'),
      ...parsed.data,
      createdAt: now,
      updatedAt: now
    }
    const col = await getBotCollection('kbEntries')
    await col.insertOne(doc)
    return res.status(201).json(doc)
  } catch (err) {
    return next(err)
  }
})

router.delete('/knowledge-base/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const col = await getBotCollection('kbEntries')
    await col.deleteOne({ id: req.params.id })
    return res.json({ success: true })
  } catch (err) {
    return next(err)
  }
})

// WhatsApp Templates
router.get('/templates', async (_req, res, next) => {
  try {
    const col = await getBotCollection('waTemplates')
    const list = cleanMongoDocs<BotWhatsAppTemplate>(
      await col.find({}).sort({ createdAt: -1 }).toArray()
    )
    return res.json(list)
  } catch (err) {
    return next(err)
  }
})

const tplSchema = z.object({
  name: z.string().min(2).regex(/^[a-z0-9_]+$/),
  category: z.string().default('UTILITY'),
  language: z.string().default('en'),
  bodyText: z.string().min(5),
  footerText: z.string().optional().nullable(),
  variables: z.array(z.string()).default([]),
  approvalStatus: z.string().default('APPROVED'),
  isActive: z.boolean().default(true)
})

router.post('/templates', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const parsed = tplSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const now = new Date().toISOString()
    const doc: BotWhatsAppTemplate = {
      id: generateId('tpl'),
      ...parsed.data,
      footerText: parsed.data.footerText || null,
      createdAt: now,
      updatedAt: now
    }
    const col = await getBotCollection('waTemplates')
    await col.insertOne(doc)
    return res.status(201).json(doc)
  } catch (err) {
    return next(err)
  }
})

router.delete('/templates/:id', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const col = await getBotCollection('waTemplates')
    await col.deleteOne({ id: req.params.id })
    return res.json({ success: true })
  } catch (err) {
    return next(err)
  }
})

// Audit Logs
router.get('/audit-logs', requireBotRole('ADMIN', 'MANAGER'), async (req, res, next) => {
  try {
    const limit = Math.min(200, Number(req.query.limit || 50))
    const col = await getBotCollection('auditLogs')
    const logs = cleanMongoDocs<BotAuditLog>(
      await col.find({}).sort({ createdAt: -1 }).limit(limit).toArray()
    )
    return res.json(
      logs.map((l) => ({
        ...l,
        user: l.userName ? { name: l.userName } : null
      }))
    )
  } catch (err) {
    return next(err)
  }
})

export default router
