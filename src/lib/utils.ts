/* eslint-disable @typescript-eslint/no-explicit-any,no-console */

/**
 * 获取图片代理 URL 设置
 */
export function getImageProxyUrl(): string | null {
  if (typeof window === 'undefined') return null;

  // 本地未开启图片代理，则不使用代理
  const enableImageProxy = localStorage.getItem('enableImageProxy');
  if (enableImageProxy !== null) {
    if (!JSON.parse(enableImageProxy) as boolean) {
      return null;
    }
  }

  const localImageProxy = localStorage.getItem('imageProxyUrl');
  if (localImageProxy != null) {
    return localImageProxy.trim() ? localImageProxy.trim() : null;
  }

  // 如果未设置，则使用全局对象
  const serverImageProxy = (window as any).RUNTIME_CONFIG?.IMAGE_PROXY;
  return serverImageProxy && serverImageProxy.trim()
    ? serverImageProxy.trim()
    : null;
}

/**
 * 处理图片 URL，如果设置了图片代理则使用代理
 * 对于豆瓣图片（doubanio.com），如果没有配置代理，自动使用内置代理
 */
export function processImageUrl(originalUrl: string): string {
  if (!originalUrl) return originalUrl;

  // 检查是否为豆瓣图片
  const isDoubanImage = /doubanio\.com/i.test(originalUrl);

  // 如果配置了代理，优先使用配置的代理
  const proxyUrl = getImageProxyUrl();
  if (proxyUrl) {
    return `${proxyUrl}${encodeURIComponent(originalUrl)}`;
  }

  // 对于豆瓣图片，如果没有配置代理，自动使用内置代理
  if (isDoubanImage && typeof window !== 'undefined') {
    const baseUrl = window.location.origin;
    return `${baseUrl}/api/image-proxy?url=${encodeURIComponent(originalUrl)}`;
  }

  return originalUrl;
}

export function cleanHtmlTags(text: string): string {
  if (!text) return '';
  return text
    .replace(/<[^>]+>/g, '\n') // 将 HTML 标签替换为换行
    .replace(/\n+/g, '\n') // 将多个连续换行合并为一个
    .replace(/[ \t]+/g, ' ') // 将多个连续空格和制表符合并为一个空格，但保留换行符
    .replace(/^\n+|\n+$/g, '') // 去掉首尾换行
    .replace(/&nbsp;/g, ' ') // 将 &nbsp; 替换为空格
    .trim(); // 去掉首尾空格
}

/**
 * 获取有效的 User-Agent 字符串，支持 globalThis.CUSTOM_USER_AGENT 覆盖
 */
export function getEffectiveUserAgent(): string {
  try {
    const maybeCustom = (globalThis as any)?.CUSTOM_USER_AGENT;
    if (typeof maybeCustom === 'string' && maybeCustom.trim()) {
      return maybeCustom;
    }
  } catch (_) {
    /* ignore */
  }
  if (typeof navigator !== 'undefined' && navigator.userAgent) {
    return navigator.userAgent;
  }
  return '';
}

/** 判断是否为 iOS UA */
export function isIOSUserAgent(ua?: string): boolean {
  const s = ua ?? getEffectiveUserAgent();
  return /iPhone|iPad|iPod/i.test(s);
}

/** 判断是否为 Safari 浏览器 */
export function isSafariBrowser(ua?: string): boolean {
  const s = ua ?? getEffectiveUserAgent();
  return /Safari/i.test(s) && !/Chrome/i.test(s) && !/Chromium/i.test(s);
}

/** 判断是否为 WebKit 内核浏览器 */
export function isWebKitBrowser(ua?: string): boolean {
  const s = ua ?? getEffectiveUserAgent();
  return /WebKit/i.test(s);
}

/**
 * 判断是否为 iOS Safari 浏览器
 * iOS Safari 需要特殊的画中画 API 处理
 */
export function isIOSSafari(ua?: string): boolean {
  const s = ua ?? getEffectiveUserAgent();
  const isIOS = /iPhone|iPad|iPod/i.test(s);
  const isSafari =
    /Safari/i.test(s) && !/Chrome/i.test(s) && !/Chromium/i.test(s);
  return isIOS && isSafari;
}

