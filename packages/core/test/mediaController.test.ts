import { describe, expect, it, vi, beforeEach, type Mock } from 'vitest';
import { MediaController, type EngineLoader, type MediaControllerDeps } from '../src/core/media';
import { EventEmitter } from '../src/core/events';
import type { EngineCallbacks, MediaEngine } from '../src/core/engines/types';

interface FakeEngine extends MediaEngine {
  callbacks: EngineCallbacks;
  setLevel: Mock<(index: number) => void>;
  setAudioTrack: Mock<(index: number) => void>;
  destroy: Mock<() => void>;
}

function createFakeEngine(callbacks: EngineCallbacks): FakeEngine {
  return {
    callbacks,
    setLevel: vi.fn(),
    setAudioTrack: vi.fn(),
    destroy: vi.fn(),
    bandwidthEstimate: undefined,
    currentLevelInfo: undefined,
  };
}

interface PendingLoad {
  src: string;
  callbacks: EngineCallbacks;
  engine: FakeEngine;
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface DeferredLoader extends EngineLoader {
  pending: PendingLoad[];
}

/** 可控 loader：每次调用挂起一个 Promise，测试手动决定 resolve/reject 时机 */
function createDeferredLoader(): DeferredLoader {
  const pending: PendingLoad[] = [];
  const loader = ((
    _video: HTMLVideoElement,
    src: string,
    callbacks: EngineCallbacks,
  ): Promise<MediaEngine> => {
    const entry = {} as PendingLoad;
    const promise = new Promise<MediaEngine>((resolve, reject) => {
      entry.src = src;
      entry.callbacks = callbacks;
      entry.resolve = () => {
        entry.engine = createFakeEngine(callbacks);
        resolve(entry.engine);
      };
      entry.reject = reject;
    });
    pending.push(entry);
    return promise;
  }) as DeferredLoader;
  loader.pending = pending;
  return loader;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('MediaController 引擎/菜单生命周期', () => {
  let video: HTMLVideoElement;
  let emitter: EventEmitter;
  let hlsLoader: DeferredLoader;
  let dashLoader: DeferredLoader;
  let deps: MediaControllerDeps;

  beforeEach(() => {
    video = document.createElement('video');
    emitter = new EventEmitter();
    hlsLoader = createDeferredLoader();
    dashLoader = createDeferredLoader();
    deps = { loadHls: hlsLoader, loadDash: dashLoader };
  });

  it('load 后 loader 挂起；resolve 时才创建当前引擎并透传解析回调', async () => {
    const onLevels = vi.fn();
    const mc = new MediaController(video, emitter, undefined, { onLevels }, undefined, deps);
    mc.load('https://example.com/a.m3u8');
    expect(hlsLoader.pending).toHaveLength(1);
    expect(mc.currentEngineGeneration).toBe(0);

    hlsLoader.pending[0].resolve();
    await flush();
    expect(mc.currentEngineGeneration).toBe(1);

    const levels = [{ index: 0, height: 1080, bitrate: 3000_000, label: '1080P' }];
    hlsLoader.pending[0].engine.callbacks.onLevels?.(levels);
    expect(onLevels).toHaveBeenCalledWith(levels);
  });

  it('连续快速两次 load：先到的引擎即使先 resolve 也被丢弃销毁，只有新引擎能写入回调', async () => {
    const onLevels = vi.fn();
    const onAudioTracks = vi.fn();
    const mc = new MediaController(video, emitter, undefined, { onLevels, onAudioTracks }, undefined, deps);

    mc.load('https://example.com/first.m3u8');
    mc.load('https://example.com/second.m3u8');
    expect(hlsLoader.pending).toHaveLength(2);

    // 先到的 load 先 resolve（模拟其动态 import 更早返回）
    hlsLoader.pending[0].resolve();
    await flush();
    const staleEngine = hlsLoader.pending[0].engine;
    expect(staleEngine.destroy).toHaveBeenCalled(); // 过期引擎立即销毁，不赋给 this.engine
    expect(mc.currentEngineGeneration).toBe(0); // 没有任何引擎挂载成功
    expect(onLevels).not.toHaveBeenCalled();

    // 旧引擎的悬挂解析回调绑定的 seq 已过期，一律丢弃
    staleEngine.callbacks.onLevels?.([{ index: 0, height: 480, bitrate: 500_000, label: '480P' }]);
    staleEngine.callbacks.onAudioTracks?.([{ index: 0, label: 'stale-track' }]);
    expect(onLevels).not.toHaveBeenCalled();
    expect(onAudioTracks).not.toHaveBeenCalled();

    // 新引擎 resolve 并接管
    hlsLoader.pending[1].resolve();
    await flush();
    expect(mc.currentEngineGeneration).toBe(1);
    const current = hlsLoader.pending[1].engine;
    current.callbacks.onLevels?.([{ index: 0, height: 2160, bitrate: 8000_000, label: '4K' }]);
    expect(onLevels).toHaveBeenCalledOnce();
  });

  it('destroy 后才 resolve 的引擎会被销毁，且代际不再变化', async () => {
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);
    mc.load('https://example.com/a.m3u8');
    mc.destroy();
    hlsLoader.pending[0].resolve();
    await flush();
    expect(hlsLoader.pending[0].engine.destroy).toHaveBeenCalled();
    expect(mc.currentEngineGeneration).toBe(0);
  });

  it('换源时旧引擎被 destroy、代际推进，旧引擎的延迟错误不上抛', async () => {
    const errorFn = vi.fn();
    emitter.on('error', errorFn);
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);

    mc.load('https://example.com/a.m3u8');
    hlsLoader.pending[0].resolve();
    await flush();
    const first = hlsLoader.pending[0].engine;
    const firstGen = mc.currentEngineGeneration;

    // 当前引擎的错误正常上抛
    first.callbacks.onError({ type: 'hls-network' });
    expect(errorFn).toHaveBeenCalledWith({ type: 'hls-network' });

    mc.load('https://example.com/b.m3u8');
    await flush();
    expect(first.destroy).toHaveBeenCalled();
    expect(mc.currentEngineGeneration).toBeGreaterThan(firstGen);

    // 旧引擎延迟到达的致命错误不能打到新源的错误蒙层
    first.callbacks.onError({ type: 'hls-fatal' });
    expect(errorFn).toHaveBeenCalledOnce();

    // 新引擎的错误仍可上抛
    hlsLoader.pending[1].resolve();
    await flush();
    hlsLoader.pending[1].engine.callbacks.onError({ type: 'hls-fatal' });
    expect(errorFn).toHaveBeenCalledTimes(2);
  });

  it('setLevel/setAudioTrack 只作用于当前引擎，重建后旧实例收不到新选择', async () => {
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);
    mc.load('https://example.com/a.m3u8');
    hlsLoader.pending[0].resolve();
    await flush();
    const first = hlsLoader.pending[0].engine;
    mc.setLevel(2);
    mc.setAudioTrack(1);
    expect(first.setLevel).toHaveBeenCalledWith(2);
    expect(first.setAudioTrack).toHaveBeenCalledWith(1);

    mc.load('https://example.com/b.m3u8');
    hlsLoader.pending[1].resolve();
    await flush();
    const second = hlsLoader.pending[1].engine;
    mc.setLevel(0);
    expect(second.setLevel).toHaveBeenCalledWith(0);
    expect(first.setLevel).toHaveBeenCalledOnce(); // 旧引擎从未收到第二次选择
  });

