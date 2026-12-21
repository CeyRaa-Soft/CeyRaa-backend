import axios from 'axios'
import { cleanMongoDocs, getBotCollection } from '../lib/db'
import type { AdPlatform, BotAdProductMapping } from '../types'
import { catalogService, NormalizedProduct } from './catalog.service'

export interface AdReferralContext {
  adId?: string | null
  campaignId?: string | null
  referralSourceUrl?: string | null
  referralHeadline?: string | null
  referralBody?: string | null
  messageText?: string | null
}

export interface ResolvedAdProductContext {
  mapping: BotAdProductMapping
  primaryProduct: NormalizedProduct | null
  secondaryProducts: NormalizedProduct[]
  matchedBy: 'adId' | 'sourceUrl' | 'campaignId' | 'headlineKeyword' | 'messageKeyword'
}

function normalizeUrlForMatch(url?: string | null): string {
  if (!url) return ''
  return url
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/^m\./, '')
    .split('?')[0]
    .replace(/\/+$/, '')
}

function extractPostIdentifier(url: string): string | null {
  const m = url.match(/(?:posts|videos|reel|p|permalink|story_fbid=|fbid=)[\/=]?([a-zA-Z0-9_-]{6,})/i)
  return m ? m[1].toLowerCase() : null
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

  // 1. Exact Meta Ad ID match
  if (referral.adId) {
    const target = referral.adId.trim().toLowerCase()
    matched = activeMappings.find((m) => m.adId && m.adId.trim().toLowerCase() === target)
    matchedBy = 'adId'
  }

  // 2. Post / Referral URL match (works for BOTH active boosted posts and ended ads!)
  if (!matched && referral.referralSourceUrl) {
    const incomingNorm = normalizeUrlForMatch(referral.referralSourceUrl)
    const incomingPostId = extractPostIdentifier(referral.referralSourceUrl)
    matched = activeMappings.find((m) => {
      if (!m.referralSourceUrl) return false
      const savedNorm = normalizeUrlForMatch(m.referralSourceUrl)
      if (!savedNorm) return false
      if (incomingNorm.includes(savedNorm) || savedNorm.includes(incomingNorm)) return true
      const savedPostId = extractPostIdentifier(m.referralSourceUrl)
      return Boolean(incomingPostId && savedPostId && incomingPostId === savedPostId)
    })
    matchedBy = 'sourceUrl'
  }

  // 3. Campaign ID match
  if (!matched && referral.campaignId) {
    const camp = referral.campaignId.trim().toLowerCase()
    matched = activeMappings.find(
      (m) => m.campaignId && m.campaignId.trim().toLowerCase() === camp
    )
    matchedBy = 'campaignId'
  }

  // 4. Referral headline / body keyword match (highest keyword-hit score prevents multi-ad confusion)
  if (!matched && (referral.referralHeadline || referral.referralBody)) {
    const text = `${referral.referralHeadline || ''} ${referral.referralBody || ''}`.toLowerCase()
    let bestScore = 0
    for (const m of activeMappings) {
      const kws = (m.headlineKeywords || []).map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 3)
      const hits = kws.filter((kw) => text.includes(kw)).length
      if (hits > bestScore) {
        bestScore = hits
        matched = m
        matchedBy = 'headlineKeyword'
      }
    }
  }

  // 5. Ended-ad / pre-filled message text match (e.g. customer clicked WhatsApp button on ended post)
  if (!matched && referral.messageText && referral.messageText.trim().length >= 4) {
    const msgLower = referral.messageText.toLowerCase()
    const msgUrlNorm = normalizeUrlForMatch(referral.messageText)
    let bestScore = 0
    for (const m of activeMappings) {
      let score = 0
      if (m.primaryDesignCode && msgLower.includes(m.primaryDesignCode.toLowerCase())) {
        score += 5
      }
      if (m.referralSourceUrl && msgUrlNorm.includes(normalizeUrlForMatch(m.referralSourceUrl))) {
        score += 5
      }
      for (const kw of m.headlineKeywords || []) {
        const cleanKw = kw.trim().toLowerCase()
        if (cleanKw.length >= 4 && msgLower.includes(cleanKw)) score += 2
      }
      if (score > bestScore) {
        bestScore = score
        matched = m
        matchedBy = 'messageKeyword'
      }
    }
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

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'our', 'now', 'new',
  'available', 'islandwide', 'delivery', 'cash', 'order', 'whatsapp', 'inbox', 'dm',
  'price', 'lkr', 'rs', 'sizes', 'size', 'colors', 'color', 'ceyraa', 'click', 'shop',
  'free', 'best', 'quality', 'collection', 'wardrobe', 'send', 'message', 'more', 'info'
])

