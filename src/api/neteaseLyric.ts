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

/**
 * 取歌词原文。
 * 返回首选用于解析的文本：有 klyric（真逐字）优先，否则 lrc。
 * 逐字行能带来精准卡拉OK高亮，且兼容普通 LRC 渲染。
 */
export async function fetchNeteaseLyricText(trackId: number): Promise<string | null> {
  const cached = cache.get(trackId)
  if (cached) return cached.klyric || cached.lrc || null

  const url = `${BASE}/lyric?id=${trackId}`
  let res: Response
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } })
  } catch {
    throw new EbnrApiError('无法连接歌词服务，请检查网络')
  }

  if (!res.ok) {
    throw new EbnrApiError(`歌词服务错误（${res.status}）`, res.status)
  }

  const data = (await res.json()) as NeteaseLyricResponse
  const lrcText = data.lrc?.lyric?.trim() || null
  let klyricText = data.klyric?.lyric?.trim() || null
  // klyric 只有在同时具备「行级时间标签」和「逐字标签」时才是可用的逐字歌词；
  // 有些曲目的 klyric 只有零散翻译或空串，此时必须回退 lrc，否则歌词会缺失。
  if (klyricText && !(/\[\d{1,2}:\d{2}/.test(klyricText) && /<\d{1,2}:\d{2}/.test(klyricText))) {
    klyricText = null
  }
  cache.set(trackId, { lrc: lrcText || '', klyric: klyricText })
  // 逐字歌词优先：klyric 带 <mm:ss.xx> 真逐字时间，解析后卡拉OK逐字高亮更准
  return klyricText || lrcText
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
