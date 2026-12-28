import { cleanMongoDoc, cleanMongoDocs, getBotCollection } from '../lib/db'
import { generateId } from '../lib/crypto'
import type {
  BotAiSettings,
  BotConversation,
  BotCustomer,
  BotFollowUpJob,
  BotFollowUpRule,
  BotLead,
  BotMessage,
  FollowUpTrigger,
  LeadStatus
} from '../types'
import { whatsappClient } from './whatsapp.client'

const TERMINAL_STATUSES: LeadStatus[] = ['ORDER_CONFIRMED', 'LOST']

export const followUpsService = {
  async cancelActiveForConversation(conversationId: string, reason: string): Promise<number> {
    const col = await getBotCollection('followUpJobs')
    const now = new Date().toISOString()
    const res = await col.updateMany(
      { conversationId, status: { $in: ['SCHEDULED', 'PAUSED'] } },
      { $set: { status: 'CANCELLED', cancelReason: reason, updatedAt: now } }
    )
    return res.modifiedCount
  },

  async scheduleByTrigger(params: {
    leadId: string
    conversationId: string
    customerId: string
    trigger: FollowUpTrigger
  }): Promise<BotFollowUpJob | null> {
    const [customersCol, leadsCol, rulesCol, jobsCol, settingsCol] = await Promise.all([
      getBotCollection('customers'),
      getBotCollection('leads'),
      getBotCollection('followUpRules'),
      getBotCollection('followUpJobs'),
      getBotCollection('aiSettings')
    ])

    const [customer, lead, rule, settings] = await Promise.all([
      customersCol.findOne({ id: params.customerId }).then((d) => cleanMongoDoc<BotCustomer>(d)),
      leadsCol.findOne({ id: params.leadId }).then((d) => cleanMongoDoc<BotLead>(d)),
      rulesCol
        .findOne({ triggerEvent: params.trigger, isActive: true })
        .then((d) => cleanMongoDoc<BotFollowUpRule>(d)),
      settingsCol.findOne({ id: 'default' }).then((d) => cleanMongoDoc<BotAiSettings>(d))
    ])

    if (!customer || !lead || !rule) return null
    if (customer.optedOut || TERMINAL_STATUSES.includes(lead.status)) return null

    const sentCount = await jobsCol.countDocuments({ leadId: params.leadId, status: 'SENT' })
    const msgsCol = await getBotCollection('messages')
    const inboundCount = await msgsCol.countDocuments({
      conversationId: params.conversationId,
      direction: 'INBOUND'
    })
    // If customer only sent 1 message (e.g. single ad click & never replied) -> STRICTLY MAX 1 follow-up!
    const maxForThisCustomer = inboundCount <= 1 ? 1 : Math.min(rule.maxAttempts, settings?.maxFollowupAttempts ?? 2)
    if (sentCount >= maxForThisCustomer) return null

    await this.cancelActiveForConversation(
      params.conversationId,
      `Superseded by newer trigger: ${params.trigger}`
    )

    const now = new Date().toISOString()
    const scheduledFor = new Date(Date.now() + rule.delayMinutes * 60 * 1000).toISOString()
    const job: BotFollowUpJob = {
      id: generateId('fjob'),
      leadId: params.leadId,
      conversationId: params.conversationId,
      customerId: params.customerId,
      ruleId: rule.id,
      attemptNumber: sentCount + 1,
      status: 'SCHEDULED',
      scheduledFor,
      usedWaTemplate: false,
      waTemplateName: rule.waTemplateName || null,
      createdAt: now,
      updatedAt: now
    }

    await jobsCol.insertOne(job)
    return job
  },

  async scheduleManualFollowUp(params: {
    leadId: string
    conversationId: string
    customerId: string
    scheduledFor: string
    messageContent?: string
    waTemplateName?: string
  }): Promise<BotFollowUpJob> {
    const jobsCol = await getBotCollection('followUpJobs')
    const now = new Date().toISOString()
    const job: BotFollowUpJob = {
      id: generateId('fjob'),
      leadId: params.leadId,
      conversationId: params.conversationId,
      customerId: params.customerId,
      ruleId: null,
      attemptNumber: 1,
      status: 'SCHEDULED',
      scheduledFor: params.scheduledFor,
      messageContent: params.messageContent || null,
      usedWaTemplate: false,
      waTemplateName: params.waTemplateName || null,
      createdAt: now,
      updatedAt: now
    }
    await jobsCol.insertOne(job)
    return job
  },

  async executeFollowUpJob(followUpJobId: string): Promise<{ executed: boolean; reason?: string }> {
    const [jobsCol, customersCol, leadsCol, convsCol, rulesCol, msgsCol] = await Promise.all([
      getBotCollection('followUpJobs'),
      getBotCollection('customers'),
      getBotCollection('leads'),
      getBotCollection('conversations'),
      getBotCollection('followUpRules'),
      getBotCollection('messages')
    ])

    const job = cleanMongoDoc<BotFollowUpJob>(await jobsCol.findOne({ id: followUpJobId }))
    if (!job) return { executed: false, reason: 'Job not found' }
    if (job.status !== 'SCHEDULED') return { executed: false, reason: `Job status is ${job.status}` }

    const [customer, lead, conversation, rule] = await Promise.all([
      customersCol.findOne({ id: job.customerId }).then((d) => cleanMongoDoc<BotCustomer>(d)),
      leadsCol.findOne({ id: job.leadId }).then((d) => cleanMongoDoc<BotLead>(d)),
      convsCol.findOne({ id: job.conversationId }).then((d) => cleanMongoDoc<BotConversation>(d)),
      job.ruleId
        ? rulesCol.findOne({ id: job.ruleId }).then((d) => cleanMongoDoc<BotFollowUpRule>(d))
        : Promise.resolve(null)
    ])

    const now = new Date().toISOString()
    if (!customer || !lead || !conversation) {
      await jobsCol.updateOne(
        { id: job.id },
        { $set: { status: 'CANCELLED', cancelReason: 'Missing customer/lead/conversation', updatedAt: now } }
      )
      return { executed: false, reason: 'Missing entity' }
    }

    if (customer.optedOut || TERMINAL_STATUSES.includes(lead.status)) {
      await jobsCol.updateOne(
        { id: job.id },
        {
          $set: {
            status: 'CANCELLED',
            cancelReason: customer.optedOut ? 'Customer opted out' : `Lead ${lead.status}`,
            updatedAt: now
          }
        }
      )
      return { executed: false, reason: 'Stop condition met' }
    }

    if (customer.lastCustomerMessageAt && customer.lastCustomerMessageAt > job.createdAt) {
      await jobsCol.updateOne(
        { id: job.id },
        { $set: { status: 'CANCELLED', cancelReason: 'Customer replied before trigger', updatedAt: now } }
      )
      return { executed: false, reason: 'Customer replied' }
    }

    const productName = lead.interestedProducts?.[0]?.name || 'our CeyRaa collection'
    const customerName = customer.name || customer.profileName || 'there'
    const inside24hWindow = Boolean(
      conversation.windowExpiresAt && new Date(conversation.windowExpiresAt).getTime() > Date.now()
    )

    let finalText =
      job.messageContent ||
      rule?.messageTemplate ||
      "Hi! Just a quick note from CeyRaa — we have limited stock left. If you're planning to buy, hurry before it sells out! 💛"
    finalText = finalText
      .replace(/\{\{customer_name\}\}/g, customerName)
      .replace(/\{\{product_name\}\}/g, productName)

    const templateName = job.waTemplateName || rule?.waTemplateName || null
    let usedWaTemplate = false
    let sendResult

    if (inside24hWindow) {
      sendResult = await whatsappClient.sendText(customer.waId, finalText)
    } else if (templateName) {
      usedWaTemplate = true
      sendResult = await whatsappClient.sendTemplate(
        customer.waId,
        templateName,
        rule?.waTemplateLanguage || 'en',
        [customerName, productName]
      )
      finalText = `[Template: ${templateName}] ${finalText}`
    } else {
      await jobsCol.updateOne(
        { id: job.id },
        {
          $set: {
            status: 'FAILED',
            error: '24-hour WhatsApp window expired and no approved template configured',
            updatedAt: now
          }
        }
      )
      return { executed: false, reason: 'Outside 24h window without template' }
    }

    if (!sendResult.success) {
      await jobsCol.updateOne(
        { id: job.id },
        { $set: { status: 'FAILED', error: sendResult.error || 'Send failed', updatedAt: now } }
      )
      return { executed: false, reason: sendResult.error }
    }

    const seq = (await msgsCol.countDocuments({ conversationId: conversation.id })) + 1
    const msg: BotMessage = {
      id: generateId('msg'),
      conversationId: conversation.id,
      customerId: customer.id,
      waMessageId: sendResult.waMessageId || null,
      direction: 'OUTBOUND',
      senderType: 'AI',
      messageType: usedWaTemplate ? 'TEMPLATE' : 'TEXT',
      content: finalText,
      templateName: usedWaTemplate ? templateName : null,
      deliveryStatus: 'SENT',
      sequenceNumber: seq,
      metadata: { followUpJobId: job.id, simulated: Boolean(sendResult.simulated) },
      sentAt: now,
      createdAt: now
    }
    await msgsCol.insertOne(msg)

    await convsCol.updateOne(
      { id: conversation.id },
      { $set: { lastMessageAt: now, lastMessagePreview: finalText.slice(0, 120), updatedAt: now } }
    )

    await jobsCol.updateOne(
      { id: job.id },
      {
        $set: {
          status: 'SENT',
          executedAt: now,
          messageContent: finalText,
          usedWaTemplate,
          waTemplateName: usedWaTemplate ? templateName : null,
          updatedAt: now
        }
      }
    )

    return { executed: true }
  },

  async processDueJobs(limit = 25): Promise<{ processed: number; sent: number; skipped: number }> {
    const jobsCol = await getBotCollection('followUpJobs')
    const nowIso = new Date().toISOString()
    const due = cleanMongoDocs<BotFollowUpJob>(
      await jobsCol
        .find({ status: 'SCHEDULED', scheduledFor: { $lte: nowIso } })
        .sort({ scheduledFor: 1 })
        .limit(limit)
        .toArray()
    )

    let sent = 0
    let skipped = 0
    for (const job of due) {
      const res = await this.executeFollowUpJob(job.id)
      if (res.executed) sent++
      else skipped++
    }
    return { processed: due.length, sent, skipped }
  }
}
