import { cleanMongoDoc, cleanMongoDocs, getBotCollection } from '../lib/db'
import { generateId, sha256Hash } from '../lib/crypto'
import type {
  BotAiExecutionLog,
  BotAiSettings,
  BotConversation,
  BotCustomer,
  BotLead,
  BotMessage,
  BotWebhookEvent,
  LeadPriority,
  LeadStatus,
  OrderDraft
} from '../types'
import { resolveAdProductMapping } from './ad-mappings.service'
import { aiSalesAgent } from './ai-agent.service'
import { followUpsService } from './followups.service'
import { botOrdersService } from './orders.service'
import { pushService } from './push.service'
import { whatsappClient } from './whatsapp.client'
import {
  ParsedHumanEchoMessage,
  ParsedInboundMessage,
  ParsedStatusUpdate,
  parseMetaWebhookPayload
} from './whatsapp.parser'

const OPT_OUT_REGEX = /^(stop|unsubscribe|opt\s*out|cancel\s*messages|no\s*more\s*messages)$/i
const HUMAN_ACTIVE_COOLDOWN_MS = 10 * 60 * 1000 // 10 min step-back window while human is actively chatting

function normalizePhoneLast9(phone: string): string {
  const digits = phone.replace(/[^0-9]/g, '')
  return digits.length >= 9 ? digits.slice(-9) : digits
}

function isPhoneInIgnoredList(phone: string, ignoredPhones?: string[]): boolean {
  if (!ignoredPhones || ignoredPhones.length === 0) return false
  const target = normalizePhoneLast9(phone)
  if (!target) return false
  return ignoredPhones.some((p) => normalizePhoneLast9(p) === target)
}

function mergeUnique(existing: string[], incoming: string[]): string[] {
  return Array.from(new Set([...(existing || []), ...(incoming || [])].filter(Boolean)))
}

function computePriority(intentScore: number, status: LeadStatus): LeadPriority {
  if (status === 'ORDER_PENDING' || intentScore >= 80) return 'URGENT'
  if (status === 'QUALIFIED' || intentScore >= 60) return 'HIGH'
  if (intentScore >= 35) return 'MEDIUM'
  return 'LOW'
}

