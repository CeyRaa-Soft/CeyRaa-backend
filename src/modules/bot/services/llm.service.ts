import axios from 'axios'
import type { AiProvider } from '../types'

export interface LlmCallInput {
  provider: AiProvider
  model: string
  apiKey?: string | null
  temperature: number
  maxTokens: number
  systemPrompt: string
  messages: Array<{ role: 'user' | 'assistant'; content: string }>
}

export interface LlmCallOutput {
  rawText: string
  promptTokens: number
  completionTokens: number
  providerUsed: AiProvider
  modelUsed: string
}

function resolveApiKey(provider: AiProvider, dbKey?: string | null): string {
  if (dbKey && dbKey.trim()) return dbKey.trim()
  switch (provider) {
    case 'OPENAI':
      return process.env.OPENAI_API_KEY || ''
    case 'GEMINI':
      return process.env.GEMINI_API_KEY || ''
    case 'ANTHROPIC':
      return process.env.ANTHROPIC_API_KEY || ''
    default:
      return ''
  }
}

export async function invokeLlmProvider(input: LlmCallInput): Promise<LlmCallOutput | null> {
  const apiKey = resolveApiKey(input.provider, input.apiKey)
  if (input.provider === 'MOCK' || !apiKey) return null

  try {
    if (input.provider === 'OPENAI') {
      const { data } = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {
          model: input.model || 'gpt-4o-mini',
          temperature: input.temperature,
          max_tokens: input.maxTokens,
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: input.systemPrompt }, ...input.messages]
        },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          timeout: 25000
        }
      )
      return {
        rawText: data?.choices?.[0]?.message?.content || '',
        promptTokens: data?.usage?.prompt_tokens || 0,
        completionTokens: data?.usage?.completion_tokens || 0,
        providerUsed: 'OPENAI',
        modelUsed: input.model || 'gpt-4o-mini'
      }
    }

    if (input.provider === 'GEMINI') {
      const modelName = input.model || 'gemini-2.5-flash'
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        modelName
      )}:generateContent?key=${encodeURIComponent(apiKey)}`
      const contents = input.messages.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }))
      const { data } = await axios.post(
        url,
        {
          system_instruction: { parts: [{ text: input.systemPrompt }] },
          contents,
          generationConfig: {
            temperature: input.temperature,
            maxOutputTokens: input.maxTokens,
            responseMimeType: 'application/json'
          }
        },
        { timeout: 25000 }
      )
      const text =
        data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || '').join('') || ''
      return {
        rawText: text,
        promptTokens: data?.usageMetadata?.promptTokenCount || 0,
        completionTokens: data?.usageMetadata?.candidatesTokenCount || 0,
        providerUsed: 'GEMINI',
        modelUsed: modelName
      }
    }

    if (input.provider === 'ANTHROPIC') {
      const modelName = input.model || 'claude-3-5-haiku-latest'
      const { data } = await axios.post(
        'https://api.anthropic.com/v1/messages',
        {
          model: modelName,
          max_tokens: input.maxTokens,
          temperature: input.temperature,
          system: input.systemPrompt,
          messages: input.messages
        },
        {
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json'
          },
          timeout: 25000
        }
      )
      const text =
        data?.content?.map((c: any) => (c.type === 'text' ? c.text : '')).join('') || ''
      return {
        rawText: text,
        promptTokens: data?.usage?.input_tokens || 0,
        completionTokens: data?.usage?.output_tokens || 0,
        providerUsed: 'ANTHROPIC',
        modelUsed: modelName
      }
    }
  } catch {
    // Gracefully fall back to grounded catalog engine
  }

  return null
}
