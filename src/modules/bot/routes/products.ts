import { Router } from 'express'
import { requireBotAuth } from '../lib/auth'
import { catalogService } from '../services/catalog.service'

const router = Router()

router.use(requireBotAuth)

router.get('/health', async (_req, res) => {
  const started = Date.now()
  try {
    const [products, categories] = await Promise.all([
      catalogService.listProducts(),
      catalogService.listCategories()
    ])
    return res.json({
      reachable: true,
      mode: 'direct-mongodb',
      latencyMs: Date.now() - started,
      designCount: products.length,
      categoryCount: categories.length
    })
  } catch (err: any) {
    return res.json({
      reachable: false,
      mode: 'direct-mongodb',
      latencyMs: Date.now() - started,
      error: err?.message || 'Database error'
    })
  }
})

router.get('/categories', async (_req, res, next) => {
  try {
    return res.json(await catalogService.listCategories())
  } catch (err) {
    return next(err)
  }
})

router.get('/collections', async (_req, res, next) => {
  try {
    return res.json(await catalogService.listCollections())
  } catch (err) {
    return next(err)
  }
})

router.get('/designs', async (req, res, next) => {
  try {
    const q = (req.query.q as string) || undefined
    const categoryId = (req.query.categoryId as string) || undefined
    const color = (req.query.color as string) || undefined
    const size = (req.query.size as string) || undefined
    const inStockOnly = req.query.inStockOnly === 'true'

    if (q || color || size || inStockOnly) {
      const results = await catalogService.searchProducts({
        query: q,
        category: categoryId,
        color,
        size,
        inStockOnly,
        limit: Number(req.query.limit || 50)
      })
      return res.json(results)
    }

    return res.json(await catalogService.listProducts(categoryId))
  } catch (err) {
    return next(err)
  }
})

router.get('/designs/:idOrCode', async (req, res, next) => {
  try {
    const product = await catalogService.getProductByIdOrCode(req.params.idOrCode)
    if (!product) return res.status(404).json({ error: 'Design not found in CeyRaa inventory' })
    return res.json(product)
  } catch (err) {
    return next(err)
  }
})

router.get('/designs/:idOrCode/stock', async (req, res, next) => {
  try {
    const stock = await catalogService.checkRealTimeStock({
      designIdOrCode: req.params.idOrCode,
      color: (req.query.color as string) || undefined,
      size: (req.query.size as string) || undefined
    })
    return res.json(stock)
  } catch (err) {
    return next(err)
  }
})

export default router
