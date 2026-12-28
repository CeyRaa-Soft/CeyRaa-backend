import {
  getDesigns,
  getDesignById,
  getDesignByCode,
  getDesignsByCategoryId,
  getDressCategories,
  getCollections,
  adjustDesignStock
} from '../../../repositories/inventory.repository'
import { createCustomerOrder } from '../../../repositories/customer-order.repository'
import type { Design, DressCategory } from '../../../types/inventory'
import { cleanMongoDoc, getBotCollection } from '../lib/db'
import type { BotAiSettings, BotOrderItem } from '../types'

export interface NormalizedSizeStock {
  size: string
  quantity: number
  unitPrice: number
  effectivePrice: number
}

export interface NormalizedColorVariant {
  id: string
  color: string
  swatchUrl?: string
  sizes: NormalizedSizeStock[]
  totalStock: number
  images: string[]
}

export interface NormalizedProduct {
  id: string
  code: string
  name: string
  categoryId: string
  categoryName: string
  wardrobeType?: string | null
  customCollection?: string | null
  variants: NormalizedColorVariant[]
  availableColors: string[]
  availableSizes: string[]
  inStockSizes: string[]
  totalStock: number
  minPrice: number
  maxPrice: number
  offer?: {
    active: boolean
    discountPercentage: number
    originalPrice: number
    offerPrice: number
    startDate?: string
  } | null
  images: Array<{ color: string; url: string }>
  mediaVideoUrl?: string | null
  sizeChartText?: string | null
  sizeChartImageUrl?: string | null
}

function normalizeDesign(
  raw: Design,
  categoryMap: Map<string, DressCategory>
): NormalizedProduct {
  const category = categoryMap.get(raw.categoryId)
  const rawImages = raw.images || []
  const offer = raw.offer || null
  const rawVariants = raw.variants || []

  let minPrice = Infinity
  let maxPrice = 0
  let totalStock = 0
  const inStockSizesSet = new Set<string>()
  const allSizesSet = new Set<string>()

  const variants: NormalizedColorVariant[] = rawVariants.map((v, idx) => {
    const color = String(v.color || 'Default')
    let variantStock = 0
    const sizes: NormalizedSizeStock[] = (v.sizes || []).map((s) => {
      const sizeLabel = String(s.size || '')
      const qty = Number(s.quantity || 0)
      const unitPrice = Number(s.unitPrice || 0)
      const effectivePrice =
        offer?.active && Number(offer.offerPrice) > 0 ? Number(offer.offerPrice) : unitPrice

      if (effectivePrice > 0) {
        minPrice = Math.min(minPrice, effectivePrice)
        maxPrice = Math.max(maxPrice, effectivePrice)
      }
      variantStock += qty
      totalStock += qty
      if (sizeLabel) {
        allSizesSet.add(sizeLabel)
        if (qty > 0) inStockSizesSet.add(sizeLabel)
      }
      return { size: sizeLabel, quantity: qty, unitPrice, effectivePrice }
    })

    const colorImages = rawImages
      .filter((img) => img.color?.toLowerCase() === color.toLowerCase())
      .map((img) => img.url)

    return {
      id: String(v.id || `${raw.id}_v_${idx}`),
      color,
      swatchUrl: v.swatchUrl,
      sizes,
      totalStock: variantStock,
      images: colorImages
    }
  })

  for (const sz of raw.availableSizes || []) {
    if (sz) allSizesSet.add(sz)
  }

  return {
    id: raw.id,
    code: raw.code,
    name: raw.name,
    categoryId: raw.categoryId,
    categoryName: category?.name || raw.categoryId,
    wardrobeType: raw.defaultCollection || category?.wardrobeType || null,
    customCollection: raw.customCollection || null,
    variants,
    availableColors: variants.map((v) => v.color),
    availableSizes: Array.from(allSizesSet),
    inStockSizes: Array.from(inStockSizesSet),
    totalStock,
    minPrice: minPrice === Infinity ? Number(offer?.offerPrice || 0) : minPrice,
    maxPrice: maxPrice || Number(offer?.originalPrice || 0),
    offer,
    images: rawImages.map((img) => ({ color: img.color, url: img.url })),
    mediaVideoUrl: raw.mediaVideoUrl || null,
    sizeChartText: raw.sizeChartText || null,
    sizeChartImageUrl: raw.sizeChartImageUrl || null
  }
}