  it('hls 引擎加载失败且无原生 HLS 能力：上抛 hls-unsupported，菜单回调不触发', async () => {
    const errorFn = vi.fn();
    emitter.on('error', errorFn);
    vi.spyOn(video, 'canPlayType').mockReturnValue('');
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);

    mc.load('https://example.com/broken.m3u8');
    hlsLoader.pending[0].reject(new Error('network down'));
    await flush();

    expect(errorFn).toHaveBeenCalledWith(expect.objectContaining({ type: 'hls-unsupported' }));
    expect(mc.currentEngineGeneration).toBe(0);
  });

  it('hls 不可用但浏览器支持原生 HLS：降级 video.src，不上抛错误并缓存原生分支', async () => {
    const errorFn = vi.fn();
    emitter.on('error', errorFn);
    vi.spyOn(video, 'canPlayType').mockReturnValue('maybe');
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);

    mc.load('https://example.com/safari.m3u8');
    hlsLoader.pending[0].reject(new Error('hls.js missing'));
    await flush();

    expect(errorFn).not.toHaveBeenCalled();
    expect(video.getAttribute('src')).toBe('https://example.com/safari.m3u8');

    // 第二次 load 走缓存的原生分支，不再调用 loader
    mc.load('https://example.com/safari2.m3u8');
    expect(hlsLoader.pending).toHaveLength(1);
    expect(video.getAttribute('src')).toBe('https://example.com/safari2.m3u8');
  });

  it('reload 走同一生命周期：引擎重建且代际递增', async () => {
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);
    mc.load('https://example.com/a.m3u8');
    hlsLoader.pending[0].resolve();
    await flush();
    const gen = mc.currentEngineGeneration;

    mc.reload();
    expect(hlsLoader.pending).toHaveLength(2);
    hlsLoader.pending[1].resolve();
    await flush();
    expect(mc.currentEngineGeneration).toBeGreaterThan(gen);
  });

  it('DASH 源同样适用 seq 守卫：快速换源后先到的 dash 引擎被丢弃', async () => {
    const onAudioTracks = vi.fn();
    const mc = new MediaController(video, emitter, undefined, { onAudioTracks }, undefined, deps);

    mc.load('https://example.com/a.mpd');
    mc.load('https://example.com/b.mpd');
    expect(dashLoader.pending).toHaveLength(2);

    dashLoader.pending[0].resolve();
    await flush();
    expect(dashLoader.pending[0].engine.destroy).toHaveBeenCalled();
    dashLoader.pending[0].engine.callbacks.onAudioTracks?.([{ index: 0, label: 'stale' }]);
    expect(onAudioTracks).not.toHaveBeenCalled();

    dashLoader.pending[1].resolve();
    await flush();
    dashLoader.pending[1].engine.callbacks.onAudioTracks?.([{ index: 0, label: 'en' }]);
    expect(onAudioTracks).toHaveBeenCalledOnce();
  });

  it('DASH loader 失败上抛 dash-unsupported', async () => {
    const errorFn = vi.fn();
    emitter.on('error', errorFn);
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);
    mc.load('https://example.com/broken.mpd');
    dashLoader.pending[0].reject(new Error('dash import failed'));
    await flush();
    expect(errorFn).toHaveBeenCalledWith(expect.objectContaining({ type: 'dash-unsupported' }));
  });

  it('普通视频直接赋 video.src，不创建引擎、代际不变', async () => {
    const mc = new MediaController(video, emitter, undefined, {}, undefined, deps);
    mc.load('https://example.com/plain.mp4');
    await flush();
    expect(hlsLoader.pending).toHaveLength(0);
    expect(dashLoader.pending).toHaveLength(0);
    expect(video.getAttribute('src')).toBe('https://example.com/plain.mp4');
    expect(mc.currentEngineGeneration).toBe(0);
  });
});
