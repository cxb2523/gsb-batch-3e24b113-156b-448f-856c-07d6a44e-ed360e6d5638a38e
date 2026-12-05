import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createHlsEngine } from '../src/core/engines/hlsEngine';
import type { EngineCallbacks, MediaEngine } from '../src/core/engines/types';

/** 记录当前 fake Hls 实例，供测试触发事件 / 读取属性 */
const { instances, FakeHls } = vi.hoisted(() => {
  const instances: FakeHls[] = [];

  class FakeHls {
    static Events = {
      MEDIA_ATTACHED: 'hlsMediaAttached',
      FRAG_LOADED: 'hlsFragLoaded',
      ERROR: 'hlsError',
      MANIFEST_PARSED: 'hlsManifestParsed',
      LEVEL_SWITCHED: 'hlsLevelSwitched',
    };
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static isSupported(): boolean {
      return true;
    }

    levels: unknown[] = [];
    audioTracks: Array<{ name?: string; lang?: string }> = [];
    currentLevel = -1;
    audioTrack = -1;
    bandwidthEstimate: number | undefined;
    private handlers = new Map<string, Array<(event: string, data: unknown) => void>>();

    constructor(public config?: unknown) {
      instances.push(this);
    }

    on(event: string, handler: (event: string, data: unknown) => void): void {
      const list = this.handlers.get(event) ?? [];
      list.push(handler);
      this.handlers.set(event, list);
    }

    // hls.js 处理器签名为 (event, data)
    trigger(event: string, data: unknown = {}): void {
      this.handlers.get(event)?.forEach((fn) => fn(event, data));
    }

    loadSource(): void {}
    attachMedia(): void {}
    startLoad(): void {}
    recoverMediaError(): void {}
    destroy(): void {}
  }

  return { instances, FakeHls };
});

vi.mock('hls.js', () => ({ default: FakeHls }));

type FakeHlsInstance = InstanceType<typeof FakeHls>;

function makeCallbacks(overrides: Partial<EngineCallbacks> = {}): EngineCallbacks {
  return {
    onLevels: overrides.onLevels ?? vi.fn(),
    onAudioTracks: overrides.onAudioTracks ?? vi.fn(),
    onError: overrides.onError ?? vi.fn(),
  };
}

describe('HlsEngine 销毁守卫', () => {
  let video: HTMLVideoElement;

  beforeEach(() => {
    instances.length = 0;
    video = document.createElement('video');
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  function makeMultiTrack(hls: FakeHlsInstance): void {
    hls.levels = [
      { height: 1080, bitrate: 3_000_000 },
      { height: 720, bitrate: 1_500_000 },
    ];
    hls.audioTracks = [{ name: 'en' }, { name: 'zh' }];
  }

  it('正常路径：MANIFEST_PARSED 多档位/多音轨时回调照常触发', () => {
    const onLevels = vi.fn();
    const onAudioTracks = vi.fn();
    const engine = createHlsEngine(
      video,
      'https://example.com/a.m3u8',
      makeCallbacks({ onLevels, onAudioTracks }),
    );
    const hls = instances[0];
    makeMultiTrack(hls);

    hls.trigger(FakeHls.Events.MANIFEST_PARSED);

    expect(onLevels).toHaveBeenCalledOnce();
    expect(onLevels.mock.calls[0][0].map((l: { label: string }) => l.label)).toEqual(['1080P', '720P']);
    expect(onAudioTracks).toHaveBeenCalledOnce();
    expect(onAudioTracks.mock.calls[0][0].map((t: { label: string }) => t.label)).toEqual(['en', 'zh']);
    engine.destroy();
  });

  it('destroy 后再触发 MANIFEST_PARSED 不会写入档位/音轨回调', () => {
    const onLevels = vi.fn();
    const onAudioTracks = vi.fn();
    const engine = createHlsEngine(
      video,
      'https://example.com/a.m3u8',
      makeCallbacks({ onLevels, onAudioTracks }),
    );
    const hls = instances[0];
    makeMultiTrack(hls);

    engine.destroy();
    hls.trigger(FakeHls.Events.MANIFEST_PARSED);

    expect(onLevels).not.toHaveBeenCalled();
    expect(onAudioTracks).not.toHaveBeenCalled();
  });

  it('destroy 后 setLevel/setAudioTrack 短路，不触碰已销毁实例', () => {
    const engine = createHlsEngine(video, 'https://example.com/a.m3u8', makeCallbacks());
    const hls = instances[0];

    engine.destroy();
    engine.setLevel(2);
    engine.setAudioTrack(1);

    expect(hls.currentLevel).toBe(-1);
    expect(hls.audioTrack).toBe(-1);
  });

  it('destroy 后致命错误事件不再上抛 onError', () => {
    const onError = vi.fn();
    const engine = createHlsEngine(video, 'https://example.com/a.m3u8', makeCallbacks({ onError }));
    const hls = instances[0];

    engine.destroy();
    hls.trigger(FakeHls.Events.ERROR, {
      type: FakeHls.ErrorTypes.NETWORK_ERROR,
      details: 'fragLoadError',
      fatal: true,
    });

    expect(onError).not.toHaveBeenCalled();
  });

  it('未销毁时致命网络错误（超出自动重试）正常上抛', () => {
    const onError = vi.fn();
    const engine: MediaEngine = createHlsEngine(
      video,
      'https://example.com/a.m3u8',
      makeCallbacks({ onError }),
    );
    const hls = instances[0];
    // 前两次自动重试，第三次上抛
    for (let i = 0; i < 3; i++) {
      hls.trigger(FakeHls.Events.ERROR, {
        type: FakeHls.ErrorTypes.NETWORK_ERROR,
        details: 'fragLoadError',
        fatal: true,
      });
    }
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toMatchObject({ type: 'hls-network' });
    engine.destroy();
  });
});
