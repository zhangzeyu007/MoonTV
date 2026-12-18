/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * 快速播放源测试器
 * 提供更快的播放源测试和选择机制，集成CDN优化功能
 */

import { CDNOptimizedSource, cdnOptimizer } from './cdn-optimizer';

export interface FastTestResult {
  url: string;
  originalUrl?: string; // 原始URL（如果经过CDN优化）
  available: boolean;
  pingTime: number;
  downloadSpeed?: number; // 实测下载吞吐 KB/s（未测出时为 undefined）
  quality?: string;
  loadSpeed?: string;
  score: number;
  testTime: number;
  cdnOptimized?: boolean;
  cdnInfo?: CDNOptimizedSource;
}

export interface NetworkQuality {
  rtt: number; // 往返时间（ms）
  downlink: number; // 下行带宽（Mbps）
  effectiveType: '4g' | '3g' | '2g' | 'slow-2g' | 'unknown';
  quality: 'excellent' | 'good' | 'fair' | 'poor';
  measuredAt: number;
}

export interface SourceTestConfig {
  maxConcurrency: number;
  quickTestTimeout: number;
  detailedTestTimeout: number;
  enableCache: boolean;
  cacheExpiry: number;
  enableCDNOptimization: boolean;
  cdnWeight: number; // CDN优化权重 (0-1)
  enableAdaptiveTimeout: boolean; // 启用自适应超时
  enableDynamicConcurrency: boolean; // 启用动态并发控制
}

const DEFAULT_CONFIG: SourceTestConfig = {
  maxConcurrency: 6,
  quickTestTimeout: 2000,
  detailedTestTimeout: 5000,
  enableCache: true,
  cacheExpiry: 10 * 60 * 1000, // 10分钟
  enableCDNOptimization: true,
  cdnWeight: 0.3, // CDN优化权重30%
  enableAdaptiveTimeout: true,
  enableDynamicConcurrency: true,
};

// 吞吐探测阶段（playlist 解析 + 首分片探测）的总预算，毫秒
const PROBE_BUDGET_MS = 2000;

class FastSourceTester {
  private config: SourceTestConfig;
  private cache: Map<string, FastTestResult> = new Map();
  private testingUrls: Set<string> = new Set();
  private networkQuality: NetworkQuality | null = null;
  private lastNetworkCheck = 0;
  private readonly NETWORK_CHECK_INTERVAL = 30000; // 30秒检查一次网络质量

  constructor(config: Partial<SourceTestConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.loadCacheFromStorage();
    this.initNetworkQualityDetection();
  }

  /**
   * 初始化网络质量检测
   */
  private initNetworkQualityDetection(): void {
    if (typeof window === 'undefined') return;

    // 立即检测一次
    this.detectNetworkQuality();

    // 监听网络变化
    if ('connection' in navigator) {
      const connection = (navigator as any).connection;
      if (connection) {
        connection.addEventListener('change', () => {
          this.detectNetworkQuality();
        });
      }
    }
  }

  /**
   * 检测当前网络质量
   */
  private detectNetworkQuality(): NetworkQuality {
    const now = Date.now();

    // 如果最近检测过，直接返回缓存结果
    if (
      this.networkQuality &&
      now - this.lastNetworkCheck < this.NETWORK_CHECK_INTERVAL
    ) {
      return this.networkQuality;
    }

    const quality: NetworkQuality = {
      rtt: 0,
      downlink: 0,
      effectiveType: 'unknown',
      quality: 'good',
      measuredAt: now,
    };

    if (typeof window !== 'undefined' && 'connection' in navigator) {
      const connection = (navigator as any).connection;
      if (connection) {
        quality.rtt = connection.rtt || 0;
        quality.downlink = connection.downlink || 0;
        quality.effectiveType = connection.effectiveType || 'unknown';

        // 根据网络类型和RTT判断质量
        if (quality.effectiveType === '4g' && quality.rtt < 100) {
          quality.quality = 'excellent';
        } else if (quality.effectiveType === '4g' || quality.rtt < 200) {
          quality.quality = 'good';
        } else if (quality.effectiveType === '3g' || quality.rtt < 500) {
          quality.quality = 'fair';
        } else {
          quality.quality = 'poor';
        }
      }
    }

    this.networkQuality = quality;
    this.lastNetworkCheck = now;

    console.log('[Network Quality]', quality);
    return quality;
  }

