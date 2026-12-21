import axios from 'axios'
import { v2 as cloudinary } from 'cloudinary'

function ensureCloudinaryConfigured(): boolean {
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    return false
  }
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  })
  return true
}

export interface WhatsAppSendResult {
  success: boolean
  waMessageId?: string
  simulated?: boolean
  error?: string
  rawResponse?: any
}

class WhatsAppCloudClient {
  isConfigured(): boolean {
    return Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN)
  }

  private getEndpoint(): string {
    const version = process.env.WHATSAPP_API_VERSION || 'v25.0'
    return `https://graph.facebook.com/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`
  }

  private async postPayload(payload: Record<string, any>): Promise<WhatsAppSendResult> {
    if (!this.isConfigured()) {
      const simId = `sim_wamid_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      return { success: true, waMessageId: simId, simulated: true }
    }

    const maxRetries = 3
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const { data } = await axios.post(this.getEndpoint(), payload, {
          headers: {
            Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
            'Content-Type': 'application/json'
          },
          timeout: 12000
        })
        return {
          success: true,
          waMessageId: data?.messages?.[0]?.id,
          simulated: false,
          rawResponse: data
        }
      } catch (err: any) {
        const status = err?.response?.status
        const errMsg =
          err?.response?.data?.error?.message || err?.message || 'WhatsApp API send failed'
        if ((status === 429 || (status && status >= 500)) && attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, attempt * 1000))
          continue
        }
        return { success: false, error: errMsg }
      }
    }
    return { success: false, error: 'Max retry attempts reached' }
  }

  async sendText(to: string, body: string, previewUrl = false): Promise<WhatsAppSendResult> {
    return this.postPayload({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { body: body.slice(0, 4096), preview_url: previewUrl }
    })
  }

  async sendImage(to: string, link: string, caption?: string): Promise<WhatsAppSendResult> {
    return this.postPayload({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'image',
      image: { link, ...(caption ? { caption: caption.slice(0, 1024) } : {}) }
    })
  }

  async sendVideo(to: string, link: string, caption?: string): Promise<WhatsAppSendResult> {
    return this.postPayload({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'video',
      video: { link, ...(caption ? { caption: caption.slice(0, 1024) } : {}) }
    })
  }

  async sendDocument(
    to: string,
    link: string,
    filename?: string,
    caption?: string
  ): Promise<WhatsAppSendResult> {
    return this.postPayload({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'document',
      document: {
        link,
        ...(filename ? { filename } : {}),
        ...(caption ? { caption: caption.slice(0, 1024) } : {})
      }
    })
  }

  async sendTemplate(
    to: string,
    templateName: string,
    languageCode = 'en',
    bodyParameters: string[] = []
  ): Promise<WhatsAppSendResult> {
    return this.postPayload({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(bodyParameters.length > 0
          ? {
              components: [
                {
                  type: 'body',
                  parameters: bodyParameters.map((text) => ({ type: 'text', text }))
                }
              ]
            }
          : {})
      }
    })
  }

  async markAsRead(waMessageId: string): Promise<void> {
    if (!this.isConfigured() || waMessageId.startsWith('sim_')) return
    try {
      await axios.post(
        this.getEndpoint(),
        { messaging_product: 'whatsapp', status: 'read', message_id: waMessageId },
        {
          headers: {
            Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
            'Content-Type': 'application/json'
          },
          timeout: 6000
        }
      )
    } catch {
      // ignore non-critical read receipt failure
    }
  }

  async downloadMedia(mediaId: string): Promise<{ base64: string; mimeType: string } | null> {
    if (!this.isConfigured() || !mediaId) return null
    try {
      const version = process.env.WHATSAPP_API_VERSION || 'v25.0'
      const metaRes = await axios.get(`https://graph.facebook.com/${version}/${mediaId}`, {
        headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` },
        timeout: 8000
      })
      const mediaUrl = metaRes.data?.url
      const mimeType = metaRes.data?.mime_type || 'image/jpeg'
      if (!mediaUrl) return null

      const fileRes = await axios.get(mediaUrl, {
        headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}` },
        responseType: 'arraybuffer',
        timeout: 12000
      })
      const buf = Buffer.from(fileRes.data)
      if (buf.length > 4 * 1024 * 1024) return null // Keep serverless payloads safe (<4MB)
      return { base64: buf.toString('base64'), mimeType }
    } catch {
      return null
    }
  }

  async uploadInboundMediaToCloudinary(
    base64: string,
    mimeType: string
  ): Promise<string | null> {
    if (!ensureCloudinaryConfigured()) return null
    try {
      const dataUri = `data:${mimeType};base64,${base64}`
      const res = await cloudinary.uploader.upload(dataUri, {
        folder: 'ceybot/inbound',
        resource_type: 'image'
      })
      return res.secure_url || null
    } catch {
      return null
    }
  }

  async fetchImageAsBase64(url: string): Promise<{ base64: string; mimeType: string } | null> {
    if (!url) return null
    try {
      // Optimize Cloudinary URLs to lightweight thumbnails for fast Vision comparison
      const optimizedUrl = url.includes('res.cloudinary.com') && url.includes('/upload/')
        ? url.replace('/upload/', '/upload/w_320,q_auto:low,f_jpg/')
        : url
      const res = await axios.get(optimizedUrl, {
        responseType: 'arraybuffer',
        timeout: 6000
      })
      const buf = Buffer.from(res.data)
      if (buf.length > 1.5 * 1024 * 1024) return null
      const mimeType = String(res.headers['content-type'] || 'image/jpeg').split(';')[0]
      return { base64: buf.toString('base64'), mimeType }
    } catch {
      return null
    }
  }
}

export const whatsappClient = new WhatsAppCloudClient()
