import { cleanMongoDoc, cleanMongoDocs, getBotCollection } from '../lib/db'
import { decryptSecret } from '../lib/crypto'
import type {
  AiProvider,
  BotAdProductMapping,
  BotAiSettings,
  BotConversation,
  BotCustomer,
  BotKnowledgeBaseEntry,
  BotLead,
  BotMessage,
  FollowUpTrigger,
  LeadStatus,
  OrderDraft
} from '../types'
import { ALL_LEAD_STATUSES } from '../types'
import { catalogService, NormalizedProduct } from './catalog.service'
import {
  AdReferralContext,
  resolveAdProductMapping,
  ResolvedAdProductContext
} from './ad-mappings.service'
import { invokeLlmProvider, LlmInlineImage } from './llm.service'
import { whatsappClient } from './whatsapp.client'

export interface MediaAction {
  type: 'IMAGE' | 'SIZE_CHART' | 'VIDEO'
  url: string
  caption?: string
  designCode?: string
}

export interface AiAgentDecision {
  replyText: string
  shouldStaySilent: boolean
  silenceReason?: string
  detectedLanguage: string
  detectedIntent: string
  intentScore: number
  suggestedLeadStatus: LeadStatus
  extractedPreferences: {
    sizes: string[]
    colors: string[]
    interestedDesignCodes: string[]
  }
  mediaActions: MediaAction[]
  orderDraftUpdate: OrderDraft | null
  followupTrigger: FollowUpTrigger | null
  shouldEscalate: boolean
  escalationReason?: string
  confidence: number
  toolCalls: Array<{ tool: string; args: any; summary: string }>
  providerUsed: AiProvider
  modelUsed: string
  promptTokens: number
  completionTokens: number
  latencyMs: number
  groundedProducts: NormalizedProduct[]
  resolvedAdMapping?: {
    id: string
    name: string
    adId?: string | null
    primaryDesignCode: string
    primaryDesignName: string
    matchedBy: string
  } | null
}

function detectLanguage(text: string): string {
  if (/[\u0D80-\u0DFF]/.test(text)) return 'si'
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta'
  if (
    /\b(kiyada|keeyada|thiyenawada|tiyenawada|tynwada|tynwda|meke|eka|ganna|ewanna|kohomada|puluwanda|pata|size eka|gana|aluth|wena|twa|thawa|wlin|walin|one|ona|onna)\b/i.test(
      text
    )
  ) {
    return 'singlish'
  }
  return 'en'
}

function extractSizeTokens(text: string): string[] {
  const tokens = new Set<string>()
  const abbrev = text.match(/\b(XXS|XS|S|M|L|XL|XXL|2XL|3XL|FREE\s*SIZE)\b/gi) || []
  for (const m of abbrev) tokens.add(m.toUpperCase().replace(/\s+/g, ' '))
  if (/\bsmall\b/i.test(text)) tokens.add('S')
  if (/\bmedium\b/i.test(text)) tokens.add('M')
  if (/\blarge\b/i.test(text)) tokens.add('L')
  if (/\bextra\s*large\b/i.test(text)) tokens.add('XL')
  return Array.from(tokens)
}

function extractDesignCodes(text: string): string[] {
  const matches = text.match(/\b[A-Z]{2,5}\d{2,4}\b/gi) || []
  return Array.from(new Set(matches.map((m) => m.toUpperCase())))
}

function isSimpleGreetingOrCasual(text: string): boolean {
  const clean = text.trim().toLowerCase()
  if (clean.length <= 2) return true
  return /^(hi+|hello+|hey+|hii+|ayubowan|good\s*(morning|afternoon|evening|night)|kohomada|ok+|okay|thanks?|thank\s*you|thx|hmm+|හායි|ආයුබෝවන්|👋|🙏|👍|❤️)[\s!?.,]*$/i.test(
    clean
  )
}

function asksForNewDesigns(text: string): boolean {
  return /(new\s*(design|designs|arrival|arrivals|collection|stock|dress|dresses|items?)|latest\s*(design|designs|collection|dress|items?)|aluth\s*(design|designs|ewaa?|dress|frock))/i.test(
    text
  )
}

function asksForOtherColors(text: string): boolean {
  return /(wena\s*colou?rs?|twa\s*colou?rs?|thawa\s*colou?rs?|other\s*colou?rs?|more\s*colou?rs?|another\s*colou?r|available\s*colou?rs?|mona\s*pata|wena\s*pata)/i.test(
    text
  )
}

function detectCategoryQuery(text: string): string | null {
  const lower = text.toLowerCase()
  if (/\b(pant|pants|trouser|trousers|palazzo|jeans)\b/.test(lower)) return 'pant'
  if (/\b(short|shorts)\b/.test(lower)) return 'short'
  if (/\b(crop\s*top|crop)\b/.test(lower)) return 'crop'
  if (/\b(top|tops|blouse|blouses|shirt|shirts|t-?shirt)\b/.test(lower)) return 'top'
  if (/\b(dress|dresses|frock|frocks|maxi|midi|gown)\b/.test(lower)) return 'dress'
  if (/\b(skirt|skirts)\b/.test(lower)) return 'skirt'
  if (/\b(king|men|mens|gent|gents)\b/.test(lower)) return 'king'
  if (/\b(queen|women|womens|ladies)\b/.test(lower)) return 'queen'
  return null
}

