import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import { requireBotAuth } from '../lib/auth'
import { generateId } from '../lib/crypto'
import type {
  BotAdProductMapping,
  BotConversation,
  BotCustomer,
  BotFollowUpJob,
  BotLead,
  BotLeadNote,
  BotMessage,
  BotOrder
} from '../types'
import { whatsappClient } from '../services/whatsapp.client'

const router = Router()

router.use(requireBotAuth)

router.get('/', async (req, res, next) => {
  try {
    const search = ((req.query.search as string) || '').trim().toLowerCase()
    const handlerMode = (req.query.handlerMode as string) || undefined
    const unreadOnly = req.query.unreadOnly === 'true'

    const [convsCol, custCol, leadsCol, adMapCol] = await Promise.all([
      getBotCollection('conversations'),
      getBotCollection('customers'),
      getBotCollection('leads'),
      getBotCollection('adMappings')
    ])

    const query: any = {}
    if (handlerMode) query.handlerMode = handlerMode
    if (unreadOnly) query.unreadCount = { $gt: 0 }

    const convs = cleanMongoDocs<BotConversation>(
      await convsCol.find(query).sort({ lastMessageAt: -1 }).limit(100).toArray()
    )

    const [customers, leads, adMappings] = await Promise.all([
      custCol.find({}).toArray().then((d) => cleanMongoDocs<BotCustomer>(d)),
      leadsCol.find({}).toArray().then((d) => cleanMongoDocs<BotLead>(d)),
      adMapCol.find({}).toArray().then((d) => cleanMongoDocs<BotAdProductMapping>(d))
    ])

    const custMap = new Map(customers.map((c) => [c.id, c]))
    const leadMap = new Map(leads.map((l) => [l.id, l]))
    const adMap = new Map(adMappings.map((a) => [a.id, a]))

    let enriched = convs.map((c) => {
      const lead = c.leadId ? leadMap.get(c.leadId) || null : null
      return {
        ...c,
        customer: custMap.get(c.customerId) || null,
        lead: lead
          ? { ...lead, adMapping: lead.adMappingId ? adMap.get(lead.adMappingId) || null : null }
          : null
      }
    })

    if (search) {
      enriched = enriched.filter((c) =>
        [c.customer?.name || '', c.customer?.phone || '', c.lastMessagePreview || '']
          .join(' ')
          .toLowerCase()
          .includes(search)
      )
    }

    return res.json(enriched)
  } catch (err) {
    return next(err)
  }
})

router.get('/:id', async (req, res, next) => {
  try {
    const [convsCol, custCol, leadsCol, adMapCol, notesCol, msgsCol, ordersCol, jobsCol] =
      await Promise.all([
        getBotCollection('conversations'),
        getBotCollection('customers'),
        getBotCollection('leads'),
        getBotCollection('adMappings'),
        getBotCollection('leadNotes'),
        getBotCollection('messages'),
        getBotCollection('orders'),
        getBotCollection('followUpJobs')
      ])

    const conv = cleanMongoDoc<BotConversation>(await convsCol.findOne({ id: req.params.id }))
    if (!conv) return res.status(404).json({ error: 'Conversation not found' })

    if (conv.unreadCount > 0) {
      await convsCol.updateOne({ id: conv.id }, { $set: { unreadCount: 0 } })
      conv.unreadCount = 0
    }

    const [customer, lead, messages] = await Promise.all([
      custCol.findOne({ id: conv.customerId }).then((d) => cleanMongoDoc<BotCustomer>(d)),
      conv.leadId
        ? leadsCol.findOne({ id: conv.leadId }).then((d) => cleanMongoDoc<BotLead>(d))
        : Promise.resolve(null),
      msgsCol
        .find({ conversationId: conv.id })
        .sort({ sequenceNumber: 1, createdAt: 1 })
        .toArray()
        .then((d) => cleanMongoDocs<BotMessage>(d))
    ])

    let enrichedLead: any = null
    if (lead) {
      const [adMapping, notes, orders, followUpJobs] = await Promise.all([
        lead.adMappingId
          ? adMapCol
              .findOne({ id: lead.adMappingId })
              .then((d) => cleanMongoDoc<BotAdProductMapping>(d))
          : Promise.resolve(null),
        notesCol
          .find({ leadId: lead.id })
          .sort({ createdAt: -1 })
          .toArray()
          .then((d) => cleanMongoDocs<BotLeadNote>(d)),
        ordersCol
          .find({ leadId: lead.id })
          .sort({ createdAt: -1 })
          .toArray()
          .then((d) => cleanMongoDocs<BotOrder>(d)),
        jobsCol
          .find({ leadId: lead.id })
          .sort({ scheduledFor: -1 })
          .limit(10)
          .toArray()
          .then((d) => cleanMongoDocs<BotFollowUpJob>(d))
      ])
      enrichedLead = {
        ...lead,
        adMapping,
        notes: notes.map((n) => ({ ...n, author: { name: n.authorName || 'Team' } })),
        orders,
        followUpJobs
      }
    }

    return res.json({
      ...conv,
      customer,
      lead: enrichedLead,
      messages: messages.map((m) => ({
        ...m,
        senderUser: m.senderUserName ? { name: m.senderUserName } : null
      }))
    })
  } catch (err) {
    return next(err)
  }
})