/**
 * PiP 检测结果接口
 */
export interface PiPDetectionResult {
  isSupported: boolean;
  apiType: 'webkit' | 'standard' | 'none';
  requiresUserGesture: boolean;
  browserInfo: {
    isIOSSafari: boolean;
    isSafari: boolean;
    isWebKit: boolean;
    isIOS: boolean;
    userAgent: string;
  };
}

/**
 * 检测浏览器对画中画功能的支持情况
 * 返回详细的检测结果，包括支持的 API 类型和浏览器信息
 */
export function detectPiPSupport(): PiPDetectionResult {
  // 服务端渲染环境，返回不支持
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      isSupported: false,
      apiType: 'none',
      requiresUserGesture: false,
      browserInfo: {
        isIOSSafari: false,
        isSafari: false,
        isWebKit: false,
        isIOS: false,
        userAgent: '',
      },
    };
  }

  const ua = getEffectiveUserAgent();
  const browserInfo = {
    isIOSSafari: isIOSSafari(ua),
    isSafari: isSafariBrowser(ua),
    isWebKit: isWebKitBrowser(ua),
    isIOS: isIOSUserAgent(ua),
    userAgent: ua,
  };

  // 创建临时 video 元素用于检测
  const video = document.createElement('video');

  // 检测 WebKit 专用 PiP API（iOS Safari 优先）
  const hasWebKitPiP =
    typeof (video as any).webkitSetPresentationMode === 'function';

  // 检测标准 PiP API
  const hasStandardPiP =
    'pictureInPictureEnabled' in document &&
    (document as any).pictureInPictureEnabled === true;

  // iOS Safari 优先使用 WebKit API
  if (browserInfo.isIOSSafari && hasWebKitPiP) {
    return {
      isSupported: true,
      apiType: 'webkit',
      requiresUserGesture: true, // iOS Safari 严格要求用户手势
      browserInfo,
    };
  }

  // 其他 Safari/WebKit 浏览器
  if (hasWebKitPiP) {
    return {
      isSupported: true,
      apiType: 'webkit',
      requiresUserGesture: browserInfo.isSafari, // Safari 系列需要用户手势
      browserInfo,
    };
  }

  // 标准 PiP API
  if (hasStandardPiP) {
    return {
      isSupported: true,
      apiType: 'standard',
      requiresUserGesture: true, // 标准 API 也需要用户手势
      browserInfo,
    };
  }

  // 不支持画中画
  return {
    isSupported: false,
    apiType: 'none',
    requiresUserGesture: false,
    browserInfo,
  };
}

/**
 * 获取浏览器环境信息（用于调试和日志记录）
 */
export function getBrowserEnvironmentInfo() {
  if (typeof window === 'undefined') {
    return {
      platform: 'server',
      userAgent: '',
      isIOSSafari: false,
      isSafari: false,
      isWebKit: false,
      isIOS: false,
      screenSize: { width: 0, height: 0 },
      devicePixelRatio: 1,
    };
  }

  const ua = getEffectiveUserAgent();

  return {
    platform: navigator.platform || 'unknown',
    userAgent: ua,
    isIOSSafari: isIOSSafari(ua),
    isSafari: isSafariBrowser(ua),
    isWebKit: isWebKitBrowser(ua),
    isIOS: isIOSUserAgent(ua),
    screenSize: {
      width: window.screen.width,
      height: window.screen.height,
    },
    devicePixelRatio: window.devicePixelRatio || 1,
  };
}

/**
 * 视频就绪状态检查选项
 */
export interface VideoReadinessOptions {
  minReadyState: number; // HTMLMediaElement.HAVE_METADATA (1) or HAVE_CURRENT_DATA (2)
  timeout: number; // 超时时间（毫秒）
}

/**
 * 检查视频是否已就绪
 * @param video - HTML视频元素
 * @param minReadyState - 最小就绪状态（默认为HAVE_METADATA）
 * @returns 是否就绪
 */
export function isVideoReady(
  video: HTMLVideoElement,
  minReadyState = 1
): boolean {
  return video.readyState >= minReadyState;
}

