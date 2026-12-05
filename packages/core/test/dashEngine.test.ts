import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createDashEngine } from '../src/core/engines/dashEngine';
import type { EngineCallbacks, MediaEngine } from '../src/core/engines/types';

const { instances, FakeDashPlayer } = vi.hoisted(() => {
  const instances: FakeDashPlayer[] = [];

  /**
   * 故意让 destroy() 不移除任何事件监听——模拟 dash.js 残留回调的最坏情况，
   * 从而验证引擎自身的 destroyed 守卫（而非 dash.js 的清理）阻断回调。
   */
  class FakeDashPlayer {
    static events = {
      STREAM_INITIALIZED: 'streamInitialized',
      ERROR: 'error',
      QUALITY_CHANGE_RENDERED: 'qualityChangeRendered',
    };
    static Debug = { LOG_LEVEL_WARNING: 2 };

    private handlers = new Map<string, Array<(e: unknown) => void>>();
    private reps: unknown[] = [];
    private audio: unknown[] = [];
    setRepresentationForTypeByIndex = vi.fn();
    getAverageThroughput = vi.fn(() => 0);
    getCurrentRepresentationForType = vi.fn(() => undefined);

    constructor() {
      instances.push(this);
    }

    updateSettings(): void {}
    on(event: string, handler: (e: unknown) => void): void {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    }
    // dash.js 处理器签名为 (eventObject)，单参数
    trigger(event: string, data?: unknown): void {
      this.handlers.get(event)?.forEach((fn) => fn(data ?? {}));
    }
    initialize(): void {}
    getRepresentationsByType(): unknown[] {
      return this.reps;
    }
    setRepresentations(reps: unknown[]): void {
      this.reps = reps;
    }
    getTracksFor(): unknown[] {
      return this.audio;
    }
    setAudioTracks(tracks: unknown[]): void {
      this.audio = tracks;
    }
    destroy(): void {
      // 刻意保留 handlers，验证上层守卫
    }
  }

  return { instances, FakeDashPlayer };
});

vi.mock('dashjs', () => {
  const MediaPlayer = () => ({ create: () => new FakeDashPlayer() });
  MediaPlayer.events = FakeDashPlayer.events;
  MediaPlayer.Debug = FakeDashPlayer.Debug;
  return { MediaPlayer, Debug: FakeDashPlayer.Debug };
});

function makeCallbacks(overrides: Partial<EngineCallbacks> = {}): EngineCallbacks {
  return {
    onLevels: overrides.onLevels ?? vi.fn(),
    onAudioTracks: overrides.onAudioTracks ?? vi.fn(),
    onError: overrides.onError ?? vi.fn(),
  };
}

describe('DashEngine 销毁守卫', () => {
  let video: HTMLVideoElement;

  beforeEach(() => {
    instances.length = 0;
    video = document.createElement('video');
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  it('正常路径：STREAM_INITIALIZED 触发档位/音轨回调', () => {
    const onLevels = vi.fn();
    const onAudioTracks = vi.fn();
    const engine = createDashEngine(
      video,
      'https://example.com/a.mpd',
      makeCallbacks({ onLevels, onAudioTracks }),
    );
    const player = instances[0];
    player.setRepresentations([
      { index: 0, height: 1080, bandwidth: 3_000_000 },
      { index: 1, height: 720, bandwidth: 1_500_000 },
    ]);
    player.setAudioTracks([
      { labels: [{ text: 'English' }], lang: 'en' },
      { labels: [{ text: '中文' }], lang: 'zh' },
    ]);

    player.trigger(FakeDashPlayer.events.STREAM_INITIALIZED);

    expect(onLevels).toHaveBeenCalledOnce();
    expect(onLevels.mock.calls[0][0].map((l: { label: string }) => l.label)).toEqual(['1080P', '720P']);
    expect(onAudioTracks).toHaveBeenCalledOnce();
    expect(onAudioTracks.mock.calls[0][0].map((t: { label: string }) => t.label)).toEqual(['English', '中文']);
    engine.destroy();
  });

  it('destroy 后残留的 STREAM_INITIALIZED 不再写入菜单（destroy 不移除监听）', () => {
    const onLevels = vi.fn();
    const onAudioTracks = vi.fn();
    const engine = createDashEngine(
      video,
      'https://example.com/a.mpd',
      makeCallbacks({ onLevels, onAudioTracks }),
    );
    const player = instances[0];
    player.setRepresentations([{ index: 0, height: 1080, bandwidth: 3e6 }]);
    player.setAudioTracks([{ labels: [{ text: 'en' }] }]);

    engine.destroy();
    // destroy 后监听仍在（fake 行为），事件照样能触发——必须靠引擎守卫拦截
    player.trigger(FakeDashPlayer.events.STREAM_INITIALIZED);

    expect(onLevels).not.toHaveBeenCalled();
    expect(onAudioTracks).not.toHaveBeenCalled();
  });

  it('destroy 后 setLevel/setAudioTrack 短路，不操作已销毁实例', () => {
    const engine = createDashEngine(video, 'https://example.com/a.mpd', makeCallbacks());
    const player = instances[0];

    engine.destroy();
    engine.setLevel(2);
    engine.setLevel(-1);
    engine.setAudioTrack(0);

    expect(player.setRepresentationForTypeByIndex).not.toHaveBeenCalled();
  });

  it('destroy 后残留 ERROR 事件不再上抛 onError', () => {
    const onError = vi.fn();
    const engine = createDashEngine(video, 'https://example.com/a.mpd', makeCallbacks({ onError }));
    const player = instances[0];

    engine.destroy();
    player.trigger(FakeDashPlayer.events.ERROR, { error: 'download' });

    expect(onError).not.toHaveBeenCalled();
  });

  it('未销毁时致命 ERROR 正常上抛并分类', () => {
    const onError = vi.fn();
    const engine: MediaEngine = createDashEngine(
      video,
      'https://example.com/a.mpd',
      makeCallbacks({ onError }),
    );
    instances[0].trigger(FakeDashPlayer.events.ERROR, { error: 'manifestError' });
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toMatchObject({ type: 'dash-network' });
    engine.destroy();
  });
});
