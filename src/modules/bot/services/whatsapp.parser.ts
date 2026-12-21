import type { DeliveryStatus, LeadSourceType, MessageType } from '../types'

export interface ParsedReferral {
  sourceType: LeadSourceType
  adId?: string
  campaignId?: string
  sourceUrl?: string
  headline?: string
  body?: string
  ctwaClid?: string
  raw: Record<string, any>
}

export interface ParsedInboundMessage {
  waMessageId: string
  fromWaId: string
  phone: string
  profileName?: string
  timestamp: string
  messageType: MessageType
  content: string
  mediaId?: string
  mediaUrl?: string
  mediaCaption?: string
  mediaMimeType?: string
  replyToWaMessageId?: string
  interactivePayload?: Record<string, any>
  referral?: ParsedReferral
}

export interface ParsedHumanEchoMessage {
  waMessageId: string
  toWaId: string
  phone: string
  timestamp: string
  messageType: MessageType
  content: string
}

export interface ParsedStatusUpdate {
  waMessageId: string
  recipientId: string
  status: DeliveryStatus
  timestamp: string
  errorMessage?: string
}

function mapSourceType(referral: any): LeadSourceType {
  const sourceUrl = String(referral?.source_url || '').toLowerCase()
  const sourceType = String(referral?.source_type || '').toLowerCase()
  if (sourceUrl.includes('instagram.com') || sourceUrl.includes('instagr.am')) {
    return 'INSTAGRAM_AD'
  }
  if (sourceUrl.includes('fb.me') || sourceUrl.includes('facebook.com')) {
    return 'FACEBOOK_AD'
  }
  if (sourceType === 'ad' || referral?.ctwa_clid) {
    return 'CLICK_TO_WHATSAPP'
  }
  return 'REFERRAL'
}

function mapDeliveryStatus(status: string): DeliveryStatus {
  switch (status.toLowerCase()) {
    case 'sent':
      return 'SENT'
    case 'delivered':
      return 'DELIVERED'
    case 'read':
      return 'READ'
    case 'failed':
      return 'FAILED'
    default:
      return 'SENT'
  }
}

