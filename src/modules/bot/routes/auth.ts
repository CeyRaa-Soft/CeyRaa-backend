import { Router } from 'express'
import { z } from 'zod'
import {
  cleanMongoDoc,
  cleanMongoDocs,
  getBotCollection,
  recordBotAuditLog
} from '../lib/db'
import {
  comparePassword,
  hashPassword,
  requireBotAuth,
  requireBotRole,
  signBotToken
} from '../lib/auth'
import { generateId } from '../lib/crypto'
import type { BotUser } from '../types'

const router = Router()

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6)
})

router.post('/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid credentials' })
    }

    const usersCol = await getBotCollection('users')
    const user = cleanMongoDoc<BotUser>(
      await usersCol.findOne({ email: parsed.data.email.toLowerCase().trim() })
    )
    if (!user || !user.isActive) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }

    const ok = await comparePassword(parsed.data.password, user.passwordHash)
    if (!ok) {
      return res.status(401).json({ error: 'Invalid email or password' })
    }

    const token = signBotToken({
      userId: user.id,
      email: user.email,
      name: user.name,
      role: user.role
    })

    await recordBotAuditLog({
      userId: user.id,
      userName: user.name,
      action: 'USER_LOGIN',
      entityType: 'User',
      entityId: user.id,
      ipAddress: req.ip
    })

    return res.json({
      token,
      user: { id: user.id, email: user.email, name: user.name, role: user.role }
    })
  } catch (err) {
    return next(err)
  }
})

router.get('/me', requireBotAuth, async (req, res, next) => {
  try {
    const usersCol = await getBotCollection('users')
    const user = cleanMongoDoc<BotUser>(await usersCol.findOne({ id: req.botUser!.userId }))
    if (!user) return res.status(404).json({ error: 'User not found' })
    return res.json({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      isActive: user.isActive,
      createdAt: user.createdAt
    })
  } catch (err) {
    return next(err)
  }
})

router.get('/users', requireBotAuth, async (_req, res, next) => {
  try {
    const [usersCol, leadsCol] = await Promise.all([
      getBotCollection('users'),
      getBotCollection('leads')
    ])
    const users = cleanMongoDocs<BotUser>(
      await usersCol.find({}).sort({ createdAt: 1 }).toArray()
    )
    const results = await Promise.all(
      users.map(async (u) => ({
        id: u.id,
        email: u.email,
        name: u.name,
        role: u.role,
        isActive: u.isActive,
        createdAt: u.createdAt,
        _count: { assignedLeads: await leadsCol.countDocuments({ assignedToId: u.id }) }
      }))
    )
    return res.json(results)
  } catch (err) {
    return next(err)
  }
})

const createUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(2),
  password: z.string().min(8),
  role: z.enum(['ADMIN', 'MANAGER', 'AGENT']).default('AGENT')
})

router.post('/users', requireBotAuth, requireBotRole('ADMIN'), async (req, res, next) => {
  try {
    const parsed = createUserSchema.safeParse(req.body)
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Validation failed' })
    }
    const usersCol = await getBotCollection('users')
    const email = parsed.data.email.toLowerCase().trim()
    if (await usersCol.findOne({ email })) {
      return res.status(409).json({ error: 'Email already exists' })
    }

    const now = new Date().toISOString()
    const newUser: BotUser = {
      id: generateId('usr'),
      email,
      name: parsed.data.name,
      passwordHash: await hashPassword(parsed.data.password),
      role: parsed.data.role,
      isActive: true,
      createdAt: now,
      updatedAt: now
    }
    await usersCol.insertOne(newUser)

    await recordBotAuditLog({
      userId: req.botUser?.userId,
      userName: req.botUser?.name,
      action: 'CREATE_USER',
      entityType: 'User',
      entityId: newUser.id,
      details: { email: newUser.email, role: newUser.role },
      ipAddress: req.ip
    })

    return res.status(201).json({
      id: newUser.id,
      email: newUser.email,
      name: newUser.name,
      role: newUser.role,
      isActive: newUser.isActive,
      createdAt: newUser.createdAt
    })
  } catch (err) {
    return next(err)
  }
})

export default router