export const catalogService = {
  async listCategories() {
    return getDressCategories()
  },

  async listCollections() {
    return getCollections()
  },

  async listProducts(categoryId?: string): Promise<NormalizedProduct[]> {
    const [designs, categories] = await Promise.all([
      categoryId ? getDesignsByCategoryId(categoryId) : getDesigns(),
      getDressCategories()
    ])
    const catMap = new Map(categories.map((c) => [c.id, c]))
    return designs.map((d) => normalizeDesign(d, catMap))
  },

  async getLatestProducts(limit = 3, inStockOnly = true): Promise<NormalizedProduct[]> {
    const all = await this.listProducts()
    const filtered = inStockOnly ? all.filter((p) => p.totalStock > 0) : all
    return filtered.slice(0, limit)
  },

  async getProductByIdOrCode(idOrCode: string): Promise<NormalizedProduct | null> {
    const trimmed = idOrCode.trim()
    if (!trimmed) return null

    const [byId, byCode, categories] = await Promise.all([
      getDesignById(trimmed),
      getDesignByCode(trimmed),
      getDressCategories()
    ])
    const design = byId || byCode
    if (!design) return null
    const catMap = new Map(categories.map((c) => [c.id, c]))
    return normalizeDesign(design, catMap)
  },

  async searchProducts(filters: {
    query?: string
    category?: string
    color?: string
    size?: string
    collection?: string
    inStockOnly?: boolean
    maxPrice?: number
    limit?: number
  }): Promise<NormalizedProduct[]> {
    let results = await this.listProducts()

    if (filters.query) {
      const qLower = filters.query.toLowerCase()
      const tokens = qLower.split(/\s+/).filter((t) => t.length > 1)
      results = results.filter((p) => {
        const hay = [
          p.name,
          p.code,
          p.categoryName,
          p.wardrobeType || '',
          p.customCollection || '',
          ...p.availableColors
        ]
          .join(' ')
          .toLowerCase()
        return tokens.every((tok) => hay.includes(tok)) || hay.includes(qLower)
      })
    }

    if (filters.category) {
      const c = filters.category.toLowerCase()
      results = results.filter(
        (p) => p.categoryId.toLowerCase() === c || p.categoryName.toLowerCase().includes(c)
      )
    }

    if (filters.collection) {
      const col = filters.collection.toLowerCase()
      results = results.filter(
        (p) =>
          (p.wardrobeType || '').toLowerCase().includes(col) ||
          (p.customCollection || '').toLowerCase().includes(col)
      )
    }

    if (filters.color) {
      const col = filters.color.toLowerCase()
      results = results.filter((p) =>
        p.availableColors.some((vc) => vc.toLowerCase().includes(col))
      )
    }

    if (filters.size) {
      const sz = filters.size.toLowerCase()
      results = results.filter((p) =>
        p.variants.some((v) =>
          v.sizes.some((s) => s.size.toLowerCase() === sz && (!filters.inStockOnly || s.quantity > 0))
        )
      )
    }

    if (filters.inStockOnly) {
      results = results.filter((p) => p.totalStock > 0)
    }

    if (typeof filters.maxPrice === 'number' && filters.maxPrice > 0) {
      results = results.filter((p) => p.minPrice > 0 && p.minPrice <= filters.maxPrice!)
    }

    return results.slice(0, filters.limit || 10)
  },

  async checkRealTimeStock(params: {
    designIdOrCode: string
    color?: string
    size?: string
  }) {
    const product = await this.getProductByIdOrCode(params.designIdOrCode)
    if (!product) {
      return {
        found: false,
        product: undefined as NormalizedProduct | undefined,
        inStock: false,
        availableQuantity: 0,
        unitPrice: 0,
        availableVariants: [] as Array<{
          color: string
          sizes: Array<{ size: string; quantity: number; price: number }>
        }>,
        alternatives: undefined as NormalizedProduct[] | undefined
      }
    }

    const availableVariants = product.variants.map((v) => ({
      color: v.color,
      sizes: v.sizes.map((s) => ({ size: s.size, quantity: s.quantity, price: s.effectivePrice }))
    }))

    let matchingQty = product.totalStock
    let unitPrice = product.minPrice

    if (params.color && params.size) {
      const v = product.variants.find(
        (x) => x.color.toLowerCase() === params.color!.toLowerCase()
      )
      const s = v?.sizes.find((x) => x.size.toLowerCase() === params.size!.toLowerCase())
      matchingQty = s?.quantity || 0
      unitPrice = s?.effectivePrice || product.minPrice
    } else if (params.color) {
      const v = product.variants.find(
        (x) => x.color.toLowerCase() === params.color!.toLowerCase()
      )
      matchingQty = v?.totalStock || 0
      unitPrice = v?.sizes[0]?.effectivePrice || product.minPrice
    } else if (params.size) {
      const matchingSizes = product.variants
        .flatMap((v) => v.sizes)
        .filter((s) => s.size.toLowerCase() === params.size!.toLowerCase())
      matchingQty = matchingSizes.reduce((acc, s) => acc + s.quantity, 0)
      unitPrice = matchingSizes[0]?.effectivePrice || product.minPrice
    }

    let alternatives: NormalizedProduct[] | undefined
    if (matchingQty <= 0) {
      const sameCat = await this.searchProducts({
        category: product.categoryId,
        size: params.size,
        inStockOnly: true,
        limit: 4
      })
      alternatives = sameCat.filter((p) => p.id !== product.id).slice(0, 3)
    }

    return {
      found: true,
      product,
      inStock: matchingQty > 0,
      availableQuantity: matchingQty,
      unitPrice,
      availableVariants,
      alternatives
    }
  },

  async getPolicies() {
    const col = await getBotCollection('aiSettings')
    const settings = cleanMongoDoc<BotAiSettings>(await col.findOne({ id: 'default' }))
    return {
      deliveryPolicy:
        settings?.deliveryPolicyText ||
        'Islandwide delivery across Sri Lanka within 3 working days. Standard delivery fee is LKR 450 (free on selected dresses/offers). Cash on Delivery (COD) and Bank Transfer accepted.',
      returnPolicy:
        settings?.returnPolicyText ||
        'Size exchanges are accepted within 7 days of delivery for unworn items with original tags.',
      defaultDeliveryCost: Number(settings?.defaultDeliveryCost ?? 450)
    }
  },

  async commitOrderDirectlyToCeyRaa(payload: {
    customerName: string
    address: string
    phone1: string
    phone2?: string
    items: BotOrderItem[]
    deliveryCost: number
    isAlreadyPaid: boolean
    totalPayable: number
  }): Promise<{ success: boolean; externalOrder?: any; error?: string }> {
    // 1. Validate inventory for ALL items first (exact same logic as /api/admin/customer-orders)
    for (const item of payload.items) {
      const design = await getDesignById(item.designId)
      if (!design) {
        return {
          success: false,
          error: `Garment "${item.designName}" (${item.designCode}) not found in CeyRaa inventory`
        }
      }
      const variant = (design.variants || []).find(
        (v) => v.color.toLowerCase() === item.color.toLowerCase()
      )
      if (!variant) {
        return {
          success: false,
          error: `Color "${item.color}" not found in inventory for ${item.designCode}`
        }
      }
      const sizeInfo = (variant.sizes || []).find(
        (s) => s.size.toLowerCase() === item.size.toLowerCase()
      )
      if (!sizeInfo) {
        return {
          success: false,
          error: `Size "${item.size}" not found in inventory for ${item.designCode} (${item.color})`
        }
      }
      if (sizeInfo.quantity < item.quantity) {
        return {
          success: false,
          error: `Insufficient stock: only ${sizeInfo.quantity} left for ${item.designCode} (${item.color} - ${item.size})`
        }
      }
    }

    // 2. Deduct stock from CeyRaa designs collection
    for (const item of payload.items) {
      const ok = await adjustDesignStock(item.designId, item.color, item.size, -item.quantity)
      if (!ok) {
        return {
          success: false,
          error: `Failed to adjust inventory for ${item.designCode}`
        }
      }
    }

    // 3. Create official customer order in CeyRaa customer_orders collection (CORDxxx)
    const created = await createCustomerOrder({
      customerName: payload.customerName,
      address: payload.address,
      phone1: payload.phone1,
      phone2: payload.phone2,
      items: payload.items,
      deliveryCost: payload.deliveryCost,
      isAlreadyPaid: payload.isAlreadyPaid,
      totalPayable: payload.totalPayable,
      status: 'Pending'
    })

    return { success: true, externalOrder: created }
  }
}