export async function inspectAdInput(rawInput: string): Promise<{
  inputType: 'AD_ID' | 'POST_URL' | 'POST_DESCRIPTION'
  platform: AdPlatform
  adId: string | null
  referralSourceUrl: string | null
  suggestedName: string
  fetchedTitle: string | null
  fetchedDescription: string | null
  extractedKeywords: string[]
  extractedPromoNotes: string | null
  existingConflict: { id: string; name: string; primaryDesignCode: string } | null
  suggestedProducts: NormalizedProduct[]
}> {
  const input = rawInput.trim()
  const isNumericAdId = /^\d{10,22}$/.test(input)
  const urlMatch = input.match(/https?:\/\/[^\s]+/i)
  const isUrl = Boolean(urlMatch)

  let inputType: 'AD_ID' | 'POST_URL' | 'POST_DESCRIPTION' = 'POST_DESCRIPTION'
  let platform: AdPlatform = 'META'
  let adId: string | null = null
  let referralSourceUrl: string | null = null
  let fetchedTitle: string | null = null
  let fetchedDescription: string | null = null

  if (isNumericAdId) {
    inputType = 'AD_ID'
    adId = input
    // Try fetching Ad details via Meta Graph API if token has ads_read permission
    const token = process.env.WHATSAPP_ACCESS_TOKEN
    if (token) {
      try {
        const version = process.env.WHATSAPP_API_VERSION || 'v25.0'
        const res = await axios.get(
          `https://graph.facebook.com/${version}/${adId}?fields=name,creative{title,body}`,
          { headers: { Authorization: `Bearer ${token}` }, timeout: 5000 }
        )
        fetchedTitle = res.data?.name || res.data?.creative?.title || null
        fetchedDescription = res.data?.creative?.body || null
      } catch {
        // Expected if token only has WhatsApp permissions — Ad ID is still valid & ready!
      }
    }
  } else if (isUrl && urlMatch) {
    inputType = 'POST_URL'
    referralSourceUrl = urlMatch[0].trim()
    const lowerUrl = referralSourceUrl.toLowerCase()
    if (lowerUrl.includes('instagram.com') || lowerUrl.includes('instagr.am')) {
      platform = 'INSTAGRAM'
    } else if (lowerUrl.includes('facebook.com') || lowerUrl.includes('fb.me') || lowerUrl.includes('fb.watch')) {
      platform = 'FACEBOOK'
    }

    // Check if URL contains selected_ad_ids or ad_id
    const adIdInUrl = referralSourceUrl.match(/(?:selected_ad_ids|ad_id)=([0-9]{10,22})/i)
    if (adIdInUrl) adId = adIdInUrl[1]

    // Best-effort OG metadata fetch for public FB/IG post link
    try {
      const pageRes = await axios.get(referralSourceUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CeyBot/1.0)' },
        timeout: 5000,
        maxRedirects: 4
      })
      const html = String(pageRes.data || '')
      const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)
      const ogDesc = html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i)
      if (ogTitle?.[1]) fetchedTitle = ogTitle[1].replace(/&amp;/g, '&').trim()
      if (ogDesc?.[1]) fetchedDescription = ogDesc[1].replace(/&amp;/g, '&').trim()
    } catch {
      // Meta often blocks direct scraping — URL + any extra text pasted with it still works!
    }

    const extraText = input.replace(referralSourceUrl, '').trim()
    if (extraText && !fetchedDescription) {
      fetchedDescription = extraText
    }
  } else {
    inputType = 'POST_DESCRIPTION'
    fetchedDescription = input
    const firstLine = input.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''
    fetchedTitle = firstLine.slice(0, 70)
  }

  // Extract keywords & design codes from all available text
  const combinedText = [fetchedTitle || '', fetchedDescription || '', inputType === 'POST_DESCRIPTION' ? input : '']
    .join(' ')
    .trim()

  const designCodes = Array.from(
    new Set((combinedText.match(/\b[A-Z]{2,5}\d{2,4}\b/gi) || []).map((c) => c.toUpperCase()))
  )

  const words = combinedText
    .replace(/https?:\/\/[^\s]+/gi, ' ')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w.toLowerCase()) && !/^\d+$/.test(w))

  // Build distinctive 2-word phrases + unique words + design codes
  const keywordSet = new Set<string>(designCodes)
  if (fetchedTitle && fetchedTitle.length >= 4 && fetchedTitle.length <= 45) {
    keywordSet.add(fetchedTitle)
  }
  for (const w of words.slice(0, 8)) {
    keywordSet.add(w)
  }
  const extractedKeywords = Array.from(keywordSet).slice(0, 8)

  // Extract promo / discount note if mentioned
  const promoMatch = combinedText.match(/(\d{1,2}%\s*off[^\n.]*|free\s*delivery[^\n.]*|offer[^\n.]*)/i)
  const extractedPromoNotes = promoMatch ? promoMatch[1].trim() : null

  // Check duplicate/conflicting existing mappings
  const mappingsCol = await getBotCollection('adMappings')
  const existingMappings = cleanMongoDocs<BotAdProductMapping>(
    await mappingsCol.find({ isActive: true }).toArray()
  )
  let existingConflict: { id: string; name: string; primaryDesignCode: string } | null = null
  for (const m of existingMappings) {
    if (adId && m.adId && m.adId === adId) {
      existingConflict = { id: m.id, name: m.name, primaryDesignCode: m.primaryDesignCode }
      break
    }
    if (
      referralSourceUrl &&
      m.referralSourceUrl &&
      normalizeUrlForMatch(m.referralSourceUrl) === normalizeUrlForMatch(referralSourceUrl)
    ) {
      existingConflict = { id: m.id, name: m.name, primaryDesignCode: m.primaryDesignCode }
      break
    }
  }

  // Rank matching live CeyRaa products from MongoDB!
  const allProducts = await catalogService.listProducts()
  const scored = allProducts.map((p) => {
    let score = 0
    const pHay = `${p.name} ${p.code} ${p.categoryName} ${p.customCollection || ''} ${p.availableColors.join(' ')}`.toLowerCase()
    if (designCodes.includes(p.code.toUpperCase())) score += 50
    for (const kw of extractedKeywords) {
      if (pHay.includes(kw.toLowerCase())) score += 5
    }
    if (combinedText && combinedText.toLowerCase().includes(p.name.toLowerCase())) score += 25
    return { product: p, score }
  })

  const suggestedProducts = scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((s) => s.product)

  const suggestedName =
    fetchedTitle ||
    (adId ? `Meta Ad ${adId}` : referralSourceUrl ? `${platform} Post Mapping` : 'Post Ad Mapping')

  return {
    inputType,
    platform,
    adId,
    referralSourceUrl,
    suggestedName,
    fetchedTitle,
    fetchedDescription,
    extractedKeywords,
    extractedPromoNotes,
    existingConflict,
    suggestedProducts
  }
}
