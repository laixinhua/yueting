/** 单字时间轴（卡拉 OK） */
export interface LyricChar {
  t: string
  start: number
  end: number
}

/** 一行歌词 */
export interface LyricLine {
  text: string
  start: number
  end: number
  chars: LyricChar[]
  /** true：chars 来自真实逐字时间戳（klyric/KRC）；false/undefined：按字数均分的降级时间 */
  wordTimed?: boolean
}

export interface LyricTrack {
  lines: LyricLine[]
  /** lrc：真实时间戳；estimated：按歌曲时长均匀分配 */
  timeline: 'lrc' | 'estimated'
  /** LRC [offset:±ms] 换算成秒，正值表示歌词整体延后 */
  offsetSec?: number
  /** 整轨是否含真实逐字时间戳 */
  wordTimed?: boolean
}
