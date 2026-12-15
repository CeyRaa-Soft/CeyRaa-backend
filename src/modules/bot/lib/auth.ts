import { Request, Response, NextFunction } from 'express'
import jwt, { SignOptions } from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import type { BotUserRole } from '../types'

export interface BotAuthPayload {
  userId: string
  email: string
  name: string
  role: BotUserRole
}

declare global {
  namespace Express {
    interface Request {
      botUser?: BotAuthPayload
      rawBody?: Buffer
    }
  }
}

function getJwtSecret(): string {
  return process.env.BOT_JWT_SECRET || 'ceyraa-bot-jwt-secret-change-in-vercel-env'
}

export function signBotToken(payload: BotAuthPayload): string {
  const options: SignOptions = {
    expiresIn: (process.env.BOT_JWT_EXPIRES_IN || '7d') as SignOptions['expiresIn']
  }
  return jwt.sign(payload, getJwtSecret(), options)
}

export function verifyBotToken(token: string): BotAuthPayload {
  return jwt.verify(token, getJwtSecret()) as BotAuthPayload
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10)
}

export async function comparePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash)
}

export function requireBotAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }

  const token = header.slice(7).trim()
  try {
    req.botUser = verifyBotToken(token)
    next()
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
  }
}

export function requireBotRole(...roles: BotUserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.botUser) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (!roles.includes(req.botUser.role)) {
      res.status(403).json({ error: 'Insufficient permissions for this action' })
      return
    }
    next()
  }
}