export function parseMetaWebhookPayload(payload: any): {
  messages: ParsedInboundMessage[]
  humanEchoes: ParsedHumanEchoMessage[]
  statuses: ParsedStatusUpdate[]
} {
  const messages: ParsedInboundMessage[] = []
  const humanEchoes: ParsedHumanEchoMessage[] = []
  const statuses: ParsedStatusUpdate[] = []

  const entries: any[] = Array.isArray(payload?.entry) ? payload.entry : []
  for (const entry of entries) {
    const changes: any[] = Array.isArray(entry?.changes) ? entry.changes : []
    for (const change of changes) {
      const field = String(change?.field || '')
      const value = change?.value
      if (!value) continue

      // Handle WhatsApp Business App phone replies (Coexistence echo webhooks)
      const rawEchoes: any[] = Array.isArray(value.message_echoes)
        ? value.message_echoes
        : field === 'smb_message_echoes' && Array.isArray(value.messages)
          ? value.messages
          : []

      for (const echo of rawEchoes) {
        const toWaId = String(echo.to || '')
        if (!toWaId || !echo.id) continue
        const tsSeconds = Number(echo.timestamp || Math.floor(Date.now() / 1000))
        const content =
          echo.text?.body ||
          echo.image?.caption ||
          echo.video?.caption ||
          echo.document?.caption ||
          `[${echo.type || 'message'} sent from phone]`
        humanEchoes.push({
          waMessageId: String(echo.id),
          toWaId,
          phone: toWaId.startsWith('+') ? toWaId : `+${toWaId}`,
          timestamp: new Date(tsSeconds * 1000).toISOString(),
          messageType: echo.type === 'image' ? 'IMAGE' : 'TEXT',
          content
        })
      }

      if (field === 'smb_message_echoes') continue

      const contactByWaId = new Map<string, string>()
      for (const c of Array.isArray(value.contacts) ? value.contacts : []) {
        if (c?.wa_id) contactByWaId.set(c.wa_id, c?.profile?.name || '')
      }

      for (const msg of Array.isArray(value.messages) ? value.messages : []) {
        const waId = String(msg.from || '')
        if (!waId || !msg.id) continue

        let messageType: MessageType = 'UNKNOWN'
        let content = ''
        let mediaId: string | undefined
        let mediaUrl: string | undefined
        let mediaCaption: string | undefined
        let mediaMimeType: string | undefined
        let interactivePayload: Record<string, any> | undefined

        switch (msg.type) {
          case 'text':
            messageType = 'TEXT'
            content = msg.text?.body || ''
            break
          case 'image':
            messageType = 'IMAGE'
            mediaId = msg.image?.id
            mediaUrl = msg.image?.url
            mediaCaption = msg.image?.caption
            mediaMimeType = msg.image?.mime_type
            content = mediaCaption || '[Customer sent an image]'
            break
          case 'video':
            messageType = 'VIDEO'
            mediaId = msg.video?.id
            mediaUrl = msg.video?.url
            mediaCaption = msg.video?.caption
            mediaMimeType = msg.video?.mime_type
            content = mediaCaption || '[Customer sent a video]'
            break
          case 'document':
            messageType = 'DOCUMENT'
            mediaId = msg.document?.id
            mediaUrl = msg.document?.url
            mediaCaption = msg.document?.caption
            mediaMimeType = msg.document?.mime_type
            content = msg.document?.filename || mediaCaption || '[Customer sent a document]'
            break
          case 'audio':
            messageType = 'AUDIO'
            mediaId = msg.audio?.id
            mediaMimeType = msg.audio?.mime_type
            content = '[Customer sent an audio message]'
            break
          case 'interactive':
            messageType = 'INTERACTIVE'
            interactivePayload = msg.interactive
            content =
              msg.interactive?.button_reply?.title ||
              msg.interactive?.list_reply?.title ||
              '[Interactive reply]'
            break
          case 'button':
            messageType = 'INTERACTIVE'
            interactivePayload = msg.button
            content = msg.button?.text || msg.button?.payload || '[Button reply]'
            break
          case 'location':
            messageType = 'LOCATION'
            content =
              msg.location?.address || `${msg.location?.latitude}, ${msg.location?.longitude}`
            break
          default:
            messageType = 'UNKNOWN'
            content = `[Unsupported message type: ${msg.type || 'unknown'}]`
        }

        let referral: ParsedReferral | undefined
        if (msg.referral) {
          referral = {
            sourceType: mapSourceType(msg.referral),
            adId: msg.referral.source_id || undefined,
            campaignId: msg.referral.campaign_id || undefined,
            sourceUrl: msg.referral.source_url || undefined,
            headline: msg.referral.headline || undefined,
            body: msg.referral.body || undefined,
            ctwaClid: msg.referral.ctwa_clid || undefined,
            raw: msg.referral
          }
        }

        const tsSeconds = Number(msg.timestamp || Math.floor(Date.now() / 1000))
        messages.push({
          waMessageId: String(msg.id),
          fromWaId: waId,
          phone: waId.startsWith('+') ? waId : `+${waId}`,
          profileName: contactByWaId.get(waId) || undefined,
          timestamp: new Date(tsSeconds * 1000).toISOString(),
          messageType,
          content,
          mediaId,
          mediaUrl,
          mediaCaption,
          mediaMimeType,
          replyToWaMessageId: msg.context?.id ? String(msg.context.id) : undefined,
          interactivePayload,
          referral
        })
      }

      for (const st of Array.isArray(value.statuses) ? value.statuses : []) {
        if (!st?.id || !st?.status) continue
        const tsSeconds = Number(st.timestamp || Math.floor(Date.now() / 1000))
        const errorMessage =
          Array.isArray(st.errors) && st.errors.length > 0
            ? st.errors.map((e: any) => `${e.code || ''}: ${e.title || e.message || ''}`).join('; ')
            : undefined
        statuses.push({
          waMessageId: String(st.id),
          recipientId: String(st.recipient_id || ''),
          status: mapDeliveryStatus(String(st.status)),
          timestamp: new Date(tsSeconds * 1000).toISOString(),
          errorMessage
        })
      }
    }
  }

  return { messages, humanEchoes, statuses }
}