  /**
   * 获取当前网络质量
   */
  getNetworkQuality(): NetworkQuality {
    return this.detectNetworkQuality();
  }

  /**
   * 计算自适应超时时间
   */
  private calculateAdaptiveTimeout(baseTimeout: number): number {
    if (!this.config.enableAdaptiveTimeout) {
      return baseTimeout;
    }

    const networkQuality = this.getNetworkQuality();

    const qualityMultipliers: Record<string, number> = {
      excellent: 0.7,
      good: 1.0,
      fair: 1.5,
      poor: 2.0,
    };

    const multiplier = qualityMultipliers[networkQuality.quality] || 1.0;
    const adaptiveTimeout = Math.min(baseTimeout * multiplier, 5000); // 最大5秒

    return Math.round(adaptiveTimeout);
  }

  /**
   * 计算最优并发数
   */
  private calculateOptimalConcurrency(sourceCount: number): number {
    if (!this.config.enableDynamicConcurrency) {
      return this.config.maxConcurrency;
    }

    const networkQuality = this.getNetworkQuality();

    // 基础并发数
    let baseConcurrency = 6;

    // 根据网络质量调整
    switch (networkQuality.quality) {
      case 'excellent':
        baseConcurrency = 10;
        break;
      case 'good':
        baseConcurrency = 8;
        break;
      case 'fair':
        baseConcurrency = 4;
        break;
      case 'poor':
        baseConcurrency = 2;
        break;
    }

    // 根据源数量调整（避免过度并发）
    const optimalConcurrency = Math.min(
      baseConcurrency,
      Math.ceil(sourceCount / 2)
    );

    return Math.max(2, optimalConcurrency); // 最少2个并发
  }

  /**
   * 从本地存储加载缓存
   */
  private loadCacheFromStorage(): void {
    if (typeof window === 'undefined' || !this.config.enableCache) return;

    try {
      const cached = localStorage.getItem('fastSourceCache');
      if (cached) {
        const data = JSON.parse(cached);
        const now = Date.now();

        Object.entries(data).forEach(([key, value]: [string, any]) => {
          if (now - value.testTime < this.config.cacheExpiry) {
            this.cache.set(key, value);
          }
        });
      }
    } catch (error) {
      console.warn('加载快速源测试缓存失败:', error);
    }
  }

  /**
   * 保存缓存到本地存储
   */
  private saveCacheToStorage(): void {
    if (typeof window === 'undefined' || !this.config.enableCache) return;

    try {
      const data = Object.fromEntries(this.cache);
      localStorage.setItem('fastSourceCache', JSON.stringify(data));
    } catch (error) {
      console.warn('保存快速源测试缓存失败:', error);
    }
  }

