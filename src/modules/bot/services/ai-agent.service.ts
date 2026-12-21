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
    /\b(kiyada|keeyada|thiyenawada|tiyenawada|meke|eka|ganna|ewanna|kohomada|puluwanda|pata|size eka|gana|aluth)\b/i.test(
      text
    )
  ) {
    return 'singlish'
  }
  return 'en'
}

function extractSizeTokens(text: string): string[] {
  const matches = text.match(/\b(XXS|XS|S|M|L|XL|XXL|2XL|3XL|FREE\s*SIZE)\b/gi) || []
  return Array.from(new Set(matches.map((m) => m.toUpperCase().replace(/\s+/g, ' '))))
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

      const imageLines = p.images
        .slice(0, 6)
        .map((img) => `    - [${img.color}] ${img.url}`)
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
        imageLines ? `  Actual CeyRaa Product Image URLs:\n${imageLines}` : null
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
    const categoryQuery = detectCategoryQuery(params.latestUserMessage)
    const isCasualGreeting = isSimpleGreetingOrCasual(params.latestUserMessage) && !params.inboundImage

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

    // 2. Resolve Ad / Post Mapping (includes ended ads & pre-filled text!)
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

    // 3. HUMAN-FIRST GATE: If it's a plain casual "Hi" / "Thanks" / accidental click with NO ad mapping & NO history/image, stay silent for human!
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

    // 4. Escalation -> Stay silent or hand over cleanly for human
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

    // 5. Query ONLY relevant live CeyRaa inventory (NEVER blindly attach random products on unmapped chats!)
    const groundedMap = new Map<string, NormalizedProduct>()
    const addProduct = (p: NormalizedProduct | null | undefined) => {
      if (p && p.id) groundedMap.set(p.id, p)
    }

    if (resolvedAd?.primaryProduct) {
      addProduct(resolvedAd.primaryProduct)
      resolvedAd.secondaryProducts.forEach(addProduct)
    }

    // Explicit design codes mentioned now or earlier in thread
    const mentionedCodes = [
      ...extractDesignCodes(params.latestUserMessage),
      ...(params.interestedProductCodes || [])
    ]
    for (const code of Array.from(new Set(mentionedCodes)).slice(0, 3)) {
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

    // Customer asked for new/latest designs ("new designs", "latest 3 options")
    if (wantsNewDesigns) {
      const latest = await catalogService.getLatestProducts(3, true)
      latest.forEach(addProduct)
      toolCalls.push({
        tool: 'getLatestProducts',
        args: { limit: 3 },
        summary: `Fetched ${latest.length} latest in-stock CeyRaa designs`
      })
    }

    // Customer asked for a category (pants, tops, dresses, shorts, etc.) or specific size ("mine is XXL")
    if (categoryQuery || sizesMentioned.length > 0) {
      const matches = await catalogService.searchProducts({
        category: categoryQuery && !['king', 'queen'].includes(categoryQuery) ? categoryQuery : undefined,
        collection: categoryQuery && ['king', 'queen'].includes(categoryQuery) ? categoryQuery : undefined,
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

    // Customer sent a screenshot/photo -> load compact catalog so Gemini Vision can identify it!
    let fullCatalogForVision = ''
    if (params.inboundImage) {
      const allDesigns = await catalogService.listProducts()
      toolCalls.push({
        tool: 'visionCatalogLookup',
        args: { catalogCount: allDesigns.length },
        summary: `Loaded ${allDesigns.length} CeyRaa designs for Gemini Vision matching`
      })
      allDesigns.slice(0, 12).forEach(addProduct)
      fullCatalogForVision = allDesigns
        .slice(0, 40)
        .map(
          (p) =>
            `- ${p.code}: "${p.name}" (${p.categoryName}) | Colors: ${p.availableColors.join(', ')} | In-stock sizes: ${p.inStockSizes.join(', ')} | Price: ${formatPrice(p.minPrice)}`
        )
        .join('\n')
    }

    // Keyword search if customer asked about something specific not yet matched
    if (groundedMap.size === 0 && !isCasualGreeting) {
      const searchWords = params.latestUserMessage
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(
          (w) =>
            w.length >= 3 &&
            ![
              'the', 'and', 'for', 'this', 'that', 'have', 'price', 'size', 'please',
              'want', 'order', 'kiyada', 'thiyenawada', 'what', 'can', 'you', 'send',
              'real', 'photo', 'photos', 'color', 'colour', 'another', 'other', 'mine'
            ].includes(w.toLowerCase())
        )
      if (searchWords.length > 0) {
        const found = await catalogService.searchProducts({
          query: searchWords.slice(0, 3).join(' '),
          limit: 5
        })
        if (found.length > 0) {
          found.forEach(addProduct)
          toolCalls.push({
            tool: 'searchProducts',
            args: { query: searchWords.slice(0, 3).join(' ') },
            summary: `Found ${found.length} matching designs`
          })
        }
      }
    }

    const groundedProducts = Array.from(groundedMap.values())
    const allowedMediaUrls = collectAllowedMediaUrls(groundedProducts)

    // 6. Call Gemini (Dual-Model Strong -> Free fallback, with Vision image if provided!)
    const kbContext = kbEntries.map((k) => `[${k.category}] ${k.title}: ${k.content}`).join('\n')
    const adContext = resolvedAd
      ? `MAPPED AD / POST PRODUCT (Customer clicked this Ad/Post):
- Mapping: ${resolvedAd.mapping.name} (Matched by ${resolvedAd.matchedBy})
- Primary Product: ${resolvedAd.mapping.primaryDesignName} (${resolvedAd.mapping.primaryDesignCode}, ID: ${resolvedAd.mapping.primaryDesignId})
${resolvedAd.mapping.customGreeting ? `- Opening Pitch: ${resolvedAd.mapping.customGreeting}` : ''}
${resolvedAd.mapping.promoNotes ? `- Promo Notes: ${resolvedAd.mapping.promoNotes}` : ''}`
      : 'NO AD MAPPING MATCHED. Do NOT assume the customer clicked any ad or dress.'

    const systemPrompt = `${settings?.systemPrompt || 'You are the CeyRaa WhatsApp AI sales representative.'}

STRICT PRODUCTION RULES (CRITICAL — REAL CUSTOMERS!):
1. ANSWER ONLY THE SPECIFIC QUESTION ASKED NOW. Never repeat an earlier ad/product intro if you already sent it in conversation history!
2. IF YOU DO NOT KNOW THE EXACT ANSWER from the LIVE CEYRAA INVENTORY or STORE POLICIES below, OR if the customer's question/screenshot is ambiguous, personal, or casual/unrelated → SET "shouldStaySilent": true and "replyText": "". A human team member will reply. NEVER give a generic, vague, or guessed answer!
3. If a human agent already replied earlier in the history (marked "[Human Agent]:"), continue naturally from what they said. Do NOT contradict or repeat them.
4. If the customer asks for "new designs" / "latest", list ONLY the latest designs provided in LIVE CEYRAA INVENTORY (up to 3) with their exact prices, sizes, and actual image URLs.
5. If the customer states their size (e.g. "mine is XXL") or asks for another color/dress/pant/top, check the exact sizes/colors in LIVE CEYRAA INVENTORY and reply with exact in-stock truth (or politely say that size is out of stock and show only truly in-stock alternatives).
6. If the customer sent a photo/screenshot, compare it against the catalog. If you are NOT genuinely confident which CeyRaa product it is, set "shouldStaySilent": true so a human answers.
7. ACCURATE INTENT SCORING:
   - Plain greeting / accidental click / vague chat: intentScore = 10, suggestedLeadStatus = "NEW_LEAD"
   - General browsing / asking new designs: intentScore = 30-40, suggestedLeadStatus = "INTERESTED"
   - Asking specific product price, size, color, real photos: intentScore = 55-65, suggestedLeadStatus = "INTERESTED" or "CONSIDERING"
   - Confirming order / giving delivery details: intentScore = 85-95, suggestedLeadStatus = "QUALIFIED" or "ORDER_PENDING"

BRAND: ${settings?.brandName || 'CeyRaa'} | TONE: ${settings?.responseTone || 'friendly-professional'}
CUSTOMER: ${params.customerName || 'Unknown'} (${params.customerPhone || 'Unknown'}) | LANGUAGE: ${language}
DELIVERY POLICY: ${policies.deliveryPolicy} (Default Delivery Cost: LKR ${policies.defaultDeliveryCost})
RETURN POLICY: ${policies.returnPolicy}

KNOWLEDGE BASE:
${kbContext || 'None'}

${adContext}

LIVE CEYRAA INVENTORY (SINGLE SOURCE OF TRUTH — NEVER INVENT PRICES, STOCK, OR IMAGE URLS):
${buildProductCatalogSnapshot(groundedProducts)}
${fullCatalogForVision ? `\nFULL CATALOG DIRECTORY (FOR PHOTO/SCREENSHOT IDENTIFICATION):\n${fullCatalogForVision}` : ''}

EXISTING ORDER DRAFT:
${params.existingOrderDraft ? JSON.stringify(params.existingOrderDraft) : 'None'}

Return ONLY valid JSON:
{
  "shouldStaySilent": false,
  "silenceReason": null,
  "replyText": "Exact, specific, concise WhatsApp reply (empty string if shouldStaySilent is true).",
  "detectedLanguage": "en | si | singlish | ta",
  "detectedIntent": "casual_greeting | new_designs | product_inquiry | price_inquiry | size_check | color_check | photo_request | delivery_policy | order_intent | objection | unclear_needs_human",
  "intentScore": 10,
  "suggestedLeadStatus": "NEW_LEAD | INTERESTED | QUALIFIED | CONSIDERING | FOLLOW_UP_REQUIRED | ORDER_PENDING | LOST",
  "extractedPreferences": { "sizes": [], "colors": [], "interestedDesignCodes": [] },
  "mediaActions": [{ "type": "IMAGE | SIZE_CHART | VIDEO", "url": "EXACT URL from LIVE CEYRAA INVENTORY above", "caption": "short caption", "designCode": "CODE" }],
  "orderDraftUpdate": null or { "customerName": "", "phone1": "", "phone2": "", "deliveryAddress": "", "notes": "", "designId": "", "designCode": "", "designName": "", "categoryId": "", "categoryName": "", "color": "", "size": "", "quantity": 1, "unitPrice": 0, "readyToSubmit": false },
  "followupTrigger": null | "NO_REPLY_AFTER_SIZE_CHART" | "NO_REPLY_AFTER_PHOTOS" | "INTERESTED_NO_ORDER" | "INCOMPLETE_ORDER",
  "shouldEscalate": false,
  "escalationReason": null,
  "confidence": 0.0
}`

    const llmRes = await invokeLlmProvider({
      provider,
      model,
      apiKey: decryptedApiKey,
      temperature: settings?.temperature ?? 0.3,
      maxTokens: settings?.maxTokens ?? 800,
      systemPrompt,
      messages: [
        ...params.conversationHistory.slice(-14),
        {
          role: 'user',
          content: params.latestUserMessage,
          image: params.inboundImage || null
        }
      ]
    })

    if (llmRes?.rawText) {
      const parsed = safeParseJsonObject(llmRes.rawText)
      if (parsed && typeof parsed === 'object') {
        const confidence = Number(parsed.confidence ?? 0.75)
        const shouldStaySilent =
          Boolean(parsed.shouldStaySilent) ||
          !parsed.replyText ||
          !String(parsed.replyText).trim() ||
          confidence < 0.65

        const safeMedia: MediaAction[] =
          !shouldStaySilent && Array.isArray(parsed.mediaActions)
            ? parsed.mediaActions
                .filter((m: any) => m && typeof m.url === 'string' && allowedMediaUrls.has(m.url))
                .slice(0, 4)
            : []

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
          intentScore: Math.max(0, Math.min(100, Number(parsed.intentScore ?? (shouldStaySilent ? 15 : 40)))),
          suggestedLeadStatus: suggestedStatus,
          extractedPreferences: {
            sizes: Array.isArray(parsed.extractedPreferences?.sizes)
              ? parsed.extractedPreferences.sizes
              : sizesMentioned,
            colors: Array.isArray(parsed.extractedPreferences?.colors)
              ? parsed.extractedPreferences.colors
              : [],
            interestedDesignCodes: Array.isArray(parsed.extractedPreferences?.interestedDesignCodes)
              ? parsed.extractedPreferences.interestedDesignCodes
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

    // 7. STRICT NO-KEY / FALLBACK ENGINE (Never hallucinates, stays silent when unsure!)
    // Only reply in fallback mode when we have 100% concrete catalog facts for a specific request:
    //   (a) Mapped Ad click first contact, (b) "new designs" request, (c) explicit delivery policy, or (d) exact matched product + specific question
    const asksDelivery = /(delivery|cod|courier|return|exchange|shipping)/i.test(lowerMsg)
    const primaryProduct = resolvedAd?.primaryProduct || (mentionedCodes.length > 0 ? groundedProducts[0] : null)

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

    if (asksDelivery && !primaryProduct) {
      return {
        replyText: `Delivery: ${policies.deliveryPolicy}\nReturns/Exchange: ${policies.returnPolicy}`,
        shouldStaySilent: false,
        detectedLanguage: language,
        detectedIntent: 'delivery_policy',
        intentScore: 45,
        suggestedLeadStatus: 'INTERESTED',
        extractedPreferences: { sizes: sizesMentioned, colors: [], interestedDesignCodes: [] },
        mediaActions: [],
        orderDraftUpdate: null,
        followupTrigger: null,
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

    if (primaryProduct && params.conversationHistory.length === 0) {
      const priceText = primaryProduct.offer?.active
        ? `${formatPrice(primaryProduct.offer.offerPrice)} (${primaryProduct.offer.discountPercentage}% OFF)`
        : formatPrice(primaryProduct.minPrice)
      return {
        replyText: `${resolvedAd?.mapping.customGreeting || `Hi! Thanks for asking about *${primaryProduct.name}* (${primaryProduct.code}).`}\n\n• Price: *${priceText}*\n• Colours: ${primaryProduct.availableColors.join(', ')}\n• In-Stock Sizes: ${primaryProduct.inStockSizes.join(', ') || 'Out of stock'}`,
        shouldStaySilent: false,
        detectedLanguage: language,
        detectedIntent: 'product_inquiry',
        intentScore: 40,
        suggestedLeadStatus: 'INTERESTED',
        extractedPreferences: {
          sizes: sizesMentioned,
          colors: [],
          interestedDesignCodes: [primaryProduct.code]
        },
        mediaActions: primaryProduct.images[0]?.url
          ? [
              {
                type: 'IMAGE',
                url: primaryProduct.images[0].url,
                caption: `${primaryProduct.name} (${primaryProduct.code})`,
                designCode: primaryProduct.code
              }
            ]
          : [],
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

    // Otherwise stay silent — NEVER send a dumb/repeated answer!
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

    return this.generateDecision({
      latestUserMessage,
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
