export type CustomerOrderItem = {
  categoryId: string
  categoryName: string
  designId: string
  designCode: string
  designName: string
  color: string
  size: string
  quantity: number
  price: number // unitPrice from design sizes
}

export type CustomerOrder = {
  id: string // e.g. CORD001
  customerName: string
  address: string
  phone1: string
  phone2?: string
  items: CustomerOrderItem[]
  deliveryCost?: number // optional delivery fee (0 when not included)
  isAlreadyPaid?: boolean // true when order is already paid (totalPayable = 0)
  totalAmount: number // full order price: sum of (item.quantity * item.price) + (deliveryCost || 0)
  totalPayable: number // COD amount to collect: 0 if isAlreadyPaid, otherwise totalAmount
  trackingImageUrl?: string
  trackingImagePublicId?: string
  status: 'Pending' | 'Sent' | 'Returned' | 'Failed'
  createdAt: string
}