  /**
   * 快速测试单个源（集成CDN优化）
   * @param deepProbe 是否实际下载数据测吞吐（m3u8 会额外探测首分片）；
   *                  关闭时仅测 TTFB，用于对启动耗时敏感的 ultra-fast 路径
   */
  async quickTestSource(
    url: string,
    enableCDNOptimization = true,
    deepProbe = true
  ): Promise<FastTestResult> {
    const cacheKey = this.getCacheKey(url);

    // 检查缓存
    if (this.config.enableCache && this.cache.has(cacheKey)) {
      const cached = this.cache.get(cacheKey);
      if (cached && Date.now() - cached.testTime < this.config.cacheExpiry) {
        return cached;
      }
    }

    // 检查是否正在测试
    if (this.testingUrls.has(url)) {
      return {
        url,
        available: false,
        pingTime: 0,
        score: 0,
        testTime: Date.now(),
      };
    }

    this.testingUrls.add(url);
    const startTime = performance.now();

    try {
      // 如果启用CDN优化，先尝试优化URL
      let testUrl = url;
      let cdnInfo: CDNOptimizedSource | undefined;
      let cdnOptimized = false;

      if (enableCDNOptimization && this.config.enableCDNOptimization) {
        try {
          const optimizedSources = await cdnOptimizer.optimizeSources([
            { source: null, episodeUrl: url },
          ]);
          if (
            optimizedSources.length > 0 &&
            optimizedSources[0].optimizedUrl &&
            optimizedSources[0].cdnInfo
          ) {
            testUrl = optimizedSources[0].optimizedUrl;
            cdnInfo = optimizedSources[0].cdnInfo;
            cdnOptimized = true;
            console.log(`CDN优化: ${url} -> ${testUrl}`);
          }
        } catch (error) {
          console.warn('CDN优化失败，使用原始URL:', error);
        }
      }

      // 使用自适应超时
      const adaptiveTimeout = this.calculateAdaptiveTimeout(
        this.config.quickTestTimeout
      );

      const controller = new AbortController();
      let timeoutId = setTimeout(() => controller.abort(), adaptiveTimeout);

      // 用 GET + Range 代替 HEAD：HEAD 只能测到 playlist 的 TTFB，反映不了
      // 分片 CDN 的真实下载带宽（"测速快、播放卡"的根因）
      const response = await fetch(testUrl, {
        method: 'GET',
        mode: 'cors',
        signal: controller.signal,
        headers: this.buildRequestHeaders({ Range: 'bytes=0-262143' }),
      });

      clearTimeout(timeoutId);
      const pingTime = performance.now() - startTime;

      // 实际下载数据测吞吐；m3u8 会进一步探测首分片的真实 CDN 速度。
      // 切换到探测预算超时：abort 会同时终止进行中的 body 读取与附加请求
      timeoutId = setTimeout(() => controller.abort(), PROBE_BUDGET_MS);
      const downloadSpeed = deepProbe
        ? await this.measureDownloadSpeed(response, controller.signal)
        : undefined;
      clearTimeout(timeoutId);

      // 计算综合评分，包含CDN优化权重
      let score = this.calculateQuickScore(
        response.ok,
        pingTime,
        downloadSpeed
      );

      if (cdnOptimized && cdnInfo) {
        // CDN优化加分
        const cdnBonus = Math.min(20, cdnInfo.confidence * 20);
        score += cdnBonus * this.config.cdnWeight;
      }

      const result: FastTestResult = {
        url: testUrl, // 使用实际测试的URL
        originalUrl: url, // 保存原始URL
        available: response.ok,
        pingTime: Math.round(pingTime),
        downloadSpeed,
        loadSpeed:
          downloadSpeed !== undefined ? `${downloadSpeed} KB/s` : undefined,
        score,
        testTime: Date.now(),
        cdnOptimized,
        cdnInfo,
      };

      // 缓存结果
      if (this.config.enableCache) {
        this.cache.set(cacheKey, result);
        this.saveCacheToStorage();
      }

      return result;
    } catch (error) {
      const pingTime = performance.now() - startTime;
      const result: FastTestResult = {
        url,
        available: false,
        pingTime: Math.round(pingTime),
        score: 0,
        testTime: Date.now(),
        cdnOptimized: false,
      };

      // 缓存失败结果
      if (this.config.enableCache) {
        this.cache.set(cacheKey, result);
        this.saveCacheToStorage();
      }

      return result;
    } finally {
      this.testingUrls.delete(url);
    }
  }

