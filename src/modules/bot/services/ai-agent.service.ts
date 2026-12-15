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
import { invokeLlmProvider } from './llm.service'

export interface MediaAction {
  type: 'IMAGE' | 'SIZE_CHART' | 'VIDEO'
  url: string
  caption?: string
  designCode?: string
}

export interface AiAgentDecision {
  replyText: string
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
    /\b(kiyada|keeyada|thiyenawada|tiyenawada|meke|eka|ganna|ewanna|kohomada|puluwanda|pata|size eka|gana)\b/i.test(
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

function formatPrice(amount: number): string {
  return `LKR ${Number(amount || 0).toLocaleString('en-LK')}`
}

function buildProductCatalogSnapshot(products: NormalizedProduct[]): string {
  if (products.length === 0) {
    return 'No matching products were found in CeyRaa inventory.'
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
        imageLines ? `  Actual Product Image URLs:\n${imageLines}` : null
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
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>
    customerName?: string
    customerPhone?: string
    referral?: AdReferralContext | null
    adMappingId?: string | null
    interestedProductCodes?: string[]
    existingOrderDraft?: OrderDraft | null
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
    const model = settings?.model || 'gemini-2.5-flash'
    const language = detectLanguage(params.latestUserMessage)

    // 1. Escalation keywords check
    const escalationKeywords = settings?.escalationKeywords || [
      'complaint',
      'refund',
      'damaged',
      'manager',
      'human',
      'agent'
    ]
    const lowerMsg = params.latestUserMessage.toLowerCase()
    const matchedEscalation = escalationKeywords.find(
      (kw) => kw.trim() && lowerMsg.includes(kw.trim().toLowerCase())
    )

    // 2. Resolve Ad-to-Product Mapping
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
          summary: `Mapped to ${mapping.name} -> ${mapping.primaryDesignCode} (${mapping.primaryDesignName})`
        })
      }
    } else if (params.referral) {
      resolvedAd = await resolveAdProductMapping(params.referral)
      if (resolvedAd) {
        toolCalls.push({
          tool: 'resolveAdProductMapping',
          args: params.referral,
          summary: `Matched ad "${resolvedAd.mapping.name}" by ${resolvedAd.matchedBy} -> ${resolvedAd.mapping.primaryDesignCode}`
        })
      }
    }

    // 3. Query live CeyRaa MongoDB inventory
    const groundedMap = new Map<string, NormalizedProduct>()
    const addProduct = (p: NormalizedProduct | null | undefined) => {
      if (p && p.id) groundedMap.set(p.id, p)
    }

    if (resolvedAd?.primaryProduct) {
      addProduct(resolvedAd.primaryProduct)
      resolvedAd.secondaryProducts.forEach(addProduct)
    }

    const mentionedCodes = [
      ...extractDesignCodes(params.latestUserMessage),
      ...(params.interestedProductCodes || [])
    ]
    for (const code of Array.from(new Set(mentionedCodes)).slice(0, 3)) {
      const stockRes = await catalogService.checkRealTimeStock({ designIdOrCode: code })
      if (stockRes.product) {
        addProduct(stockRes.product)
        toolCalls.push({
          tool: 'checkRealTimeStock',
          args: { designIdOrCode: code },
          summary: `Found ${stockRes.product.name} (${stockRes.product.code}) — ${stockRes.availableQuantity} units`
        })
        stockRes.alternatives?.forEach(addProduct)
      }
    }

    const searchWords = params.latestUserMessage
      .replace(/[^a-zA-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(
        (w) =>
          w.length >= 3 &&
          ![
            'the',
            'and',
            'for',
            'this',
            'that',
            'have',
            'price',
            'size',
            'please',
            'want',
            'order',
            'kiyada',
            'thiyenawada'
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
          summary: `Found ${found.length} matching CeyRaa designs`
        })
      }
    }

    if (groundedMap.size === 0) {
      const topCatalog = await catalogService.searchProducts({ inStockOnly: true, limit: 6 })
      topCatalog.forEach(addProduct)
      toolCalls.push({
        tool: 'listProducts',
        args: { inStockOnly: true, limit: 6 },
        summary: `Loaded ${topCatalog.length} in-stock CeyRaa designs`
      })
    }

    const groundedProducts = Array.from(groundedMap.values())
    const allowedMediaUrls = collectAllowedMediaUrls(groundedProducts)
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

    if (matchedEscalation) {
      return {
        replyText:
          settings?.handoverMessage ||
          'I am connecting you with a member of our CeyRaa team who will assist you right away!',
        detectedLanguage: language,
        detectedIntent: 'human_escalation',
        intentScore: 50,
        suggestedLeadStatus: 'FOLLOW_UP_REQUIRED',
        extractedPreferences: { sizes: [], colors: [], interestedDesignCodes: [] },
        mediaActions: [],
        orderDraftUpdate: null,
        followupTrigger: null,
        shouldEscalate: true,
        escalationReason: `Triggered escalation keyword: "${matchedEscalation}"`,
        confidence: 0.95,
        toolCalls,
        providerUsed: 'MOCK',
        modelUsed: 'escalation-guard',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: Date.now() - started,
        groundedProducts,
        resolvedAdMapping: resolvedAdSummary
      }
    }

    // 4. Call configured LLM provider with strictly grounded CeyRaa catalog data
    const kbContext = kbEntries.map((k) => `[${k.category}] ${k.title}: ${k.content}`).join('\n')
    const adContext = resolvedAd
      ? `ACTIVE AD REFERRAL MAPPING:
- Mapping: ${resolvedAd.mapping.name}
- Primary Mapped Product: ${resolvedAd.mapping.primaryDesignName} (${resolvedAd.mapping.primaryDesignCode}, ID: ${resolvedAd.mapping.primaryDesignId})
${resolvedAd.mapping.customGreeting ? `- Preferred Ad Greeting: ${resolvedAd.mapping.customGreeting}` : ''}
${resolvedAd.mapping.promoNotes ? `- Ad Promo Notes: ${resolvedAd.mapping.promoNotes}` : ''}`
      : 'No specific ad mapping matched.'

    const systemPrompt = `${settings?.systemPrompt || 'You are the CeyRaa WhatsApp AI sales representative.'}

BRAND: ${settings?.brandName || 'CeyRaa'} | TONE: ${settings?.responseTone || 'friendly-professional'}
CUSTOMER: ${params.customerName || 'Unknown'} (${params.customerPhone || 'Unknown'}) | LANGUAGE: ${language}
DELIVERY POLICY: ${policies.deliveryPolicy} (Default Delivery Cost: LKR ${policies.defaultDeliveryCost})
RETURN POLICY: ${policies.returnPolicy}

KNOWLEDGE BASE:
${kbContext || 'None'}

${adContext}

LIVE CEYRAA INVENTORY (SINGLE SOURCE OF TRUTH — NEVER INVENT PRICES, STOCK, OR IMAGE URLS):
${buildProductCatalogSnapshot(groundedProducts)}

EXISTING ORDER DRAFT:
${params.existingOrderDraft ? JSON.stringify(params.existingOrderDraft) : 'None'}

Return ONLY valid JSON:
{
  "replyText": "Warm WhatsApp reply in the customer's language.",
  "detectedLanguage": "en | si | singlish | ta",
  "detectedIntent": "greeting | product_inquiry | price_inquiry | size_check | photo_request | delivery_policy | order_intent | objection | complaint | other",
  "intentScore": 0-100,
  "suggestedLeadStatus": "NEW_LEAD | INTERESTED | QUALIFIED | CONSIDERING | FOLLOW_UP_REQUIRED | ORDER_PENDING | LOST",
  "extractedPreferences": { "sizes": [], "colors": [], "interestedDesignCodes": [] },
  "mediaActions": [{ "type": "IMAGE | SIZE_CHART | VIDEO", "url": "EXACT URL from LIVE CEYRAA INVENTORY above", "caption": "short caption", "designCode": "CODE" }],
  "orderDraftUpdate": null or { "customerName": "", "phone1": "", "phone2": "", "deliveryAddress": "", "notes": "", "designId": "", "designCode": "", "designName": "", "categoryId": "", "categoryName": "", "color": "", "size": "", "quantity": 1, "unitPrice": 0, "readyToSubmit": false },
  "followupTrigger": null | "NO_REPLY_AFTER_SIZE_CHART" | "NO_REPLY_AFTER_PHOTOS" | "INTERESTED_NO_ORDER" | "INCOMPLETE_ORDER",
  "shouldEscalate": false,
  "escalationReason": null,
  "confidence": 0.85
}`

    const llmRes = await invokeLlmProvider({
      provider,
      model,
      apiKey: decryptedApiKey,
      temperature: settings?.temperature ?? 0.4,
      maxTokens: settings?.maxTokens ?? 800,
      systemPrompt,
      messages: [
        ...params.conversationHistory.slice(-14),
        { role: 'user', content: params.latestUserMessage }
      ]
    })

    if (llmRes?.rawText) {
      const parsed = safeParseJsonObject(llmRes.rawText)
      if (parsed && typeof parsed.replyText === 'string' && parsed.replyText.trim()) {
        const safeMedia: MediaAction[] = Array.isArray(parsed.mediaActions)
          ? parsed.mediaActions
              .filter((m: any) => m && typeof m.url === 'string' && allowedMediaUrls.has(m.url))
              .slice(0, 4)
          : []
        const suggestedStatus: LeadStatus = ALL_LEAD_STATUSES.includes(parsed.suggestedLeadStatus)
          ? parsed.suggestedLeadStatus
          : 'INTERESTED'
        const followupTrigger: FollowUpTrigger | null = VALID_TRIGGERS.includes(
          parsed.followupTrigger
        )
          ? parsed.followupTrigger
          : null

        return {
          replyText: parsed.replyText.trim(),
          detectedLanguage: parsed.detectedLanguage || language,
          detectedIntent: parsed.detectedIntent || 'general_inquiry',
          intentScore: Math.max(0, Math.min(100, Number(parsed.intentScore ?? 40))),
          suggestedLeadStatus: suggestedStatus,
          extractedPreferences: {
            sizes: Array.isArray(parsed.extractedPreferences?.sizes)
              ? parsed.extractedPreferences.sizes
              : [],
            colors: Array.isArray(parsed.extractedPreferences?.colors)
              ? parsed.extractedPreferences.colors
              : [],
            interestedDesignCodes: Array.isArray(parsed.extractedPreferences?.interestedDesignCodes)
              ? parsed.extractedPreferences.interestedDesignCodes
              : []
          },
          mediaActions: safeMedia,
          orderDraftUpdate: parsed.orderDraftUpdate || null,
          followupTrigger,
          shouldEscalate: Boolean(parsed.shouldEscalate),
          escalationReason: parsed.escalationReason || undefined,
          confidence: Number(parsed.confidence ?? 0.85),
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

    // 5. Grounded catalog fallback (works even before LLM API keys are set)
    const sizesMentioned = extractSizeTokens(params.latestUserMessage)
    const primaryProduct = resolvedAd?.primaryProduct || groundedProducts[0] || null
    const colorsMentioned = primaryProduct
      ? primaryProduct.availableColors.filter((c) => lowerMsg.includes(c.toLowerCase()))
      : []
    const isSi = language === 'singlish' || language === 'si'
    const mediaActions: MediaAction[] = []
    let followupTrigger: FollowUpTrigger | null = null
    let detectedIntent = 'general_inquiry'
    let intentScore = 35
    let suggestedLeadStatus: LeadStatus = 'INTERESTED'

    const asksSizeChart = /(size\s*chart|measurement|size\s*guide|size\s*eka|fit)/i.test(lowerMsg)
    const asksPhotos = /(photo|pic|image|picture|back\s*view|fabric|video|pennanna|ewanna)/i.test(
      lowerMsg
    )
    const asksPrice = /(price|how\s*much|cost|kiyada|keeyada|gana|offer|discount)/i.test(lowerMsg)
    const asksDelivery = /(delivery|cod|courier|return|exchange|shipping)/i.test(lowerMsg)
    const wantsOrder = /(order|buy|book|confirm|ganna|address|deliver\s*to)/i.test(lowerMsg)
    const isGreeting = /^(hi|hello|hey|ayubowan|kohomada)[\s!?.]*$/i.test(
      params.latestUserMessage.trim()
    )

    const lines: string[] = []
    if (primaryProduct) {
      const priceText = primaryProduct.offer?.active
        ? `${formatPrice(primaryProduct.offer.offerPrice)} (${primaryProduct.offer.discountPercentage}% OFF from ${formatPrice(primaryProduct.offer.originalPrice)}!)`
        : `${formatPrice(primaryProduct.minPrice)}`

      if (isGreeting && resolvedAd?.mapping.customGreeting) {
        lines.push(resolvedAd.mapping.customGreeting)
      } else if (isGreeting) {
        lines.push(
          isSi
            ? `Ayubowan${params.customerName ? ` ${params.customerName}` : ''}! CeyRaa ekata sadarayen piligannawa. Oya balapu *${primaryProduct.name}* (${primaryProduct.code}) wisthara menna:`
            : `Hi${params.customerName ? ` ${params.customerName}` : ''}! Welcome to CeyRaa. Thanks for asking about *${primaryProduct.name}* (${primaryProduct.code})!`
        )
      }

      if (asksPrice || isGreeting || (!asksDelivery && !asksSizeChart && !asksPhotos && !wantsOrder)) {
        detectedIntent = asksPrice ? 'price_inquiry' : 'product_inquiry'
        intentScore = 55
        lines.push(
          `• *${primaryProduct.name}* (${primaryProduct.code})\n• Price: *${priceText}*\n• Colours: ${primaryProduct.availableColors.join(', ') || 'Check with us'}\n• In-Stock Sizes: ${primaryProduct.inStockSizes.join(', ') || 'Out of stock'}`
        )
        if (resolvedAd?.mapping.promoNotes) lines.push(`Promo: ${resolvedAd.mapping.promoNotes}`)
        if (primaryProduct.images[0]) {
          mediaActions.push({
            type: 'IMAGE',
            url: primaryProduct.images[0].url,
            caption: `${primaryProduct.name} (${primaryProduct.code}) - ${primaryProduct.images[0].color}`,
            designCode: primaryProduct.code
          })
          followupTrigger = 'NO_REPLY_AFTER_PHOTOS'
        }
      }

      if (asksPhotos) {
        detectedIntent = 'photo_request'
        intentScore = 60
        const imgs =
          colorsMentioned.length > 0
            ? primaryProduct.images.filter((i) =>
                colorsMentioned.some((c) => c.toLowerCase() === i.color.toLowerCase())
              )
            : primaryProduct.images
        for (const img of imgs.slice(0, 3)) {
          if (!mediaActions.some((m) => m.url === img.url)) {
            mediaActions.push({
              type: 'IMAGE',
              url: img.url,
              caption: `${primaryProduct.name} - ${img.color}`,
              designCode: primaryProduct.code
            })
          }
        }
        if (primaryProduct.mediaVideoUrl) {
          mediaActions.push({
            type: 'VIDEO',
            url: primaryProduct.mediaVideoUrl,
            caption: `${primaryProduct.name} showcase`,
            designCode: primaryProduct.code
          })
        }
        lines.push(
          isSi
            ? `Menna *${primaryProduct.name}* eke real photos! Oya kamathi colour eka saha size eka kiyanna.`
            : `Here are the real photos of *${primaryProduct.name}*! Let me know your preferred colour and size.`
        )
        followupTrigger = 'NO_REPLY_AFTER_PHOTOS'
      }

      if (asksSizeChart || sizesMentioned.length > 0) {
        detectedIntent = 'size_check'
        intentScore = 65
        if (sizesMentioned.length > 0) {
          const sz = sizesMentioned[0]
          const matchingColors = primaryProduct.variants
            .filter((v) => v.sizes.some((s) => s.size.toUpperCase() === sz && s.quantity > 0))
            .map((v) => v.color)
          if (matchingColors.length > 0) {
            lines.push(
              isSi
                ? `Size *${sz}* thiyenawa! Available colours: ${matchingColors.join(', ')} (${priceText}).`
                : `Great news! Size *${sz}* is available in: ${matchingColors.join(', ')} (${priceText}).`
            )
          } else {
            const alts = groundedProducts
              .filter((p) => p.id !== primaryProduct.id && p.inStockSizes.includes(sz))
              .slice(0, 2)
            lines.push(
              `Sorry, Size *${sz}* is currently out of stock for *${primaryProduct.name}*. Available sizes: ${primaryProduct.inStockSizes.join(', ') || 'None'}.${
                alts.length > 0
                  ? ` Alternatives in stock: ${alts.map((a) => `${a.name} (${a.code})`).join(', ')}.`
                  : ''
              }`
            )
          }
        }
        if (primaryProduct.sizeChartText) lines.push(`Size Chart:\n${primaryProduct.sizeChartText}`)
        if (primaryProduct.sizeChartImageUrl) {
          mediaActions.push({
            type: 'SIZE_CHART',
            url: primaryProduct.sizeChartImageUrl,
            caption: `${primaryProduct.name} Size Chart`,
            designCode: primaryProduct.code
          })
          followupTrigger = 'NO_REPLY_AFTER_SIZE_CHART'
        }
      }

      if (wantsOrder) {
        detectedIntent = 'order_intent'
        intentScore = 82
        suggestedLeadStatus = 'QUALIFIED'
        followupTrigger = 'INCOMPLETE_ORDER'
        lines.push(
          isSi
            ? `Order eka danna hari lesiy! Karunakara ewanna:\n1. Full Name (නම)\n2. Colour, Size & Quantity\n3. Delivery Address (ලිපිනය)\n4. Phone Number\n\nDelivery: ${formatPrice(policies.defaultDeliveryCost)} (COD available).`
            : `I'd be happy to place your order for *${primaryProduct.name}*! Please share:\n1. Full Name\n2. Colour, Size & Quantity\n3. Delivery Address\n4. Contact Number\n\nDelivery is ${formatPrice(policies.defaultDeliveryCost)} islandwide (COD or Bank Transfer).`
        )
      }
    } else {
      lines.push(
        isSi
          ? 'Ayubowan! CeyRaa ekata sadarayen piligannawa. Oya hoyanne mona wage dress/top ekakda? Design name eka hari code eka hari kiyanna!'
          : "Hi! Welcome to CeyRaa. What style are you looking for today (Queen's Wardrobe / King's Wardrobe)? Tell me the design name or code and I'll share live prices, photos, and stock!"
      )
      suggestedLeadStatus = 'NEW_LEAD'
      intentScore = 25
    }

    if (asksDelivery) {
      detectedIntent = 'delivery_policy'
      intentScore = Math.max(intentScore, 50)
      lines.push(`Delivery: ${policies.deliveryPolicy}\nReturns/Exchange: ${policies.returnPolicy}`)
    }

    const orderDraftUpdate: OrderDraft | null =
      primaryProduct && (wantsOrder || sizesMentioned.length > 0 || colorsMentioned.length > 0)
        ? {
            ...(params.existingOrderDraft || {}),
            designId: primaryProduct.id,
            designCode: primaryProduct.code,
            designName: primaryProduct.name,
            categoryId: primaryProduct.categoryId,
            categoryName: primaryProduct.categoryName,
            color: colorsMentioned[0] || params.existingOrderDraft?.color,
            size: sizesMentioned[0] || params.existingOrderDraft?.size,
            quantity: params.existingOrderDraft?.quantity || 1,
            unitPrice: primaryProduct.minPrice,
            readyToSubmit: false
          }
        : null

    return {
      replyText: lines.join('\n\n'),
      detectedLanguage: language,
      detectedIntent,
      intentScore,
      suggestedLeadStatus,
      extractedPreferences: {
        sizes: sizesMentioned,
        colors: colorsMentioned,
        interestedDesignCodes: primaryProduct ? [primaryProduct.code] : []
      },
      mediaActions,
      orderDraftUpdate,
      followupTrigger: followupTrigger || (intentScore >= 50 ? 'INTERESTED_NO_ORDER' : null),
      shouldEscalate: false,
      confidence: primaryProduct ? 0.85 : 0.72,
      toolCalls,
      providerUsed: 'MOCK',
      modelUsed: 'grounded-catalog-fallback',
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
    const latestUserMessage = lastInbound?.content || 'Hi, I am interested in your products'
    const history = messages
      .filter((m) => m.id !== lastInbound?.id && m.content)
      .map((m) => ({
        role: m.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const),
        content: m.content || ''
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
