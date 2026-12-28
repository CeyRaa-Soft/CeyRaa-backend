import { cleanMongoDoc, getBotCollection } from '../lib/db'
import { generateId } from '../lib/crypto'
import type { BotOrder, BotOrderItem, BotOrderStatus, MessageSenderType } from '../types'
import { catalogService } from './catalog.service'

function generateOrderNumber(): string {
  const rand = Math.floor(1000 + Math.random() * 9000)
  const ts = Date.now().toString().slice(-5)
  return `CB-${ts}${rand}`
}

export const botOrdersService = {
  async createOrder(input: {
    customerId: string
    leadId?: string | null
    conversationId?: string | null
    customerName: string
    phone1: string
    phone2?: string | null
    deliveryAddress: string
    notes?: string | null
    items: BotOrderItem[]
    deliveryCost?: number
    isAlreadyPaid?: boolean
    createdByType?: MessageSenderType
    createdByUserId?: string | null
    commitToCeyRaa?: boolean
  }): Promise<{ order: BotOrder; confirmedByBackend: boolean; syncError?: string }> {
    const policies = await catalogService.getPolicies()
    const deliveryCost = input.deliveryCost ?? policies.defaultDeliveryCost
    const itemsTotal = input.items.reduce(
      (sum, it) => sum + Number(it.price) * Number(it.quantity),
      0
    )
    const totalAmount = itemsTotal + deliveryCost
    const totalPayable = input.isAlreadyPaid ? 0 : totalAmount

    let externalOrderId: string | null = null
    let syncedToBackend = false
    let syncError: string | null = null
    let status: BotOrderStatus = 'PENDING_CONFIRMATION'

    if (input.commitToCeyRaa !== false) {
      const res = await catalogService.commitOrderDirectlyToCeyRaa({
        customerName: input.customerName,
        address: input.deliveryAddress,
        phone1: input.phone1,
        phone2: input.phone2 || undefined,
        items: input.items,
        deliveryCost,
        isAlreadyPaid: Boolean(input.isAlreadyPaid),
        totalPayable
      })
      if (res.success && res.externalOrder?.id) {
        externalOrderId = String(res.externalOrder.id)
        syncedToBackend = true
        status = 'CONFIRMED'
      } else {
        status = 'PENDING_CONFIRMATION'
        syncError = res.error || 'Could not confirm order automatically'
      }
    }

    const now = new Date().toISOString()
    const order: BotOrder = {
      id: generateId('bord'),
      orderNumber: generateOrderNumber(),
      externalOrderId,
      leadId: input.leadId || null,
      customerId: input.customerId,
      conversationId: input.conversationId || null,
      status,
      customerName: input.customerName,
      phone1: input.phone1,
      phone2: input.phone2 || null,
      deliveryAddress: input.deliveryAddress,
      notes: input.notes || null,
      items: input.items,
      deliveryCost,
      isAlreadyPaid: Boolean(input.isAlreadyPaid),
      totalAmount,
      totalPayable,
      syncedToBackend,
      syncError,
      syncedAt: syncedToBackend ? now : null,
      createdByType: input.createdByType || 'AI',
      createdByUserId: input.createdByUserId || null,
      createdAt: now,
      updatedAt: now
    }

    const ordersCol = await getBotCollection('orders')
    await ordersCol.insertOne(order)

    if (input.leadId) {
      const [leadsCol, jobsCol] = await Promise.all([
        getBotCollection('leads'),
        getBotCollection('followUpJobs')
      ])
      await leadsCol.updateOne(
        { id: input.leadId },
        {
          $set: {
            status: syncedToBackend ? 'ORDER_CONFIRMED' : 'ORDER_PENDING',
            updatedAt: now,
            ...(syncedToBackend ? { convertedAt: now } : {})
          }
        }
      )
      await jobsCol.updateMany(
        { leadId: input.leadId, status: { $in: ['SCHEDULED', 'PAUSED'] } },
        {
          $set: {
            status: 'CANCELLED',
            cancelReason: syncedToBackend ? 'Order confirmed' : 'Order pending confirmation',
            updatedAt: now
          }
        }
      )
    }

    return {
      order,
      confirmedByBackend: syncedToBackend,
      syncError: syncError || undefined
    }
  },

  async confirmOrderIntoCeyRaa(orderId: string): Promise<{
    order: BotOrder
    success: boolean
    error?: string
  }> {
    const ordersCol = await getBotCollection('orders')
    const existing = cleanMongoDoc<BotOrder>(await ordersCol.findOne({ id: orderId }))
    if (!existing) throw new Error('Order not found')
    if (existing.syncedToBackend && existing.externalOrderId) {
      return { order: existing, success: true }
    }

    const res = await catalogService.commitOrderDirectlyToCeyRaa({
      customerName: existing.customerName,
      address: existing.deliveryAddress,
      phone1: existing.phone1,
      phone2: existing.phone2 || undefined,
      items: existing.items,
      deliveryCost: existing.deliveryCost,
      isAlreadyPaid: existing.isAlreadyPaid,
      totalPayable: existing.totalPayable
    })

    const now = new Date().toISOString()
    if (res.success && res.externalOrder?.id) {
      await ordersCol.updateOne(
        { id: orderId },
        {
          $set: {
            externalOrderId: String(res.externalOrder.id),
            status: 'CONFIRMED',
            syncedToBackend: true,
            syncError: null,
            syncedAt: now,
            updatedAt: now
          }
        }
      )
      if (existing.leadId) {
        const leadsCol = await getBotCollection('leads')
        await leadsCol.updateOne(
          { id: existing.leadId },
          { $set: { status: 'ORDER_CONFIRMED', convertedAt: now, updatedAt: now } }
        )
      }
      if (existing.conversationId) {
        const convsCol = await getBotCollection('conversations')
        await convsCol.updateOne(
          { id: existing.conversationId },
          { $set: { hasOrderAction: false, pendingOrderId: null, updatedAt: now } }
        )
      }
      const updated = cleanMongoDoc<BotOrder>(await ordersCol.findOne({ id: orderId }))!
      return { order: updated, success: true }
    }

    await ordersCol.updateOne(
      { id: orderId },
      {
        $set: {
          status: 'SYNC_FAILED',
          syncError: res.error || 'Could not confirm order in CeyRaa',
          updatedAt: now
        }
      }
    )
    const failed = cleanMongoDoc<BotOrder>(await ordersCol.findOne({ id: orderId }))!
    return { order: failed, success: false, error: res.error }
  },

  // Upsert a Pending Confirmation order captured by AI (held for admin review before committing stock!)
  async upsertPendingOrderFromChat(input: {
    existingPendingOrderId?: string | null
    customerId: string
    leadId?: string | null
    conversationId: string
    customerName: string
    phone1: string
    phone2?: string | null
    deliveryAddress: string
    notes?: string | null
    items: BotOrderItem[]
    deliveryCost?: number
  }): Promise<{ order: BotOrder; isNew: boolean }> {
    const [ordersCol, leadsCol, jobsCol, convsCol] = await Promise.all([
      getBotCollection('orders'),
      getBotCollection('leads'),
      getBotCollection('followUpJobs'),
      getBotCollection('conversations')
    ])

    const policies = await catalogService.getPolicies()
    const deliveryCost = input.deliveryCost ?? policies.defaultDeliveryCost
    const itemsTotal = input.items.reduce(
      (sum, it) => sum + Number(it.price) * Number(it.quantity),
      0
    )
    const totalAmount = itemsTotal + deliveryCost
    const totalPayable = totalAmount
    const now = new Date().toISOString()

    let existing: BotOrder | null = null
    if (input.existingPendingOrderId) {
      existing = cleanMongoDoc<BotOrder>(
        await ordersCol.findOne({
          id: input.existingPendingOrderId,
          status: 'PENDING_CONFIRMATION'
        })
      )
    }

    let order: BotOrder
    let isNew = false

    if (existing) {
      await ordersCol.updateOne(
        { id: existing.id },
        {
          $set: {
            customerName: input.customerName || existing.customerName,
            phone1: input.phone1 || existing.phone1,
            phone2: input.phone2 ?? existing.phone2,
            deliveryAddress: input.deliveryAddress || existing.deliveryAddress,
            notes: input.notes ?? existing.notes,
            items: input.items,
            deliveryCost,
            totalAmount,
            totalPayable,
            updatedAt: now
          }
        }
      )
      order = cleanMongoDoc<BotOrder>(await ordersCol.findOne({ id: existing.id }))!
    } else {
      isNew = true
      order = {
        id: generateId('bord'),
        orderNumber: generateOrderNumber(),
        externalOrderId: null,
        leadId: input.leadId || null,
        customerId: input.customerId,
        conversationId: input.conversationId,
        status: 'PENDING_CONFIRMATION',
        customerName: input.customerName,
        phone1: input.phone1,
        phone2: input.phone2 || null,
        deliveryAddress: input.deliveryAddress,
        notes: input.notes || null,
        items: input.items,
        deliveryCost,
        isAlreadyPaid: false,
        totalAmount,
        totalPayable,
        syncedToBackend: false,
        syncError: null,
        syncedAt: null,
        createdByType: 'AI',
        createdByUserId: null,
        createdAt: now,
        updatedAt: now
      }
      await ordersCol.insertOne(order)
    }

    await convsCol.updateOne(
      { id: input.conversationId },
      { $set: { hasOrderAction: true, pendingOrderId: order.id, updatedAt: now } }
    )

    if (input.leadId) {
      await leadsCol.updateOne(
        { id: input.leadId },
        { $set: { status: 'ORDER_PENDING', priority: 'URGENT', intentScore: 90, updatedAt: now } }
      )
      await jobsCol.updateMany(
        { leadId: input.leadId, status: { $in: ['SCHEDULED', 'PAUSED'] } },
        { $set: { status: 'CANCELLED', cancelReason: 'Order pending review', updatedAt: now } }
      )
    }

    return { order, isNew }
  }
}
