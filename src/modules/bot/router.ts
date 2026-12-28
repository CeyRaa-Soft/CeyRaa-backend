import { Router } from 'express'
import { ensureBotInitialized } from './lib/db'
import authRouter from './routes/auth'
import productsRouter from './routes/products'
import adMappingsRouter from './routes/ad-mappings'
import whatsappRouter from './routes/whatsapp'
import aiRouter from './routes/ai'
import conversationsRouter from './routes/conversations'
import leadsRouter from './routes/leads'
import followupsRouter from './routes/followups'
import ordersRouter from './routes/orders'
import analyticsRouter from './routes/analytics'
import settingsRouter from './routes/settings'
import notificationsRouter from './routes/notifications'

const router = Router()

// Ensure MongoDB bot_* indexes and default settings/admin exist (idempotent per warm container)
router.use(async (_req, _res, next) => {
  try {
    await ensureBotInitialized()
    next()
  } catch (err) {
    next(err)
  }
})

router.use('/auth', authRouter)
router.use('/products', productsRouter)
router.use('/ad-mappings', adMappingsRouter)
router.use('/whatsapp', whatsappRouter)
router.use('/ai', aiRouter)
router.use('/conversations', conversationsRouter)
router.use('/leads', leadsRouter)
router.use('/followups', followupsRouter)
router.use('/orders', ordersRouter)
router.use('/analytics', analyticsRouter)
router.use('/settings', settingsRouter)
router.use('/notifications', notificationsRouter)

export default router
