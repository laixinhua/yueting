import { useCallback, useEffect, useRef, useState } from 'react'
import { Capacitor } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Playback } from '../plugins/playback'
import { KaraokeAudioGraph } from '../audio/karaokeWorklet'
import { getKaraokeBlobUrl, isKaraokeBlobUrl, isLocalAudioSource, releaseKaraokeBlobUrl } from '../utils/karaokeAudioSource'
import { markNeteaseAudioUrlWarmed, setMainPlaybackState } from '../utils/neteaseSong'

function sleep(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms))
}

function isAutoplayBlocked(err: unknown): boolean {
  return err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'AbortError')
}

function isAppBackground(appInBackground: boolean): boolean {
  return appInBackground || document.hidden
}

export interface PlayerProgress {
  currentTime: number
  duration: number
  progress: number
}

let progressSnapshot: PlayerProgress = { currentTime: 0, duration: 0, progress: 0 }
const progressListeners = new Set<() => void>()

function emitProgress(currentTime: number, duration: number) {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0
  progressSnapshot = {
    currentTime,
    duration: dur,
    progress: dur > 0 ? currentTime / dur : 0,
  }
  progressListeners.forEach((l) => l())
}

export function subscribeProgress(cb: () => void) {
  progressListeners.add(cb)
  return () => {
    progressListeners.delete(cb)
  }
}

export function getProgressSnapshot() {
  return progressSnapshot
}

