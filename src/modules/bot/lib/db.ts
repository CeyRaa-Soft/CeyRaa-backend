import { getCollection } from '../../../lib/database'
import { hashPassword } from './auth'
import { generateId } from './crypto'
import type {
  AiProvider,
  BotAiSettings,
  BotAuditLog,
  BotFollowUpRule,
  BotKnowledgeBaseEntry,
  BotUser,
  BotWhatsAppTemplate
} from '../types'

export const BOT_COLLECTIONS = {
  users: 'bot_users',
  customers: 'bot_customers',
  adMappings: 'bot_ad_mappings',
  leads: 'bot_leads',
  leadNotes: 'bot_lead_notes',
  conversations: 'bot_conversations',
  messages: 'bot_messages',
  webhookEvents: 'bot_webhook_events',
  followUpRules: 'bot_followup_rules',
  followUpJobs: 'bot_followup_jobs',
  orders: 'bot_orders',
  aiLogs: 'bot_ai_logs',
  aiSettings: 'bot_ai_settings',
  kbEntries: 'bot_kb_entries',
  waTemplates: 'bot_wa_templates',
  auditLogs: 'bot_audit_logs',
  pushSubscriptions: 'bot_push_subscriptions'
} as const

export const DEFAULT_SYSTEM_PROMPT = `You are the official AI Sales Representative for CeyRaa, a stylish Sri Lankan clothing brand offering Queen's Wardrobe and King's Wardrobe collections.

CORE PERSONALITY & LANGUAGE:
- Be warm, polite, stylish, concise, and helpful — like a friendly human boutique sales representative on WhatsApp.
- Mirror the customer's language naturally: English, Sinhala (සිංහල), Singlish (Romanized Sinhala like "meke price kiyada?", "L size thiyenawada?"), and Tamil where practical.
- Use short, natural WhatsApp-friendly paragraphs. Avoid robotic walls of text.

STRICT ACCURACY & ANTI-HALLUCINATION RULES:
1. NEVER invent prices, sizes, colors, measurements, fabric details, discounts, or stock availability.
2. ALWAYS rely ONLY on the real-time product data returned by CeyRaa inventory in this conversation.
3. If a requested size or color is out of stock, apologize warmly and suggest available colors/sizes or an alternative in-stock design.
4. Use ONLY actual stored product image URLs and size chart URLs returned by CeyRaa inventory. Never fabricate image links.
5. NEVER tell a customer their order is "Confirmed" unless CeyRaa order creation explicitly returns a confirmed order ID (e.g. CORD...). If saved as Pending Confirmation, clearly say our team will confirm shortly.
6. Guide interested customers smoothly toward selecting color, size, quantity, and sharing delivery details (Name, Primary Phone, Optional Backup Phone, Delivery Address).
7. Escalate to a human team member immediately if the customer requests a refund/complaint/damaged item or asks to speak to a human/manager.`

export function cleanMongoDoc<T>(doc: any): T | null {
  if (!doc) return null
  const { _id, ...rest } = doc
  return rest as T
}

export function cleanMongoDocs<T>(docs: any[]): T[] {
  return docs.map((d) => cleanMongoDoc<T>(d)).filter(Boolean) as T[]
}

export async function getBotCollection(name: keyof typeof BOT_COLLECTIONS) {
  return getCollection(BOT_COLLECTIONS[name])
}

let initPromise: Promise<void> | null = null

export async function ensureBotInitialized(): Promise<void> {
  if (!initPromise) {
    initPromise = runBotInitialization().catch((err) => {
      initPromise = null
      throw err
    })
  }
  return initPromise
}