/**
 * 等待视频元素就绪
 * 用于确保视频在调用PiP API前处于可用状态
 *
 * @param video - HTML视频元素
 * @param options - 配置选项
 * @returns Promise，视频就绪时resolve，超时或出错时reject
 */
export function waitForVideoReady(
  video: HTMLVideoElement,
  options: Partial<VideoReadinessOptions> = {}
): Promise<void> {
  const {
    minReadyState = 1, // 默认HAVE_METADATA
    timeout = 5000, // 默认5秒超时
  } = options;

  return new Promise((resolve, reject) => {
    // 如果已经就绪，直接返回
    if (video.readyState >= minReadyState) {
      console.log('[Video Ready] Video already ready', {
        readyState: video.readyState,
        minReadyState,
      });
      resolve();
      return;
    }

    console.log('[Video Ready] Waiting for video to be ready', {
      currentReadyState: video.readyState,
      minReadyState,
      timeout,
    });

    let resolved = false;
    let timeoutId: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (timeoutId) clearTimeout(timeoutId);
      video.removeEventListener('loadedmetadata', onLoadedMetadata);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('error', onError);
    };

    const onLoadedMetadata = () => {
      if (resolved) return;

      // HAVE_METADATA = 1
      if (minReadyState <= 1 && video.readyState >= 1) {
        resolved = true;
        cleanup();
        console.log('[Video Ready] Video ready (loadedmetadata)', {
          readyState: video.readyState,
        });
        resolve();
      }
    };

    const onCanPlay = () => {
      if (resolved) return;

      // HAVE_CURRENT_DATA = 2 或更高
      if (video.readyState >= minReadyState) {
        resolved = true;
        cleanup();
        console.log('[Video Ready] Video ready (canplay)', {
          readyState: video.readyState,
        });
        resolve();
      }
    };

    const onError = (event: Event) => {
      if (resolved) return;

      resolved = true;
      cleanup();
      console.error('[Video Ready] Video error', event);
      reject(new Error('Video failed to load'));
    };

    // 设置超时
    timeoutId = setTimeout(() => {
      if (resolved) return;

      resolved = true;
      cleanup();
      console.warn('[Video Ready] Timeout waiting for video', {
        currentReadyState: video.readyState,
        minReadyState,
        timeout,
      });
      reject(new Error(`Video ready timeout after ${timeout}ms`));
    }, timeout);

    // 添加事件监听器
    video.addEventListener('loadedmetadata', onLoadedMetadata);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('error', onError);
  });
}

/**
 * 根据浏览器类型获取推荐的最小就绪状态
 * iOS Safari 可以使用较低的就绪状态（HAVE_METADATA）
 * 其他浏览器建议使用 HAVE_CURRENT_DATA
 */
export function getRecommendedReadyState(
  apiType: 'webkit' | 'standard' | 'none'
): number {
  // iOS Safari 和 WebKit 浏览器可以使用 HAVE_METADATA (1)
  if (apiType === 'webkit') {
    return 1; // HTMLMediaElement.HAVE_METADATA
  }

  // 标准 API 建议使用 HAVE_CURRENT_DATA (2)
  return 2; // HTMLMediaElement.HAVE_CURRENT_DATA
}

/**
 * 从m3u8地址获取视频质量等级和网络信息
 * @param m3u8Url m3u8播放列表的URL
 * @returns Promise<{quality: string, loadSpeed: string, pingTime: number}> 视频质量等级和网络信息
 */