function formatPrice(amount: number): string {
  return `LKR ${Number(amount || 0).toLocaleString('en-LK')}`
}

function buildProductCatalogSnapshot(products: NormalizedProduct[]): string {
  if (products.length === 0) {
    return 'NO PRODUCTS MATCHED YET. Do NOT invent or assume any dress!'
  }

  return products
    .map((p) => {
      const variantLines = p.variants
        .map((v) => {
          const sizesStr = v.sizes
            .map(
              (s) =>
                `${s.size}: ${s.quantity > 0 ? `${s.quantity} in stock` : 'OUT OF STOCK'} @ ${formatPrice(s.effectivePrice)}`
            )
            .join(', ')
          return `    - Color "${v.color}" (Total ${v.totalStock}): ${sizesStr}`
        })
        .join('\n')

      const offerLine = p.offer?.active
        ? `  OFFER ACTIVE: ${p.offer.discountPercentage}% OFF! Original ${formatPrice(p.offer.originalPrice)} -> Offer ${formatPrice(p.offer.offerPrice)}`
        : `  Price: ${formatPrice(p.minPrice)}${p.maxPrice > p.minPrice ? ` - ${formatPrice(p.maxPrice)}` : ''}`

      // Group images BY COLOR so NO color variant is ever cut off when a design has multiple photos per color!
      const imagesByColor = new Map<string, string[]>()
      for (const img of p.images) {
        const key = img.color || 'Default'
        const list = imagesByColor.get(key) || []
        if (list.length < 2) list.push(img.url) // up to 2 photos (e.g. front/back) per color
        imagesByColor.set(key, list)
      }
      // Ensure every variant color is represented (fallback to swatchUrl if gallery image missing)
      for (const v of p.variants) {
        if (!imagesByColor.has(v.color) && v.swatchUrl) {
          imagesByColor.set(v.color, [v.swatchUrl])
        }
      }
      const imageLines = Array.from(imagesByColor.entries())
        .map(([color, urls]) =>
          urls.map((u, idx) => `    - [Color: ${color}${idx === 0 ? ' - Main' : ' - View 2'}] ${u}`).join('\n')
        )
        .join('\n')

      return [
        `PRODUCT: ${p.name} (Code: ${p.code}, ID: ${p.id})`,
        `  Category: ${p.categoryName} (${p.categoryId}) | Collection: ${p.wardrobeType || ''} ${p.customCollection || ''}`.trim(),
        offerLine,
        `  Total Stock: ${p.totalStock}`,
        `  Variants & Real-time Stock:\n${variantLines || '    - No variant stock data'}`,
        p.sizeChartText ? `  Size Chart Text: ${p.sizeChartText}` : null,
        p.sizeChartImageUrl ? `  Size Chart Image URL: ${p.sizeChartImageUrl}` : null,
        p.mediaVideoUrl ? `  Product Video URL: ${p.mediaVideoUrl}` : null,
        imageLines ? `  Actual CeyRaa Product Image URLs (send matching color photos!):\n${imageLines}` : null
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n\n')
}

function collectAllowedMediaUrls(products: NormalizedProduct[]): Set<string> {
  const allowed = new Set<string>()
  for (const p of products) {
    for (const img of p.images) if (img.url) allowed.add(img.url)
    for (const v of p.variants) if (v.swatchUrl) allowed.add(v.swatchUrl)
    if (p.sizeChartImageUrl) allowed.add(p.sizeChartImageUrl)
    if (p.mediaVideoUrl) allowed.add(p.mediaVideoUrl)
  }
  return allowed
}

function safeParseJsonObject(raw: string): any | null {
  try {
    return JSON.parse(raw)
  } catch {
    const match = raw.match(/\{[\s\S]*\}/)
    if (match) {
      try {
        return JSON.parse(match[0])
      } catch {
        return null
      }
    }
    return null
  }
}

const VALID_TRIGGERS: FollowUpTrigger[] = [
  'NO_REPLY_AFTER_SIZE_CHART',
  'NO_REPLY_AFTER_PHOTOS',
  'INTERESTED_NO_ORDER',
  'INCOMPLETE_ORDER',
  'GENERAL_INACTIVITY',
  'CUSTOM'
]

export const aiSalesAgent = {
  async generateDecision(params: {
    latestUserMessage: string
    inboundImage?: LlmInlineImage | null
    repliedToContext?: { preview?: string | null; designCode?: string | null } | null
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>
    customerName?: string
    customerPhone?: string
    referral?: AdReferralContext | null
    adMappingId?: string | null
    interestedProductCodes?: string[]
    existingOrderDraft?: OrderDraft | null
    hadHumanReplyRecently?: boolean
  }): Promise<AiAgentDecision> {
    const started = Date.now()
    const toolCalls: Array<{ tool: string; args: any; summary: string }> = []

    const [settingsCol, kbCol, adMappingsCol] = await Promise.all([
      getBotCollection('aiSettings'),
      getBotCollection('kbEntries'),
      getBotCollection('adMappings')
    ])

    const [settings, kbEntries, policies] = await Promise.all([
      settingsCol.findOne({ id: 'default' }).then((d) => cleanMongoDoc<BotAiSettings>(d)),
      kbCol
        .find({ isActive: true })
        .limit(15)
        .toArray()
        .then((docs) => cleanMongoDocs<BotKnowledgeBaseEntry>(docs)),
      catalogService.getPolicies()
    ])

    let decryptedApiKey: string | null = null
    if (settings?.apiKeyEncrypted) {
      try {
        decryptedApiKey = decryptSecret(settings.apiKeyEncrypted)
      } catch {
        decryptedApiKey = null
      }
    }

    const provider: AiProvider = settings?.provider || 'GEMINI'
    const model = process.env.GEMINI_STRONG_MODEL || settings?.model || 'gemini-3-flash-preview'
    const language = detectLanguage(params.latestUserMessage)
    const lowerMsg = params.latestUserMessage.toLowerCase()
    const sizesMentioned = extractSizeTokens(params.latestUserMessage)
    const wantsNewDesigns = asksForNewDesigns(params.latestUserMessage)
    const wantsOtherColors = asksForOtherColors(params.latestUserMessage)
    const categoryQuery = detectCategoryQuery(params.latestUserMessage)
    const isCasualGreeting =
      isSimpleGreetingOrCasual(params.latestUserMessage) &&
      !params.inboundImage &&
      !params.repliedToContext?.preview

    // 1. Escalation keywords check
    const escalationKeywords = settings?.escalationKeywords || [
      'complaint',
      'refund',
      'damaged',
      'manager',
      'human',
      'agent'
    ]
    const matchedEscalation = escalationKeywords.find(
      (kw) => kw.trim() && lowerMsg.includes(kw.trim().toLowerCase())
    )

    // 2. Resolve Ad / Post Mapping
    let resolvedAd: ResolvedAdProductContext | null = null
    if (params.adMappingId) {
      const mapping = cleanMongoDoc<BotAdProductMapping>(
        await adMappingsCol.findOne({ id: params.adMappingId })
      )
      if (mapping) {
        const primaryProduct = await catalogService.getProductByIdOrCode(mapping.primaryDesignId)
        resolvedAd = { mapping, primaryProduct, secondaryProducts: [], matchedBy: 'adId' }
        toolCalls.push({
          tool: 'resolveAdProductMapping',
          args: { adMappingId: params.adMappingId },
          summary: `Mapped to ${mapping.name} -> ${mapping.primaryDesignCode}`
        })
      }
    } else {
      resolvedAd = await resolveAdProductMapping({
        ...(params.referral || {}),
        messageText: params.latestUserMessage
      })
      if (resolvedAd) {
        toolCalls.push({
          tool: 'resolveAdProductMapping',
          args: { matchedBy: resolvedAd.matchedBy },
          summary: `Matched "${resolvedAd.mapping.name}" by ${resolvedAd.matchedBy} -> ${resolvedAd.mapping.primaryDesignCode}`
        })
      }
    }

    const resolvedAdSummary = resolvedAd
      ? {
          id: resolvedAd.mapping.id,
          name: resolvedAd.mapping.name,
          adId: resolvedAd.mapping.adId,
          primaryDesignCode: resolvedAd.mapping.primaryDesignCode,
          primaryDesignName: resolvedAd.mapping.primaryDesignName,
          matchedBy: resolvedAd.matchedBy
        }
      : null

    // 3. Plain casual greeting with no ad & no image -> stay silent for human
    if (
      isCasualGreeting &&
      !resolvedAd &&
      !params.referral &&
      !params.inboundImage
    ) {
      return {
        replyText: '',
        shouldStaySilent: true,
        silenceReason: 'Plain greeting / casual message without ad mapping — left for human handling',
        detectedLanguage: language,
        detectedIntent: 'casual_greeting',
        intentScore: 10,
        suggestedLeadStatus: 'NEW_LEAD',
        extractedPreferences: { sizes: [], colors: [], interestedDesignCodes: [] },
        mediaActions: [],
        orderDraftUpdate: null,
        followupTrigger: null,
        shouldEscalate: false,
        confidence: 0.9,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'silence-guard',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts: [],
        resolvedAdMapping: null
      }
    }

    if (matchedEscalation) {
      return {
        replyText: '',
        shouldStaySilent: true,
        silenceReason: `Escalation keyword "${matchedEscalation}" — paused for human`,
        detectedLanguage: language,
        detectedIntent: 'human_escalation',
        intentScore: 40,
        suggestedLeadStatus: 'FOLLOW_UP_REQUIRED',
        extractedPreferences: { sizes: [], colors: [], interestedDesignCodes: [] },
        mediaActions: [],
        orderDraftUpdate: null,
        followupTrigger: null,
        shouldEscalate: true,
        escalationReason: `Customer mentioned "${matchedEscalation}"`,
        confidence: 0.95,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'escalation-guard',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts: [],
        resolvedAdMapping: resolvedAdSummary
      }
    }

    // 4. Load live CeyRaa products relevant to this exact turn
    const groundedMap = new Map<string, NormalizedProduct>()
    const addProduct = (p: NormalizedProduct | null | undefined) => {
      if (p && p.id) groundedMap.set(p.id, p)
    }

    // 4a. HIGHEST PRIORITY: If customer swiped-replied to a specific product message (e.g. DR003)!
    let repliedProduct: NormalizedProduct | null = null
    const repliedCodes = [
      ...(params.repliedToContext?.designCode ? [params.repliedToContext.designCode] : []),
      ...extractDesignCodes(params.repliedToContext?.preview || '')
    ]
    for (const rCode of Array.from(new Set(repliedCodes))) {
      const p = await catalogService.getProductByIdOrCode(rCode)
      if (p) {
        if (!repliedProduct) repliedProduct = p
        addProduct(p)
        toolCalls.push({
          tool: 'resolveQuotedReplyProduct',
          args: { code: rCode },
          summary: `Customer replied directly to ${p.name} (${p.code})`
        })
      }
    }

    if (resolvedAd?.primaryProduct) {
      addProduct(resolvedAd.primaryProduct)
      resolvedAd.secondaryProducts.forEach(addProduct)
    }

    // 4b. Design codes from current message, recent chat history (last 8 msgs), and lead's interested products
    const recentHistoryText = params.conversationHistory
      .slice(-8)
      .map((m) => m.content)
      .join(' ')
    const recentHistoryCodes = extractDesignCodes(recentHistoryText)
    const mentionedCodes = Array.from(
      new Set([
        ...extractDesignCodes(params.latestUserMessage),
        ...recentHistoryCodes,
        ...(params.interestedProductCodes || [])
      ])
    )
    for (const code of mentionedCodes.slice(0, 6)) {
      if (Array.from(groundedMap.values()).some((p) => p.code.toUpperCase() === code)) continue
      const stockRes = await catalogService.checkRealTimeStock({
        designIdOrCode: code,
        size: sizesMentioned[0]
      })
      if (stockRes.product) {
        addProduct(stockRes.product)
        toolCalls.push({
          tool: 'checkRealTimeStock',
          args: { code, size: sizesMentioned[0] },
          summary: `${stockRes.product.name} (${stockRes.product.code}) — ${stockRes.availableQuantity} in stock`
        })
        stockRes.alternatives?.forEach(addProduct)
      }
    }

    // 4c. Latest designs inquiry
    if (wantsNewDesigns) {
      const latest = await catalogService.getLatestProducts(3, true)
      latest.forEach(addProduct)
      toolCalls.push({
        tool: 'getLatestProducts',
        args: { limit: 3 },
        summary: `Fetched ${latest.length} latest in-stock CeyRaa designs`
      })
    }

    // 4d. Category or size inquiry (only search broad catalog if NOT replying to a single specific dress)
    if (!repliedProduct && (categoryQuery || sizesMentioned.length > 0)) {
      const matches = await catalogService.searchProducts({
        category:
          categoryQuery && !['king', 'queen'].includes(categoryQuery) ? categoryQuery : undefined,
        collection:
          categoryQuery && ['king', 'queen'].includes(categoryQuery) ? categoryQuery : undefined,
        size: sizesMentioned[0],
        inStockOnly: true,
        limit: 8
      })
      matches.forEach(addProduct)
      toolCalls.push({
        tool: 'searchProducts',
        args: { category: categoryQuery, size: sizesMentioned[0] },
        summary: `Found ${matches.length} matching in-stock designs`
      })
    }

    // 4e. VISUAL CATALOG MATCHING: When customer sends a photo/screenshot (e.g. saved from FB!),
    // fetch actual lightweight CeyRaa product thumbnails so Gemini Vision can compare them side-by-side!
    let referenceImages: LlmInlineImage[] = []
    let fullCatalogForVision = ''
    if (params.inboundImage) {
      const allDesigns = await catalogService.listProducts()
      const candidateDesigns = (
        categoryQuery
          ? [
              ...allDesigns.filter((p) =>
                `${p.name} ${p.categoryName}`.toLowerCase().includes(categoryQuery)
              ),
              ...allDesigns
            ]
          : allDesigns
      )
        .filter((p, idx, arr) => arr.findIndex((x) => x.id === p.id) === idx)
        .slice(0, 12)

      candidateDesigns.forEach(addProduct)

      // Fetch up to 10 lightweight Cloudinary thumbnails in parallel (~300px wide) for real visual matching!
      const thumbPromises = candidateDesigns
        .filter((p) => p.images[0]?.url)
        .slice(0, 10)
        .map(async (p) => {
          const img = await whatsappClient.fetchImageAsBase64(p.images[0].url)
          if (!img) return null
          return {
            base64: img.base64,
            mimeType: img.mimeType,
            label: `CEYRAA CATALOG ITEM [${p.code}] "${p.name}" (${p.categoryName}, ${formatPrice(p.minPrice)}, colors: ${p.availableColors.join(', ')})`
          } as LlmInlineImage
        })

      referenceImages = (await Promise.all(thumbPromises)).filter(Boolean) as LlmInlineImage[]
      toolCalls.push({
        tool: 'visualCatalogMatch',
        args: { comparedThumbnails: referenceImages.length, totalCatalog: allDesigns.length },
        summary: `Sent customer photo + ${referenceImages.length} real CeyRaa thumbnails to Gemini Vision`
      })

      fullCatalogForVision = allDesigns
        .slice(0, 40)
        .map(
          (p) =>
            `- ${p.code}: "${p.name}" (${p.categoryName}) | Colors: ${p.availableColors.join(', ')} | In-stock sizes: ${p.inStockSizes.join(', ')} | Price: ${formatPrice(p.minPrice)}`
        )
        .join('\n')
    }

    const groundedProducts = Array.from(groundedMap.values())
    const allowedMediaUrls = collectAllowedMediaUrls(groundedProducts)

    // 5. Build production prompt for Gemini 3 Flash
    const kbContext = kbEntries.map((k) => `[${k.category}] ${k.title}: ${k.content}`).join('\n')
    const adContext = resolvedAd
      ? `MAPPED AD / POST PRODUCT:
- Mapping: ${resolvedAd.mapping.name} (Matched by ${resolvedAd.matchedBy})
- Primary Product: ${resolvedAd.mapping.primaryDesignName} (${resolvedAd.mapping.primaryDesignCode})`
      : 'NO AD MAPPING MATCHED.'

    const repliedContextBlock = params.repliedToContext?.preview
      ? `QUOTED REPLY CONTEXT (IMPORTANT! Customer swiped-replied directly to this earlier message):
- Quoted Message: "${params.repliedToContext.preview}"
${repliedProduct ? `- EXACT TARGET PRODUCT: ${repliedProduct.name} (${repliedProduct.code}) — Answer specifically about THIS product!` : ''}`
      : 'Customer did NOT quote/reply to a specific earlier message.'

    const systemPrompt = `${settings?.systemPrompt || 'You are the CeyRaa WhatsApp AI sales representative.'}

SINGLISH / SRI LANKAN FASHION SHORTHAND GUIDE:
- "small" / "S" = Size S, "medium" = M, "large" = L, "xxl" = XXL
- "4k" / "2k" / "3k" = 4 pieces / 2 pieces / 3 pieces ("Small wlin 4k one.. tynwada" = "Need 4 pieces in Small, available?")
- "wlin" / "walin" = from / in; "one" / "ona" = want / need; "tynwada" / "thiyenawada" / "tynwda" = is it available?
- "wena colors?" / "twa colors tynwda" / "wena pata" = do you have other colors?
- "me top eka kiyada" / "meke gana" = how much is this top/dress?

STRICT PRODUCTION RULES:
1. CLARIFY INSTEAD OF SILENCE WHEN MULTIPLE DRESSES WERE JUST SHOWN:
   - If the customer asks a real buying/stock/size/quantity question (e.g. "Small wlin 4k one.. tynwada" or "M size thiyenawada") right after multiple products were shown in chat AND they didn't specify which design -> DO NOT stay silent!
   - Warmly ask a short clarifying question in their language listing the recently shown designs by name & code (e.g. "Sure dear! Mona design ekenda Small size 4k balanne — Keyhole Mandarin-Collar Top (ET001) da, Button-Front Collared Mini Dress (DR003) da? Photo ekata reply karanna hari code eka ewanna, mama danma stock balala kiyannam!").
2. OTHER COLORS REQUESTS ("Wena colors?", "Meke twa colors tynwda"):
   - Check EVERY color variant of the target product in LIVE CEYRAA INVENTORY — NEVER skip any color!
   - List ALL available colors (total count & every color name with its in-stock sizes).
   - ALWAYS include 1 Main image URL per color from "Actual CeyRaa Product Image URLs" in "mediaActions" for EVERY color (e.g. if 4 colors exist, include all 4 colors' Main photos — do not send 3 photos of the same color and skip another!).
   - NEVER say robotic system phrases like "Quoted message eke thiyena" — speak naturally like a boutique stylist ("Keyhole Mandarin-Collar Top (ET001) eke...").
3. CUSTOMER PHOTO / SCREENSHOT MATCHING:
   - You are given the customer's photo AND labeled real CEYRAA CATALOG ITEM reference thumbnails.
   - Visually compare garment silhouette, neckline, buttons, sleeves, pattern, fabric, and color!
   - If it clearly matches one of the CEYRAA CATALOG ITEM thumbnails, identify it by exact Name & Code, share its exact price, available colors, in-stock sizes, and answer their question (and send other color photos if they asked for colors)!
   - ONLY set "shouldStaySilent": true if the photo genuinely does NOT match any CeyRaa item or is too blurry/ambiguous.
4. QUOTED REPLIES:
   - If QUOTED REPLY CONTEXT names an EXACT TARGET PRODUCT, answer ONLY about that exact product!
5. HUMAN CONTINUATION:
   - Continue smoothly from any "[Human Agent]:" messages in history. Never repeat earlier intros.
6. WHEN TO STAY SILENT ("shouldStaySilent": true):
   - ONLY stay silent when: (a) pure casual/unrelated chat, (b) customer photo doesn't match any CeyRaa product, or (c) question requires info not in inventory/policies (e.g., custom tailoring, dispute, refund).
7. ACCURATE INTENT SCORING:
   - Plain greeting / accidental click: 10 (NEW_LEAD)
   - New designs / browsing: 30-40 (INTERESTED)
   - Asking specific price, colors, stock, quantity (e.g. "4k one"): 60-75 (INTERESTED / QUALIFIED)
   - Ready to order / sharing delivery details: 85-95 (QUALIFIED / ORDER_PENDING)

BRAND: ${settings?.brandName || 'CeyRaa'} | TONE: ${settings?.responseTone || 'friendly-professional'}
CUSTOMER: ${params.customerName || 'Unknown'} (${params.customerPhone || 'Unknown'}) | LANGUAGE: ${language}
DELIVERY POLICY: ${policies.deliveryPolicy} (Default Delivery Cost: LKR ${policies.defaultDeliveryCost})
RETURN POLICY: ${policies.returnPolicy}

KNOWLEDGE BASE:
${kbContext || 'None'}

${adContext}

${repliedContextBlock}

LIVE CEYRAA INVENTORY (SINGLE SOURCE OF TRUTH — NEVER INVENT PRICES, STOCK, OR IMAGE URLS):
${buildProductCatalogSnapshot(groundedProducts)}
${fullCatalogForVision ? `\nFULL CATALOG DIRECTORY:\n${fullCatalogForVision}` : ''}

EXISTING ORDER DRAFT:
${params.existingOrderDraft ? JSON.stringify(params.existingOrderDraft) : 'None'}

Return ONLY valid JSON:
{
  "shouldStaySilent": false,
  "silenceReason": null,
  "replyText": "Exact, warm, concise WhatsApp reply in customer's language (empty string if shouldStaySilent is true).",
  "detectedLanguage": "en | si | singlish | ta",
  "detectedIntent": "clarify_product | color_check | size_stock_check | photo_match | new_designs | product_inquiry | price_inquiry | delivery_policy | order_intent | unclear_needs_human",
  "intentScore": 10,
  "suggestedLeadStatus": "NEW_LEAD | INTERESTED | QUALIFIED | CONSIDERING | FOLLOW_UP_REQUIRED | ORDER_PENDING | LOST",
  "extractedPreferences": { "sizes": [], "colors": [], "interestedDesignCodes": [] },
  "mediaActions": [{ "type": "IMAGE | SIZE_CHART | VIDEO", "url": "EXACT URL from LIVE CEYRAA INVENTORY above", "caption": "Product Name (CODE) - Color", "designCode": "CODE" }],
  "orderDraftUpdate": null or { "customerName": "", "phone1": "", "phone2": "", "deliveryAddress": "", "notes": "", "designId": "", "designCode": "", "designName": "", "categoryId": "", "categoryName": "", "color": "", "size": "", "quantity": 1, "unitPrice": 0, "readyToSubmit": false },
  "followupTrigger": null | "NO_REPLY_AFTER_SIZE_CHART" | "NO_REPLY_AFTER_PHOTOS" | "INTERESTED_NO_ORDER" | "INCOMPLETE_ORDER",
  "shouldEscalate": false,
  "escalationReason": null,
  "confidence": 0.9
}`

    const llmRes = await invokeLlmProvider({
      provider,
      model,
      apiKey: decryptedApiKey,
      temperature: settings?.temperature ?? 0.3,
      maxTokens: Math.max(2048, settings?.maxTokens ?? 2048),
      systemPrompt,
      messages: [
        ...params.conversationHistory.slice(-14),
        {
          role: 'user',
          content: params.latestUserMessage,
          image: params.inboundImage || null,
          referenceImages
        }
      ]
    })

    if (llmRes?.rawText) {
      const parsed = safeParseJsonObject(llmRes.rawText)
      if (parsed && typeof parsed === 'object') {
        const confidence = Number(parsed.confidence ?? 0.8)
        const shouldStaySilent =
          Boolean(parsed.shouldStaySilent) ||
          !parsed.replyText ||
          !String(parsed.replyText).trim() ||
          confidence < 0.6

        const safeMedia: MediaAction[] =
          !shouldStaySilent && Array.isArray(parsed.mediaActions)
            ? parsed.mediaActions
                .filter((m: any) => m && typeof m.url === 'string' && allowedMediaUrls.has(m.url))
                .slice(0, 6)
            : []

        // Guarantee 1 photo PER COLOR is attached if customer asked for colors on a known product!
        if (!shouldStaySilent && wantsOtherColors && safeMedia.length === 0) {
          const targetProd =
            repliedProduct ||
            groundedProducts.find((p) =>
              (parsed.extractedPreferences?.interestedDesignCodes || []).includes(p.code)
            )
          if (targetProd) {
            const seenColors = new Set<string>()
            for (const img of targetProd.images) {
              const cKey = img.color.toLowerCase()
              if (seenColors.has(cKey)) continue
              seenColors.add(cKey)
              safeMedia.push({
                type: 'IMAGE',
                url: img.url,
                caption: `${targetProd.name} (${targetProd.code}) - ${img.color}`,
                designCode: targetProd.code
              })
            }
          }
        }

        const suggestedStatus: LeadStatus = ALL_LEAD_STATUSES.includes(parsed.suggestedLeadStatus)
          ? parsed.suggestedLeadStatus
          : shouldStaySilent
            ? 'NEW_LEAD'
            : 'INTERESTED'

        const followupTrigger: FollowUpTrigger | null =
          !shouldStaySilent && VALID_TRIGGERS.includes(parsed.followupTrigger)
            ? parsed.followupTrigger
            : null

        return {
          replyText: shouldStaySilent ? '' : String(parsed.replyText).trim(),
          shouldStaySilent,
          silenceReason: shouldStaySilent
            ? parsed.silenceReason || `Low confidence (${confidence.toFixed(2)}) — awaiting human`
            : undefined,
          detectedLanguage: parsed.detectedLanguage || language,
          detectedIntent: parsed.detectedIntent || 'unclear_needs_human',
          intentScore: Math.max(
            0,
            Math.min(100, Number(parsed.intentScore ?? (shouldStaySilent ? 15 : 45)))
          ),
          suggestedLeadStatus: suggestedStatus,
          extractedPreferences: {
            sizes: Array.isArray(parsed.extractedPreferences?.sizes)
              ? parsed.extractedPreferences.sizes
              : sizesMentioned,
            colors: Array.isArray(parsed.extractedPreferences?.colors)
              ? parsed.extractedPreferences.colors
              : [],
            interestedDesignCodes: Array.isArray(
              parsed.extractedPreferences?.interestedDesignCodes
            )
              ? parsed.extractedPreferences.interestedDesignCodes
              : repliedProduct
                ? [repliedProduct.code]
                : []
          },
          mediaActions: safeMedia,
          orderDraftUpdate: shouldStaySilent ? null : parsed.orderDraftUpdate || null,
          followupTrigger,
          shouldEscalate: Boolean(parsed.shouldEscalate),
          escalationReason: parsed.escalationReason || undefined,
          confidence,
          toolCalls,
          providerUsed: llmRes.providerUsed,
          modelUsed: llmRes.modelUsed,
          promptTokens: llmRes.promptTokens,
          completionTokens: llmRes.completionTokens,
          latencyMs: Date.now() - started,
          groundedProducts,
          resolvedAdMapping: resolvedAdSummary
        }
      }
    }

    // 6. SMART FALLBACK (if LLM API temporarily unreachable)
    // 6a. Quoted reply asking for other colors ("Wena colors?") -> send all color photos!
    if (repliedProduct && wantsOtherColors) {
      const colorLines = repliedProduct.variants
        .map(
          (v) =>
            `• *${v.color}*: ${v.sizes
              .filter((s) => s.quantity > 0)
              .map((s) => `${s.size} (${s.quantity} left)`)
              .join(', ') || 'Out of stock'}`
        )
        .join('\n')
      return {
        replyText: `*${repliedProduct.name}* (${repliedProduct.code}) available colours menna:\n\n${colorLines}\n\nPrice: *${formatPrice(repliedProduct.minPrice)}*`,
        shouldStaySilent: false,
        detectedLanguage: language,
        detectedIntent: 'color_check',
        intentScore: 60,
        suggestedLeadStatus: 'INTERESTED',
        extractedPreferences: {
          sizes: sizesMentioned,
          colors: [],
          interestedDesignCodes: [repliedProduct.code]
        },
        mediaActions: repliedProduct.images.slice(0, 4).map((img) => ({
          type: 'IMAGE',
          url: img.url,
          caption: `${repliedProduct.name} (${repliedProduct.code}) - ${img.color}`,
          designCode: repliedProduct.code
        })),
        orderDraftUpdate: null,
        followupTrigger: 'NO_REPLY_AFTER_PHOTOS',
        shouldEscalate: false,
        confidence: 0.9,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'grounded-catalog-fallback',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts,
        resolvedAdMapping: resolvedAdSummary
      }
    }

    // 6b. Customer asked size/quantity after multiple products shown -> clarify which dress!
    if (
      !repliedProduct &&
      (sizesMentioned.length > 0 || /\b\d+k?\b/.test(lowerMsg)) &&
      recentHistoryCodes.length >= 2 &&
      groundedProducts.length >= 2
    ) {
      const choices = groundedProducts
        .filter((p) => recentHistoryCodes.includes(p.code.toUpperCase()))
        .slice(0, 3)
        .map((p) => `• *${p.name}* (${p.code})`)
        .join('\n')
      return {
        replyText: `Sure dear! Mona design ekenda balanne?\n\n${choices}\n\nPhoto ekata reply karanna hari code eka ewanna, mama danma live stock check karala kiyannam!`,
        shouldStaySilent: false,
        detectedLanguage: language,
        detectedIntent: 'clarify_product',
        intentScore: 60,
        suggestedLeadStatus: 'INTERESTED',
        extractedPreferences: { sizes: sizesMentioned, colors: [], interestedDesignCodes: [] },
        mediaActions: [],
        orderDraftUpdate: null,
        followupTrigger: null,
        shouldEscalate: false,
        confidence: 0.85,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'grounded-catalog-fallback',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts,
        resolvedAdMapping: resolvedAdSummary
      }
    }

    if (wantsNewDesigns && groundedProducts.length > 0) {
      const latest3 = groundedProducts.slice(0, 3)
      const listText = latest3
        .map(
          (p, i) =>
            `${i + 1}. *${p.name}* (${p.code}) — ${formatPrice(p.minPrice)}\n   Colours: ${p.availableColors.join(', ')} | Sizes: ${p.inStockSizes.join(', ')}`
        )
        .join('\n')
      return {
        replyText: `Here are our latest ${latest3.length} CeyRaa arrivals:\n\n${listText}\n\nLet me know which one you'd like to see more photos or check a size for!`,
        shouldStaySilent: false,
        detectedLanguage: language,
        detectedIntent: 'new_designs',
        intentScore: 35,
        suggestedLeadStatus: 'INTERESTED',
        extractedPreferences: { sizes: sizesMentioned, colors: [], interestedDesignCodes: [] },
        mediaActions: latest3
          .filter((p) => p.images[0]?.url)
          .map((p) => ({
            type: 'IMAGE' as const,
            url: p.images[0].url,
            caption: `${p.name} (${p.code}) - ${formatPrice(p.minPrice)}`,
            designCode: p.code
          })),
        orderDraftUpdate: null,
        followupTrigger: 'NO_REPLY_AFTER_PHOTOS',
        shouldEscalate: false,
        confidence: 0.85,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'grounded-catalog-fallback',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts,
        resolvedAdMapping: resolvedAdSummary
      }
    }

    return {
      replyText: '',
      shouldStaySilent: true,
      silenceReason: 'No high-confidence exact answer available — held for human reply',
      detectedLanguage: language,
      detectedIntent: 'unclear_needs_human',
      intentScore: sizesMentioned.length > 0 || categoryQuery ? 45 : 15,
      suggestedLeadStatus: sizesMentioned.length > 0 || categoryQuery ? 'INTERESTED' : 'NEW_LEAD',
      extractedPreferences: { sizes: sizesMentioned, colors: [], interestedDesignCodes: [] },
      mediaActions: [],
      orderDraftUpdate: null,
      followupTrigger: null,
      shouldEscalate: false,
      confidence: 0.3,
      toolCalls,
      providerUsed: 'MOCK',
      modelUsed: 'silence-guard',
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: Date.now() - started,
      groundedProducts,
      resolvedAdMapping: resolvedAdSummary
    }
  },

  async generateReplySuggestion(conversationId: string): Promise<AiAgentDecision> {
    const [convsCol, customersCol, leadsCol, msgsCol] = await Promise.all([
      getBotCollection('conversations'),
      getBotCollection('customers'),
      getBotCollection('leads'),
      getBotCollection('messages')
    ])

    const conversation = cleanMongoDoc<BotConversation>(
      await convsCol.findOne({ id: conversationId })
    )
    if (!conversation) throw new Error('Conversation not found')

    const [customer, lead, messages] = await Promise.all([
      customersCol
        .findOne({ id: conversation.customerId })
        .then((d) => cleanMongoDoc<BotCustomer>(d)),
      conversation.leadId
        ? leadsCol.findOne({ id: conversation.leadId }).then((d) => cleanMongoDoc<BotLead>(d))
        : Promise.resolve(null),
      msgsCol
        .find({ conversationId })
        .sort({ sequenceNumber: 1, createdAt: 1 })
        .limit(20)
        .toArray()
        .then((docs) => cleanMongoDocs<BotMessage>(docs))
    ])

    const lastInbound = [...messages].reverse().find((m) => m.direction === 'INBOUND')
    const latestUserMessage = lastInbound?.content || ''
    const history = messages
      .filter((m) => m.id !== lastInbound?.id && m.content)
      .map((m) => ({
        role: m.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const),
        content:
          m.direction === 'OUTBOUND' && m.senderType === 'HUMAN'
            ? `[Human Agent]: ${m.content}`
            : m.content || ''
      }))

    let inboundImage: LlmInlineImage | null = null
    const recentImgMsg = [...messages]
      .reverse()
      .find((m) => m.direction === 'INBOUND' && m.messageType === 'IMAGE' && m.mediaUrl)
    if (recentImgMsg?.mediaUrl) {
      inboundImage = await whatsappClient.fetchImageAsBase64(recentImgMsg.mediaUrl)
    }

    return this.generateDecision({
      latestUserMessage,
      inboundImage,
      repliedToContext: lastInbound?.replyToPreview
        ? { preview: lastInbound.replyToPreview, designCode: lastInbound.replyToDesignCode }
        : null,
      conversationHistory: history,
      customerName: customer?.name || customer?.profileName || undefined,
      customerPhone: customer?.phone,
      adMappingId: lead?.adMappingId || null,
      referral: lead?.adId
        ? {
            adId: lead.adId,
            campaignId: lead.campaignId,
            referralSourceUrl: lead.referralSourceUrl,
            referralHeadline: lead.referralHeadline,
            referralBody: lead.referralBody
          }
        : null,
      interestedProductCodes: (lead?.interestedProducts || []).map((p) => p.code).filter(Boolean),
      existingOrderDraft: conversation.pendingOrderDraft || null
    })
  }
}
