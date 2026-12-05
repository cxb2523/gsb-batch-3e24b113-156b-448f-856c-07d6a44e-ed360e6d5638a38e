import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { SweetPlayer } from '../src/player';
import type { EngineCallbacks, MediaEngine } from '../src/core/engines/types';

interface FakeEngine extends MediaEngine {
  setLevel: Mock<(index: number) => void>;
  setAudioTrack: Mock<(index: number) => void>;
  destroy: Mock<() => void>;
}

interface PendingEntry {
  src: string;
  callbacks: EngineCallbacks;
  engine: FakeEngine | null;
  resolve: () => void;
  reject: (err: unknown) => void;
}

// 用 hoisted 状态承载 mock，避免 vi.mock 工厂引用未初始化变量
const loaderState = vi.hoisted(() => ({ pending: [] as PendingEntry[] }));

vi.mock('../src/core/engineLoader', () => ({
  HlsNotSupportedError: class HlsNotSupportedError extends Error {},
  loadHlsEngine: (
    _video: HTMLVideoElement,
    src: string,
    callbacks: EngineCallbacks,
  ): Promise<MediaEngine> => {
    const entry = {} as PendingEntry;
    const promise = new Promise<MediaEngine>((resolve, reject) => {
      entry.src = src;
      entry.callbacks = callbacks;
      entry.engine = null;
      entry.resolve = () => {
        entry.engine = {
          setLevel: vi.fn(),
          setAudioTrack: vi.fn(),
          destroy: vi.fn(),
          bandwidthEstimate: undefined,
          currentLevelInfo: undefined,
        };
        resolve(entry.engine);
      };
      entry.reject = reject;
    });
    loaderState.pending.push(entry);
    return promise;
  },
  loadDashEngine: (
    _video: HTMLVideoElement,
    src: string,
    callbacks: EngineCallbacks,
  ): Promise<MediaEngine> => {
    const entry = {} as PendingEntry;
    const promise = new Promise<MediaEngine>((resolve, reject) => {
      entry.src = src;
      entry.callbacks = callbacks;
      entry.engine = null;
      entry.resolve = () => {
        entry.engine = {
          setLevel: vi.fn(),
          setAudioTrack: vi.fn(),
          destroy: vi.fn(),
          bandwidthEstimate: undefined,
          currentLevelInfo: undefined,
        };
        resolve(entry.engine);
      };
      entry.reject = reject;
    });
    loaderState.pending.push(entry);
    return promise;
  },
}));

const flush = () => new Promise((r) => setTimeout(r, 0));

const LEVELS = [
  { index: 0, height: 1080, bitrate: 3_000_000, label: '1080P' },
  { index: 1, height: 720, bitrate: 1_500_000, label: '720P' },
];
const TRACKS = [
  { index: 0, label: 'English' },
  { index: 1, label: '中文' },
];

