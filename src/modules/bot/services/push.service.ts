import webpush from 'web-push'
import { cleanMongoDocs, getBotCollection } from '../lib/db'
import { generateId } from '../lib/crypto'
import type { BotPushSubscription } from '../types'

function configureVapid(): boolean {
  const pub = process.env.VAPID_PUBLIC_KEY
  const priv = process.env.VAPID_PRIVATE_KEY
  const subject = process.env.VAPID_SUBJECT || 'mailto:info.ceyraa@gmail.com'
  if (!pub || !priv) return false
  webpush.setVapidDetails(subject, pub, priv)
  return true
}

export const pushService = {
  getPublicKey(): string | null {
    return process.env.VAPID_PUBLIC_KEY || null
  },

  async saveSubscription(params: {
    userId: string
    endpoint: string
    keys: { p256dh: string; auth: string }
    userAgent?: string | null
  }): Promise<BotPushSubscription> {
    const col = await getBotCollection('pushSubscriptions')
    const now = new Date().toISOString()
    const existing = await col.findOne({ endpoint: params.endpoint })
    if (existing) {
      await col.updateOne(
        { endpoint: params.endpoint },
        {
          $set: {
            userId: params.userId,
            keys: params.keys,
            userAgent: params.userAgent || null,
            updatedAt: now
          }
        }
      )
      const { _id, ...rest } = (await col.findOne({ endpoint: params.endpoint })) as any
      return rest as BotPushSubscription
    }

    const doc: BotPushSubscription = {
      id: generateId('push'),
      userId: params.userId,
      endpoint: params.endpoint,
      keys: params.keys,
      userAgent: params.userAgent || null,
      createdAt: now,
      updatedAt: now
    }
    await col.insertOne(doc)
    return doc
  },

  async removeSubscription(endpoint: string): Promise<void> {
    const col = await getBotCollection('pushSubscriptions')
    await col.deleteOne({ endpoint })
  },

  async notifyAllAdmins(payload: {
    title: string
    body: string
    url?: string
    tag?: string
    priority?: 'order' | 'human' | 'info'
  }): Promise<{ sent: number; failed: number }> {
    if (!configureVapid()) return { sent: 0, failed: 0 }

    const col = await getBotCollection('pushSubscriptions')
    const subs = cleanMongoDocs<BotPushSubscription>(await col.find({}).toArray())
    if (subs.length === 0) return { sent: 0, failed: 0 }

    const jsonPayload = JSON.stringify({
      title: payload.title,
      body: payload.body,
      url: payload.url || '/inbox',
      tag: payload.tag || `ceybot-${payload.priority || 'info'}`,
      priority: payload.priority || 'info'
    })

    let sent = 0
    let failed = 0
    for (const sub of subs) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: sub.keys },
          jsonPayload,
          { TTL: 3600 }
        )
        sent++
      } catch (err: any) {
        failed++
        // Clean up expired / revoked browser subscriptions automatically
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await col.deleteOne({ id: sub.id }).catch(() => undefined)
        }
      }
    }

    return { sent, failed }
  }
}
