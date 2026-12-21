import { Router } from 'express'
import { verifyMetaWebhookSignature } from '../lib/crypto'
import { requireBotAuth } from '../lib/auth'
import { whatsappClient } from '../services/whatsapp.client'
import { whatsappOrchestrator } from '../services/whatsapp-orchestrator.service'

const router = Router()

// 1. Meta Webhook Verification (GET)
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode']
  const token = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']
  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN || 'ceybot_webhook_verify_token'

  if (mode === 'subscribe' && token === expectedToken) {
    return res.status(200).send(challenge)
  }
  return res.sendStatus(403)
})

// 2. Meta Webhook Event Receiver (POST) — awaited cleanly so Vercel Serverless completes AI reply
router.post('/webhook', async (req, res, next) => {
  try {
    const signature = req.headers['x-hub-signature-256'] as string | undefined
    const rawBody = req.rawBody || JSON.stringify(req.body)
    const appSecret = process.env.WHATSAPP_APP_SECRET || ''

    if (!verifyMetaWebhookSignature(rawBody, signature, appSecret)) {
      return res.status(401).json({ error: 'Invalid webhook signature' })
    }

    const result = await whatsappOrchestrator.handleWebhookPayload(req.body)
    return res.status(200).json({ ok: true, ...result })
  } catch (err) {
    return next(err)
  }
})

// 3. Authenticated WhatsApp Cloud API status
router.get('/status', requireBotAuth, (_req, res) => {
  return res.json({
    configured: whatsappClient.isConfigured(),
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v25.0',
    phoneNumberIdSet: Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID),
    businessAccountIdSet: Boolean(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID),
    webhookVerifyTokenSet: Boolean(process.env.WHATSAPP_VERIFY_TOKEN),
    webhookAppSecretSet: Boolean(process.env.WHATSAPP_APP_SECRET),
    webhookPath: '/api/bot/whatsapp/webhook'
  })
})

export default router