const sendReplySchema = z.object({
  messageType: z.enum(['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT', 'TEMPLATE']).default('TEXT'),
  content: z.string().optional(),
  mediaUrl: z.string().url().optional(),
  mediaCaption: z.string().optional(),
  templateName: z.string().optional(),
  templateLanguage: z.string().default('en'),
  templateParams: z.array(z.string()).default([]),
  pauseAiOnManualReply: z.boolean().default(false)
})

router.post('/:id/messages', async (req, res, next) => {
  try {
    const parsed = sendReplySchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const data = parsed.data
    const [convsCol, custCol, msgsCol] = await Promise.all([
      getBotCollection('conversations'),
      getBotCollection('customers'),
      getBotCollection('messages')
    ])

    const conv = cleanMongoDoc<BotConversation>(await convsCol.findOne({ id: req.params.id }))
    if (!conv) return res.status(404).json({ error: 'Conversation not found' })
    const customer = cleanMongoDoc<BotCustomer>(await custCol.findOne({ id: conv.customerId }))
    if (!customer) return res.status(404).json({ error: 'Customer not found' })

    let sendRes
    let preview = data.content || ''

    if (data.messageType === 'IMAGE' && data.mediaUrl) {
      sendRes = await whatsappClient.sendImage(
        customer.waId,
        data.mediaUrl,
        data.mediaCaption || data.content
      )
      preview = data.mediaCaption || '[Image]'
    } else if (data.messageType === 'VIDEO' && data.mediaUrl) {
      sendRes = await whatsappClient.sendVideo(
        customer.waId,
        data.mediaUrl,
        data.mediaCaption || data.content
      )
      preview = data.mediaCaption || '[Video]'
    } else if (data.messageType === 'DOCUMENT' && data.mediaUrl) {
      sendRes = await whatsappClient.sendDocument(
        customer.waId,
        data.mediaUrl,
        undefined,
        data.mediaCaption || data.content
      )
      preview = data.mediaCaption || '[Document]'
    } else if (data.messageType === 'TEMPLATE' && data.templateName) {
      sendRes = await whatsappClient.sendTemplate(
        customer.waId,
        data.templateName,
        data.templateLanguage,
        data.templateParams
      )
      preview = `[Template: ${data.templateName}]`
    } else {
      if (!data.content || !data.content.trim()) {
        return res.status(400).json({ error: 'Message content is required' })
      }
      sendRes = await whatsappClient.sendText(customer.waId, data.content.trim())
      preview = data.content.trim()
    }

    const now = new Date().toISOString()
    const seq = (await msgsCol.countDocuments({ conversationId: conv.id })) + 1
    const msg: BotMessage = {
      id: generateId('msg'),
      conversationId: conv.id,
      customerId: conv.customerId,
      waMessageId: sendRes.waMessageId || null,
      direction: 'OUTBOUND',
      senderType: 'HUMAN',
      senderUserId: req.botUser?.userId || null,
      senderUserName: req.botUser?.name || null,
      messageType: data.messageType,
      content: data.content || preview,
      mediaUrl: data.mediaUrl || null,
      mediaCaption: data.mediaCaption || null,
      templateName: data.templateName || null,
      deliveryStatus: sendRes.success ? 'SENT' : 'FAILED',
      failureReason: sendRes.error || null,
      sequenceNumber: seq,
      metadata: { simulated: Boolean(sendRes.simulated) },
      sentAt: now,
      createdAt: now
    }
    await msgsCol.insertOne(msg)

    await convsCol.updateOne(
      { id: conv.id },
      {
        $set: {
          lastMessageAt: now,
          lastMessagePreview: preview.slice(0, 120),
          unreadCount: 0,
          handlerMode: 'HUMAN',
          aiEnabled: false,
          aiLockedOff: false,
          needsHumanAttention: false,
          escalationReason: null,
          lastHumanReplyAt: now,
          aiPausedAt: now,
          aiPausedById: req.botUser?.userId || null,
          updatedAt: now
        }
      }
    )

    return res.status(201).json(msg)
  } catch (err) {
    return next(err)
  }
})

