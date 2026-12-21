import axios from 'axios'
import type { AiProvider } from '../types'

export interface LlmInlineImage {
  base64: string
  mimeType: string
  label?: string
}

export interface LlmCallInput {
  provider: AiProvider
  model: string
  apiKey?: string | null
  temperature: number
  maxTokens: number
  systemPrompt: string
  messages: Array<{
    role: 'user' | 'assistant'
    content: string
    image?: LlmInlineImage | null
    referenceImages?: LlmInlineImage[]
  }>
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

async function callGeminiModel(
  apiKey: string,
  modelName: string,
  input: LlmCallInput
): Promise<LlmCallOutput> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    modelName
  )}:generateContent?key=${encodeURIComponent(apiKey)}`

  const contents = input.messages.map((m) => {
    const parts: any[] = [{ text: m.content || ' ' }]
    if (m.image?.base64 && m.image?.mimeType) {
      parts.push({ text: m.image.label || 'CUSTOMER SENT THIS IMAGE:' })
      parts.push({
        inline_data: {
          mime_type: m.image.mimeType,
          data: m.image.base64
        }
      })
    }
    if (Array.isArray(m.referenceImages) && m.referenceImages.length > 0) {
      for (const ref of m.referenceImages) {
        if (!ref.base64) continue
        if (ref.label) parts.push({ text: ref.label })
        parts.push({
          inline_data: {
            mime_type: ref.mimeType || 'image/jpeg',
            data: ref.base64
          }
        })
      }
    }
    return {
      role: m.role === 'assistant' ? 'model' : 'user',
      parts
    }
  })

  // Gemini 3 models use thinking tokens; ensure ample output token budget & bounded thinking!
  const generationConfig: Record<string, any> = {
    temperature: input.temperature,
    maxOutputTokens: Math.max(2048, input.maxTokens),
    responseMimeType: 'application/json'
  }
  if (modelName.includes('gemini-3') || modelName.includes('2.5')) {
    generationConfig.thinkingConfig = { thinkingBudget: 256 }
  }

  const { data } = await axios.post(
    url,
    {
      system_instruction: { parts: [{ text: input.systemPrompt }] },
      contents,
      generationConfig
    },
    { timeout: 25000 }
  )

  const text =
    data?.candidates?.[0]?.content?.parts
      ?.filter((p: any) => !p.thought && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join('') || ''

  return {
    rawText: text,
    promptTokens: data?.usageMetadata?.promptTokenCount || 0,
    completionTokens: data?.usageMetadata?.candidatesTokenCount || 0,
    providerUsed: 'GEMINI',
    modelUsed: modelName
  }
}

export async function invokeLlmProvider(input: LlmCallInput): Promise<LlmCallOutput | null> {
  const apiKey = resolveApiKey(input.provider, input.apiKey)
  if (input.provider === 'MOCK' || !apiKey) return null

  try {
    if (input.provider === 'GEMINI') {
      const strongModel =
        process.env.GEMINI_STRONG_MODEL || input.model || 'gemini-3-flash-preview'
      const freeModel = process.env.GEMINI_FREE_MODEL || 'gemini-3.1-flash-lite'
      const candidates = Array.from(
        new Set(
          [strongModel, freeModel, 'gemini-3-flash-preview', 'gemini-3.1-flash-lite'].filter(
            (m) => Boolean(m) && !m.includes('2.5-flash')
          )
        )
      )

      for (const candidate of candidates) {
        try {
          const out = await callGeminiModel(apiKey, candidate, input)
          if (out.rawText && out.rawText.trim()) return out
        } catch (err: any) {
          // eslint-disable-next-line no-console
          console.warn(
            `[Cey-Bot AI] Gemini model "${candidate}" failed:`,
            err?.response?.data?.error?.message || err?.message
          )
        }
      }
      return null
    }

    if (input.provider === 'OPENAI') {
      const { data } = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {
          model: input.model || 'gpt-4o-mini',
          temperature: input.temperature,
          max_tokens: Math.max(1200, input.maxTokens),
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: input.systemPrompt },
            ...input.messages.map((m) =>
              m.image?.base64
                ? {
                    role: m.role,
                    content: [
                      { type: 'text', text: m.content || 'Customer sent this image' },
                      {
                        type: 'image_url',
                        image_url: {
                          url: `data:${m.image.mimeType};base64,${m.image.base64}`
                        }
                      }
                    ]
                  }
                : { role: m.role, content: m.content }
            )
          ]
        },
        {
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          timeout: 22000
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

    if (input.provider === 'ANTHROPIC') {
      const modelName = input.model || 'claude-3-5-haiku-latest'
      const { data } = await axios.post(
        'https://api.anthropic.com/v1/messages',
        {
          model: modelName,
          max_tokens: Math.max(1200, input.maxTokens),
          temperature: input.temperature,
          system: input.systemPrompt,
          messages: input.messages.map((m) => ({ role: m.role, content: m.content }))
        },
        {
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json'
          },
          timeout: 22000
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
  } catch (err: any) {
    // eslint-disable-next-line no-console
    console.warn('[Cey-Bot AI] LLM provider error:', err?.response?.data || err?.message)
  }

  return null
}
