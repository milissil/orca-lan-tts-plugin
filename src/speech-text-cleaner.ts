/**
 * Sanitizes Markdown/code/paths/hashes into natural spoken prose and splits streaming replies into
 * low-latency sentences with a monotonic raw-source cursor.
 */

const MIN_SENTENCE_CHARS = 8
const MAX_CLAUSE_CHARS = 120
const HARD_WRAP_CHARS = 160

const STRONG_BREAK_RE = /[。！？!?\n；;]/
const SOFT_BREAK_RE = /[，,、：:]/

const PURE_WIN_PATH_LINE_RE = /^\s*[-*+>]?\s*["'`]?[A-Za-z]:\\[^\s"'`]+["'`]?\s*$/gm
const PURE_POSIX_PATH_LINE_RE =
  /^\s*[-*+>]?\s*["'`]?\/(?:[A-Za-z0-9._-]+\/){2,}[^\s"'`]*["'`]?\s*$/gm
const PURE_FILE_URI_LINE_RE = /^\s*[-*+>]?\s*["'`]?file:\/\/\/?[^\s"'`]+["'`]?\s*$/gim
const PURE_HASH_LINE_RE =
  /^\s*[-*+>]?\s*(?:SHA-?256|SHA-?1|MD5)?\s*[:：]?\s*["'`]?(?:0x)?[0-9a-fA-F]{24,}["'`]?\s*$/gim
const FILE_URI_INLINE_RE = /file:\/\/\/?[^\s"'`<>|)\]},，。！？；：]+/gi
const WIN_PATH_INLINE_RE =
  /[A-Za-z]:\\(?:[^\s"'`<>|)\]},，。！？；：]+\\)+[^\s"'`<>|)\]},，。！？；：]*/g
const POSIX_PATH_INLINE_RE =
  /(^|[\s(（"'])\/(?:[A-Za-z0-9._-]+\/){2,}[A-Za-z0-9._-]+(?=$|[\s)）"'.,，。！？；：])/g
const UUID_RE = /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g
const LONG_HEX_HASH_RE = /\b(?:0x)?(?:(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{16,}|[0-9a-fA-F]{24,})\b/g
const TABLE_DIVIDER_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/gm
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/gm
const SILENT_NO_REPLY_RE = /^NO_REPLY$/i

export function isSilentAssistantPlaceholder(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') {
    return true
  }
  const trimmed = raw.trim()
  return trimmed.length === 0 || SILENT_NO_REPLY_RE.test(trimmed)
}

export function cleanMarkdownForSpeech(raw: string): string {
  if (!raw || isSilentAssistantPlaceholder(raw)) {
    return ''
  }
  let text = raw
  text = text.replace(/```[\s\S]*?```/g, '。代码片段省略。')
  const openFenceIdx = text.indexOf('```')
  if (openFenceIdx !== -1) {
    text = text.slice(0, openFenceIdx)
  }
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/https?:\/\/\S+/g, ' 相关链接 ')
  text = text.replace(TABLE_DIVIDER_RE, '')
  text = text.replace(TABLE_ROW_RE, '')
  text = text.replace(PURE_FILE_URI_LINE_RE, '')
  text = text.replace(PURE_WIN_PATH_LINE_RE, '')
  text = text.replace(PURE_POSIX_PATH_LINE_RE, '')
  text = text.replace(PURE_HASH_LINE_RE, '')
  text = text.replace(/`([^`]+)`/g, '$1')
  text = text.replace(FILE_URI_INLINE_RE, ' 文件 ')
  text = text.replace(WIN_PATH_INLINE_RE, ' 文件 ')
  text = text.replace(POSIX_PATH_INLINE_RE, '$1文件')
  text = text.replace(UUID_RE, ' ')
  text = text.replace(LONG_HEX_HASH_RE, ' ')
  text = text.replace(/^\s{0,3}#{1,6}\s+/gm, '')
  text = text.replace(/^\s*>\s?/gm, '')
  text = text.replace(/^\s*[-*+]\s+/gm, '')
  text = text.replace(/^\s*\d+\.\s+/gm, '')
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, '。')
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1')
  text = text.replace(/__([^_]+)__/g, '$1')
  text = text.replace(/\*([^*\n]+)\*/g, '$1')
  text = text.replace(/~~([^~]+)~~/g, '$1')
  text = text.replace(/[`*~^|]/g, ' ')
  text = text.replace(/[ \t\r]+/g, ' ')
  text = text.replace(/\n{2,}/g, '\n')
  return text.trim()
}

function isSpeakable(chunk: string): boolean {
  return /[\p{L}\p{N}]/u.test(chunk)
}

function isAsciiPeriodBreak(text: string, index: number): boolean {
  if (text[index] !== '.') {
    return false
  }
  const prev = index > 0 ? text[index - 1]! : ''
  const next = index + 1 < text.length ? text[index + 1]! : ''
  if (/\d/.test(prev) && /\d/.test(next)) {
    return false
  }
  return next === ' ' || next === '\n' || next === '\t'
}

function hasUnclosedInlineMarkdown(slice: string): boolean {
  const doubleStars = (slice.match(/\*\*/g) ?? []).length
  if (doubleStars % 2 === 1) {
    return true
  }
  const backticks = (slice.match(/`/g) ?? []).length
  if (backticks % 2 === 1) {
    return true
  }
  const lastOpenBracket = slice.lastIndexOf('[')
  if (lastOpenBracket !== -1) {
    const tail = slice.slice(lastOpenBracket)
    if (!/^\[[^\]]+\]\([^)]+\)/.test(tail)) {
      return true
    }
  }
  return false
}

export class StreamingSentenceSplitter {
  private rawCursor = 0
  private inCodeFence = false
  private lastRawText = ''

  reset(): void {
    this.rawCursor = 0
    this.inCodeFence = false
    this.lastRawText = ''
  }

  pushFullText(rawFullText: string): string[] {
    if (rawFullText.length < this.rawCursor) {
      this.rawCursor = rawFullText.length
    }
    this.lastRawText = rawFullText
    return this.extract(false)
  }

  flush(finalRawText?: string): string[] {
    if (finalRawText !== undefined) {
      if (finalRawText.length < this.rawCursor) {
        this.rawCursor = finalRawText.length
      }
      this.lastRawText = finalRawText
    }
    return this.extract(true)
  }

  private extract(finalFlush: boolean): string[] {
    const out: string[] = []
    const raw = this.lastRawText

    while (this.rawCursor < raw.length) {
      const remaining = raw.slice(this.rawCursor)

      if (this.inCodeFence) {
        const closeIdx = remaining.indexOf('```')
        if (closeIdx === -1) {
          if (finalFlush) {
            this.rawCursor = raw.length
            this.inCodeFence = false
          }
          break
        }
        this.rawCursor += closeIdx + 3
        this.inCodeFence = false
        continue
      }

      const fenceIdx = remaining.indexOf('```')
      const segmentEndLimit = fenceIdx === -1 ? remaining.length : fenceIdx

      if (fenceIdx === 0) {
        this.rawCursor += 3
        this.inCodeFence = true
        out.push('代码片段省略。')
        continue
      }

      const candidate = remaining.slice(0, segmentEndLimit)
      let splitPos = -1

      for (let i = 0; i < candidate.length; i++) {
        const ch = candidate[i]!
        const isStrong = STRONG_BREAK_RE.test(ch) || isAsciiPeriodBreak(candidate, i)
        if (isStrong) {
          const prefix = candidate.slice(0, i + 1)
          const cleanedPrefix = cleanMarkdownForSpeech(prefix)
          if (cleanedPrefix.length >= MIN_SENTENCE_CHARS && !hasUnclosedInlineMarkdown(prefix)) {
            splitPos = i + 1
            break
          }
        }
        if (i + 1 >= MAX_CLAUSE_CHARS && SOFT_BREAK_RE.test(ch)) {
          const prefix = candidate.slice(0, i + 1)
          if (!hasUnclosedInlineMarkdown(prefix)) {
            splitPos = i + 1
            break
          }
        }
      }

      if (splitPos === -1 && fenceIdx !== -1) {
        splitPos = fenceIdx
      } else if (splitPos === -1 && candidate.length >= HARD_WRAP_CHARS) {
        splitPos = MAX_CLAUSE_CHARS
      } else if (splitPos === -1) {
        if (!finalFlush) {
          break
        }
        splitPos = candidate.length
      }

      const rawSlice = remaining.slice(0, splitPos)
      this.rawCursor += splitPos
      while (this.rawCursor < raw.length && /[ \t\r\n]/.test(raw[this.rawCursor]!)) {
        this.rawCursor += 1
      }

      const cleaned = cleanMarkdownForSpeech(rawSlice)
      if (cleaned.length > 0 && isSpeakable(cleaned)) {
        out.push(cleaned)
      }
    }

    return out
  }
}
