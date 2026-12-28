import { Router } from 'express'
import { z } from 'zod'
import { requireBotAuth } from '../lib/auth'
import { pushService } from '../services/push.service'

const router = Router()

router.use(requireBotAuth)

router.get('/vapid-public-key', (_req, res) => {
  const publicKey = pushService.getPublicKey()
  return res.json({ configured: Boolean(publicKey), publicKey })
})

const subSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(10),
    auth: z.string().min(5)
  })
})

router.post('/subscribe', async (req, res, next) => {
  try {
    const parsed = subSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid subscription' })
    }
    const saved = await pushService.saveSubscription({
      userId: req.botUser!.userId,
      endpoint: parsed.data.endpoint,
      keys: parsed.data.keys,
      userAgent: req.headers['user-agent'] || null
    })
    return res.status(201).json({ ok: true, id: saved.id })
  } catch (err) {
    return next(err)
  }
})

router.post('/unsubscribe', async (req, res, next) => {
  try {
    const endpoint = String(req.body?.endpoint || '')
    if (endpoint) await pushService.removeSubscription(endpoint)
    return res.json({ ok: true })
  } catch (err) {
    return next(err)
  }
})

export default router
