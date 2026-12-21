import { Router } from 'express'
import { cleanMongoDocs, getBotCollection } from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import { aiSalesAgent } from '../services/ai-agent.service'
import type { BotAiExecutionLog } from '../types'

const router = Router()

router.use(requireBotAuth)

// AI reply suggestion for a live conversation in the WhatsApp Inbox
router.post('/conversations/:conversationId/suggest', async (req, res, next) => {
  try {
    const suggestion = await aiSalesAgent.generateReplySuggestion(req.params.conversationId)
    return res.json(suggestion)
  } catch (err) {
    return next(err)
  }
})

// AI execution audit logs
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
