import { Router, Request, Response, NextFunction } from 'express'
import { requireBotAuth } from '../bot/lib/auth'
import healthRouter from './routes/health'
import categoryRouter from './routes/dress-categories'
import designRouter from './routes/designs'
import customerOrderRouter from './routes/customer-orders'
import supplierRouter from './routes/suppliers'
import supplierOrderRouter from './routes/supplier-orders'
import uploadRouter from './routes/upload'
import collectionRouter from './routes/collections'

const router = Router()

// Public read-only GET for storefront (ceyraa.vercel.app), JWT required for all writes
function requireAuthForWrites(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next()
    return
  }
  requireBotAuth(req, res, next)
}

router.use('/health', healthRouter)

// Catalog routes: public GET for customer storefront, Admin JWT required for POST/PUT/DELETE
router.use('/dress-categories', requireAuthForWrites, categoryRouter)
router.use('/designs', requireAuthForWrites, designRouter)
router.use('/collections', requireAuthForWrites, collectionRouter)

// Private admin routes: Admin JWT required for ALL methods
router.use('/customer-orders', requireBotAuth, customerOrderRouter)
router.use('/suppliers', requireBotAuth, supplierRouter)
router.use('/supplier-orders', requireBotAuth, supplierOrderRouter)
router.use('/upload', requireBotAuth, uploadRouter)

export default router
