import type { EventEmitter } from './events';
import { log } from '../logger';
import type { AudioTrackInfo, EngineCallbacks, LevelInfo, MediaEngine } from './engines/types';
import { HlsNotSupportedError, loadDashEngine, loadHlsEngine } from './engineLoader';

// 类型再导出：老代码引用 HlsLevelInfo/HlsAudioTrackInfo 的地方仍能工作
export type { LevelInfo as HlsLevelInfo, AudioTrackInfo as HlsAudioTrackInfo } from './engines/types';
export { HlsNotSupportedError } from './engineLoader';

function isHlsSource(src: string): boolean {
  return /\.m3u8($|\?)/i.test(src);
}

function isDashSource(src: string): boolean {
  return /\.mpd($|\?)/i.test(src);
}

export interface MediaCallbacks {
  onLevels?: EngineCallbacks['onLevels'];
  onAudioTracks?: EngineCallbacks['onAudioTracks'];
}

/** 引擎加载函数签名；测试可注入可控（deferred）实现以复现并发换源竞态 */
export type EngineLoader = (
  video: HTMLVideoElement,
  src: string,
  callbacks: EngineCallbacks,
  config?: Record<string, unknown>,
) => Promise<MediaEngine>;

export interface MediaControllerDeps {
  loadHls?: EngineLoader;
  loadDash?: EngineLoader;
}

/**
 * 媒体编排层：按 src 类型选择引擎（hls.js / dash.js）动态加载，
 * 其余格式直接赋给 video.src。原生 HLS（Safari）在 hls.js 不支持时降级使用。
 */
export class MediaController {
  private engine: MediaEngine | null = null;
  /** 每次 load 递增，避免异步 import 竞态：后来的 load 应该覆盖先来的 */
  private loadSeq = 0;
  /** 每次引擎创建/销毁递增；换源后旧引擎即使有悬挂回调也无法通过代际校验 */
  private engineGen = 0;
  /** 首次 hls.js 探测发现只能走原生 HLS 后缓存，避免 reload 每次重新 import hls.js */
  private nativeHlsOnly = false;
  currentSrc = '';

  private readonly loadHls: EngineLoader;
  private readonly loadDash: EngineLoader;

  constructor(
    private video: HTMLVideoElement,
    private emitter: EventEmitter,
    private hlsConfig?: Record<string, unknown>,
    private callbacks: MediaCallbacks = {},
    private dashConfig?: Record<string, unknown>,
    deps: MediaControllerDeps = {},
  ) {
    // 默认走真实动态 import；测试可注入 mock loader
    this.loadHls = deps.loadHls ?? loadHlsEngine;
    this.loadDash = deps.loadDash ?? loadDashEngine;
  }

  /** 当前引擎代际：引擎每次重建都会 +1，供上层判断捕获的引擎是否仍是当前实例 */
  get currentEngineGeneration(): number {
    return this.engineGen;
  }

  load(src: string): void {
    const seq = ++this.loadSeq;
    this.detachEngine();
    this.currentSrc = src;
    log('播放器', `加载源: ${src}`);

    // 所有引擎回调都绑定本次 load 的 seq：
    // 被后续 load 覆盖、或引擎已销毁时，回调一律丢弃，绝不写入上层菜单/UI。
    const engineCallbacks: EngineCallbacks = {
      onLevels: (levels: LevelInfo[]) => {
        if (seq !== this.loadSeq) return;
        this.callbacks.onLevels?.(levels);
      },
      onAudioTracks: (tracks: AudioTrackInfo[]) => {
        if (seq !== this.loadSeq) return;
        this.callbacks.onAudioTracks?.(tracks);
      },
      onError: (payload) => {
        // 旧引擎的延迟错误不能打到新源的错误蒙层上
        if (seq !== this.loadSeq) return;
        this.emitter.emit('error', payload);
      },
    };

    if (isDashSource(src)) {
      void (async () => {
        try {
          const engine = await this.loadDash(this.video, src, engineCallbacks, this.dashConfig);
          if (seq !== this.loadSeq) {
            // 被后续 load 覆盖：丢弃本次引擎，避免泄漏
            engine.destroy();
            return;
          }
          this.engine = engine;
          this.engineGen++;
        } catch (err) {
          if (seq !== this.loadSeq) return;
          log('dash事件', `引擎加载失败: ${String(err)}`);
          this.emitter.emit('error', { type: 'dash-unsupported', detail: err });
        }
      })();
      return;
    }

    if (isHlsSource(src)) {
      // 已探测过：Safari 原生 HLS 分支，直接赋 src，跳过 hls.js 动态 import
      if (this.nativeHlsOnly) {
        this.video.src = src;
        return;
      }
      void (async () => {
        try {
          const engine = await this.loadHls(this.video, src, engineCallbacks, this.hlsConfig);
          if (seq !== this.loadSeq) {
            engine.destroy();
            return;
          }
          this.engine = engine;
          this.engineGen++;
        } catch (err) {
          if (seq !== this.loadSeq) return;
          // 浏览器原生支持 HLS（Safari）：无论 hls.js 未安装还是不支持，都降级原生播放
          if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
            log('hls事件', 'hls.js 不可用，降级原生 HLS');
            this.nativeHlsOnly = true;
            this.video.src = src;
            return;
          }
          // 浏览器不支持原生 HLS，又用不了 hls.js：上抛错误蒙层
          if (err instanceof HlsNotSupportedError) {
            this.emitter.emit('error', { type: 'hls-unsupported' });
          } else {
            log('hls事件', `引擎加载失败: ${String(err)}`);
            this.emitter.emit('error', { type: 'hls-unsupported', detail: err });
          }
        }
      })();
      return;
    }

    this.video.src = src;
  }

  /** 重新加载当前地址（错误重试） */
  reload(): void {
    if (this.currentSrc) this.load(this.currentSrc);
  }

  /** 切换当前引擎的画质档位，-1 为自动 */
  setLevel(index: number): void {
    this.engine?.setLevel(index);
  }

  setAudioTrack(index: number): void {
    this.engine?.setAudioTrack(index);
  }

  /** 当前引擎带宽估算（bps），统计面板用 */
  get bandwidthEstimate(): number | undefined {
    return this.engine?.bandwidthEstimate;
  }

  /** 当前档位描述，统计面板用 */
  get currentLevelInfo(): string | undefined {
    return this.engine?.currentLevelInfo;
  }

  private detachEngine(): void {
    if (this.engine) {
      this.engine.destroy();
      this.engine = null;
      // 代际先行推进：destroy 与新引擎创建之间的任何残留回调都属于旧代
      this.engineGen++;
    }
  }

  destroy(): void {
    this.loadSeq++; // 让任何进行中的异步 load 失效
    this.detachEngine();
    this.video.removeAttribute('src');
    this.video.load();
  }
}