describe('SweetPlayer 画质/音轨菜单与引擎生命周期对齐', () => {
  let host: HTMLElement;
  let player: SweetPlayer;

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    loaderState.pending.length = 0;
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    player?.destroy();
    host.remove();
    vi.restoreAllMocks();
  });

  function createPlayer(opts: { src?: string; qualities?: unknown[]; audioTracks?: unknown[] } = {}) {
    player = new SweetPlayer({
      container: host,
      src: opts.src ?? 'https://example.com/a.m3u8',
      persist: false,
      ...(opts.qualities ? { qualities: opts.qualities as never } : {}),
      ...(opts.audioTracks ? { audioTracks: opts.audioTracks as never } : {}),
    });
    return player;
  }

  /** 打开设置面板并进入某个子菜单（quality / audioTrack），返回菜单项元素数组 */
  function openSubMenu(sectionKey: string): HTMLElement[] {
    const settingsBtn = host.querySelector('.sp-settings > [role="button"]') as HTMLElement;
    settingsBtn.click();
    const row = host.querySelector(`.sp-settings-row[data-key="${sectionKey}"]`) as HTMLElement;
    row.click();
    return Array.from(host.querySelectorAll('.sp-settings-sub .sp-menu-item'));
  }

  function closePanel() {
    (host.querySelector('.sp-settings > [role="button"]') as HTMLElement).click();
  }

  /**
   * 打开设置面板（触发 renderMain）后统计某分区入口行数。
   * 面板关闭时主视图不会随 updateSection 重渲染，因此必须先打开再断言真实渲染结果。
   */
  function renderedRowCount(sectionKey: string): number {
    const settingsBtn = host.querySelector('.sp-settings > [role="button"]') as HTMLElement;
    settingsBtn.click(); // 打开 → renderMain
    const count = host.querySelectorAll(`.sp-settings-row[data-key="${sectionKey}"]`).length;
    settingsBtn.click(); // 关闭
    return count;
  }

  async function resolveEntry(index: number) {
    loaderState.pending[index].resolve();
    await flush();
  }

  it('正常换源：解析完成后填充菜单并默认选中自动档，换源立即清空旧档位', async () => {
    createPlayer();
    await resolveEntry(0);
    loaderState.pending[0].engine &&
      (loaderState.pending[0].callbacks.onLevels?.(LEVELS),
      loaderState.pending[0].callbacks.onAudioTracks?.(TRACKS));

    let items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['自动', '1080P', '720P']);
    expect(host.querySelector('.sp-settings-sub .sp-active')?.textContent).toBe('自动');
    closePanel();

    const audioItems = openSubMenu('audioTrack');
    expect(audioItems.map((el) => el.textContent)).toEqual(['English', '中文']);
    expect(host.querySelector('.sp-settings-sub .sp-active')?.textContent).toBe('English');
    closePanel();

    // 换源瞬间：旧引擎菜单立即清空（设置主视图不再渲染画质/音轨入口行）
    player.load('https://example.com/b.m3u8');
    expect(renderedRowCount('quality')).toBe(0);
    expect(renderedRowCount('audioTrack')).toBe(0);

    // 新引擎解析后重新填充
    await resolveEntry(1);
    loaderState.pending[1].callbacks.onLevels?.(LEVELS);
    items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['自动', '1080P', '720P']);
  });

  it('连续快速换源：先到引擎的解析回调不写菜单，只有最新引擎能填充', async () => {
    createPlayer();
    await resolveEntry(0);
    loaderState.pending[0].callbacks.onLevels?.(LEVELS);

    player.load('https://example.com/rapid1.m3u8');
    player.load('https://example.com/rapid2.m3u8');
    // 换源后菜单已清空，且两次 load 期间任何引擎回调都还没生效
    expect(loaderState.pending).toHaveLength(3);
    expect(renderedRowCount('quality')).toBe(0);

    // 先到的 load 先 resolve——它的引擎应被 MediaController 丢弃销毁
    await resolveEntry(1);
    const staleEngine = loaderState.pending[1].engine as FakeEngine;
    expect(staleEngine.destroy).toHaveBeenCalled();
    // 旧引擎即便吐出解析结果，也无法到达 UI
    staleEngine && loaderState.pending[1].callbacks.onLevels?.([{ ...LEVELS[0], label: 'STALE' }]);
    expect(renderedRowCount('quality')).toBe(0);

    // 最新引擎 resolve 并填充
    await resolveEntry(2);
    loaderState.pending[2].callbacks.onLevels?.(LEVELS);
    const items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['自动', '1080P', '720P']);
  });

  it('引擎解析失败：菜单保持清空并出现错误蒙层；重试成功后重新填充', async () => {
    createPlayer();
    expect(loaderState.pending).toHaveLength(1);

    // 动态加载/解析失败（loader reject）
    loaderState.pending[0].reject(new Error('manifest download failed'));
    await flush();

    expect(renderedRowCount('quality')).toBe(0);
    const retryBtn = host.querySelector('.sp-state-btn') as HTMLElement;
    expect(retryBtn).toBeTruthy();

    // 点击重试：reload 产生新的一次 load
    retryBtn.click();
    await flush();
    expect(loaderState.pending).toHaveLength(2);
    expect(renderedRowCount('quality')).toBe(0);

    await resolveEntry(1);
    loaderState.pending[1].callbacks.onLevels?.(LEVELS);
    const items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['自动', '1080P', '720P']);
    expect(host.querySelector('.sp-state-btn')).toBeNull(); // 错误蒙层已消失
  });

  it('业务手动传入 qualities：引擎解析结果不得覆盖，换源后业务列表仍在', async () => {
    createPlayer({
      qualities: [
        { label: '超清业务', value: 'biz-uhd', src: 'https://example.com/uhd.mp4' },
        { label: '高清业务', value: 'biz-hd', src: 'https://example.com/hd.mp4' },
      ],
    });
    await resolveEntry(0);
    // 引擎解析出档位——但菜单必须保持业务列表
    loaderState.pending[0].callbacks.onLevels?.(LEVELS);

    let items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['超清业务', '高清业务']);
    closePanel();

    player.load('https://example.com/c.m3u8');
    await resolveEntry(1);
    loaderState.pending[1].callbacks.onLevels?.(LEVELS);
    items = openSubMenu('quality');
    expect(items.map((el) => el.textContent)).toEqual(['超清业务', '高清业务']);
  });

  it('业务手动传入 audioTracks：引擎音轨回调不得覆盖业务音轨', async () => {
    createPlayer({ audioTracks: [{ label: '业务音轨A', value: 'a' }] });
    await resolveEntry(0);
    loaderState.pending[0].callbacks.onAudioTracks?.(TRACKS);

    const items = openSubMenu('audioTrack');
    expect(items.map((el) => el.textContent)).toEqual(['业务音轨A']);
  });

  it('引擎重建后旧菜单的画质选择不作用于已销毁实例，新引擎选择正常', async () => {
    createPlayer();
    await resolveEntry(0);
    loaderState.pending[0].callbacks.onLevels?.(LEVELS);
    const firstEngine = loaderState.pending[0].engine as FakeEngine;

    // 模拟引擎重建（reload）
    player.load('https://example.com/rebuild.m3u8');
    await resolveEntry(1);
    loaderState.pending[1].callbacks.onLevels?.(LEVELS);
    const secondEngine = loaderState.pending[1].engine as FakeEngine;
    expect(firstEngine.destroy).toHaveBeenCalled();

    // 新引擎菜单点选 720P（value=1）
    const items = openSubMenu('quality');
    const item720 = items.find((el) => el.textContent === '720P') as HTMLElement;
    item720.click();

    expect(secondEngine.setLevel).toHaveBeenCalledWith(1);
    expect(firstEngine.setLevel).not.toHaveBeenCalled();
  });

  it('普通 mp4 源不挂引擎，菜单保持空且不报错', async () => {
    createPlayer({ src: 'https://example.com/plain.mp4' });
    await flush();
    expect(loaderState.pending).toHaveLength(0);
    expect(renderedRowCount('quality')).toBe(0);
    expect(renderedRowCount('audioTrack')).toBe(0);
  });
});
