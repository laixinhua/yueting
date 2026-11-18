import type { LyricChar, LyricLine, LyricTrack } from '../types/lyrics'
import { buildCharTimings } from './lyricsTiming'

/**
 * 逐字歌词（卡拉OK）解析器。零外部依赖、纯函数。
 *
 * 支持网易云 klyric / 酷狗 KRC 解密后常见的「增强 LRC」内嵌逐字标签：
 *   [00:12.34]<00:12.34>我<00:12.80>爱<00:13.42>你
 * 兼容 2 位（百分秒）与 3 位（毫秒）小数。
 *
 * - 逐字 start/end 来自真实时间戳，不是按字数均分 → 供精准逐字高亮与后续评分使用；
 * - 没有逐字标签的行仍走 buildCharTimings 均分降级，渲染不破坏；
 * - 逐字行标记 wordTimed=true，渲染层据此选择「真实逐字」还是「行级扫光」。
 */

const META_LINE =
  /^(作词|作曲|编曲|制作|和声|吉他|贝斯|鼓|录音|混音|发行|推广|SP|和声编写|录音工程|录音助理)/

function makeLineTagRe(): RegExp {
  return /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g
}
function makeWordTagRe(): RegExp {
  return /<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>/g
}

/** 毫秒段换算成秒：2 位=百分秒，3 位=毫秒 */
function fracToSec(frac: string | undefined): number {
  if (!frac) return 0
  return frac.length === 2 ? Number(frac) / 100 : Number(frac) / 1000
}

function tagTimeSec(min: string, sec: string, frac?: string): number {
  return Number(min) * 60 + Number(sec) + fracToSec(frac)
}

/** 解析 [offset:±ms]（毫秒 → 秒），无则 0 */
export function parseOffsetSec(text: string): number {
  const m = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(text)
  return m ? Number(m[1]) / 1000 : 0
}

export interface KaraokeRow {
  time: number
  text: string
  /** 真实逐字时间；无逐字标签时为 null，调用方均分降级 */
  wordChars: LyricChar[] | null
}

/** 是否含逐字标签（供上层判断是否走逐字解析） */
export function hasWordTimestamps(lrc: string): boolean {
  return makeWordTagRe().test(lrc)
}

/**
 * 解析正文里 <mm:ss.xx>字 序列 → 真实逐字时间。
 * 每字 end = 下一字 start；末字用字数估算一个演唱时长。
 */
function parseWordChars(body: string): LyricChar[] | null {
  const re = makeWordTagRe()
  const matches = [...body.matchAll(re)]
  if (!matches.length) return null

  const chars: LyricChar[] = []
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i]!
    const tagEnd = cur.index! + cur[0].length
    const nextStart = i + 1 < matches.length ? matches[i + 1]!.index! : body.length
    const word = body.slice(tagEnd, nextStart)
    if (!word) continue
    chars.push({ t: word, start: tagTimeSec(cur[1]!, cur[2]!, cur[3]), end: 0 })
  }
  if (!chars.length) return null

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!
    if (i + 1 < chars.length) {
      c.end = Math.max(c.start + 0.02, chars[i + 1]!.start)
    } else {
      const n = [...c.t].length || 1
      c.end = c.start + Math.max(0.35, n * 0.24)
    }
  }
  return chars
}

/** 解析带内嵌逐字标签的歌词文本为行 */
export function parseKaraokeRows(lrc: string): KaraokeRow[] {
  const rows: KaraokeRow[] = []
  const normalized = lrc.replace(/\r\n?/g, '\n')
  const lineTagRe = makeLineTagRe()

  for (const raw of normalized.split('\n')) {
    const line = raw.trim()
    if (!line) continue

    lineTagRe.lastIndex = 0
    const times: number[] = []
    let m: RegExpExecArray | null
    while ((m = lineTagRe.exec(line)) !== null) {
      times.push(tagTimeSec(m[1]!, m[2]!, m[3]))
    }
    if (!times.length) continue

    const body = line.replace(makeLineTagRe(), '').trim()
    if (!body || META_LINE.test(body.replace(/\s/g, ''))) continue

    const wordChars = parseWordChars(body)
    const displayText = wordChars ? wordChars.map((c) => c.t).join('') : body
    if (!displayText) continue

    for (const time of times) {
      rows.push({
        time,
        text: displayText,
        wordChars: wordChars ? wordChars.map((c) => ({ ...c })) : null,
      })
    }
  }

  rows.sort((a, b) => a.time - b.time || a.text.localeCompare(b.text))
  return rows
}

/** 把逐字行转成 LyricTrack，逐字行标记 wordTimed=true */
export function karaokeRowsToTrack(
  rows: KaraokeRow[],
  songDuration: number,
  offsetSec = 0,
): LyricTrack | null {
  if (!rows.length) return null
  const duration = songDuration > 0 ? songDuration : rows[rows.length - 1]!.time + 8

  let hasWordTimed = false
  const lines: LyricLine[] = rows.map((row, i) => {
    const nextTime = rows[i + 1]?.time ?? duration
    const start = row.time + offsetSec
    const end = Math.max(start + 0.05, Math.min(nextTime + offsetSec, duration))

    if (row.wordChars && row.wordChars.length) {
      hasWordTimed = true
      const chars = row.wordChars.map((c) => ({
        t: c.t,
        start: c.start + offsetSec,
        end: Math.min(c.end + offsetSec, end),
      }))
      return { text: row.text, start, end, chars, wordTimed: true }
    }
    return { text: row.text, start, end, chars: fallbackChars(row.text, start, end) }
  })

  return { lines, timeline: 'lrc', offsetSec, wordTimed: hasWordTimed }
}

/** 解析带逐字标签的完整歌词文本 */
export function parseKaraokeLrc(lrc: string, songDuration: number): LyricTrack | null {
  const offsetSec = parseOffsetSec(lrc)
  return karaokeRowsToTrack(parseKaraokeRows(lrc), songDuration, offsetSec)
}

/**
 * 智能解析：有逐字标签走逐字解析，否则返回 null（调用方回退标准 LRC）。
 * 这样上游给 klyric（逐字）还是 lrc（行级），调用方都无需关心。
 */
export function parseLrcWithKaraoke(lrc: string, songDuration: number): LyricTrack | null {
  return hasWordTimestamps(lrc) ? parseKaraokeLrc(lrc, songDuration) : null
}

function fallbackChars(text: string, s: number, e: number): LyricChar[] {
  return buildCharTimings(text, s, e)
}
