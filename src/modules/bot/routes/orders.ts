import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import type { BotOrder } from '../types'
import { botOrdersService } from '../services/orders.service'

const router = Router()

router.use(requireBotAuth)

router.get('/', async (req, res, next) => {
  try {
    const status = (req.query.status as string) || undefined
    const ordersCol = await getBotCollection('orders')
    const orders = cleanMongoDocs<BotOrder>(
      await ordersCol
        .find(status ? { status } : {})
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray()
    )
    return res.json(orders)
  } catch (err) {
    return next(err)
  }
})

const createOrderSchema = z.object({
  customerId: z.string().min(1),
  leadId: z.string().optional().nullable(),
  conversationId: z.string().optional().nullable(),
  customerName: z.string().min(1),
  phone1: z.string().min(5),
  phone2: z.string().optional().nullable(),
  deliveryAddress: z.string().min(5),
  notes: z.string().optional().nullable(),
  items: z
    .array(
      z.object({
        categoryId: z.string().min(1),
        categoryName: z.string().min(1),
        designId: z.string().min(1),
        designCode: z.string().min(1),
        designName: z.string().min(1),
        color: z.string().min(1),
        size: z.string().min(1),
        quantity: z.number().int().positive(),
        price: z.number().positive()
      })
    )
    .min(1),
  deliveryCost: z.number().min(0).optional(),
  isAlreadyPaid: z.boolean().optional(),
  commitToCeyRaa: z.boolean().optional().default(true)
})

router.post('/', async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const result = await botOrdersService.createOrder({
      ...parsed.data,
      createdByType: 'HUMAN',
      createdByUserId: req.botUser?.userId || null
    })

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'CREATE_ORDER',
      entityType: 'Order',
      entityId: result.order.id,
      details: {
        orderNumber: result.order.orderNumber,
        externalOrderId: result.order.externalOrderId,
        confirmedByBackend: result.confirmedByBackend
      },
      ipAddress: req.ip
    })

    return res.status(201).json(result)
  } catch (err) {
    return next(err)
  }
})

router.post('/:id/sync', async (req, res, next) => {
  try {
    const result = await botOrdersService.confirmOrderIntoCeyRaa(req.params.id)
    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'CONFIRM_ORDER_TO_CEYRAA',
      entityType: 'Order',
      entityId: req.params.id,
      details: { success: result.success, externalOrderId: result.order.externalOrderId },
      ipAddress: req.ip
    })
    return res.json(result)
  } catch (err) {
    return next(err)
  }
})

router.patch('/:id/status', async (req, res, next) => {
  try {
    const parsed = z
      .object({
        status: z.enum(['DRAFT', 'PENDING_CONFIRMATION', 'CONFIRMED', 'SYNC_FAILED', 'CANCELLED'])
      })
      .safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'Invalid status' })

    const ordersCol = await getBotCollection('orders')
    const existing = cleanMongoDoc<BotOrder>(await ordersCol.findOne({ id: req.params.id }))
    await ordersCol.updateOne(
      { id: req.params.id },
      { $set: { status: parsed.data.status, updatedAt: new Date().toISOString() } }
    )
    if (
      existing?.conversationId &&
      (parsed.data.status === 'CANCELLED' || parsed.data.status === 'CONFIRMED')
    ) {
      const convsCol = await getBotCollection('conversations')
      await convsCol.updateOne(
        { id: existing.conversationId },
        { $set: { hasOrderAction: false, pendingOrderId: null } }
      )
    }
    return res.json(cleanMongoDoc(await ordersCol.findOne({ id: req.params.id })))
  } catch (err) {
    return next(err)
  }
})

export default router