export const whatsappOrchestrator = {
  async handleWebhookPayload(payload: any): Promise<{
    duplicate: boolean
    messagesProcessed: number
    humanEchoesRecorded: number
    statusesUpdated: number
  }> {
    const webhooksCol = await getBotCollection('webhookEvents')
    const hash = sha256Hash(JSON.stringify(payload))
    if (await webhooksCol.findOne({ eventHash: hash })) {
      return { duplicate: true, messagesProcessed: 0, humanEchoesRecorded: 0, statusesUpdated: 0 }
    }

    const now = new Date().toISOString()
    const eventDoc: BotWebhookEvent = {
      id: generateId('whevt'),
      eventHash: hash,
      source: 'whatsapp',
      eventType: 'messages_webhook',
      payload,
      processed: false,
      createdAt: now
    }
    await webhooksCol.insertOne(eventDoc)

    const { messages, humanEchoes, statuses } = parseMetaWebhookPayload(payload)
    let messagesProcessed = 0
    let humanEchoesRecorded = 0
    let statusesUpdated = 0

    for (const st of statuses) {
      await this.applyDeliveryStatus(st)
      statusesUpdated++
    }

    for (const echo of humanEchoes) {
      const ok = await this.ingestHumanPhoneEcho(echo)
      if (ok) humanEchoesRecorded++
    }

    for (const msg of messages) {
      const ok = await this.ingestAndProcessInbound(msg)
      if (ok) messagesProcessed++
    }

    await webhooksCol.updateOne(
      { id: eventDoc.id },
      { $set: { processed: true, processedAt: new Date().toISOString() } }
    )

    return { duplicate: false, messagesProcessed, humanEchoesRecorded, statusesUpdated }
  },

  async applyDeliveryStatus(st: ParsedStatusUpdate): Promise<void> {
    const msgsCol = await getBotCollection('messages')
    const existing = await msgsCol.findOne({ waMessageId: st.waMessageId })
    if (!existing) return

    await msgsCol.updateOne(
      { waMessageId: st.waMessageId },
      {
        $set: {
          deliveryStatus: st.status,
          ...(st.status === 'DELIVERED' ? { deliveredAt: st.timestamp } : {}),
          ...(st.status === 'READ' ? { readAt: st.timestamp } : {}),
          ...(st.errorMessage ? { failureReason: st.errorMessage } : {})
        }
      }
    )
  },

  // When a human replies from the WhatsApp Business phone app -> log it & step AI back!
  async ingestHumanPhoneEcho(echo: ParsedHumanEchoMessage): Promise<boolean> {
    const [customersCol, convsCol, msgsCol] = await Promise.all([
      getBotCollection('customers'),
      getBotCollection('conversations'),
      getBotCollection('messages')
    ])

    // Ignore echoes of messages already sent by our own Cloud API / Bot UI
    if (await msgsCol.findOne({ waMessageId: echo.waMessageId })) {
      return false
    }

    const customer = cleanMongoDoc<BotCustomer>(await customersCol.findOne({ waId: echo.toWaId }))
    if (!customer) return false

    const conv = cleanMongoDoc<BotConversation>(
      await convsCol.findOne({ customerId: customer.id }, { sort: { updatedAt: -1 } })
    )
    if (!conv) return false

    const seq = (await msgsCol.countDocuments({ conversationId: conv.id })) + 1
    await msgsCol.insertOne({
      id: generateId('msg'),
      conversationId: conv.id,
      customerId: customer.id,
      waMessageId: echo.waMessageId,
      direction: 'OUTBOUND',
      senderType: 'HUMAN',
      senderUserName: 'Phone WhatsApp',
      messageType: echo.messageType,
      content: echo.content,
      deliveryStatus: 'SENT',
      sequenceNumber: seq,
      sentAt: echo.timestamp,
      createdAt: echo.timestamp
    } as BotMessage)

    await convsCol.updateOne(
      { id: conv.id },
      {
        $set: {
          handlerMode: 'HUMAN',
          aiEnabled: false,
          needsHumanAttention: false,
          lastHumanReplyAt: echo.timestamp,
          lastMessageAt: echo.timestamp,
          lastMessagePreview: echo.content.slice(0, 120),
          unreadCount: 0,
          updatedAt: new Date().toISOString()
        }
      }
    )

    await followUpsService.cancelActiveForConversation(conv.id, 'Human replied from phone')
    return true
  },

  async ingestAndProcessInbound(parsed: ParsedInboundMessage): Promise<boolean> {
    const [customersCol, leadsCol, convsCol, msgsCol, settingsCol, aiLogsCol] = await Promise.all([
      getBotCollection('customers'),
      getBotCollection('leads'),
      getBotCollection('conversations'),
      getBotCollection('messages'),
      getBotCollection('aiSettings'),
      getBotCollection('aiLogs')
    ])

    if (await msgsCol.findOne({ waMessageId: parsed.waMessageId })) {
      return false
    }

    const now = parsed.timestamp || new Date().toISOString()
    const windowExpiresAt = new Date(new Date(now).getTime() + 24 * 60 * 60 * 1000).toISOString()

    // 1. Upsert Customer
    let customer = cleanMongoDoc<BotCustomer>(
      await customersCol.findOne({ waId: parsed.fromWaId })
    )
    if (!customer) {
      customer = {
        id: generateId('cust'),
        waId: parsed.fromWaId,
        phone: parsed.phone,
        name: parsed.profileName || parsed.phone,
        profileName: parsed.profileName || null,
        preferredLanguage: 'en',
        preferredSizes: [],
        preferredColors: [],
        optedOut: false,
        firstContactAt: now,
        lastInteractionAt: now,
        lastCustomerMessageAt: now,
        createdAt: now,
        updatedAt: now
      }
      await customersCol.insertOne(customer)
    } else {
      await customersCol.updateOne(
        { id: customer.id },
        {
          $set: {
            ...(parsed.profileName
              ? { profileName: parsed.profileName, name: customer.name || parsed.profileName }
              : {}),
            lastInteractionAt: now,
            lastCustomerMessageAt: now,
            updatedAt: now
          }
        }
      )
      customer = cleanMongoDoc<BotCustomer>(await customersCol.findOne({ id: customer.id }))!
    }

    // 2. Resolve Ad / Post Mapping (handles active ads, ended post links, and pre-filled text!)
    const resolvedAd = await resolveAdProductMapping({
      adId: parsed.referral?.adId,
      campaignId: parsed.referral?.campaignId,
      referralSourceUrl: parsed.referral?.sourceUrl,
      referralHeadline: parsed.referral?.headline,
      referralBody: parsed.referral?.body,
      messageText: parsed.content
    })

    // 3. Find or create Lead
    let lead = cleanMongoDoc<BotLead>(
      await leadsCol.findOne(
        { customerId: customer.id, status: { $nin: ['ORDER_CONFIRMED', 'LOST'] } },
        { sort: { createdAt: -1 } }
      )
    )

    if (!lead) {
      lead = {
        id: generateId('lead'),
        customerId: customer.id,
        status: 'NEW_LEAD',
        priority: 'LOW',
        intentScore: resolvedAd ? 25 : 10,
        sourceType: parsed.referral?.sourceType || (resolvedAd ? 'CLICK_TO_WHATSAPP' : 'ORGANIC'),
        adId: parsed.referral?.adId || resolvedAd?.mapping.adId || null,
        campaignId: parsed.referral?.campaignId || resolvedAd?.mapping.campaignId || null,
        campaignName: resolvedAd?.mapping.campaignName || null,
        referralSourceUrl: parsed.referral?.sourceUrl || null,
        referralHeadline: parsed.referral?.headline || null,
        referralBody: parsed.referral?.body || null,
        ctwaClid: parsed.referral?.ctwaClid || null,
        adMappingId: resolvedAd?.mapping.id || null,
        interestedProducts: resolvedAd?.mapping
          ? [
              {
                designId: resolvedAd.mapping.primaryDesignId,
                code: resolvedAd.mapping.primaryDesignCode,
                name: resolvedAd.mapping.primaryDesignName
              }
            ]
          : [],
        requestedSizes: [],
        requestedColors: [],
        lastInteractionAt: now,
        createdAt: now,
        updatedAt: now
      }
      await leadsCol.insertOne(lead)
    } else {
      const updates: Record<string, any> = { lastInteractionAt: now, updatedAt: now }
      if (parsed.referral?.adId) updates.adId = parsed.referral.adId
      // If customer clicked a NEW ad mapping in the same thread, switch active mapping cleanly!
      if (resolvedAd?.mapping && resolvedAd.mapping.id !== lead.adMappingId) {
        updates.adMappingId = resolvedAd.mapping.id
        updates.campaignId = resolvedAd.mapping.campaignId || lead.campaignId
        updates.campaignName = resolvedAd.mapping.campaignName || lead.campaignName
      }
      await leadsCol.updateOne({ id: lead.id }, { $set: updates })
      lead = cleanMongoDoc<BotLead>(await leadsCol.findOne({ id: lead.id }))!
    }

    // 4. Find or create Conversation
    let conversation = cleanMongoDoc<BotConversation>(
      await convsCol.findOne(
        { customerId: customer.id, status: { $in: ['OPEN', 'PENDING_HUMAN'] } },
        { sort: { updatedAt: -1 } }
      )
    )

    if (!conversation) {
      conversation = {
        id: generateId('conv'),
        customerId: customer.id,
        leadId: lead.id,
        status: 'OPEN',
        handlerMode: 'AI',
        aiEnabled: true,
        aiLockedOff: false,
        needsHumanAttention: false,
        unreadCount: 1,
        lastMessageAt: now,
        lastMessagePreview: parsed.content.slice(0, 120),
        windowExpiresAt,
        createdAt: now,
        updatedAt: now
      }
      await convsCol.insertOne(conversation)
    } else {
      await convsCol.updateOne(
        { id: conversation.id },
        {
          $set: {
            leadId: conversation.leadId || lead.id,
            lastMessageAt: now,
            lastMessagePreview: parsed.content.slice(0, 120),
            windowExpiresAt,
            updatedAt: now
          },
          $inc: { unreadCount: 1 }
        }
      )
      conversation = cleanMongoDoc<BotConversation>(
        await convsCol.findOne({ id: conversation.id })
      )!
    }

    // 5. Resolve Quoted Reply (msg.context.id) & Download+Persist Inbound Image to Cloudinary!
    let repliedMessage: BotMessage | null = null
    let replyToDesignCode: string | null = null
    if (parsed.replyToWaMessageId) {
      repliedMessage = cleanMongoDoc<BotMessage>(
        await msgsCol.findOne({ waMessageId: parsed.replyToWaMessageId })
      )
      if (repliedMessage) {
        const metaCode = repliedMessage.metadata?.designCode
        const textCodeMatch = `${repliedMessage.content || ''} ${repliedMessage.mediaCaption || ''}`.match(
          /\b([A-Z]{2,5}\d{2,4})\b/
        )
        replyToDesignCode = metaCode || textCodeMatch?.[1] || null
      }
    }

    let inboundImage: { base64: string; mimeType: string } | null = null
    let permanentMediaUrl: string | null = parsed.mediaUrl || null
    if (parsed.messageType === 'IMAGE' && parsed.mediaId) {
      inboundImage = await whatsappClient.downloadMedia(parsed.mediaId)
      if (inboundImage) {
        const cloudUrl = await whatsappClient.uploadInboundMediaToCloudinary(
          inboundImage.base64,
          inboundImage.mimeType
        )
        if (cloudUrl) permanentMediaUrl = cloudUrl
      }
    }

    // 6. Save Inbound Message (with permanent Cloudinary photo URL & quoted reply info!)
    const seq = (await msgsCol.countDocuments({ conversationId: conversation.id })) + 1
    const inboundMsg: BotMessage = {
      id: generateId('msg'),
      conversationId: conversation.id,
      customerId: customer.id,
      waMessageId: parsed.waMessageId,
      direction: 'INBOUND',
      senderType: 'CUSTOMER',
      messageType: parsed.messageType,
      content: parsed.content,
      mediaUrl: permanentMediaUrl,
      mediaCaption: parsed.mediaCaption || null,
      mediaMimeType: parsed.mediaMimeType || null,
      replyToWaMessageId: parsed.replyToWaMessageId || null,
      replyToMessageId: repliedMessage?.id || null,
      replyToPreview: repliedMessage?.content || repliedMessage?.mediaCaption || null,
      replyToMediaUrl: repliedMessage?.mediaUrl || null,
      replyToDesignCode,
      interactivePayload: parsed.interactivePayload || null,
      referralPayload: parsed.referral?.raw || null,
      deliveryStatus: 'DELIVERED',
      sequenceNumber: seq,
      sentAt: now,
      createdAt: now
    }
    await msgsCol.insertOne(inboundMsg)

    // 6. Cancel pending follow-ups since customer replied
    await followUpsService.cancelActiveForConversation(conversation.id, 'Customer replied')

    // 7. Handle opt-out
    if (OPT_OUT_REGEX.test(parsed.content.trim())) {
      await customersCol.updateOne(
        { id: customer.id },
        { $set: { optedOut: true, optedOutAt: now, updatedAt: now } }
      )
      await whatsappClient.sendText(
        customer.waId,
        'You have been unsubscribed from automated follow-ups from CeyRaa. Message us anytime if you need help!'
      )
      return true
    }

    whatsappClient.markAsRead(parsed.waMessageId).catch(() => undefined)

    // 8. HUMAN STEP-BACK & SMART RESUME LOGIC:
    // - If human explicitly locked AI off -> never auto-reply.
    if (conversation.aiLockedOff) {
      return true
    }

    const lastHumanMs = conversation.lastHumanReplyAt
      ? new Date(conversation.lastHumanReplyAt).getTime()
      : 0
    const humanActiveRecently = lastHumanMs > 0 && Date.now() - lastHumanMs < HUMAN_ACTIVE_COOLDOWN_MS

    // While human is actively chatting (within 10 min of human reply), AI steps back completely so both NEVER reply together!
    if (humanActiveRecently) {
      return true
    }

    // Load settings + history (explicitly marking human replies so AI continues seamlessly from them!)
    const [settings, recentMessages] = await Promise.all([
      settingsCol.findOne({ id: 'default' }).then((d) => cleanMongoDoc<BotAiSettings>(d)),
      msgsCol
        .find({ conversationId: conversation.id })
        .sort({ sequenceNumber: 1, createdAt: 1 })
        .limit(20)
        .toArray()
        .then((docs) => cleanMongoDocs<BotMessage>(docs))
    ])

    // 8b. SUPPLIER / INTERNAL TEAM IGNORE LIST:
    // If contact is marked as Supplier/Internal OR listed in Settings.ignoredPhones:
    //   - Bypass ONLY if they came from a paid Click-to-WhatsApp Ad!
    //   - Otherwise silently ignore (no AI reply, no amber alert, no push notification)!
    const cameFromPaidAd = Boolean(parsed.referral || resolvedAd)
    const isIgnoredContact =
      Boolean(customer.isSupplierOrInternal) ||
      isPhoneInIgnoredList(customer.phone, settings?.ignoredPhones)

    if (isIgnoredContact && !cameFromPaidAd) {
      await convsCol.updateOne(
        { id: conversation.id },
        {
          $set: {
            handlerMode: 'HUMAN',
            needsHumanAttention: false,
            updatedAt: new Date().toISOString()
          }
        }
      )
      return true
    }

    const history = recentMessages
      .filter((m) => m.id !== inboundMsg.id && m.content)
      .map((m) => ({
        role: m.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const),
        content:
          m.direction === 'OUTBOUND' && m.senderType === 'HUMAN'
            ? `[Human Agent]: ${m.content}`
            : m.content || ''
      }))

    // If current message is text sent right after an inbound photo (within 10 min, e.g. photo -> "Me top eka kiyada"),
    // fetch that recent photo from Cloudinary so Gemini Vision can identify the top/dress!
    if (!inboundImage && parsed.messageType === 'TEXT') {
      const tenMinAgo = Date.now() - 10 * 60 * 1000
      const recentPhotoMsg = [...recentMessages]
        .reverse()
        .find(
          (m) =>
            m.direction === 'INBOUND' &&
            m.messageType === 'IMAGE' &&
            m.mediaUrl &&
            m.mediaUrl.includes('cloudinary.com') &&
            new Date(m.createdAt).getTime() >= tenMinAgo
        )
      if (recentPhotoMsg?.mediaUrl) {
        inboundImage = await whatsappClient.fetchImageAsBase64(recentPhotoMsg.mediaUrl)
      }
    }

    const decision = await aiSalesAgent.generateDecision({
      latestUserMessage: inboundMsg.content || '',
      inboundImage,
      repliedToContext: repliedMessage
        ? {
            preview: repliedMessage.content || repliedMessage.mediaCaption || null,
            designCode: replyToDesignCode
          }
        : null,
      conversationHistory: history,
      customerName: customer.name || customer.profileName || undefined,
      customerPhone: customer.phone,
      adMappingId: resolvedAd?.mapping.id || lead.adMappingId || null,
      referral: parsed.referral
        ? {
            adId: parsed.referral.adId,
            campaignId: parsed.referral.campaignId,
            referralSourceUrl: parsed.referral.sourceUrl,
            referralHeadline: parsed.referral.headline,
            referralBody: parsed.referral.body,
            messageText: parsed.content
          }
        : null,
      interestedProductCodes: (lead.interestedProducts || []).map((p) => p.code).filter(Boolean),
      existingOrderDraft: conversation.pendingOrderDraft || null,
      hadHumanReplyRecently: Boolean(lastHumanMs)
    })

    // Log AI execution
    const aiLog: BotAiExecutionLog = {
      id: generateId('ailog'),
      conversationId: conversation.id,
      messageId: inboundMsg.id,
      provider: decision.providerUsed,
      model: decision.modelUsed,
      promptTokens: decision.promptTokens,
      completionTokens: decision.completionTokens,
      latencyMs: decision.latencyMs,
      toolCalls: decision.toolCalls,
      mediaActions: decision.mediaActions,
      detectedIntent: decision.detectedIntent,
      suggestedLeadStatus: decision.suggestedLeadStatus,
      confidence: decision.confidence,
      escalated: decision.shouldEscalate || decision.shouldStaySilent,
      error: decision.silenceReason || null,
      createdAt: new Date().toISOString()
    }
    await aiLogsCol.insertOne(aiLog)

    const replyTime = new Date().toISOString()

    // Update Customer & Lead auto-intelligence regardless of whether AI stayed silent
    await customersCol.updateOne(
      { id: customer.id },
      {
        $set: {
          preferredLanguage: decision.detectedLanguage || customer.preferredLanguage,
          preferredSizes: mergeUnique(customer.preferredSizes, decision.extractedPreferences.sizes),
          preferredColors: mergeUnique(
            customer.preferredColors,
            decision.extractedPreferences.colors
          ),
          updatedAt: replyTime
        }
      }
    )

    const nextStatus: LeadStatus =
      lead.status === 'ORDER_CONFIRMED'
        ? 'ORDER_CONFIRMED'
        : decision.shouldEscalate
          ? 'FOLLOW_UP_REQUIRED'
          : decision.suggestedLeadStatus

    const updatedInterested = [...(lead.interestedProducts || [])]
    for (const code of decision.extractedPreferences.interestedDesignCodes) {
      if (!updatedInterested.some((p) => p.code === code)) {
        const found = decision.groundedProducts.find((g) => g.code === code)
        updatedInterested.push({
          designId: found?.id || code,
          code,
          name: found?.name || code
        })
      }
    }

    const nextIntentScore =
      decision.detectedIntent === 'casual_greeting' && lead.intentScore <= 15
        ? decision.intentScore
        : Math.max(lead.intentScore, decision.intentScore)

    await leadsCol.updateOne(
      { id: lead.id },
      {
        $set: {
          status: nextStatus,
          intentScore: nextIntentScore,
          intentSummary: decision.detectedIntent,
          priority: computePriority(nextIntentScore, nextStatus),
          interestedProducts: updatedInterested,
          requestedSizes: mergeUnique(lead.requestedSizes, decision.extractedPreferences.sizes),
          requestedColors: mergeUnique(lead.requestedColors, decision.extractedPreferences.colors),
          lastInteractionAt: replyTime,
          updatedAt: replyTime
        }
      }
    )

    // 9a. QUIET IGNORE (Supplier / Vendor / Internal / Unknown Non-Buyer):
    // Stay 100% silent — NO WhatsApp reply, NO amber alert, NO push notification spam!
    if (decision.isQuietIgnore) {
      await convsCol.updateOne(
        { id: conversation.id },
        {
          $set: {
            handlerMode: 'HUMAN',
            needsHumanAttention: false,
            escalationReason: decision.silenceReason || 'Ignored (Supplier / Non-buyer)',
            updatedAt: replyTime
          }
        }
      )
      return true
    }

    // 9b. SMART SILENCE (Real Buyer, but AI isn't confident or confused):
    // Stay silent, flag AMBER & push notify admin!
    if (decision.shouldStaySilent || !decision.replyText.trim()) {
      const reason = decision.silenceReason || decision.escalationReason || 'Needs human answer'
      await convsCol.updateOne(
        { id: conversation.id },
        {
          $set: {
            status: 'PENDING_HUMAN',
            needsHumanAttention: true,
            escalationReason: reason,
            updatedAt: replyTime
          }
        }
      )
      await pushService
        .notifyAllAdmins({
          title: `🟠 Human Action Needed · ${customer.name || customer.phone}`,
          body: `${inboundMsg.content?.slice(0, 90) || 'Customer message'} (${reason})`,
          url: '/inbox',
          tag: `human-${conversation.id}`,
          priority: 'human'
        })
        .catch(() => undefined)
      return true
    }

    // 10. CONVERTED ORDER CAPTURE (Held as PENDING_CONFIRMATION in RED for admin review before confirming in CeyRaa!)
    const replyText = decision.replyText
    let nextOrderDraft: (OrderDraft & { orderCommittedByCustomer?: boolean }) | null =
      decision.orderDraftUpdate
        ? { ...(conversation.pendingOrderDraft || {}), ...(decision.orderDraftUpdate as any) }
        : (conversation.pendingOrderDraft as any) || null

    let hasOrderAction = Boolean(conversation.hasOrderAction)
    let pendingOrderId = conversation.pendingOrderId || null

    const hasSelectedVariant = Boolean(
      nextOrderDraft?.designId && nextOrderDraft?.color && nextOrderDraft?.size
    )
    const customerCommittedOrder = Boolean(
      nextOrderDraft?.orderCommittedByCustomer ||
        nextOrderDraft?.readyToSubmit ||
        (hasSelectedVariant && decision.detectedIntent === 'order_intent')
    )

    if (hasSelectedVariant && customerCommittedOrder && nextOrderDraft) {
      const matchedProd = decision.groundedProducts.find(
        (p) => p.id === nextOrderDraft!.designId || p.code === nextOrderDraft!.designCode
      )

      // Check per-dress freeDelivery flag from Ad/Dress Mapper
      const adMapCol = await getBotCollection('adMappings')
      const matchedMapping = await adMapCol.findOne({
        isActive: true,
        $or: [
          { primaryDesignId: nextOrderDraft.designId },
          ...(nextOrderDraft.designCode ? [{ primaryDesignCode: nextOrderDraft.designCode }] : [])
        ]
      })
      const deliveryCost = matchedMapping?.freeDelivery ? 0 : undefined

      const { order: savedPending } = await botOrdersService.upsertPendingOrderFromChat({
        existingPendingOrderId: pendingOrderId,
        customerId: customer.id,
        leadId: lead.id,
        conversationId: conversation.id,
        customerName:
          nextOrderDraft.customerName || customer.name || customer.profileName || 'Awaiting Name',
        phone1: nextOrderDraft.phone1 || customer.phone,
        phone2: nextOrderDraft.phone2 || null,
        deliveryAddress: nextOrderDraft.deliveryAddress || 'Awaiting Delivery Address',
        notes: nextOrderDraft.notes || null,
        deliveryCost,
        items: [
          {
            categoryId: nextOrderDraft.categoryId || matchedProd?.categoryId || 'UNKNOWN',
            categoryName: nextOrderDraft.categoryName || matchedProd?.categoryName || 'Garment',
            designId: nextOrderDraft.designId!,
            designCode: nextOrderDraft.designCode || matchedProd?.code || nextOrderDraft.designId!,
            designName: nextOrderDraft.designName || matchedProd?.name || 'CeyRaa Design',
            color: nextOrderDraft.color!,
            size: nextOrderDraft.size!,
            quantity: Number(nextOrderDraft.quantity || 1),
            price: Number(nextOrderDraft.unitPrice || matchedProd?.minPrice || 0)
          }
        ]
      })

      hasOrderAction = true
      pendingOrderId = savedPending.id

      const hasFullAddress = Boolean(
        nextOrderDraft.customerName && nextOrderDraft.deliveryAddress && nextOrderDraft.phone1
      )

      await pushService
        .notifyAllAdmins({
          title: hasFullAddress
            ? `🔴 New Order Ready to Confirm · ${savedPending.orderNumber}`
            : `🔴 Customer Ordered · ${nextOrderDraft.designCode || nextOrderDraft.designName}`,
          body: `${savedPending.customerName} — ${nextOrderDraft.designName || nextOrderDraft.designCode} (${nextOrderDraft.color}, ${nextOrderDraft.size} × ${nextOrderDraft.quantity || 1}). Tap to review chat!`,
          url: '/inbox',
          tag: `order-${savedPending.id}`,
          priority: 'order'
        })
        .catch(() => undefined)

      if (nextOrderDraft.readyToSubmit && hasFullAddress) {
        nextOrderDraft = null
      }
    }

    // 11. Send WhatsApp reply + actual CeyRaa product images/size charts
    if (settings?.autoSendAiReplies ?? true) {
      const sendRes = await whatsappClient.sendText(customer.waId, replyText)
      let outSeq = (await msgsCol.countDocuments({ conversationId: conversation.id })) + 1
      await msgsCol.insertOne({
        id: generateId('msg'),
        conversationId: conversation.id,
        customerId: customer.id,
        waMessageId: sendRes.waMessageId || null,
        direction: 'OUTBOUND',
        senderType: 'AI',
        messageType: 'TEXT',
        content: replyText,
        deliveryStatus: sendRes.success ? 'SENT' : 'FAILED',
        failureReason: sendRes.error || null,
        aiExecutionLogId: aiLog.id,
        sequenceNumber: outSeq,
        sentAt: replyTime,
        createdAt: replyTime
      } as BotMessage)

      for (const media of decision.mediaActions.slice(0, 6)) {
        outSeq++
        const mRes =
          media.type === 'VIDEO'
            ? await whatsappClient.sendVideo(customer.waId, media.url, media.caption)
            : await whatsappClient.sendImage(customer.waId, media.url, media.caption)
        await msgsCol.insertOne({
          id: generateId('msg'),
          conversationId: conversation.id,
          customerId: customer.id,
          waMessageId: mRes.waMessageId || null,
          direction: 'OUTBOUND',
          senderType: 'AI',
          messageType: media.type === 'VIDEO' ? 'VIDEO' : 'IMAGE',
          content: media.caption || media.type,
          mediaUrl: media.url,
          mediaCaption: media.caption || null,
          deliveryStatus: mRes.success ? 'SENT' : 'FAILED',
          failureReason: mRes.error || null,
          aiExecutionLogId: aiLog.id,
          metadata: media.designCode ? { designCode: media.designCode } : null,
          sequenceNumber: outSeq,
          sentAt: replyTime,
          createdAt: replyTime
        } as BotMessage)
      }

      const firstResponseTimeSec =
        lead.firstResponseTimeSec ??
        Math.max(1, Math.round((Date.now() - new Date(inboundMsg.createdAt).getTime()) / 1000))
      await leadsCol.updateOne({ id: lead.id }, { $set: { firstResponseTimeSec } })
    }

    await convsCol.updateOne(
      { id: conversation.id },
      {
        $set: {
          status: 'OPEN',
          handlerMode: 'AI',
          aiEnabled: true,
          needsHumanAttention: false,
          hasOrderAction,
          pendingOrderId,
          escalationReason: null,
          lastMessageAt: replyTime,
          lastMessagePreview: replyText.slice(0, 120),
          pendingOrderDraft: nextOrderDraft,
          updatedAt: replyTime
        }
      }
    )

    // Schedule follow-up ONLY if customer showed buying interest (or clicked a mapped ad) & not already an order!
    const hasBuyingInterest =
      !hasOrderAction &&
      (decision.intentScore >= 40 || Boolean(resolvedAd)) &&
      decision.detectedIntent !== 'greeting' &&
      decision.detectedIntent !== 'casual_greeting'

    if (hasBuyingInterest && decision.followupTrigger) {
      await followUpsService.scheduleByTrigger({
        leadId: lead.id,
        conversationId: conversation.id,
        customerId: customer.id,
        trigger: decision.followupTrigger
      })
    }

    return true
  }
}