  /**
   * 批量快速测试（集成CDN优化）
   */
  async batchQuickTest(
    urls: string[],
    enableCDNOptimization = true,
    deepProbe = true
  ): Promise<FastTestResult[]> {
    if (urls.length === 0) return [];

    const batchStartTime = performance.now();

    console.log(
      `开始批量快速测试 ${urls.length} 个源${
        enableCDNOptimization ? '（启用CDN优化）' : ''
      }`
    );

    // 如果启用CDN优化，先批量优化所有源
    let optimizedUrls: string[] = urls;
    const cdnOptimizationMap: Map<string, CDNOptimizedSource> = new Map();

    if (enableCDNOptimization && this.config.enableCDNOptimization) {
      try {
        const sourcesToOptimize = urls.map((url) => ({
          source: null,
          episodeUrl: url,
        }));
        const optimizedSources = await cdnOptimizer.optimizeSources(
          sourcesToOptimize
        );

        optimizedUrls = [];
        optimizedSources.forEach((optimized, index) => {
          const originalUrl = urls[index];
          if (optimized.optimizedUrl && optimized.cdnInfo) {
            optimizedUrls.push(optimized.optimizedUrl);
            cdnOptimizationMap.set(optimized.optimizedUrl, optimized.cdnInfo);
          } else {
            optimizedUrls.push(originalUrl);
          }
        });

        const optimizedCount = optimizedSources.filter(
          (s) => s.optimizedUrl
        ).length;
        console.log(`CDN优化完成: ${optimizedCount}/${urls.length} 个源已优化`);
      } catch (error) {
        console.warn('批量CDN优化失败，使用原始URL:', error);
        optimizedUrls = urls;
      }
    }

    const results: FastTestResult[] = [];

    // 计算最优并发数
    const optimalConcurrency = this.calculateOptimalConcurrency(urls.length);
    console.log(
      `使用动态并发控制: ${optimalConcurrency} 个并发 (网络质量: ${
        this.getNetworkQuality().quality
      })`
    );

    // 分批处理，使用动态并发数
    const chunks = [];
    for (let i = 0; i < optimizedUrls.length; i += optimalConcurrency) {
      chunks.push({
        urls: optimizedUrls.slice(i, i + optimalConcurrency),
        originalUrls: urls.slice(i, i + optimalConcurrency),
      });
    }

    for (const chunk of chunks) {
      const promises = chunk.urls.map(async (url, index) => {
        const originalUrl = chunk.originalUrls[index];
        const result = await this.quickTestSource(
          originalUrl,
          false,
          deepProbe
        ); // 避免重复优化

        // 如果使用了CDN优化，更新结果信息
        if (cdnOptimizationMap.has(url)) {
          const cdnInfo = cdnOptimizationMap.get(url)!;
          result.url = url;
          result.originalUrl = originalUrl;
          result.cdnOptimized = true;
          result.cdnInfo = cdnInfo;

          // 重新计算评分，包含CDN优化权重
          const cdnBonus = Math.min(20, cdnInfo.confidence * 20);
          result.score += cdnBonus * this.config.cdnWeight;
        }

        return result;
      });

      const chunkResults = await Promise.allSettled(promises);

      chunkResults.forEach((result) => {
        if (result.status === 'fulfilled') {
          results.push(result.value);
        }
      });
    }

    const availableCount = results.filter((r) => r.available).length;
    const cdnOptimizedCount = results.filter((r) => r.cdnOptimized).length;
    const batchEndTime = performance.now();
    const totalTestTime = Math.round(batchEndTime - batchStartTime);

    // 性能监控日志
    console.log(
      `批量测试完成: ${availableCount}/${urls.length} 个源可用，${cdnOptimizedCount} 个源已CDN优化`
    );
    console.log(
      `[Performance] 总耗时: ${totalTestTime}ms, 平均每源: ${Math.round(
        totalTestTime / urls.length
      )}ms, 可用率: ${((availableCount / urls.length) * 100).toFixed(1)}%`
    );

    return results;
  }

  /**
   * 智能源选择
   */
  selectBestSources(
    results: FastTestResult[],
    maxSources = 3
  ): FastTestResult[] {
    // 过滤可用的源
    const availableResults = results.filter((r) => r.available);

    if (availableResults.length === 0) {
      return results.slice(0, maxSources);
    }

    // 按评分排序
    availableResults.sort((a, b) => b.score - a.score);

    return availableResults.slice(0, maxSources);
  }

  /**
   * 构造请求头（携带 Referer/UA 等常见防盗链头）
   */
  private buildRequestHeaders(
    extra: Record<string, string> = {}
  ): Record<string, string> {
    return {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0.1 Safari/605.1.15',
      Accept: '*/*',
      Referer: window.location.origin,
      ...extra,
    };
  }