router.patch('/:id/ai-toggle', async (req, res, next) => {
  try {
    const parsed = z.object({ aiEnabled: z.boolean(), reason: z.string().optional() }).safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'aiEnabled boolean required' })

    const convsCol = await getBotCollection('conversations')
    const existing = cleanMongoDoc<BotConversation>(await convsCol.findOne({ id: req.params.id }))
    if (!existing) return res.status(404).json({ error: 'Conversation not found' })

    const now = new Date().toISOString()
    await convsCol.updateOne(
      { id: existing.id },
      {
        $set: {
          aiEnabled: parsed.data.aiEnabled,
          aiLockedOff: !parsed.data.aiEnabled,
          handlerMode: parsed.data.aiEnabled ? 'AI' : 'HUMAN',
          status: parsed.data.aiEnabled ? 'OPEN' : 'PENDING_HUMAN',
          needsHumanAttention: false,
          lastHumanReplyAt: parsed.data.aiEnabled ? null : existing.lastHumanReplyAt || null,
          aiPausedAt: parsed.data.aiEnabled ? null : now,
          aiPausedById: parsed.data.aiEnabled ? null : req.botUser?.userId || null,
          escalationReason: parsed.data.aiEnabled
            ? null
            : parsed.data.reason || existing.escalationReason || 'Manual human takeover',
          updatedAt: now
        }
      }
    )

    const updated = cleanMongoDoc<BotConversation>(await convsCol.findOne({ id: existing.id }))
    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: parsed.data.aiEnabled ? 'RESUME_AI_CONVERSATION' : 'PAUSE_AI_HUMAN_TAKEOVER',
      entityType: 'Conversation',
      entityId: existing.id,
      details: { aiEnabled: parsed.data.aiEnabled },
      ipAddress: req.ip
    })

    return res.json(updated)
  } catch (err) {
    return next(err)
  }
})

// Mark/unmark a contact as Supplier / Internal Team (AI ignores organic chats, still handles Ad clicks!)
router.patch('/:id/ignore-contact', async (req, res, next) => {
  try {
    const parsed = z.object({ isSupplierOrInternal: z.boolean() }).safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ error: 'isSupplierOrInternal required' })

    const [convsCol, custCol] = await Promise.all([
      getBotCollection('conversations'),
      getBotCollection('customers')
    ])
    const conv = cleanMongoDoc<BotConversation>(await convsCol.findOne({ id: req.params.id }))
    if (!conv) return res.status(404).json({ error: 'Conversation not found' })

    const now = new Date().toISOString()
    await custCol.updateOne(
      { id: conv.customerId },
      { $set: { isSupplierOrInternal: parsed.data.isSupplierOrInternal, updatedAt: now } }
    )
    if (parsed.data.isSupplierOrInternal) {
      await convsCol.updateOne(
        { id: conv.id },
        {
          $set: {
            needsHumanAttention: false,
            hasOrderAction: false,
            escalationReason: null,
            updatedAt: now
          }
        }
      )
    }

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: parsed.data.isSupplierOrInternal ? 'MARK_SUPPLIER_IGNORE' : 'UNMARK_SUPPLIER_IGNORE',
      entityType: 'Customer',
      entityId: conv.customerId,
      ipAddress: req.ip
    })

    return res.json({ ok: true, isSupplierOrInternal: parsed.data.isSupplierOrInternal })
  } catch (err) {
    return next(err)
  }
})

export default router
