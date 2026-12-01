import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { EbnrApiError } from './ebnr'
import { parseLrcToTrack } from '../utils/lrcParse'
import type { LyricTrack } from '../types/lyrics'

const BASE =
  (import.meta.env.VITE_NETEASE_LYRIC_BASE as string | undefined)?.replace(/\/$/, '') ??
  '/api/netease-lyric'

interface NeteaseLyricResponse {
  code?: number
  lrc?: { lyric?: string }
  /** 网易云逐字歌词（QRC，内嵌 <mm:ss.xx> 标签）；酷狗源解密后也可能走这里 */
  klyric?: { lyric?: string }
  tlyric?: { lyric?: string }
}

const cache = new Map<number, { lrc: string; klyric?: string | null }>()
const trackCache = new Map<number, LyricTrack>()

/** 网易云官方歌词接口：与代理响应结构一致，且可能携带 klyric 逐字数据 */
const OFFICIAL_LYRIC_URL = (id: number) =>
  `https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`
const PROXY_LYRIC_URL = (id: number) => `${BASE}/lyric?id=${id}`

interface LyricFetchResult {
  /** null 整体表示服务不可用（应换下一个源）；lrc/klyric 均空表示「确认无歌词」 */
  serviceOk: boolean
  lrc: string | null
  klyric: string | null
}

function parseBody(data: unknown): unknown {
  if (typeof data === 'string') {
    const trimmed = data.trim()
    if (!trimmed) return null
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return null
    }
  }
  return data
}

/** 校验 klyric 是否为可用的逐字歌词（需同时具备行级与逐字时间标签） */
function usableWordTimed(text: string | null): string | null {
  if (text && /\[\d{1,2}:\d{2}/.test(text) && /<\d{1,2}:\d{2}/.test(text)) return text
  return null
}

async function requestLyricJson(url: string, withReferer: boolean): Promise<unknown> {
  // native 上走 CapacitorHttp（原生网络栈，绕开 WebView CORS）；Web 走 fetch（dev 由 vite proxy 转发）。
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (withReferer) headers['Referer'] = 'https://music.163.com/'
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers,
      connectTimeout: 8_000,
      readTimeout: 15_000,
    })
    if (res.status && res.status >= 400) {
      throw new EbnrApiError(`歌词服务错误（${res.status}）`, res.status)
    }
    return parseBody(res.data)
  }
  const res = await fetch(url, { headers })
  if (!res.ok) {
    throw new EbnrApiError(`歌词服务错误（${res.status}）`, res.status)
  }
  return res.json()
}

async function fetchFromSource(
  url: string,
  withReferer: boolean,
): Promise<LyricFetchResult> {
  let data: unknown
  try {
    data = await requestLyricJson(url, withReferer)
  } catch {
    return { serviceOk: false, lrc: null, klyric: null }
  }
  if (!data || typeof data !== 'object') return { serviceOk: false, lrc: null, klyric: null }
  const d = data as NeteaseLyricResponse
  return {
    serviceOk: true,
    lrc: d.lrc?.lyric?.trim() || null,
    klyric: usableWordTimed(d.klyric?.lyric?.trim() || null),
  }
}

/**
 * 取歌词原文。多源尝试：
 * 1. 原生端：网易云官方接口优先（带 klyric 逐字数据），netstart 代理兜底；
 * 2. Web 端：仅走 vite proxy（官方接口有 CORS 限制）。
 * 返回首选用于解析的文本：有 klyric（真逐字）优先，否则 lrc。
 */
export async function fetchNeteaseLyricText(trackId: number): Promise<string | null> {
  const cached = cache.get(trackId)
  if (cached) return cached.klyric || cached.lrc || null

  const candidates = Capacitor.isNativePlatform()
    ? [
        { url: OFFICIAL_LYRIC_URL(trackId), withReferer: true },
        { url: PROXY_LYRIC_URL(trackId), withReferer: false },
      ]
    : [{ url: PROXY_LYRIC_URL(trackId), withReferer: false }]

  let final: { lrc: string | null; klyric: string | null } | null = null
  for (const candidate of candidates) {
    const result = await fetchFromSource(candidate.url, candidate.withReferer)
    if (!result.serviceOk) continue
    // 服务正常即停：确认无歌词时也不必再换源（多源同曲结果一致）
    final = { lrc: result.lrc, klyric: result.klyric }
    break
  }

  if (!final) {
    throw new EbnrApiError('无法连接歌词服务，请检查网络')
  }

  cache.set(trackId, { lrc: final.lrc || '', klyric: final.klyric })
  return final.klyric || final.lrc
}

export async function fetchNeteaseLyric(
  trackId: number,
  songDuration: number,
): Promise<LyricTrack | null> {
  const cachedTrack = trackCache.get(trackId)
  if (cachedTrack) {
    const raw = cache.get(trackId)
    const reparsed = raw ? parseLrcToTrack(raw.klyric || raw.lrc, songDuration) : null
    if (reparsed) {
      trackCache.set(trackId, reparsed)
      return reparsed
    }
    return cachedTrack
  }

  const lrcText = await fetchNeteaseLyricText(trackId)
  if (!lrcText) return null

  const track = parseLrcToTrack(lrcText, songDuration)
  if (track) trackCache.set(trackId, track)
  return track
}