  /**
   * 实际下载数据测吞吐（KB/s），无法测出时返回 undefined。
   * - 直接文件（mp4/ts 等）：读取响应体计算速率；
   * - m3u8：解析首个分片（master playlist 先经过一层 variant playlist），
   *   再 Range 拉取分片测量——分片 CDN 的速度才是真正影响播放流畅度的指标，
   *   playlist 的 TTFB 不能代表它。
   * 外部 signal 控制总预算（PROBE_BUDGET_MS），超时后按已下载字节计算速率，
   * 速率越低说明网络越差。
   */
  private async measureDownloadSpeed(
    response: Response,
    signal: AbortSignal
  ): Promise<number | undefined> {
    const PROBE_BYTES = 128 * 1024; // 单次探测最多下载 128KB

    // 读取流直到探测上限或预算耗尽，返回下载速率（KB/s）
    const readRate = async (
      body: ReadableStream<Uint8Array> | null
    ): Promise<number | undefined> => {
      if (!body) return undefined;
      const reader = body.getReader();
      const start = performance.now();
      let bytes = 0;
      try {
        while (bytes < PROBE_BYTES) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value?.byteLength ?? 0;
        }
      } catch {
        // 预算超时 abort：按已下载字节计算速率
      } finally {
        try {
          await reader.cancel();
        } catch {
          /* 忽略 */
        }
      }
      const elapsed = performance.now() - start;
      if (bytes <= 0 || elapsed <= 1) return undefined;
      return Math.round((bytes / 1024 / elapsed) * 1000);
    };

