import type { EngineCallbacks, MediaEngine } from './engines/types';

/**
 * hls.js 已安装但当前环境不支持（Hls.isSupported() === false）。
 * 与"动态 import 本身失败"区分开：原生 HLS（Safari）下两者都应降级，
 * 非原生环境下两者都报 hls-unsupported，目前 MediaController 对二者处理一致，
 * 单独建类便于日志与未来差异化处理。
 */
export class HlsNotSupportedError extends Error {
  constructor() {
    super('hls.js is not supported in this environment');
    this.name = 'HlsNotSupportedError';
  }
}

/**
 * 引擎动态加载层：把 hls.js / dash.js 的代码拆分（dynamic import）集中在这里，
 * MediaController 只面向"返回一个引擎实例"的 Promise 编排。
 * 抽成独立模块也便于测试用 mock 替换，规避测试框架对并发动态 import 的限制。
 */

/** 创建 hls 引擎；不支持或 hls.js 不可用时 reject（HlsNotSupportedError / 原始错误） */
export async function loadHlsEngine(
  video: HTMLVideoElement,
  src: string,
  callbacks: EngineCallbacks,
  config?: Record<string, unknown>,
): Promise<MediaEngine> {
  const [{ createHlsEngine }, { default: Hls }] = await Promise.all([
    import('./engines/hlsEngine'),
    import('hls.js'),
  ]);
  if (!Hls.isSupported()) throw new HlsNotSupportedError();
  return createHlsEngine(video, src, callbacks, config);
}

/** 创建 dash 引擎；dash.js 不可用时 reject */
export async function loadDashEngine(
  video: HTMLVideoElement,
  src: string,
  callbacks: EngineCallbacks,
  config?: Record<string, unknown>,
): Promise<MediaEngine> {
  const { createDashEngine } = await import('./engines/dashEngine');
  return createDashEngine(video, src, callbacks, config);
}
