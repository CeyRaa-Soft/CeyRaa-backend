import { Express } from 'express'
import adminRouter from '../../modules/admin/router'
import botRouter from '../../modules/bot/router'

export const loadRouters = (app: Express): void => {
  // eslint-disable-next-line no-console
  console.log('📍 Loading static routers')

  // Register static routers so Vercel can trace and bundle them
  app.use('/api/admin', adminRouter)
  app.use('/api/bot', botRouter)
}
