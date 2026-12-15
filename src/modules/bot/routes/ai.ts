import { Router } from 'express'
import { z } from 'zod'
import { cleanMongoDocs, getBotCollection } from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import { aiSalesAgent } from '../services/ai-agent.service'
import type { BotAiExecutionLog } from '../types'

const router = Router()

router.use(requireBotAuth)

const simulateSchema = z.object({
  message: z.string().min(1),
  history: z
    .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() }))
    .default([]),
  customerName: z.string().optional(),
  adMappingId: z.string().optional().nullable(),
  referral: z
    .object({
      adId: z.string().optional(),
      campaignId: z.string().optional(),
      referralSourceUrl: z.string().optional(),
      referralHeadline: z.string().optional(),
      referralBody: z.string().optional()
    })
    .optional()
    .nullable(),
  existingOrderDraft: z.any().optional().nullable()
})

router.post('/playground/simulate', async (req, res, next) => {
  try {
    const parsed = simulateSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const data = parsed.data
    const decision = await aiSalesAgent.generateDecision({
      latestUserMessage: data.message,
      conversationHistory: data.history,
      customerName: data.customerName || 'Test Customer',
      adMappingId: data.adMappingId || null,
      referral: data.referral || null,
      existingOrderDraft: data.existingOrderDraft || null
    })
    return res.json(decision)
  } catch (err) {
    return next(err)
  }
})

router.post('/conversations/:conversationId/suggest', async (req, res, next) => {
  try {
    const suggestion = await aiSalesAgent.generateReplySuggestion(req.params.conversationId)
    return res.json(suggestion)
  } catch (err) {
    return next(err)
  }
})

router.get('/logs', async (req, res, next) => {
  try {
    const limit = Math.min(100, Number(req.query.limit || 30))
    const conversationId = (req.query.conversationId as string) || undefined
    const col = await getBotCollection('aiLogs')
    const logs = cleanMongoDocs<BotAiExecutionLog>(
      await col
        .find(conversationId ? { conversationId } : {})
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
    )
    return res.json(logs)
  } catch (err) {
    return next(err)
  }
})

export default router
