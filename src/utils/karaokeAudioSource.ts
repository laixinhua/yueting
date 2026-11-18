import { Capacitor, CapacitorHttp } from '@capacitor/core'

/**
 * 伴奏模式的音源准备。
 *
 * Web Audio 的 createMediaElementSource() 对跨域音源有 CORS 限制：网易云 CDN 不带
 * 允许跨域的头，直接挂 Worklet 会输出静音。因此伴奏打开时先用 Capacitor 原生 HTTP
 * 把当前歌曲拉成 Blob（原生网络栈不受 WebView CORS 限制），再交给 audio 元素。
 *
 * 只缓存「当前一首」的 Blob，切歌或切回原唱时释放，避免长歌单把内存撑爆。
 */

let cachedSourceUrl: string | null = null
let cachedBlobUrl: string | null = null

const NETEASE_REFERER = { Referer: 'https://music.163.com/' }

export function isKaraokeBlobUrl(url: string): boolean {
  return url.startsWith('blob:')
}

/**
 * 本地文件音源：Capacitor.convertFileSrc 生成 `http(s)://localhost/_capacitor_file_/...`，
 * 与 WebView 页面同源，createMediaElementSource 不会按跨域静音处理，
 * 因此可直接挂 Worklet，无需（也不能）经原生 HTTP 转下载为 Blob。
 */
export function isLocalAudioSource(url: string): boolean {
  if (!url) return false
  if (!/^https?:\/\//i.test(url)) return true
  try {
    return new URL(url).pathname.includes('/_capacitor_file_')
  } catch {
    return false
  }
}

function mimeFromUrl(url: string): string {
  const clean = url.split('?')[0].split('#')[0].toLowerCase()
  if (clean.endsWith('.m4a') || clean.endsWith('.mp4')) return 'audio/mp4'
  if (clean.endsWith('.flac')) return 'audio/flac'
  if (clean.endsWith('.ogg')) return 'audio/ogg'
  if (clean.endsWith('.wav')) return 'audio/wav'
  if (clean.endsWith('.aac')) return 'audio/aac'
  return 'audio/mpeg'
}

function decodeResponseData(data: unknown): Uint8Array {
  // Android 原生 CapacitorHttp 的 arraybuffer/blob 会经 JS 桥传成 base64 字符串。
  if (typeof data === 'string') {
    const binary = atob(data.replace(/\s/g, ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return bytes
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength)
  }
  throw new Error('UNSUPPORTED_AUDIO_RESPONSE')
}

function headerValue(headers: Record<string, string> | undefined, key: string): string | undefined {
  if (!headers) return undefined
  const hit = Object.keys(headers).find((name) => name.toLowerCase() === key.toLowerCase())
  return hit ? headers[hit] : undefined
}

function revokeCached(): void {
  if (cachedBlobUrl) URL.revokeObjectURL(cachedBlobUrl)
  cachedBlobUrl = null
  cachedSourceUrl = null
}

export function releaseKaraokeBlobUrl(blobUrl: string): void {
  if (cachedBlobUrl === blobUrl) revokeCached()
}

/**
 * 取得可用于 Web Audio 的同源 blob: 音源。
 * 同一 URL 重复调用直接复用；换歌时自动释放上一首的 Blob。
 */
export async function getKaraokeBlobUrl(sourceUrl: string): Promise<string> {
  if (!sourceUrl) throw new Error('EMPTY_AUDIO_URL')
  if (cachedSourceUrl === sourceUrl && cachedBlobUrl) return cachedBlobUrl

  let bytes: Uint8Array
  let mimeType = mimeFromUrl(sourceUrl)

  if (Capacitor.isNativePlatform()) {
    const response = await CapacitorHttp.get({
      url: sourceUrl,
      responseType: 'arraybuffer',
      headers: NETEASE_REFERER,
      connectTimeout: 15_000,
      readTimeout: 60_000,
    })
    if (response.status && (response.status < 200 || response.status >= 300)) {
      throw new Error(`AUDIO_HTTP_${response.status}`)
    }
    bytes = decodeResponseData(response.data)
    mimeType = headerValue(response.headers, 'content-type') || mimeType
  } else {
    // Web 端仅用于本地开发；CDN 若不放行 CORS 会失败，调用方会回退原唱。
    const response = await fetch(sourceUrl)
    if (!response.ok) throw new Error(`AUDIO_HTTP_${response.status}`)
    bytes = new Uint8Array(await response.arrayBuffer())
    mimeType = response.headers.get('content-type') || mimeType
  }

  if (bytes.byteLength === 0) throw new Error('EMPTY_AUDIO_DATA')

  revokeCached()
  const blob = new Blob([bytes as unknown as BlobPart], { type: mimeType })
  cachedBlobUrl = URL.createObjectURL(blob)
  cachedSourceUrl = sourceUrl
  return cachedBlobUrl
}
