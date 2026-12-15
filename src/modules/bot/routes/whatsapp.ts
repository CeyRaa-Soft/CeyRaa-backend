import { Router } from 'express'
import { z } from 'zod'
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

// 2. Meta Webhook Event Receiver (POST) — awaited cleanly so Vercel Serverless completes AI reply!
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

// 3. Authenticated status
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

// 3b. Send a quick outbound test template or text message via Meta Cloud API
const sendTestSchema = z.object({
  to: z.string().min(7),
  type: z.enum(['template', 'text']).default('template'),
  templateName: z.string().default('jaspers_market_order_confirmation_v1'),
  languageCode: z.string().default('en_US'),
  parameters: z.array(z.string()).default(['John Doe', '123456', 'Dec 15, 2026']),
  text: z.string().optional()
})

router.post('/send-test', requireBotAuth, async (req, res, next) => {
  try {
    const parsed = sendTestSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const { to, type, templateName, languageCode, parameters, text } = parsed.data
    const cleanTo = to.replace(/[^0-9]/g, '')
    const result =
      type === 'text' && text
        ? await whatsappClient.sendText(cleanTo, text)
        : await whatsappClient.sendTemplate(cleanTo, templateName, languageCode, parameters)
    return res.status(result.success ? 200 : 502).json(result)
  } catch (err) {
    return next(err)
  }
})

// 4. Simulate inbound Click-to-WhatsApp Ad click or customer message
const simulateSchema = z.object({
  phone: z.string().min(7).default('94771234567'),
  customerName: z.string().default('Nimali Perera'),
  message: z.string().min(1),
  adId: z.string().optional(),
  campaignId: z.string().optional(),
  referralSourceUrl: z.string().optional(),
  referralHeadline: z.string().optional(),
  referralBody: z.string().optional()
})

router.post('/simulate-inbound', requireBotAuth, async (req, res, next) => {
  try {
    const parsed = simulateSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const data = parsed.data
    const cleanWaId = data.phone.replace(/[^0-9]/g, '')
    const nowSec = Math.floor(Date.now() / 1000)

    const syntheticPayload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'SIM_WABA',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                contacts: [{ wa_id: cleanWaId, profile: { name: data.customerName } }],
                messages: [
                  {
                    id: `sim_in_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    from: cleanWaId,
                    timestamp: String(nowSec),
                    type: 'text',
                    text: { body: data.message },
                    ...(data.adId || data.referralHeadline || data.referralSourceUrl
                      ? {
                          referral: {
                            source_type: 'ad',
                            source_id: data.adId,
                            campaign_id: data.campaignId,
                            source_url: data.referralSourceUrl || 'https://fb.me/ceyraa-ad',
                            headline: data.referralHeadline,
                            body: data.referralBody,
                            ctwa_clid: `sim_clid_${Date.now()}`
                          }
                        }
                      : {})
                  }
                ]
              }
            }
          ]
        }
      ]
    }

    const result = await whatsappOrchestrator.handleWebhookPayload(syntheticPayload)
    return res.json({ success: true, ...result })
  } catch (err) {
    return next(err)
  }
})

export default router
