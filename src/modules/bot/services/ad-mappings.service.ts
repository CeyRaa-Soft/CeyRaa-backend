import { cleanMongoDocs, getBotCollection } from '../lib/db'
import type { BotAdProductMapping } from '../types'
import { catalogService, NormalizedProduct } from './catalog.service'

export interface AdReferralContext {
  adId?: string | null
  campaignId?: string | null
  referralSourceUrl?: string | null
  referralHeadline?: string | null
  referralBody?: string | null
}

export interface ResolvedAdProductContext {
  mapping: BotAdProductMapping
  primaryProduct: NormalizedProduct | null
  secondaryProducts: NormalizedProduct[]
  matchedBy: 'adId' | 'sourceUrl' | 'campaignId' | 'headlineKeyword'
}

export async function resolveAdProductMapping(
  referral: AdReferralContext
): Promise<ResolvedAdProductContext | null> {
  const col = await getBotCollection('adMappings')
  const activeMappings = cleanMongoDocs<BotAdProductMapping>(
    await col.find({ isActive: true }).sort({ updatedAt: -1 }).toArray()
  )

  if (activeMappings.length === 0) return null

  let matched: BotAdProductMapping | undefined
  let matchedBy: ResolvedAdProductContext['matchedBy'] = 'adId'

  if (referral.adId) {
    const target = referral.adId.trim().toLowerCase()
    matched = activeMappings.find((m) => m.adId && m.adId.trim().toLowerCase() === target)
    matchedBy = 'adId'
  }

  if (!matched && referral.referralSourceUrl) {
    const urlLower = referral.referralSourceUrl.trim().toLowerCase()
    matched = activeMappings.find(
      (m) => m.referralSourceUrl && urlLower.includes(m.referralSourceUrl.trim().toLowerCase())
    )
    matchedBy = 'sourceUrl'
  }

  if (!matched && referral.campaignId) {
    const camp = referral.campaignId.trim().toLowerCase()
    matched = activeMappings.find(
      (m) => m.campaignId && m.campaignId.trim().toLowerCase() === camp
    )
    matchedBy = 'campaignId'
  }

  if (!matched && (referral.referralHeadline || referral.referralBody)) {
    const text = `${referral.referralHeadline || ''} ${referral.referralBody || ''}`.toLowerCase()
    matched = activeMappings.find(
      (m) =>
        (m.headlineKeywords || []).length > 0 &&
        m.headlineKeywords.some((kw) => kw.trim() && text.includes(kw.trim().toLowerCase()))
    )
    matchedBy = 'headlineKeyword'
  }

  if (!matched) return null

  let primaryProduct: NormalizedProduct | null = null
  const secondaryProducts: NormalizedProduct[] = []

  try {
    primaryProduct =
      (await catalogService.getProductByIdOrCode(matched.primaryDesignId)) ||
      (matched.primaryDesignCode
        ? await catalogService.getProductByIdOrCode(matched.primaryDesignCode)
        : null)

    for (const secId of matched.secondaryDesignIds || []) {
      const p = await catalogService.getProductByIdOrCode(secId)
      if (p) secondaryProducts.push(p)
    }
  } catch {
    // Catalog lookup fallback
  }

  return {
    mapping: matched,
    primaryProduct,
    secondaryProducts,
    matchedBy
  }
}