export async function getVideoResolutionFromM3u8(
  m3u8Url: string,
  onSourceFailure?: (url: string, error: any) => void
): Promise<{
  quality: string; // 如720p、1080p等
  loadSpeed: string; // 自动转换为KB/s或MB/s
  pingTime: number; // 网络延迟（毫秒）
}> {
  try {
    // 按需加载 hls.js：避免静态导入使其进入首屏依赖图
    const hlsMod = await import('hls.js');
    const Hls = hlsMod.default || hlsMod;

    // 直接使用m3u8 URL作为视频源，避免CORS问题
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.preload = 'metadata';

      // 测量网络延迟（ping时间） - 使用m3u8 URL而不是ts文件
      const pingStart = performance.now();
      let pingTime = 0;

      // 测量ping时间（使用m3u8 URL）- 优化网络请求处理
      const _pingPromise = fetch(m3u8Url, {
        method: 'HEAD',
        mode: 'cors',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0.1 Safari/605.1.15',
          Referer: window.location.origin,
          Accept: '*/*',
        },
        signal: AbortSignal.timeout(3000), // 3秒超时
      })
        .catch((fetchError) => {
          // 捕获fetch错误，避免未处理的Promise rejection
          console.warn(`Fetch请求失败: ${fetchError.message}`, fetchError);
          throw fetchError;
        })
        .then((response) => {
          pingTime = performance.now() - pingStart;

          // 检查响应状态码
          if (response.status >= 200 && response.status < 300) {
            console.log(
              `网络ping成功: ${pingTime.toFixed(2)}ms, 状态: ${response.status}`
            );
            return response;
          } else if (response.status >= 500) {
            // 服务器错误（5xx），使用较长的默认延迟
            console.warn(
              `服务器错误 ${response.status}: ${pingTime.toFixed(
                2
              )}ms, 使用较长延迟`
            );
            pingTime = 2000; // 服务器错误时使用2秒延迟
            return response;
          } else {
            // 客户端错误（4xx），使用中等延迟
            console.warn(
              `客户端错误 ${response.status}: ${pingTime.toFixed(
                2
              )}ms, 使用中等延迟`
            );
            pingTime = 1500; // 客户端错误时使用1.5秒延迟
            return response;
          }
        })
        .catch((error) => {
          pingTime = performance.now() - pingStart;

          // 根据错误类型设置不同的延迟时间
          if (error.name === 'AbortError') {
            console.warn(
              `网络ping超时: ${pingTime.toFixed(2)}ms, 使用超时延迟`
            );
            pingTime = 3000; // 超时时使用3秒延迟

            // 如果是长时间超时（接近5秒），触发源切换
            if (pingTime >= 4500) {
              console.warn(`长时间超时检测到，建议切换视频源: ${m3u8Url}`);
              if (onSourceFailure) {
                onSourceFailure(m3u8Url, error);
              }
            }
          } else if (
            error.message.includes('CORS') ||
            error.message.includes('CORS policy')
          ) {
            console.warn(`CORS错误: ${pingTime.toFixed(2)}ms, 使用CORS延迟`);
            pingTime = 1500; // CORS错误时使用1.5秒延迟
          } else if (
            error.message.includes('Failed to fetch') ||
            error.message.includes('NetworkError')
          ) {
            console.warn(
              `网络连接失败: ${pingTime.toFixed(2)}ms, 使用网络错误延迟`
            );
            pingTime = 2000; // 网络错误时使用2秒延迟

            // 对于网络错误，触发源切换
            console.warn(`网络错误检测到，建议切换视频源: ${m3u8Url}`);
            if (onSourceFailure) {
              onSourceFailure(m3u8Url, error);
            }
          } else {
            console.warn(
              `网络ping失败: ${error.message}, 耗时: ${pingTime.toFixed(
                2
              )}ms, 使用默认延迟`
            );
            pingTime = 1000; // 其他错误使用1秒延迟
          }

          // 不抛出错误，而是返回一个模拟的成功响应，避免Promise rejection
          return {
            status: 200,
            ok: true,
            headers: new Headers(),
          };
        });

      // 固定使用hls.js加载
      const hls = new Hls();

      // 设置超时处理
      const timeout = setTimeout(() => {
        hls.destroy();
        video.remove();
        reject(new Error('Timeout loading video metadata'));
      }, 3000);

      video.onerror = () => {
        clearTimeout(timeout);
        hls.destroy();
        video.remove();
        reject(new Error('Failed to load video metadata'));
      };

      let actualLoadSpeed = '未知';
      let hasSpeedCalculated = false;
      let hasMetadataLoaded = false;

      let fragmentStartTime = 0;

      // 检查是否可以返回结果
      const checkAndResolve = () => {
        if (
          hasMetadataLoaded &&
          (hasSpeedCalculated || actualLoadSpeed !== '未知')
        ) {
          clearTimeout(timeout);
          const width = video.videoWidth;
          if (width && width > 0) {
            hls.destroy();
            video.remove();

            // 根据视频宽度判断视频质量等级，使用经典分辨率的宽度作为分割点
            const quality =
              width >= 3840
                ? '4K' // 4K: 3840x2160
                : width >= 2560
                ? '2K' // 2K: 2560x1440
                : width >= 1920
                ? '1080p' // 1080p: 1920x1080
                : width >= 1280
                ? '720p' // 720p: 1280x720
                : width >= 854
                ? '480p'
                : 'SD'; // 480p: 854x480

            resolve({
              quality,
              loadSpeed: actualLoadSpeed,
              pingTime: Math.round(pingTime),
            });
          } else {
            // webkit 无法获取尺寸，直接返回
            resolve({
              quality: '未知',
              loadSpeed: actualLoadSpeed,
              pingTime: Math.round(pingTime),
            });
          }
        }
      };

      // 监听片段加载开始
      hls.on(Hls.Events.FRAG_LOADING, () => {
        fragmentStartTime = performance.now();
      });

      // 监听片段加载完成，只需首个分片即可计算速度
      hls.on(Hls.Events.FRAG_LOADED, (event: any, data: any) => {
        if (
          fragmentStartTime > 0 &&
          data &&
          data.payload &&
          !hasSpeedCalculated
        ) {
          const loadTime = performance.now() - fragmentStartTime;
          const size = data.payload.byteLength || 0;

          if (loadTime > 0 && size > 0) {
            const speedKBps = size / 1024 / (loadTime / 1000);

            // 立即计算速度，无需等待更多分片
            const avgSpeedKBps = speedKBps;

            if (avgSpeedKBps >= 1024) {
              actualLoadSpeed = `${(avgSpeedKBps / 1024).toFixed(1)} MB/s`;
            } else {
              actualLoadSpeed = `${avgSpeedKBps.toFixed(1)} KB/s`;
            }
            hasSpeedCalculated = true;
            checkAndResolve(); // 尝试返回结果
          }
        }
      });

      hls.loadSource(m3u8Url);
      hls.attachMedia(video);

      // 监听hls.js错误
      hls.on(Hls.Events.ERROR, (event: any, data: any) => {
        console.error('HLS错误:', data);

        // 检测浏览器类型
        const isSafari = isSafariBrowser();
        const isWebKit = isWebKitBrowser();

        // 增强错误处理，根据浏览器类型采用不同策略
        if (data.fatal) {
          console.warn('检测到HLS致命错误，尝试恢复...');
          clearTimeout(timeout);

          // Safari浏览器：减少干预
          if (isSafari) {
            console.log('Safari: 轻量级错误恢复');
            setTimeout(() => {
              try {
                hls.startLoad();
                console.log('Safari: HLS轻量级恢复成功');
              } catch (recoverError) {
                console.error('Safari: HLS恢复失败，停止干预:', recoverError);
                hls.destroy();
                video.remove();
                reject(new Error(`Safari HLS播放失败: ${data.type}`));
              }
            }, 2000);
          }
          // WebKit浏览器：中等干预
          else if (isWebKit) {
            console.log('WebKit: 中等干预错误恢复');
            setTimeout(() => {
              try {
                hls.startLoad();
                console.log('WebKit: HLS恢复成功');
              } catch (recoverError) {
                console.error('WebKit: HLS恢复失败:', recoverError);
                hls.destroy();
                video.remove();
                reject(new Error(`WebKit HLS播放失败: ${data.type}`));
              }
            }, 1500);
          }
          // 其他浏览器：标准干预
          else {
            console.log('其他浏览器: 标准错误恢复');
            setTimeout(() => {
              try {
                hls.startLoad();
                console.log('其他浏览器: HLS恢复成功');
              } catch (recoverError) {
                console.error('其他浏览器: HLS恢复失败:', recoverError);
                hls.destroy();
                video.remove();
                reject(new Error(`HLS播放失败: ${data.type}`));
              }
            }, 1000);
          }
        }
      });

      // 监听视频元数据加载完成
      video.onloadedmetadata = () => {
        hasMetadataLoaded = true;
        checkAndResolve(); // 尝试返回结果
      };
    });
  } catch (error) {
    throw new Error(
      `Error getting video resolution: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/**
 * 优化的视频源测试函数
 * 结合缓存机制，提供更快的源测试体验
 */
export async function getOptimizedVideoResolutionFromM3u8(
  m3u8Url: string,
  onSourceFailure?: (url: string, error: any) => void,
  _useCache = true
): Promise<{
  quality: string;
  loadSpeed: string;
  pingTime: number;
}> {
  // 暂时禁用缓存功能，直接使用原始测试方法
  // TODO: 实现更简单的缓存机制
  return getVideoResolutionFromM3u8(m3u8Url, onSourceFailure);
}

/**
 * 批量测试视频源
 * 并发测试多个源，提高效率
 */
export async function batchTestVideoSources(
  urls: string[],
  onSourceFailure?: (url: string, error: any) => void,
  maxConcurrency = 3
): Promise<
  Map<string, { quality: string; loadSpeed: string; pingTime: number } | null>
> {
  const results = new Map<
    string,
    { quality: string; loadSpeed: string; pingTime: number } | null
  >();

  // 分批处理，避免过多并发请求
  const chunks = [];
  for (let i = 0; i < urls.length; i += maxConcurrency) {
    chunks.push(urls.slice(i, i + maxConcurrency));
  }

  for (const chunk of chunks) {
    const promises = chunk.map(async (url) => {
      try {
        const result = await getOptimizedVideoResolutionFromM3u8(
          url,
          onSourceFailure
        );
        results.set(url, result);
      } catch (error) {
        console.warn(`源测试失败: ${url}`, error);
        results.set(url, null);
      }
    });

    await Promise.allSettled(promises);
  }

  return results;
}

/**
 * 智能源选择算法
 * 基于多个因素选择最佳播放源
 */
export function selectBestSource(
  sources: Array<{
    source: any;
    testResult: { quality: string; loadSpeed: string; pingTime: number };
  }>
): any {
  if (sources.length === 0) return null;
  if (sources.length === 1) return sources[0].source;

  // 计算每个源的综合评分
  const scoredSources = sources.map(({ source, testResult }) => {
    let score = 0;

    // 质量评分 (40%)
    const qualityScore = getQualityScore(testResult.quality);
    score += qualityScore * 0.4;

    // 速度评分 (40%)
    const speedScore = getSpeedScore(testResult.loadSpeed);
    score += speedScore * 0.4;

    // 延迟评分 (20%)
    const pingScore = getPingScore(testResult.pingTime);
    score += pingScore * 0.2;

    return { source, score };
  });

  // 按评分排序
  scoredSources.sort((a, b) => b.score - a.score);

  console.log('源评分排序结果:');
  scoredSources.forEach((item, index) => {
    console.log(
      `${index + 1}. ${item.source.source_name} - 评分: ${item.score.toFixed(
        2
      )}`
    );
  });

  return scoredSources[0].source;
}

/**
 * 获取质量评分
 */
function getQualityScore(quality: string): number {
  switch (quality) {
    case '4K':
      return 100;
    case '2K':
      return 85;
    case '1080p':
      return 75;
    case '720p':
      return 60;
    case '480p':
      return 40;
    case 'SD':
      return 20;
    default:
      return 0;
  }
}

/**
 * 获取速度评分
 */
function getSpeedScore(speed: string): number {
  if (speed === '未知' || speed === '测量中...') return 30;

  const match = speed.match(/^([\d.]+)\s*(KB\/s|MB\/s)$/);
  if (!match) return 30;

  const value = parseFloat(match[1]);
  const unit = match[2];
  const speedKBps = unit === 'MB/s' ? value * 1024 : value;

  // 基于速度线性评分，1MB/s = 100分
  return Math.min(100, Math.max(0, (speedKBps / 1024) * 100));
}

/**
 * 获取延迟评分
 */
function getPingScore(ping: number): number {
  if (ping <= 0) return 0;

  // 延迟越低评分越高
  if (ping <= 100) return 100;
  if (ping <= 200) return 80;
  if (ping <= 500) return 60;
  if (ping <= 1000) return 40;
  if (ping <= 2000) return 20;
  return 0;
}
