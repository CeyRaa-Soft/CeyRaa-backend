import { getCollection } from '../lib/database'
import type { CustomerOrder } from '../types/customer-order'

const COLLECTION = 'customer_orders'

function cleanDoc(doc: any): CustomerOrder | null {
  if (!doc) return null
  const { _id, ...rest } = doc
  const itemsTotal = (rest.items || []).reduce(
    (acc: number, item: any) => acc + item.quantity * item.price,
    0
  )
  const deliveryCost = rest.deliveryCost && rest.deliveryCost > 0 ? rest.deliveryCost : 0
  const isAlreadyPaid = Boolean(rest.isAlreadyPaid)
  const totalAmount =
    isAlreadyPaid && rest.totalAmount === 0
      ? itemsTotal + deliveryCost
      : typeof rest.totalAmount === 'number'
        ? rest.totalAmount
        : itemsTotal + deliveryCost
  const totalPayable = isAlreadyPaid
    ? 0
    : typeof rest.totalPayable === 'number'
      ? rest.totalPayable
      : totalAmount

  return {
    ...rest,
    deliveryCost,
    isAlreadyPaid,
    totalAmount,
    totalPayable
  } as CustomerOrder
}

export type CustomerOrdersFilter = {
  categoryId?: string
  designId?: string
  color?: string
  size?: string
}

export async function getCustomerOrders(
  filter: CustomerOrdersFilter,
  page: number = 1,
  limit: number = 20
): Promise<{ orders: CustomerOrder[]; total: number }> {
  const collection = await getCollection(COLLECTION)

  // Build query
  const query: any = {}
  if (filter.categoryId) {
    query['items.categoryId'] = filter.categoryId
  }
  if (filter.designId) {
    query['items.designId'] = filter.designId
  }
  if (filter.color) {
    query['items.color'] = { $regex: new RegExp(`^${filter.color}$`, 'i') }
  }
  if (filter.size) {
    query['items.size'] = { $regex: new RegExp(`^${filter.size}$`, 'i') }
  }

  const skip = (page - 1) * limit

  const total = await collection.countDocuments(query)
  const docs = await collection
    .find(query)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .toArray()

  return {
    orders: docs.map(cleanDoc) as CustomerOrder[],
    total
  }
}

export async function getCustomerOrderById(id: string): Promise<CustomerOrder | null> {
  const collection = await getCollection(COLLECTION)
  const doc = await collection.findOne({ id })
  return cleanDoc(doc)
}

export async function getNextCustomerOrderId(): Promise<string> {
  const collection = await getCollection(COLLECTION)
  // Sort by id descending to get the highest ID
  const lastOrder = await collection
    .find({ id: /^CORD\d+$/i })
    .sort({ id: -1 })
    .limit(1)
    .toArray()

  if (lastOrder.length === 0) {
    return 'CORD001'
  }

  const lastId = lastOrder[0].id
  const numStr = lastId.replace(/^CORD/i, '')
  const lastNum = parseInt(numStr, 10) || 0
  const nextNum = lastNum + 1
  const paddedNum = String(nextNum).padStart(3, '0')
  return `CORD${paddedNum}`
}

export async function createCustomerOrder(
  data: Omit<CustomerOrder, 'id' | 'createdAt' | 'totalAmount' | 'totalPayable'> & {
    id?: string
    createdAt?: string
    totalPayable?: number
  }
): Promise<CustomerOrder> {
  const collection = await getCollection(COLLECTION)
  const nextId = data.id || (await getNextCustomerOrderId())
  const itemsTotal = (data.items || []).reduce((acc, item) => acc + item.quantity * item.price, 0)
  const deliveryCost = data.deliveryCost && data.deliveryCost > 0 ? data.deliveryCost : 0
  const isAlreadyPaid = Boolean(data.isAlreadyPaid)
  const totalAmount = itemsTotal + deliveryCost
  const totalPayable = isAlreadyPaid ? 0 : totalAmount

  const newOrder: CustomerOrder = {
    ...data,
    deliveryCost,
    isAlreadyPaid,
    trackingImageUrl: data.trackingImageUrl || undefined,
    trackingImagePublicId: data.trackingImagePublicId || undefined,
    id: nextId,
    totalAmount,
    totalPayable,
    createdAt: data.createdAt || new Date().toISOString()
  }

  await collection.insertOne(newOrder)
  return newOrder
}

export async function updateCustomerOrder(
  id: string,
  data: Partial<CustomerOrder>
): Promise<CustomerOrder | null> {
  const { id: _, createdAt: __, ...updateData } = data as any
  const collection = await getCollection(COLLECTION)
  const unsetFields: Record<string, ''> = {}

  if (updateData.trackingImageUrl === '' || updateData.trackingImageUrl === null) {
    delete updateData.trackingImageUrl
    unsetFields.trackingImageUrl = ''
  }
  if (updateData.trackingImagePublicId === '' || updateData.trackingImagePublicId === null) {
    delete updateData.trackingImagePublicId
    unsetFields.trackingImagePublicId = ''
  }
  if (updateData.phone2 === '' || updateData.phone2 === null) {
    delete updateData.phone2
    unsetFields.phone2 = ''
  }

  if (
    updateData.items !== undefined ||
    updateData.deliveryCost !== undefined ||
    updateData.isAlreadyPaid !== undefined
  ) {
    const existing = await getCustomerOrderById(id)
    const items = updateData.items ?? existing?.items ?? []
    const rawDeliveryCost = updateData.deliveryCost ?? existing?.deliveryCost ?? 0
    const deliveryCost = rawDeliveryCost > 0 ? rawDeliveryCost : 0
    const isAlreadyPaid = Boolean(updateData.isAlreadyPaid ?? existing?.isAlreadyPaid ?? false)
    const itemsTotal = items.reduce(
      (acc: number, item: any) => acc + item.quantity * item.price,
      0
    )
    const totalAmount = itemsTotal + deliveryCost
    updateData.deliveryCost = deliveryCost
    updateData.isAlreadyPaid = isAlreadyPaid
    updateData.totalAmount = totalAmount
    updateData.totalPayable = isAlreadyPaid ? 0 : totalAmount
  }

  const updateOp: any = {}
  if (Object.keys(updateData).length > 0) {
    updateOp.$set = updateData
  }
  if (Object.keys(unsetFields).length > 0) {
    updateOp.$unset = unsetFields
  }

  if (Object.keys(updateOp).length > 0) {
    await collection.updateOne({ id }, updateOp)
  }
  return getCustomerOrderById(id)
}

export async function deleteCustomerOrder(id: string): Promise<boolean> {
  const collection = await getCollection(COLLECTION)
  const res = await collection.deleteOne({ id })
  return res.deletedCount > 0
}
