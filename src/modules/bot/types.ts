export type BotUserRole = 'ADMIN' | 'MANAGER' | 'AGENT'

export type LeadStatus =
  | 'NEW_LEAD'
  | 'INTERESTED'
  | 'QUALIFIED'
  | 'CONSIDERING'
  | 'FOLLOW_UP_REQUIRED'
  | 'ORDER_PENDING'
  | 'ORDER_CONFIRMED'
  | 'LOST'
  | 'NO_RESPONSE'

export const ALL_LEAD_STATUSES: LeadStatus[] = [
  'NEW_LEAD',
  'INTERESTED',
  'QUALIFIED',
  'CONSIDERING',
  'FOLLOW_UP_REQUIRED',
  'ORDER_PENDING',
  'ORDER_CONFIRMED',
  'LOST',
  'NO_RESPONSE'
]

export type LeadPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT'

export type LeadSourceType =
  | 'ORGANIC'
  | 'FACEBOOK_AD'
  | 'INSTAGRAM_AD'
  | 'CLICK_TO_WHATSAPP'
  | 'REFERRAL'

export type ConversationStatus = 'OPEN' | 'PENDING_HUMAN' | 'RESOLVED' | 'ARCHIVED'
export type HandlerMode = 'AI' | 'HUMAN'
export type MessageDirection = 'INBOUND' | 'OUTBOUND'
export type MessageSenderType = 'CUSTOMER' | 'AI' | 'HUMAN' | 'SYSTEM'
export type MessageType =
  | 'TEXT'
  | 'IMAGE'
  | 'VIDEO'
  | 'DOCUMENT'
  | 'INTERACTIVE'
  | 'TEMPLATE'
  | 'AUDIO'
  | 'LOCATION'
  | 'UNKNOWN'

export type DeliveryStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED'

export type FollowUpTrigger =
  | 'NO_REPLY_AFTER_SIZE_CHART'
  | 'NO_REPLY_AFTER_PHOTOS'
  | 'INTERESTED_NO_ORDER'
  | 'INCOMPLETE_ORDER'
  | 'GENERAL_INACTIVITY'
  | 'CUSTOM'

export type FollowUpJobStatus = 'SCHEDULED' | 'SENT' | 'CANCELLED' | 'FAILED' | 'PAUSED'

export type BotOrderStatus =
  | 'DRAFT'
  | 'PENDING_CONFIRMATION'
  | 'CONFIRMED'
  | 'SYNC_FAILED'
  | 'CANCELLED'

export type AiProvider = 'OPENAI' | 'GEMINI' | 'ANTHROPIC' | 'MOCK'
export type AdPlatform = 'FACEBOOK' | 'INSTAGRAM' | 'META' | 'OTHER'
export type KnowledgeCategory =
  | 'FAQ'
  | 'POLICY'
  | 'DELIVERY'
  | 'SIZING'
  | 'PROMOTION'
  | 'SCRIPT'
  | 'OTHER'