export function useAudioPlayer() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const onEndedRef = useRef<(() => void) | null>(null)
  const mediaRecoverRef = useRef<(() => Promise<boolean>) | null>(null)
  const loadGenRef = useRef(0)
  const endedSrcRef = useRef('')
  const pendingAutoplayRef = useRef(false)
  const intendedPlayingRef = useRef(false)
  const rafRef = useRef(0)
  const watchTimerRef = useRef(0)
  const resumeCooldownRef = useRef(0)
  const lastUiTimeRef = useRef(0)
  const stallCheckRef = useRef({ time: 0, at: 0 })
  const appInBackgroundRef = useRef(false)
  const nativeEndScheduledAtRef = useRef(0)
  const lastNativeScheduleRef = useRef(0)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 伴奏（人声消除）状态：true 时 audio 挂 Worklet，音源为同源 Blob */
  const [karaokeMode, setKaraokeModeState] = useState(false)
  const [karaokeError, setKaraokeError] = useState<string | null>(null)
  const karaokeGraphRef = useRef<KaraokeAudioGraph | null>(null)
  const karaokeModeRef = useRef(false)
  const karaokeSwitchGenRef = useRef(0)
  const originalSrcRef = useRef('')
  const activeBlobUrlRef = useRef<string | null>(null)
  /** 同一播放尝试只上报一次错误，避免「该歌曲暂无法播放」与「网络错误」叠加成两条提示 */
  const errorShownSessionRef = useRef(false)

  // 进度外部 store：供进度条等高频订阅者使用，避免 currentTime 走 PlayerContext 造成 60fps 全局重渲染
  useEffect(() => {
    emitProgress(currentTime, duration)
  }, [currentTime, duration])

  const cancelNativeTrackEnd = useCallback(() => {
    nativeEndScheduledAtRef.current = 0
    if (Capacitor.isNativePlatform()) {
      void Playback.cancelTrackEnd().catch(() => {})
    }
  }, [])

  const syncNativeKeepAlive = useCallback((active: boolean) => {
    if (!Capacitor.isNativePlatform()) return
    void Playback.setKeepAlive({ active }).catch(() => {})
  }, [])

  const resetElement = useCallback((audio: HTMLAudioElement) => {
    cancelNativeTrackEnd()
    syncNativeKeepAlive(false)
    setMainPlaybackState(false)
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    if (activeBlobUrlRef.current) {
      releaseKaraokeBlobUrl(activeBlobUrlRef.current)
      activeBlobUrlRef.current = null
    }
    originalSrcRef.current = ''
    karaokeGraphRef.current?.setEnabled(false)
    endedSrcRef.current = ''
    pendingAutoplayRef.current = false
    intendedPlayingRef.current = false
    setCurrentTime(0)
    setDuration(0)
    setIsPlaying(false)
  }, [cancelNativeTrackEnd, syncNativeKeepAlive])

  const fireEndedOnce = useCallback((audio: HTMLAudioElement) => {
    const src = audio.currentSrc || audio.src
    if (!src || endedSrcRef.current === src) return
    endedSrcRef.current = src
    onEndedRef.current?.()
  }, [])

  const scheduleNativeTrackEnd = useCallback((audio: HTMLAudioElement) => {
    if (!Capacitor.isNativePlatform()) return
    if (!intendedPlayingRef.current || !Number.isFinite(audio.duration) || audio.duration <= 0) {
      cancelNativeTrackEnd()
      return
    }
    const remainingMs = Math.max(0, (audio.duration - audio.currentTime) * 1000)
    if (remainingMs <= 0) {
      fireEndedOnce(audio)
      return
    }
    const now = Date.now()
    const rescheduleMin = remainingMs < 30_000 ? 800 : 1500
    const driftLimit = remainingMs < 30_000 ? 800 : 2500
    if (now - lastNativeScheduleRef.current < rescheduleMin && nativeEndScheduledAtRef.current > 0) {
      const drift = Math.abs(nativeEndScheduledAtRef.current - (now + remainingMs))
      if (drift < driftLimit) return
    }
    lastNativeScheduleRef.current = now
    nativeEndScheduledAtRef.current = now + remainingMs
    void Playback.scheduleTrackEnd({ delayMs: Math.ceil(remainingMs + 200) }).catch(() => {})
  }, [cancelNativeTrackEnd, fireEndedOnce])

  const maybeFireNearEnd = useCallback(
    (audio: HTMLAudioElement) => {
      if (!intendedPlayingRef.current) return
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return

      const remaining = audio.duration - audio.currentTime
      if (audio.ended || remaining <= 0.05) {
        fireEndedOnce(audio)
        return
      }
      if (remaining <= 0.5) {
        fireEndedOnce(audio)
        return
      }
      if (!isAppBackground(appInBackgroundRef.current)) return
      if (audio.paused && remaining <= 10) {
        fireEndedOnce(audio)
      }
    },
    [fireEndedOnce],
  )

  const syncPlaybackProgress = useCallback(
    (audio: HTMLAudioElement) => {
      const t = audio.currentTime
      if (Number.isFinite(t)) {
        const now = Date.now()
        if (!isAppBackground(appInBackgroundRef.current) || now - lastUiTimeRef.current >= 2000) {
          lastUiTimeRef.current = now
          setCurrentTime(t)
        }
      }
      maybeFireNearEnd(audio)
      scheduleNativeTrackEnd(audio)
    },
    [maybeFireNearEnd, scheduleNativeTrackEnd],
  )

  const tryResumePlayback = useCallback(async (force = false) => {
    const audio = audioRef.current
    if (!audio?.src || !audio.paused) return false
    const shouldResume =
      pendingAutoplayRef.current || (force && intendedPlayingRef.current)
    if (!shouldResume) return false

    const now = Date.now()
    if (!force && now - resumeCooldownRef.current < 2500) return false
    resumeCooldownRef.current = now

    try {
      await audio.play()
      pendingAutoplayRef.current = false
      return true
    } catch (err) {
      if (isAutoplayBlocked(err)) {
        pendingAutoplayRef.current = true
      }
      return false
    }
  }, [])

  const checkEndedAfterResume = useCallback(
    (audio: HTMLAudioElement) => {
      if (!audio.src) return
      maybeFireNearEnd(audio)
      if (audio.ended) fireEndedOnce(audio)
    },
    [fireEndedOnce, maybeFireNearEnd],
  )

  const runPlaybackWatchTick = useCallback(() => {
    const el = audioRef.current
    if (!el?.src) return
    const active =
      intendedPlayingRef.current || pendingAutoplayRef.current || !el.paused || isLoading
    if (!active && !intendedPlayingRef.current) return

    if (!el.paused) {
      if (isAppBackground(appInBackgroundRef.current)) {
        const now = Date.now()
        if (
          el.currentTime === stallCheckRef.current.time &&
          now - stallCheckRef.current.at > 2000 &&
          intendedPlayingRef.current
        ) {
          const remaining = el.duration - el.currentTime
          if (Number.isFinite(remaining) && remaining <= 15) {
            fireEndedOnce(el)
            return
          }
        }
        if (el.currentTime !== stallCheckRef.current.time) {
          stallCheckRef.current = { time: el.currentTime, at: now }
        }
      }
      syncPlaybackProgress(el)
    } else if (intendedPlayingRef.current || pendingAutoplayRef.current) {
      if (pendingAutoplayRef.current) void tryResumePlayback()
      maybeFireNearEnd(el)
    }
  }, [fireEndedOnce, maybeFireNearEnd, syncPlaybackProgress, tryResumePlayback, isLoading])

  const waitUntilCanPlay = useCallback((audio: HTMLAudioElement, gen: number) => {
    return new Promise<boolean>((resolve) => {
      if (gen !== loadGenRef.current) {
        resolve(false)
        return
      }
      if (audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
        resolve(true)
        return
      }
      const cleanup = () => {
        audio.removeEventListener('canplay', onReady)
        audio.removeEventListener('error', onError)
      }
      const onReady = () => {
        cleanup()
        resolve(gen === loadGenRef.current)
      }
      const onError = () => {
        cleanup()
        resolve(false)
      }
      audio.addEventListener('canplay', onReady, { once: true })
      audio.addEventListener('error', onError, { once: true })
    })
  }, [])

  const runPlaybackWatchTickRef = useRef(runPlaybackWatchTick)
  runPlaybackWatchTickRef.current = runPlaybackWatchTick

  useEffect(() => {
    const audio = new Audio()
    audio.preload = 'metadata'
    audioRef.current = audio

    const syncTime = () => syncPlaybackProgress(audio)
    const syncDuration = () => {
      if (Number.isFinite(audio.duration)) {
        setDuration(audio.duration)
      }
    }
    const onPlay = () => {
      setIsPlaying(true)
      setError(null)
      errorShownSessionRef.current = false
      pendingAutoplayRef.current = false
      intendedPlayingRef.current = true
      const src = audio.currentSrc || audio.src
      // 伴奏时 audio.src 是 blob:，预热和原生保活要用原始 CDN 地址。
      const effectiveSrc = isKaraokeBlobUrl(src) ? originalSrcRef.current || src : src
      if (effectiveSrc) {
        markNeteaseAudioUrlWarmed(effectiveSrc)
        setMainPlaybackState(true, effectiveSrc)
      }
      scheduleNativeTrackEnd(audio)
      syncNativeKeepAlive(true)
    }
    const onPause = () => {
      setIsPlaying(false)
      if (!intendedPlayingRef.current) {
        setMainPlaybackState(false)
        cancelNativeTrackEnd()
        syncNativeKeepAlive(false)
      }
    }
    const onWaiting = () => setIsLoading(true)
    const onCanPlay = () => {
      setIsLoading(false)
      if (pendingAutoplayRef.current) void tryResumePlayback()
    }
    const onPlaying = () => setIsLoading(false)
    const onError = () => {
      void (async () => {
        const recovered = await mediaRecoverRef.current?.()
        if (recovered) return
        const code = audio.error?.code
        const src = audio.currentSrc || audio.src || ''
        const isNeteaseCdnBlocked = /music\.126\.net/i.test(src)
        const message = isNeteaseCdnBlocked
          ? '当前网络无法连接网易云音频服务器（music.126.net 被屏蔽），请切换网络或使用代理后重试'
          : code === MediaError.MEDIA_ERR_NETWORK
            ? '音频加载失败，请检查网络'
            : code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
              ? '该歌曲暂无法播放，请换一首'
              : '播放失败，请换一首或稍后重试'
        commitError(message)
      })()
    }
    const onEnded = () => fireEndedOnce(audio)

    audio.addEventListener('timeupdate', syncTime)
    audio.addEventListener('durationchange', syncDuration)
    audio.addEventListener('loadedmetadata', syncDuration)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('waiting', onWaiting)
    audio.addEventListener('canplay', onCanPlay)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('error', onError)
    audio.addEventListener('ended', onEnded)

    const scheduleWatch = () => {
      if (watchTimerRef.current) window.clearInterval(watchTimerRef.current)
      runPlaybackWatchTickRef.current()
      const ms = document.hidden ? 300 : 500
      watchTimerRef.current = window.setInterval(() => {
        runPlaybackWatchTickRef.current()
      }, ms)
    }
    scheduleWatch()

    const onVisibility = () => {
      appInBackgroundRef.current = document.visibilityState === 'hidden'
      syncPlaybackProgress(audio)
      maybeFireNearEnd(audio)
      scheduleWatch()
      if (document.visibilityState === 'visible') {
        if (Number.isFinite(audio.currentTime)) setCurrentTime(audio.currentTime)
        checkEndedAfterResume(audio)
        window.setTimeout(() => void tryResumePlayback(true), 50)
        window.setTimeout(() => {
          checkEndedAfterResume(audio)
          void tryResumePlayback(true)
        }, 400)
      } else {
        scheduleNativeTrackEnd(audio)
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    const onNativeTrackEnd = () => {
      const el = audioRef.current
      if (!el?.src) return
      if (!intendedPlayingRef.current && !el.ended) return
      maybeFireNearEnd(el)
      fireEndedOnce(el)
    }
    window.addEventListener('yuetingNativeTrackEnd', onNativeTrackEnd)

    let removePlaybackListener: (() => void) | undefined
    if (Capacitor.isNativePlatform()) {
      void Playback.addListener('trackEndDue', () => {
        const el = audioRef.current
        if (!el?.src) return
        if (!intendedPlayingRef.current && !el.ended) return
        maybeFireNearEnd(el)
        fireEndedOnce(el)
      }).then((handle) => {
        removePlaybackListener = () => void handle.remove()
      })
    }

    let removeAppListener: (() => void) | undefined
    if (Capacitor.isNativePlatform()) {
      void App.addListener('appStateChange', ({ isActive }) => {
        appInBackgroundRef.current = !isActive
        syncPlaybackProgress(audio)
        maybeFireNearEnd(audio)
        scheduleWatch()
        if (isActive) {
          if (Number.isFinite(audio.currentTime)) setCurrentTime(audio.currentTime)
          checkEndedAfterResume(audio)
          window.setTimeout(() => void tryResumePlayback(true), 50)
          window.setTimeout(() => {
            checkEndedAfterResume(audio)
            void tryResumePlayback(true)
          }, 400)
        } else {
          scheduleNativeTrackEnd(audio)
        }
      }).then((handle) => {
        removeAppListener = () => void handle.remove()
      })
    }

    return () => {
      window.removeEventListener('yuetingNativeTrackEnd', onNativeTrackEnd)
      document.removeEventListener('visibilitychange', onVisibility)
      removeAppListener?.()
      removePlaybackListener?.()
      cancelNativeTrackEnd()
      if (watchTimerRef.current) {
        window.clearInterval(watchTimerRef.current)
        watchTimerRef.current = 0
      }
      cancelAnimationFrame(rafRef.current)
      resetElement(audio)
      audio.removeEventListener('timeupdate', syncTime)
      audio.removeEventListener('durationchange', syncDuration)
      audio.removeEventListener('loadedmetadata', syncDuration)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('waiting', onWaiting)
      audio.removeEventListener('canplay', onCanPlay)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('error', onError)
      audio.removeEventListener('ended', onEnded)
    }
  }, [cancelNativeTrackEnd, checkEndedAfterResume, fireEndedOnce, maybeFireNearEnd, resetElement, scheduleNativeTrackEnd, syncNativeKeepAlive, syncPlaybackProgress, tryResumePlayback])

  // 仅卸载时释放 Web Audio 链路；不能放进主 effect 的依赖，否则切歌状态变化会误关伴奏。
  useEffect(() => {
    return () => {
      karaokeGraphRef.current?.dispose()
      karaokeGraphRef.current = null
      if (activeBlobUrlRef.current) {
        releaseKaraokeBlobUrl(activeBlobUrlRef.current)
        activeBlobUrlRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !isPlaying || document.hidden) {
      cancelAnimationFrame(rafRef.current)
      return
    }

    const tick = () => {
      if (document.hidden) return
      if (Number.isFinite(audio.currentTime)) setCurrentTime(audio.currentTime)
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [isPlaying])

  const prepareTrackChange = useCallback((options?: { keepPlaying?: boolean }) => {
    const audio = audioRef.current
    if (!audio) return
    loadGenRef.current += 1
    endedSrcRef.current = ''
    stallCheckRef.current = { time: 0, at: 0 }
    cancelNativeTrackEnd()
    const keepPlaying = options?.keepPlaying ?? false
    if (keepPlaying) {
      intendedPlayingRef.current = true
      pendingAutoplayRef.current = true
    } else {
      intendedPlayingRef.current = false
      pendingAutoplayRef.current = false
    }
    audio.pause()
    audio.removeAttribute('src')
    audio.load()
    setCurrentTime(0)
    setIsPlaying(false)
    setIsLoading(true)
    lastUiTimeRef.current = 0
  }, [cancelNativeTrackEnd])

  const load = useCallback(async (url: string, autoplay = true, allowRecover = true) => {
    const audio = audioRef.current
    if (!audio) return false

    // 伴奏模式下切歌：继续用 Blob 音源，保证 Worklet 链路不断、伴奏状态跨歌保持。
    let playbackSrc = url
    if (karaokeModeRef.current) {
      if (isLocalAudioSource(url)) {
        // 本地文件同源，直接播原地址，Worklet 继续生效，无需下载转 Blob。
        activeBlobUrlRef.current = null
        originalSrcRef.current = ''
        playbackSrc = url
      } else {
        try {
          playbackSrc = await getKaraokeBlobUrl(url)
          activeBlobUrlRef.current = playbackSrc
          originalSrcRef.current = url
        } catch {
          karaokeModeRef.current = false
          setKaraokeModeState(false)
          karaokeGraphRef.current?.setEnabled(false)
          setKaraokeError('伴奏音源加载失败，已切回原唱')
        }
      }
    }

    cancelNativeTrackEnd()
    const gen = ++loadGenRef.current
    endedSrcRef.current = ''
    stallCheckRef.current = { time: 0, at: 0 }

    // 注意：不要在此清除 error，否则会抹掉同一播放尝试中 onError 已展示的错误。
    // 新歌曲的错误清理由 beginSession()/onPlay 负责。
    setIsLoading(true)
    setCurrentTime(0)
    lastUiTimeRef.current = 0

    audio.pause()
    audio.src = playbackSrc
    audio.load()

    if (!autoplay) {
      intendedPlayingRef.current = false
      pendingAutoplayRef.current = false
      setMainPlaybackState(false)
      syncNativeKeepAlive(false)
      if (gen === loadGenRef.current) setIsLoading(false)
      return true
    }

    intendedPlayingRef.current = true
    pendingAutoplayRef.current = true
    setMainPlaybackState(true, url)
    syncNativeKeepAlive(true)

    const ready = await waitUntilCanPlay(audio, gen)
    if (!ready || gen !== loadGenRef.current) return false

    const tryStartPlayback = async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 4; attempt++) {
        if (gen !== loadGenRef.current) return false
        if (audio.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
          const again = await waitUntilCanPlay(audio, gen)
          if (!again) return false
        }
        try {
          await audio.play()
          if (gen !== loadGenRef.current) {
            audio.pause()
            return false
          }
          return true
        } catch (err) {
          if (gen !== loadGenRef.current) return false
          if (isAutoplayBlocked(err)) {
            pendingAutoplayRef.current = true
            await sleep(180 * (attempt + 1))
            continue
          }
          throw err
        }
      }
      return false
    }

    try {
      const started = await tryStartPlayback()
      if (started) {
        pendingAutoplayRef.current = false
        scheduleNativeTrackEnd(audio)
        if (gen === loadGenRef.current) setIsLoading(false)
        return true
      }

      if (allowRecover) {
        const recovered = await mediaRecoverRef.current?.()
        if (recovered && gen === loadGenRef.current) return true
      }

      if (gen !== loadGenRef.current) return false

      if (pendingAutoplayRef.current) {
        setIsLoading(false)
        void tryResumePlayback(true)
        return false
      }

      intendedPlayingRef.current = false
      setMainPlaybackState(false)
      setIsLoading(false)
      setIsPlaying(false)
      setError('播放失败，请重试')
      return false
    } catch (err) {
      if (gen !== loadGenRef.current) return false
      if (allowRecover) {
        const recovered = await mediaRecoverRef.current?.()
        if (recovered && gen === loadGenRef.current) return true
      }
      if (gen !== loadGenRef.current) return false
      if (isAutoplayBlocked(err)) {
        pendingAutoplayRef.current = true
        setIsLoading(false)
        void tryResumePlayback(true)
        return false
      }
      intendedPlayingRef.current = false
      setMainPlaybackState(false)
      setIsLoading(false)
      setIsPlaying(false)
      setError('播放失败，请重试')
      return false
    }
  }, [cancelNativeTrackEnd, syncNativeKeepAlive, waitUntilCanPlay, scheduleNativeTrackEnd, tryResumePlayback])

  const play = useCallback(async () => {
    const audio = audioRef.current
    if (!audio?.src) return false
    intendedPlayingRef.current = true
    try {
      await audio.play()
      pendingAutoplayRef.current = false
      return true
    } catch (err) {
      if (isAutoplayBlocked(err)) {
        pendingAutoplayRef.current = true
        return false
      }
      intendedPlayingRef.current = false
      setError('播放失败，请重试')
      return false
    }
  }, [])

  const pause = useCallback(() => {
    intendedPlayingRef.current = false
    pendingAutoplayRef.current = false
    setMainPlaybackState(false)
    cancelNativeTrackEnd()
    syncNativeKeepAlive(false)
    audioRef.current?.pause()
  }, [cancelNativeTrackEnd, syncNativeKeepAlive])

  const stop = useCallback(() => {
    const audio = audioRef.current
    if (!audio) return
    loadGenRef.current += 1
    resetElement(audio)
    setIsLoading(false)
    setError(null)
    errorShownSessionRef.current = false
  }, [resetElement])

  const seek = useCallback((ratio: number) => {
    const audio = audioRef.current
    if (!audio || !Number.isFinite(audio.duration)) return
    const clamped = Math.min(1, Math.max(0, ratio))
    audio.currentTime = clamped * audio.duration
    setCurrentTime(audio.currentTime)
    if (clamped < 0.99) {
      const src = audio.currentSrc || audio.src
      if (src && endedSrcRef.current === src) endedSrcRef.current = ''
    }
  }, [])

  const setOnEnded = useCallback((handler: (() => void) | null) => {
    onEndedRef.current = handler
  }, [])

  const setMediaRecover = useCallback((handler: (() => Promise<boolean>) | null) => {
    mediaRecoverRef.current = handler
  }, [])

  /** 统一的错误上报入口：同一播放会话只展示第一条错误 */
  const commitError = useCallback((message: string) => {
    if (errorShownSessionRef.current) return
    errorShownSessionRef.current = true
    setError(message)
    setIsLoading(false)
    setIsPlaying(false)
  }, [])

  /** 开始一次新的播放尝试，清空上一首歌的错误展示与去重状态 */
  const beginSession = useCallback(() => {
    errorShownSessionRef.current = false
    setError(null)
  }, [])

  const reportError = useCallback(
    (message: string | null) => {
      if (message == null) {
        setError(null)
        return
      }
      const audio = audioRef.current
      if (audio) {
        loadGenRef.current += 1
        resetElement(audio)
      }
      commitError(message)
    },
    [resetElement, commitError],
  )

  /**
   * 切换伴奏 / 原唱。
   * 开启：建 Web Audio 链路 → 原生 HTTP 取同歌曲 Blob → 换 src → 恢复进度 → Worklet 生效。
   * 关闭：Worklet 旁路 → 换回原始 CDN src → 恢复进度。
   */
  const setKaraokeMode = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      const audio = audioRef.current
      if (!audio || !audio.src) return false
      if (karaokeModeRef.current === enabled) return true

      const switchGen = ++karaokeSwitchGenRef.current
      const wasPlaying = !audio.paused || intendedPlayingRef.current
      const resumeAt = Number.isFinite(audio.currentTime) ? audio.currentTime : 0
      // 注意：本地歌同样以 blob: URL 播放（非伴奏 Blob），不能见 blob 就排除；
      // 伴奏恢复场景已由 originalSrcRef 优先兜底，这里直接取当前 src 即可。
      const sourceUrl = originalSrcRef.current || audio.src

      const resumeIfNeeded = async () => {
        if (!wasPlaying) return
        intendedPlayingRef.current = true
        pendingAutoplayRef.current = true
        try {
          await audio.play()
          pendingAutoplayRef.current = false
        } catch (err) {
          if (!isAutoplayBlocked(err)) throw err
        }
      }

      const restorePlayback = async (src: string) => {
        audio.pause()
        audio.src = src
        audio.load()
        endedSrcRef.current = ''
        const ready = await waitUntilCanPlay(audio, loadGenRef.current)
        if (!ready) throw new Error('RESTORE_LOAD_FAILED')
        if (Number.isFinite(audio.duration) && resumeAt > 0) {
          audio.currentTime = Math.min(resumeAt, Math.max(0, audio.duration - 0.1))
        }
        await resumeIfNeeded()
      }

      try {
        if (enabled) {
          if (!sourceUrl) throw new Error('NO_SOURCE_URL')
          if (!karaokeGraphRef.current) karaokeGraphRef.current = new KaraokeAudioGraph()
          await karaokeGraphRef.current.attach(audio)
          if (switchGen !== karaokeSwitchGenRef.current) return false
          await karaokeGraphRef.current.resume()

          if (isLocalAudioSource(sourceUrl)) {
            // 本地文件与 WebView 同源：不换源、不下载，直接启用 Worklet，播放无感切换。
            originalSrcRef.current = ''
            activeBlobUrlRef.current = null
            karaokeGraphRef.current.setEnabled(true)
            await resumeIfNeeded()
          } else {
            const blobUrl = await getKaraokeBlobUrl(sourceUrl)
            if (switchGen !== karaokeSwitchGenRef.current) {
              releaseKaraokeBlobUrl(blobUrl)
              return false
            }

            audio.pause()
            if (activeBlobUrlRef.current && activeBlobUrlRef.current !== blobUrl) {
              releaseKaraokeBlobUrl(activeBlobUrlRef.current)
            }
            originalSrcRef.current = sourceUrl
            activeBlobUrlRef.current = blobUrl
            audio.src = blobUrl
            audio.load()
            endedSrcRef.current = ''
            const ready = await waitUntilCanPlay(audio, loadGenRef.current)
            if (!ready || switchGen !== karaokeSwitchGenRef.current) throw new Error('BLOB_LOAD_FAILED')
            if (Number.isFinite(audio.duration) && resumeAt > 0) {
              audio.currentTime = Math.min(resumeAt, Math.max(0, audio.duration - 0.1))
            }

            karaokeGraphRef.current.setEnabled(true)
            await resumeIfNeeded()
          }
        } else {
          karaokeGraphRef.current?.setEnabled(false)
          const blobUrl = activeBlobUrlRef.current
          // 仅远程音源换过 Blob 才需要恢复原地址；本地歌 src 未变，直接旁路即可。
          if (blobUrl && sourceUrl) await restorePlayback(sourceUrl)
          activeBlobUrlRef.current = null
          originalSrcRef.current = ''
          if (blobUrl) releaseKaraokeBlobUrl(blobUrl)
        }

        karaokeModeRef.current = enabled
        setKaraokeModeState(enabled)
        setKaraokeError(null)
        return true
      } catch (err) {
        console.error('[karaoke] setKaraokeMode failed:', err)
        if (switchGen !== karaokeSwitchGenRef.current) return false
        karaokeGraphRef.current?.setEnabled(false)
        const currentSrc = audio.currentSrc || audio.src
        activeBlobUrlRef.current = null
        if (sourceUrl && (isKaraokeBlobUrl(currentSrc) || !enabled)) {
          try {
            await restorePlayback(sourceUrl)
          } catch {
            /* 已尽力恢复原唱，保留错误提示让用户手动重试 */
          }
        }
        originalSrcRef.current = ''
        karaokeModeRef.current = false
        setKaraokeModeState(false)
        setKaraokeError(
          enabled ? '伴奏开启失败，请检查网络后重试' : '已退出伴奏，若播放中断请重新点击播放',
        )
        return false
      }
    },
    [waitUntilCanPlay],
  )

  return {
    currentTime,
    duration,
    isPlaying,
    isLoading,
    error,
    karaokeMode,
    karaokeError,
    setKaraokeMode,
    clearKaraokeError: () => setKaraokeError(null),
    load,
    play,
    pause,
    stop,
    prepareTrackChange,
    seek,
    setOnEnded,
    setMediaRecover,
    reportError,
    beginSession,
    getSrc: () => audioRef.current?.src ?? '',
    hasPendingAutoplay: () => pendingAutoplayRef.current,
    tryResumePlayback,
  }
}