async function runBotInitialization(): Promise<void> {
  const [
    usersCol,
    customersCol,
    adMappingsCol,
    leadsCol,
    leadNotesCol,
    conversationsCol,
    messagesCol,
    webhooksCol,
    rulesCol,
    jobsCol,
    ordersCol,
    aiLogsCol,
    settingsCol,
    kbCol,
    tplCol,
    auditCol,
    pushCol
  ] = await Promise.all([
    getBotCollection('users'),
    getBotCollection('customers'),
    getBotCollection('adMappings'),
    getBotCollection('leads'),
    getBotCollection('leadNotes'),
    getBotCollection('conversations'),
    getBotCollection('messages'),
    getBotCollection('webhookEvents'),
    getBotCollection('followUpRules'),
    getBotCollection('followUpJobs'),
    getBotCollection('orders'),
    getBotCollection('aiLogs'),
    getBotCollection('aiSettings'),
    getBotCollection('kbEntries'),
    getBotCollection('waTemplates'),
    getBotCollection('auditLogs'),
    getBotCollection('pushSubscriptions')
  ])

  // Create indexes (idempotent in MongoDB)
  await Promise.all([
    usersCol.createIndex({ email: 1 }, { unique: true }),
    usersCol.createIndex({ id: 1 }, { unique: true }),
    customersCol.createIndex({ waId: 1 }, { unique: true }),
    customersCol.createIndex({ id: 1 }, { unique: true }),
    customersCol.createIndex({ phone: 1 }),
    adMappingsCol.createIndex({ id: 1 }, { unique: true }),
    adMappingsCol.createIndex({ adId: 1 }),
    adMappingsCol.createIndex({ campaignId: 1 }),
    adMappingsCol.createIndex({ primaryDesignId: 1 }),
    leadsCol.createIndex({ id: 1 }, { unique: true }),
    leadsCol.createIndex({ customerId: 1 }),
    leadsCol.createIndex({ status: 1 }),
    leadsCol.createIndex({ lastInteractionAt: -1 }),
    leadsCol.createIndex({ adMappingId: 1 }),
    leadNotesCol.createIndex({ leadId: 1, createdAt: -1 }),
    conversationsCol.createIndex({ id: 1 }, { unique: true }),
    conversationsCol.createIndex({ customerId: 1 }),
    conversationsCol.createIndex({ lastMessageAt: -1 }),
    messagesCol.createIndex({ id: 1 }, { unique: true }),
    messagesCol.createIndex({ conversationId: 1, sequenceNumber: 1 }),
    messagesCol.createIndex(
      { waMessageId: 1 },
      { unique: true, partialFilterExpression: { waMessageId: { $type: 'string' } } }
    ),
    webhooksCol.createIndex({ eventHash: 1 }, { unique: true }),
    jobsCol.createIndex({ id: 1 }, { unique: true }),
    jobsCol.createIndex({ status: 1, scheduledFor: 1 }),
    jobsCol.createIndex({ conversationId: 1 }),
    ordersCol.createIndex({ id: 1 }, { unique: true }),
    ordersCol.createIndex({ orderNumber: 1 }, { unique: true }),
    ordersCol.createIndex({ status: 1, createdAt: -1 }),
    aiLogsCol.createIndex({ conversationId: 1, createdAt: -1 }),
    auditCol.createIndex({ createdAt: -1 }),
    pushCol.createIndex({ endpoint: 1 }, { unique: true })
  ]).catch(() => undefined)

  const now = new Date().toISOString()

  // Seed default Admin & Agent users if bot_users is empty
  const userCount = await usersCol.countDocuments()
  if (userCount === 0) {
    const [adminHash, agentHash] = await Promise.all([
      hashPassword(process.env.BOT_ADMIN_PASSWORD || 'Admin@123'),
      hashPassword('Agent@123')
    ])

    const defaultUsers: BotUser[] = [
      {
        id: generateId('usr'),
        email: (process.env.BOT_ADMIN_EMAIL || 'info.ceyraa@gmail.com').toLowerCase(),
        name: 'CeyRaa Admin',
        passwordHash: adminHash,
        role: 'ADMIN',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('usr'),
        email: 'sales@ceyraa.lk',
        name: 'CeyRaa Sales Rep',
        passwordHash: agentHash,
        role: 'AGENT',
        isActive: true,
        createdAt: now,
        updatedAt: now
      }
    ]
    await usersCol.insertMany(defaultUsers)
  }

  // Seed singleton AI & Policy settings
  const existingSettings = await settingsCol.findOne({ id: 'default' })
  if (!existingSettings) {
    const defaultSettings: BotAiSettings = {
      id: 'default',
      provider: (process.env.AI_PROVIDER as AiProvider) || 'GEMINI',
      model: process.env.GEMINI_STRONG_MODEL || process.env.AI_MODEL || 'gemini-3-flash-preview',
      apiKeyEncrypted: null,
      temperature: 0.4,
      maxTokens: 800,
      brandName: 'CeyRaa',
      brandPersonality: 'Warm, stylish, helpful Sri Lankan clothing brand stylist',
      responseTone: 'friendly-professional',
      supportedLanguages: ['English', 'Sinhala', 'Singlish', 'Tamil'],
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      autoSendAiReplies: true,
      enableReplySuggestions: true,
      maxFollowupAttempts: 3,
      businessHoursEnabled: false,
      businessHoursTimezone: 'Asia/Colombo',
      businessHoursJson: {
        mon: { open: '09:00', close: '21:00', enabled: true },
        tue: { open: '09:00', close: '21:00', enabled: true },
        wed: { open: '09:00', close: '21:00', enabled: true },
        thu: { open: '09:00', close: '21:00', enabled: true },
        fri: { open: '09:00', close: '21:00', enabled: true },
        sat: { open: '09:00', close: '21:00', enabled: true },
        sun: { open: '10:00', close: '19:00', enabled: true }
      },
      afterHoursMessage:
        'Thank you for messaging CeyRaa! Our team is currently offline, but our AI assistant can still help you check prices, sizes, and stock right now.',
      leadQualificationRules: {
        minIntentScoreForQualified: 65
      },
      escalationKeywords: [
        'complaint',
        'refund',
        'damaged',
        'manager',
        'human',
        'agent',
        'call me',
        'wrong item'
      ],
      ignoredPhones: [],
      escalationConditions: {
        escalateOnLowConfidenceBelow: 0.45,
        escalateOnOrderSyncFailure: true
      },
      handoverMessage:
        'I am connecting you with a member of our CeyRaa team who will assist you right away!',
      deliveryPolicyText:
        'Islandwide delivery across Sri Lanka within 3 working days. Standard delivery fee is LKR 450 (free on selected dresses/offers). Cash on Delivery (COD) and Bank Transfer accepted.',
      returnPolicyText:
        'Size exchanges are accepted within 7 days of delivery for unworn items with original tags attached.',
      defaultDeliveryCost: 450,
      updatedAt: now
    }
    await settingsCol.insertOne(defaultSettings)
  }

  // Seed default Knowledge Base entries
  if ((await kbCol.countDocuments()) === 0) {
    const kbDocs: BotKnowledgeBaseEntry[] = [
      {
        id: generateId('kb'),
        category: 'DELIVERY',
        title: 'Islandwide Delivery & Payment Options',
        content:
          'We deliver islandwide across Sri Lanka in 2-4 working days via courier. Standard delivery fee is LKR 400. Cash on Delivery (COD) and Bank Transfer are accepted.',
        language: 'en',
        tags: ['delivery', 'cod', 'shipping', 'payment'],
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('kb'),
        category: 'POLICY',
        title: 'Size Exchange & Return Policy',
        content:
          'Unworn items with original tags can be exchanged for another size within 7 days of delivery.',
        language: 'en',
        tags: ['exchange', 'return', 'size'],
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('kb'),
        category: 'SCRIPT',
        title: 'Singlish & Sinhala Friendly Order Closing',
        content:
          'When a customer wants to order in Singlish/Sinhala, ask for: 1) Full Name (නම), 2) Delivery Address (ලිපිනය), 3) Primary Phone Number (දුරකථන අංකය), and optional secondary number.',
        language: 'si',
        tags: ['sinhala', 'singlish', 'order'],
        isActive: true,
        createdAt: now,
        updatedAt: now
      }
    ]
    await kbCol.insertMany(kbDocs)
  }

  // Seed default WhatsApp Templates
  if ((await tplCol.countDocuments()) === 0) {
    const templates: BotWhatsAppTemplate[] = [
      {
        id: generateId('tpl'),
        name: 'ceyraa_size_followup',
        category: 'UTILITY',
        language: 'en',
        bodyText:
          'Hi {{1}}! Just checking in from CeyRaa — did you get a chance to check the size chart for {{2}}? Let us know if you need help picking the perfect size!',
        footerText: 'Reply STOP to opt out',
        variables: ['customer_name', 'product_name'],
        approvalStatus: 'APPROVED',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('tpl'),
        name: 'ceyraa_interest_checkin',
        category: 'MARKETING',
        language: 'en',
        bodyText:
          'Hi {{1}}! Stock for {{2}} is moving fast at CeyRaa. Would you like us to reserve your preferred color and size for Cash on Delivery?',
        footerText: 'Reply STOP to opt out',
        variables: ['customer_name', 'product_name'],
        approvalStatus: 'APPROVED',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('tpl'),
        name: 'ceyraa_order_incomplete',
        category: 'UTILITY',
        language: 'en',
        bodyText:
          'Hi {{1}}! We saved your CeyRaa selection ({{2}}). Whenever you are ready, just send your delivery address and phone number to complete the order.',
        footerText: 'Reply STOP to opt out',
        variables: ['customer_name', 'product_name'],
        approvalStatus: 'APPROVED',
        isActive: true,
        createdAt: now,
        updatedAt: now
      }
    ]
    await tplCol.insertMany(templates)
  }

  // Seed default Follow-up Rules
  if ((await rulesCol.countDocuments()) === 0) {
    const rules: BotFollowUpRule[] = [
      {
        id: generateId('frule'),
        name: 'Size Chart Follow-up (3 hours)',
        triggerEvent: 'NO_REPLY_AFTER_SIZE_CHART',
        targetStatuses: ['INTERESTED', 'CONSIDERING', 'FOLLOW_UP_REQUIRED'],
        delayMinutes: 180,
        maxAttempts: 1,
        useAiPersonalization: false,
        messageTemplate:
          "Hi! Just a quick note from CeyRaa — we have limited stock left. If you're planning to buy, hurry before it sells out! 💛",
        waTemplateName: 'ceyraa_size_followup',
        waTemplateLanguage: 'en',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('frule'),
        name: 'Product Photos Follow-up (4 hours)',
        triggerEvent: 'NO_REPLY_AFTER_PHOTOS',
        targetStatuses: ['INTERESTED', 'CONSIDERING'],
        delayMinutes: 240,
        maxAttempts: 1,
        useAiPersonalization: false,
        messageTemplate:
          "Hi! Just a quick note from CeyRaa — we have limited stock left. If you're planning to buy, hurry before it sells out! 💛",
        waTemplateName: 'ceyraa_interest_checkin',
        waTemplateLanguage: 'en',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('frule'),
        name: 'Incomplete Order Reminder (1 hour)',
        triggerEvent: 'INCOMPLETE_ORDER',
        targetStatuses: ['QUALIFIED', 'ORDER_PENDING'],
        delayMinutes: 60,
        maxAttempts: 1,
        useAiPersonalization: false,
        messageTemplate:
          "Hi! We have limited stock left at CeyRaa — share your name, address & phone number to reserve your order before it sells out! 💛",
        waTemplateName: 'ceyraa_order_incomplete',
        waTemplateLanguage: 'en',
        isActive: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: generateId('frule'),
        name: 'Interested Customer Check-in (12 hours)',
        triggerEvent: 'INTERESTED_NO_ORDER',
        targetStatuses: ['INTERESTED', 'QUALIFIED', 'FOLLOW_UP_REQUIRED'],
        delayMinutes: 720,
        maxAttempts: 1,
        useAiPersonalization: false,
        messageTemplate:
          "Hi! Just a quick note from CeyRaa — we have limited stock left. If you're planning to buy, hurry before it sells out! 💛",
        waTemplateName: 'ceyraa_interest_checkin',
        waTemplateLanguage: 'en',
        isActive: true,
        createdAt: now,
        updatedAt: now
      }
    ]
    await rulesCol.insertMany(rules)
  }
}

export async function recordBotAuditLog(params: {
  userId?: string | null
  userName?: string | null
  action: string
  entityType: string
  entityId?: string | null
  details?: Record<string, any> | null
  ipAddress?: string | null
}): Promise<void> {
  try {
    const col = await getBotCollection('auditLogs')
    const doc: BotAuditLog = {
      id: generateId('audit'),
      userId: params.userId || null,
      userName: params.userName || null,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId || null,
      details: params.details || null,
      ipAddress: params.ipAddress || null,
      createdAt: new Date().toISOString()
    }
    await col.insertOne(doc)
  } catch {
    // Non-blocking audit log
  }
}