export interface BotUser {
  id: string
  email: string
  name: string
  passwordHash: string
  role: BotUserRole
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface BotCustomer {
  id: string
  waId: string
  phone: string
  name?: string | null
  profileName?: string | null
  preferredLanguage: string
  preferredSizes: string[]
  preferredColors: string[]
  isSupplierOrInternal?: boolean
  optedOut: boolean
  optedOutAt?: string | null
  firstContactAt: string
  lastInteractionAt: string
  lastCustomerMessageAt?: string | null
  createdAt: string
  updatedAt: string
}

export interface BotAdProductMapping {
  id: string
  name: string
  platform: AdPlatform
  adId?: string | null
  campaignId?: string | null
  campaignName?: string | null
  adSetId?: string | null
  referralSourceUrl?: string | null
  headlineKeywords: string[]
  primaryDesignId: string
  primaryDesignCode: string
  primaryDesignName: string
  secondaryDesignIds: string[]
  freeDelivery?: boolean
  discountText?: string | null
  multiBuyOfferText?: string | null
  customGreeting?: string | null
  promoNotes?: string | null
  defaultFollowupRuleId?: string | null
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface InterestedProductRef {
  designId: string
  code: string
  name: string
}

export interface BotLead {
  id: string
  customerId: string
  status: LeadStatus
  priority: LeadPriority
  intentScore: number
  intentSummary?: string | null
  sourceType: LeadSourceType
  adId?: string | null
  campaignId?: string | null
  campaignName?: string | null
  referralSourceUrl?: string | null
  referralHeadline?: string | null
  referralBody?: string | null
  ctwaClid?: string | null
  adMappingId?: string | null
  interestedProducts: InterestedProductRef[]
  requestedSizes: string[]
  requestedColors: string[]
  assignedToId?: string | null
  lostReason?: string | null
  convertedAt?: string | null
  firstResponseTimeSec?: number | null
  lastInteractionAt: string
  createdAt: string
  updatedAt: string
}

export interface BotLeadNote {
  id: string
  leadId: string
  authorId?: string | null
  authorName?: string | null
  content: string
  createdAt: string
}

export interface OrderDraft {
  customerName?: string
  phone1?: string
  phone2?: string
  deliveryAddress?: string
  notes?: string
  designId?: string
  designCode?: string
  designName?: string
  categoryId?: string
  categoryName?: string
  color?: string
  size?: string
  quantity?: number
  unitPrice?: number
  readyToSubmit?: boolean
}

export interface BotConversation {
  id: string
  customerId: string
  leadId?: string | null
  status: ConversationStatus
  handlerMode: HandlerMode
  aiEnabled: boolean
  aiLockedOff?: boolean
  needsHumanAttention?: boolean
  hasOrderAction?: boolean
  pendingOrderId?: string | null
  lastHumanReplyAt?: string | null
  aiPausedAt?: string | null
  aiPausedById?: string | null
  escalationReason?: string | null
  unreadCount: number
  lastMessageAt: string
  lastMessagePreview?: string | null
  windowExpiresAt?: string | null
  pendingOrderDraft?: OrderDraft | null
  createdAt: string
  updatedAt: string
}

export interface BotMessage {
  id: string
  conversationId: string
  customerId: string
  waMessageId?: string | null
  direction: MessageDirection
  senderType: MessageSenderType
  senderUserId?: string | null
  senderUserName?: string | null
  messageType: MessageType
  content?: string | null
  mediaUrl?: string | null
  mediaCaption?: string | null
  mediaMimeType?: string | null
  replyToWaMessageId?: string | null
  replyToMessageId?: string | null
  replyToPreview?: string | null
  replyToMediaUrl?: string | null
  replyToDesignCode?: string | null
  interactivePayload?: Record<string, any> | null
  templateName?: string | null
  referralPayload?: Record<string, any> | null
  deliveryStatus: DeliveryStatus
  failureReason?: string | null
  aiExecutionLogId?: string | null
  metadata?: Record<string, any> | null
  sequenceNumber: number
  sentAt: string
  deliveredAt?: string | null
  readAt?: string | null
  createdAt: string
}

export interface BotWebhookEvent {
  id: string
  eventHash: string
  source: string
  eventType: string
  payload: Record<string, any>
  processed: boolean
  processedAt?: string | null
  error?: string | null
  createdAt: string
}

export interface BotFollowUpRule {
  id: string
  name: string
  triggerEvent: FollowUpTrigger
  targetStatuses: LeadStatus[]
  delayMinutes: number
  maxAttempts: number
  useAiPersonalization: boolean
  messageTemplate: string
  waTemplateName?: string | null
  waTemplateLanguage: string
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface BotFollowUpJob {
  id: string
  leadId: string
  conversationId: string
  customerId: string
  ruleId?: string | null
  attemptNumber: number
  status: FollowUpJobStatus
  scheduledFor: string
  executedAt?: string | null
  cancelReason?: string | null
  messageContent?: string | null
  usedWaTemplate: boolean
  waTemplateName?: string | null
  error?: string | null
  createdAt: string
  updatedAt: string
}

export interface BotOrderItem {
  categoryId: string
  categoryName: string
  designId: string
  designCode: string
  designName: string
  color: string
  size: string
  quantity: number
  price: number
}

export interface BotOrder {
  id: string
  orderNumber: string
  externalOrderId?: string | null
  leadId?: string | null
  customerId: string
  conversationId?: string | null
  status: BotOrderStatus
  customerName: string
  phone1: string
  phone2?: string | null
  deliveryAddress: string
  notes?: string | null
  items: BotOrderItem[]
  deliveryCost: number
  isAlreadyPaid: boolean
  totalAmount: number
  totalPayable: number
  syncedToBackend: boolean
  syncError?: string | null
  syncedAt?: string | null
  createdByType: MessageSenderType
  createdByUserId?: string | null
  createdAt: string
  updatedAt: string
}

export interface BotAiExecutionLog {
  id: string
  conversationId?: string | null
  messageId?: string | null
  provider: AiProvider
  model: string
  promptTokens: number
  completionTokens: number
  latencyMs: number
  toolCalls: Array<{ tool: string; args: any; summary: string }>
  mediaActions: Array<{ type: string; url: string; caption?: string; designCode?: string }>
  detectedIntent?: string | null
  suggestedLeadStatus?: LeadStatus | null
  confidence: number
  escalated: boolean
  error?: string | null
  createdAt: string
}

export interface BotAiSettings {
  id: 'default'
  provider: AiProvider
  model: string
  apiKeyEncrypted?: string | null
  temperature: number
  maxTokens: number
  brandName: string
  brandPersonality: string
  responseTone: string
  supportedLanguages: string[]
  systemPrompt: string
  autoSendAiReplies: boolean
  enableReplySuggestions: boolean
  maxFollowupAttempts: number
  businessHoursEnabled: boolean
  businessHoursTimezone: string
  businessHoursJson: Record<string, any>
  afterHoursMessage?: string | null
  leadQualificationRules: Record<string, any>
  escalationKeywords: string[]
  ignoredPhones?: string[]
  escalationConditions: Record<string, any>
  handoverMessage: string
  deliveryPolicyText: string
  returnPolicyText: string
  defaultDeliveryCost: number
  updatedAt: string
}

export interface BotKnowledgeBaseEntry {
  id: string
  category: KnowledgeCategory
  title: string
  content: string
  language: string
  tags: string[]
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface BotWhatsAppTemplate {
  id: string
  name: string
  category: string
  language: string
  bodyText: string
  headerType?: string | null
  headerText?: string | null
  footerText?: string | null
  variables: string[]
  approvalStatus: string
  isActive: boolean
  createdAt: string
  updatedAt: string
}

export interface BotAuditLog {
  id: string
  userId?: string | null
  userName?: string | null
  action: string
  entityType: string
  entityId?: string | null
  details?: Record<string, any> | null
  ipAddress?: string | null
  createdAt: string
}

export interface BotPushSubscription {
  id: string
  userId: string
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
  userAgent?: string | null
  createdAt: string
  updatedAt: string
}