    try {
      const contentType = response.headers.get('content-type') || '';
      const finalUrl = response.url || '';
      const isPlaylist =
        contentType.includes('mpegurl') || /\.m3u8($|\?)/i.test(finalUrl);

      // 直接文件：读 body 测速
      if (!isPlaylist) {
        return await readRate(response.body);
      }

      // playlist：解析首个分片地址；master playlist 先取一层 variant playlist
      const playlistText = await response.text();
      if (!playlistText.trim().startsWith('#EXTM3U')) return undefined;

      let segmentUrl: string | undefined;
      if (playlistText.includes('#EXT-X-STREAM-INF')) {
        const variantUrl = this.extractFirstUri(
          playlistText,
          finalUrl,
          '#EXT-X-STREAM-INF'
        );
        if (!variantUrl) return undefined;
        const variantRes = await fetch(variantUrl, {
          method: 'GET',
          mode: 'cors',
          signal,
          headers: this.buildRequestHeaders(),
        });
        if (!variantRes.ok) return undefined;
        segmentUrl = this.extractFirstUri(await variantRes.text(), variantUrl);
      } else {
        segmentUrl = this.extractFirstUri(playlistText, finalUrl);
      }
      if (!segmentUrl) return undefined;

      // Range 拉取首分片，测量真实分片 CDN 吞吐
      const segRes = await fetch(segmentUrl, {
        method: 'GET',
        mode: 'cors',
        signal,
        headers: this.buildRequestHeaders({
          Range: `bytes=0-${PROBE_BYTES - 1}`,
        }),
      });
      if (!segRes.ok) return undefined;
      return await readRate(segRes.body);
    } catch {
      return undefined;
    }
  }

  /**
   * 从 m3u8 提取第一个 URI（非注释行）并解析为绝对地址。
   * afterTag 指定时只查找该标签出现之后的行（master playlist 定位 variant 地址用）
   */
  private extractFirstUri(
    playlist: string,
    baseUrl: string,
    afterTag?: string
  ): string | undefined {
    let seenTag = !afterTag;
    for (const rawLine of playlist.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        if (afterTag && line.includes(afterTag)) seenTag = true;
        continue;
      }
      if (!seenTag) continue;
      try {
        return new URL(line, baseUrl).toString();
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * 计算快速评分
   */
  private calculateQuickScore(
    available: boolean,
    pingTime: number,
    downloadSpeed?: number
  ): number {
    if (!available) return 0;

    // 基于延迟的评分 (0-100)
    let score = 100;
    if (pingTime > 1000) score = 60;
    else if (pingTime > 500) score = 80;
    else if (pingTime > 200) score = 90;

    // 吞吐惩罚：带宽撑不起常见码率时直接压低评分，
    // 避免选中"playlist 响应快但分片下载慢"的源
    if (downloadSpeed !== undefined) {
      if (downloadSpeed < 128) score = Math.min(score, 40); // < 1 Mbps
      else if (downloadSpeed < 512) score = Math.min(score, 75); // < 4 Mbps
    }

    return score;
  }

  /**
   * 获取缓存键
   */
  private getCacheKey(url: string): string {
    try {
      const urlObj = new URL(url);
      return `${urlObj.hostname}${urlObj.pathname}`;
    } catch {
      return btoa(url).replace(/[^a-zA-Z0-9]/g, '');
    }
  }

  /**
   * 清除缓存
   */
  clearCache(): void {
    this.cache.clear();
    if (typeof window !== 'undefined') {
      localStorage.removeItem('fastSourceCache');
    }
  }

  /**
   * 更新配置
   */
  updateConfig(newConfig: Partial<SourceTestConfig>): void {
    this.config = { ...this.config, ...newConfig };
  }
}

// 单例实例
export const fastSourceTester = new FastSourceTester();

/**
 * 快速播放源优选函数（集成CDN优化）
 */
export async function fastPreferSources(
  sources: Array<{ source: any; episodeUrl: string }>,
  maxSources = 3,
  enableCDNOptimization = true
): Promise<
  Array<{ source: any; episodeUrl: string; testResult: FastTestResult }>
> {
  if (sources.length === 0) return [];

  console.log(
    `开始快速测试 ${sources.length} 个播放源${
      enableCDNOptimization ? '（启用CDN优化）' : ''
    }`
  );

  // 提取所有播放地址
  const urls = sources.map((s) => s.episodeUrl);

  // 批量快速测试（集成CDN优化）
  const testResults = await fastSourceTester.batchQuickTest(
    urls,
    enableCDNOptimization
  );

  // 选择最佳源
  const bestResults = fastSourceTester.selectBestSources(
    testResults,
    maxSources
  );

  // 构建结果
  const results: Array<{
    source: any;
    episodeUrl: string;
    testResult: FastTestResult;
  }> = [];

  sources.forEach(({ source, episodeUrl }) => {
    const testResult = testResults.find(
      (r) => r.url === episodeUrl || r.originalUrl === episodeUrl
    );
    if (testResult && bestResults.includes(testResult)) {
      results.push({ source, episodeUrl, testResult });
    }
  });

  const cdnOptimizedCount = results.filter(
    (r) => r.testResult.cdnOptimized
  ).length;
  console.log(
    `快速测试完成，选择了 ${results.length} 个最佳源，${cdnOptimizedCount} 个已CDN优化`
  );

  return results;
}

/**
 * 超快速源选择（仅基于可用性）
 */
export async function ultraFastSourceSelect(
  sources: Array<{ source: any; episodeUrl: string }>
): Promise<{ source: any; episodeUrl: string } | null> {
  if (sources.length === 0) return null;
  if (sources.length === 1) return sources[0];

  console.log(`超快速选择 ${sources.length} 个播放源`);

  // 只测试前3个源，提高速度
  const testSources = sources.slice(0, 3);
  const urls = testSources.map((s) => s.episodeUrl);

  // 并发快速测试（跳过吞吐探测，保留"超快速"的起播耗时体验）
  const testResults = await fastSourceTester.batchQuickTest(urls, true, false);

  // 找到第一个可用的源
  for (const result of testResults) {
    if (result.available) {
      const source = testSources.find((s) => s.episodeUrl === result.url);
      if (source) {
        console.log(`超快速选择完成，选择源: ${source.source.source_name}`);
        return source;
      }
    }
  }

  // 如果没有可用源，返回第一个
  console.log('超快速选择完成，使用第一个源');
  return sources[0];
}
