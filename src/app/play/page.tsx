/* eslint-disable @typescript-eslint/ban-ts-comment, @typescript-eslint/no-explicit-any, react-hooks/exhaustive-deps, no-console, @next/next/no-img-element */

'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';

import {
  deleteFavorite,
  deletePlayRecord,
  generateStorageKey,
  getAllPlayRecords,
  isFavorited,
  saveFavorite,
  savePlayRecord,
  subscribeToDataUpdates,
} from '@/lib/db.client';
import { isComposedPathError } from '@/lib/event-handler-utils';
import {
  fastPreferSources,
  fastSourceTester,
  ultraFastSourceSelect,
} from '@/lib/fast-source-tester';
import { performanceMonitor } from '@/lib/performance-monitor';
import {
  checkPlayerHealth,
  getPlayerHealthStatus,
} from '@/lib/player-auto-recovery';
import {
  cleanupPlayerEvents,
  createSafePlayerHandler,
  initPlayerEventHandling,
  resetPlayerEvents,
  shouldResetPlayerEvents,
} from '@/lib/player-event-integration';
import { playerHealthMonitor } from '@/lib/player-health-monitor';
import {
  attachPlayerProgressEnhancer,
  formatTime,
} from '@/lib/player-progress-enhancer';
import { notifyUser, showFatalError } from '@/lib/player-ui-feedback';
import { SearchResult } from '@/lib/types';
import {
  detectPiPSupport,
  getRecommendedReadyState,
  isIOSSafari,
  isSafariBrowser,
  isWebKitBrowser,
  waitForVideoReady,
} from '@/lib/utils';

import EpisodeSelector from '@/components/EpisodeSelector';
import PageLayout from '@/components/PageLayout';

// 播放器库按需加载：dplayer/hls.js 不再参与播放页首屏 JS 求值，
// 挂载后在后台并行加载，完成后通过 libsLoaded 状态触发播放器创建，
// 降低首屏耗时并避免阻塞搜索/详情请求
let DPlayer: any = null;
let Hls: any = null;
let playerLibsPromise: Promise<void> | null = null;

function loadPlayerLibs(): Promise<void> {
  if (playerLibsPromise) return playerLibsPromise;
  playerLibsPromise = Promise.all([import('hls.js'), import('dplayer')])
    .then(([hlsMod, dplayerMod]) => {
      Hls = hlsMod.default || hlsMod;
      DPlayer = dplayerMod.default || dplayerMod;
      if (typeof window !== 'undefined') {
        (window as any).Hls = Hls;
      }
    })
    .catch((err) => {
      // 加载失败时允许重试
      playerLibsPromise = null;
      throw err;
    });
  return playerLibsPromise;
}

// 扩展 HTMLVideoElement 类型以支持 hls 属性
declare global {
  interface HTMLVideoElement {
    hls?: any;
  }
}

// 倍速选项（模块级常量，避免每次渲染重建）
const speedOptions = [0.5, 0.75, 1, 1.25, 1.5, 2, 3];

// 去广告说明：不要通过删除 m3u8 中的 #EXT-X-DISCONTINUITY 标记来"去广告"。
// 采集源常用 discontinuity 合法地拼接多段编码，删除标记会让 hls.js 把全流当作
// 一条连续时间轴处理，导致解码错乱、缓冲空洞与规律性卡顿；且广告片段本身并
// 不会被移除（原实现只删标记行、不删片段）。

function PlayPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // 全局致命错误状态：归因播放器的致命错误最多自动恢复 1 次，之后交由用户手动操作
  const globalFatalRecoveryAttemptsRef = useRef(0);
  const globalFatalDialogShownRef = useRef(false);
  // 非播放器错误的轻提示去重（同一消息 10 秒内不重复弹 toast）
  const lastMinorErrorRef = useRef<{ message: string; time: number }>({
    message: '',
    time: 0,
  });

  // 挂载保护，避免 SSR/CSR 文本不一致
  const [mounted, setMounted] = useState(false);
  // 播放器库（dplayer + hls.js）是否加载完成
  const [libsLoaded, setLibsLoaded] = useState(false);
  useEffect(() => {
    setMounted(true);

    // 初始化播放器事件处理系统
    initPlayerEventHandling();

    // 全局错误收窄处理：
    // - 仅 composedPath 精确模式命中 且 stack 含播放器库特征的才归因播放器
    // - 播放器致命错误：最多自动重建恢复 1 次；错误复现则弹框交由用户手动操作
    // - 其他错误：降级为控制台日志 + 轻提示，不弹致命框、不自动刷新
    const isPlayerFatalError = (error: any): boolean => {
      if (!error || !isComposedPathError(error)) return false;
      const stack = typeof error.stack === 'string' ? error.stack : '';
      return /dplayer|artplayer|hls/i.test(stack);
    };

    const handlePlayerFatal = (
      event: { preventDefault: () => void },
      error: any
    ) => {
      console.error('🚨 播放器致命错误:', error);

      // 最多 1 次自动恢复：复用统一重建入口（自带互斥锁与健康检查冷却）
      if (globalFatalRecoveryAttemptsRef.current < 1) {
        globalFatalRecoveryAttemptsRef.current += 1;
        console.warn(
          `尝试自动恢复播放器（${globalFatalRecoveryAttemptsRef.current}/1）...`
        );
        notifyUser('检测到播放器错误，正在尝试自动恢复...', 'warning');
        schedulePlayerRebuild();
        event.preventDefault();
        return;
      }

      // 已尝试自动恢复但错误复现：不再自动刷新，弹框交由用户手动操作
      if (!globalFatalDialogShownRef.current) {
        globalFatalDialogShownRef.current = true;
        showFatalError({
          title: '播放器遇到严重错误',
          message: '播放器事件处理出现问题，无法继续播放',
          suggestion: '请点击下方按钮刷新页面以恢复正常播放',
          error:
            error instanceof Error
              ? error
              : new Error(
                  typeof error?.message === 'string'
                    ? error.message
                    : '未知错误'
                ),
          enableCleanup: true,
          showFallbackButton: true,
        });
      }
      event.preventDefault();
    };

    const handleMinorError = (error: any) => {
      const message =
        typeof error?.message === 'string'
          ? error.message
          : String(error ?? '');
      console.error('页面未处理错误（非播放器）:', error);

      // 按消息去重，避免同类错误刷屏弹 toast
      const now = Date.now();
      if (
        message !== lastMinorErrorRef.current.message ||
        now - lastMinorErrorRef.current.time > 10000
      ) {
        lastMinorErrorRef.current = { message, time: now };
        notifyUser('页面出现异常，一般不影响继续播放', 'info');
      }
    };

    const handleGlobalError = (event: ErrorEvent) => {
      if (isPlayerFatalError(event.error)) {
        handlePlayerFatal(event, event.error);
      } else {
        handleMinorError(event.error);
      }
    };

    const handleUnhandledRejection = (event: PromiseRejectionEvent) => {
      if (isPlayerFatalError(event.reason)) {
        handlePlayerFatal(event, event.reason);
      } else {
        handleMinorError(event.reason);
      }
    };

    // 注册全局错误监听器
    window.addEventListener('error', handleGlobalError);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    // 开发模式：添加全局测试函数（生产构建会被剥离）
    if (process.env.NODE_ENV === 'development') {
      // @ts-ignore
      window.testFatalError = () => {
        console.log('🧪 触发测试：模拟 composedPath 错误');
        const testError = new Error(
          "undefined is not an object (evaluating 'e.composedPath')"
        );
        testError.stack = `Error: undefined is not an object (evaluating 'e.composedPath')
    at HTMLDivElement.handleClick (play/page.tsx:2500:15)
    at HTMLDivElement.dispatch (artplayer.js:1234:20)`;

        // 触发全局错误
        setTimeout(() => {
          throw testError;
        }, 0);
      };

      console.log(
        '💡 开发提示：在控制台输入 window.testFatalError() 可以测试致命错误弹窗'
      );
    }

    // 检查是否需要恢复用户控制的监控
    if (performanceMonitor.shouldRestoreMonitoring()) {
      console.log('恢复用户控制的监控状态');
      performanceMonitor.startRealTimeMonitoring(true);
    } else {
      // 启动自动监控（非用户控制）
      performanceMonitor.startRealTimeMonitoring(false);
    }

    // 组件卸载时清理
    return () => {
      // 移除全局错误监听器
      window.removeEventListener('error', handleGlobalError);
      window.removeEventListener(
        'unhandledrejection',
        handleUnhandledRejection
      );

      // 清理播放器事件处理器
      cleanupPlayerEvents();

      // 只停止非用户控制的监控
      const status = performanceMonitor.getMonitoringStatus();
      if (!status.isUserControlled) {
        performanceMonitor.stopRealTimeMonitoring();
      }
    };
  }, []);

  // 后台加载播放器库（dplayer + hls.js）：与搜索/详情请求并行进行，
  // 完成后置 libsLoaded，触发播放器创建 effect
  useEffect(() => {
    let cancelled = false;
    loadPlayerLibs()
      .then(() => {
        if (!cancelled) setLibsLoaded(true);
      })
      .catch((err) => {
        console.error('播放器库加载失败:', err);
        notifyUser('播放器组件加载失败，请刷新页面重试', 'error');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // -----------------------------------------------------------------------------
  // 状态变量（State）
  // -----------------------------------------------------------------------------
  const [loading, setLoading] = useState(true);
  const [loadingStage, setLoadingStage] = useState<
    'searching' | 'preferring' | 'fetching' | 'ready'
  >('searching');
  const [loadingMessage, setLoadingMessage] = useState('正在搜索播放源...');
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<SearchResult | null>(null);

  // 收藏状态
  const [favorited, setFavorited] = useState(false);

  // 视频基本信息
  const [videoTitle, setVideoTitle] = useState(searchParams.get('title') || '');
  const [videoYear, setVideoYear] = useState(searchParams.get('year') || '');
  const [videoCover, setVideoCover] = useState('');
  const returnAnchorRef = useRef<string | null>(searchParams.get('sanchor'));
  // 当前源和ID
  const [currentSource, setCurrentSource] = useState(
    searchParams.get('source') || ''
  );
  const [currentId, setCurrentId] = useState(searchParams.get('id') || '');

  // 搜索所需信息
  const [searchTitle] = useState(searchParams.get('stitle') || '');
  const [searchType] = useState(searchParams.get('stype') || '');

  // 是否需要优选
  const [needPrefer, setNeedPrefer] = useState(
    searchParams.get('prefer') === 'true'
  );
  const needPreferRef = useRef(needPrefer);
  useEffect(() => {
    needPreferRef.current = needPrefer;
  }, [needPrefer]);
  // 集数相关
  const [currentEpisodeIndex, setCurrentEpisodeIndex] = useState(0);

  const currentSourceRef = useRef(currentSource);
  const currentIdRef = useRef(currentId);
  const videoTitleRef = useRef(videoTitle);
  const videoYearRef = useRef(videoYear);
  const videoCoverRef = useRef(videoCover);
  const detailRef = useRef<SearchResult | null>(detail);
  const currentEpisodeIndexRef = useRef(currentEpisodeIndex);

  // 同步最新值到 refs
  useEffect(() => {
    currentSourceRef.current = currentSource;
    currentIdRef.current = currentId;
    detailRef.current = detail;
    currentEpisodeIndexRef.current = currentEpisodeIndex;
    videoTitleRef.current = videoTitle;
    videoYearRef.current = videoYear;
    videoCoverRef.current = videoCover;
  }, [
    currentSource,
    currentId,
    detail,
    currentEpisodeIndex,
    videoTitle,
    videoYear,
    videoCover,
  ]);

  // 视频播放地址
  const [videoUrl, setVideoUrl] = useState('');
  // videoUrl 的 ref 镜像：供播放器事件处理器读取最新地址（重建/卡死恢复等）
  const videoUrlRef = useRef(videoUrl);
  useEffect(() => {
    videoUrlRef.current = videoUrl;
  }, [videoUrl]);

  // 总集数
  const totalEpisodes = detail?.episodes?.length || 0;

  // 用于记录是否需要在播放器 ready 后跳转到指定进度
  const resumeTimeRef = useRef<number | null>(null);
  // 上次使用的音量，默认 0.7
  const lastVolumeRef = useRef<number>(
    (() => {
      if (typeof window === 'undefined') return 0.7;
      try {
        const v = localStorage.getItem('player_volume');
        const parsed = v != null ? parseFloat(v) : NaN;
        return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
          ? parsed
          : 0.7;
      } catch {
        return 0.7;
      }
    })()
  );

  // 换源相关状态
  const [availableSources, setAvailableSources] = useState<SearchResult[]>([]);
  const [sourceSearchLoading, setSourceSearchLoading] = useState(false);
  const [sourceSearchError, setSourceSearchError] = useState<string | null>(
    null
  );
  const [isTestingAllSources, setIsTestingAllSources] = useState(false);

  // 优选和测速开关
  const [optimizationEnabled] = useState<boolean>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('enableOptimization');
      if (saved !== null) {
        try {
          return JSON.parse(saved);
        } catch {
          /* ignore */
        }
      }
    }
    return true;
  });

  // 保存优选时的测速结果，避免EpisodeSelector重复测速
  const [precomputedVideoInfo, setPrecomputedVideoInfo] = useState<
    Map<
      string,
      {
        quality: string;
        loadSpeed: string;
        pingTime: number;
        hasError?: boolean;
      }
    >
  >(new Map());

  // 源列表/测速结果的 ref 镜像：供自动切源等事件处理器实时读取，避免闭包过期
  const availableSourcesRef = useRef<SearchResult[]>([]);
  const precomputedVideoInfoRef = useRef(precomputedVideoInfo);
  useEffect(() => {
    availableSourcesRef.current = availableSources;
    precomputedVideoInfoRef.current = precomputedVideoInfo;
  }, [availableSources, precomputedVideoInfo]);

  // 折叠状态（仅在 lg 及以上屏幕有效）
  const [isEpisodeSelectorCollapsed, setIsEpisodeSelectorCollapsed] =
    useState(false);

  // 换源加载状态
  const [isVideoLoading, setIsVideoLoading] = useState(true);
  const [videoLoadingStage, setVideoLoadingStage] = useState<
    'initing' | 'sourceChanging'
  >('initing');

  // HLS错误状态
  const [hlsErrorCount, setHlsErrorCount] = useState(0);
  const [showHlsErrorTip, setShowHlsErrorTip] = useState(false);
  const [hlsErrorDetails, setHlsErrorDetails] = useState<{
    type: string;
    message: string;
    suggestion: string;
  } | null>(null);

  // 增强的提示冷却机制
  const [lastNotificationTime, setLastNotificationTime] = useState(0);
  const [hasShownRecoveryNotification, setHasShownRecoveryNotification] =
    useState(false);
  const [consecutiveErrorCount, setConsecutiveErrorCount] = useState(0);
  // 错误时间/通知状态 ref 镜像：供播放器事件处理器读取实时值，避免 effect 闭包过期
  const lastErrorTimeRef = useRef<number>(0);
  const hlsErrorCountRef = useRef(0);
  const consecutiveErrorCountRef = useRef(0);
  const lastNotificationTimeRef = useRef(0);
  const hasShownRecoveryNotificationRef = useRef(false);
  useEffect(() => {
    hlsErrorCountRef.current = hlsErrorCount;
    consecutiveErrorCountRef.current = consecutiveErrorCount;
    lastNotificationTimeRef.current = lastNotificationTime;
    hasShownRecoveryNotificationRef.current = hasShownRecoveryNotification;
  }, [
    hlsErrorCount,
    consecutiveErrorCount,
    lastNotificationTime,
    hasShownRecoveryNotification,
  ]);

  // 防抖相关
  const notificationDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const errorDebounceRef = useRef<NodeJS.Timeout | null>(null);
  // HLS 提示显示/详情清除定时器（统一在 cleanupTimers 中清理，避免卸载后 setState）
  const hlsTipTimerRef = useRef<NodeJS.Timeout | null>(null);
  const hlsTipDetailsTimerRef = useRef<NodeJS.Timeout | null>(null);
  // 动态缓冲策略调整节流时间戳（最多每 5 秒调整一次 hls 配置）
  const lastBufferAdjustTsRef = useRef<number>(0);

  // 动态冷却时间：根据错误频率调整（读 ref 镜像，避免 effect 闭包过期）
  const getNotificationCooldown = () => {
    if (consecutiveErrorCountRef.current > 5) return 30000; // 30秒
    if (consecutiveErrorCountRef.current > 3) return 20000; // 20秒
    return 15000; // 15秒
  };

  // 网络状态监控
  const [networkStatus, setNetworkStatus] = useState<
    'online' | 'offline' | 'unstable'
  >('online');
  // 网络状态 ref 镜像：供事件处理器实时读取，避免 effect 闭包过期
  const networkStatusRef = useRef<'online' | 'offline' | 'unstable'>('online');
  // 网络质量监测
  const networkQualityRef = useRef<'excellent' | 'good' | 'fair' | 'poor'>(
    'good'
  );

  // 统一网络监控：状态检测 + 质量评估 + 播放恢复（单一轮询，替代原多套并行监控）
  useEffect(() => {
    let monitorTimer: NodeJS.Timeout | null = null;

    // 播放恢复的唯一实现：网络恢复后重新加载 HLS 并恢复播放
    const tryResumePlayback = () => {
      const p = artPlayerRef.current;
      if (!p) return;
      const isPaused = p.video?.paused ?? p.paused;
      if (!isPaused) return;
      setTimeout(() => {
        if (artPlayerRef.current) {
          const hls = artPlayerRef.current.video?.hls;
          if (hls) {
            hls.startLoad();
          }
          artPlayerRef.current.play().catch(() => {
            console.warn('网络恢复后自动播放失败');
          });
        }
      }, 500);
    };

    // 暂停播放的唯一实现：离线时暂停以节省带宽
    const pausePlayback = () => {
      const p = artPlayerRef.current;
      if (!p) return;
      const isPaused = p.video?.paused ?? p.paused;
      if (!isPaused) {
        console.warn('网络连接丢失，暂停播放');
        p.pause();
      }
    };

    // 周期探测：单次请求同时判定网络状态与质量
    const probeNetwork = async () => {
      // 页面不可见时跳过探测，节省资源
      if (typeof document !== 'undefined' && document.hidden) return;

      const start = performance.now();
      try {
        await fetch('/api/server-config', {
          method: 'HEAD',
          cache: 'no-cache',
          signal: AbortSignal.timeout(5000),
        });
        const latency = performance.now() - start;

        // 根据延迟判定网络状态
        const status: 'online' | 'unstable' =
          latency > 2000 ? 'unstable' : 'online';

        // 根据延迟判定网络质量
        let quality: 'excellent' | 'good' | 'fair' | 'poor';
        if (latency < 200) {
          quality = 'excellent';
        } else if (latency < 500) {
          quality = 'good';
        } else if (latency < 1000) {
          quality = 'fair';
        } else {
          quality = 'poor';
        }

        networkQualityRef.current = quality;

        // 将网络质量数据传递给性能监控系统
        performanceMonitor.recordNetworkQuality({
          latency: latency,
          bandwidth: 1000000, // 默认带宽估算，后续可以基于实际测试优化
          packetLoss: 0, // 暂时设为0，后续可以添加丢包检测
          jitter: 0, // 暂时设为0，后续可以添加抖动检测
          quality: quality,
        });

        // 网络恢复检测：从离线/不稳定恢复为在线时，尝试恢复播放
        if (
          (networkStatusRef.current === 'offline' ||
            networkStatusRef.current === 'unstable') &&
          status === 'online'
        ) {
          console.log('网络已恢复，尝试恢复播放');
          tryResumePlayback();
        }
        networkStatusRef.current = status;

        setNetworkStatus(status);
      } catch {
        // 网络不可达：标记离线并暂停播放以节省带宽
        networkStatusRef.current = 'offline';
        setNetworkStatus('offline');
        networkQualityRef.current = 'poor';
        pausePlayback();
      }
    };

    // 窗口事件：即时响应网络变化（比轮询更快）
    const handleOnline = () => {
      console.log('网络连接恢复');
      networkStatusRef.current = 'online';
      setNetworkStatus('online');
      tryResumePlayback();
    };

    const handleOffline = () => {
      console.warn('网络连接断开');
      networkStatusRef.current = 'offline';
      setNetworkStatus('offline');
      pausePlayback();
      // 增加错误计数以触发恢复提示机制
      setHlsErrorCount((prev) => prev + 1);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // 单一轮询：每10秒探测一次（原：30s状态检测 + 30s质量检测 + 5s恢复检查 + 5s HLS内监控 并行）
    monitorTimer = setInterval(probeNetwork, 10000);
    probeNetwork(); // 初始探测

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (monitorTimer) {
        clearInterval(monitorTimer);
      }
    };
  }, []);

  // 优化的错误提示防抖逻辑
  useEffect(() => {
    if (hlsErrorCount > 0) {
      const now = Date.now();
      const cooldown = getNotificationCooldown();

      // 播放失败为终态提示（带重新加载按钮），不受冷却期限制
      const isTerminalFailure = hlsErrorDetails?.type === '播放失败';

      // 检查是否在冷却期内
      if (!isTerminalFailure && now - lastNotificationTime < cooldown) {
        return;
      }

      // 清除之前的防抖定时器
      if (notificationDebounceRef.current) {
        clearTimeout(notificationDebounceRef.current);
      }

      // 使用防抖机制，避免频繁提示
      notificationDebounceRef.current = setTimeout(() => {
        // 再次检查冷却期，防止在防抖期间状态变化
        const currentTime = Date.now();
        if (
          !isTerminalFailure &&
          currentTime - lastNotificationTime < cooldown
        ) {
          return;
        }

        // 智能错误阈值：根据错误类型和频率决定是否显示
        const shouldShowNotification =
          (hlsErrorCount >= 3 && consecutiveErrorCount >= 2) || // 连续错误且总数达到阈值
          hlsErrorDetails?.type === '播放失败' || // 播放失败总是显示
          hlsErrorDetails?.type === '网络连接错误' || // 网络错误总是显示
          hlsErrorDetails?.type === '媒体解码错误' || // 媒体错误总是显示
          hlsErrorCount >= 5; // 错误次数过多时显示

        if (!shouldShowNotification) {
          return;
        }

        // 清理上一次遗留的显示定时器，避免提示叠加/提前消失
        if (hlsTipTimerRef.current) {
          clearTimeout(hlsTipTimerRef.current);
          hlsTipTimerRef.current = null;
        }
        if (hlsTipDetailsTimerRef.current) {
          clearTimeout(hlsTipDetailsTimerRef.current);
          hlsTipDetailsTimerRef.current = null;
        }

        setShowHlsErrorTip(true);
        setLastNotificationTime(currentTime);

        // 根据错误严重程度和频率设置显示时间
        let displayTime = 4000; // 基础显示时间
        if (hlsErrorCount > 8) {
          displayTime = 10000; // 错误过多时显示更久
        } else if (hlsErrorCount > 5) {
          displayTime = 7000;
        }

        if (hlsErrorDetails?.type === '播放失败') {
          displayTime = 12000; // 播放失败显示12秒
        }

        hlsTipTimerRef.current = setTimeout(() => {
          hlsTipTimerRef.current = null;
          setShowHlsErrorTip(false);
          // 延迟清除错误详情，避免闪烁
          hlsTipDetailsTimerRef.current = setTimeout(() => {
            hlsTipDetailsTimerRef.current = null;
            setHlsErrorDetails(null);
          }, 300);
        }, displayTime);
      }, 1000); // 1秒防抖延迟
    }
  }, [
    hlsErrorCount,
    hlsErrorDetails,
    lastNotificationTime,
    consecutiveErrorCount,
  ]);

  // 播放进度保存相关
  const lastSaveTimeRef = useRef<number>(0);
  const isSeekingRef = useRef<boolean>(false);
  const saveProgressDebounceRef = useRef<NodeJS.Timeout | null>(null);

  // 清理所有定时器的函数
  const cleanupTimers = () => {
    if (notificationDebounceRef.current) {
      clearTimeout(notificationDebounceRef.current);
      notificationDebounceRef.current = null;
    }
    if (errorDebounceRef.current) {
      clearTimeout(errorDebounceRef.current);
      errorDebounceRef.current = null;
    }
    if (saveProgressDebounceRef.current) {
      clearTimeout(saveProgressDebounceRef.current);
      saveProgressDebounceRef.current = null;
    }
    if (seekWatchdogTimerRef.current) {
      clearInterval(seekWatchdogTimerRef.current);
      seekWatchdogTimerRef.current = null;
    }
    if (hlsTipTimerRef.current) {
      clearTimeout(hlsTipTimerRef.current);
      hlsTipTimerRef.current = null;
    }
    if (hlsTipDetailsTimerRef.current) {
      clearTimeout(hlsTipDetailsTimerRef.current);
      hlsTipDetailsTimerRef.current = null;
    }
  };
  // 拖拽后的短冷却时间戳（毫秒），在此之前跳过 heavy 逻辑，避免卡顿
  const seekCooldownUntilRef = useRef<number>(0);

  // 快进后卡死看门狗：seek 到未缓冲位置后，检测"网络供不上数据"的静默卡死并渐进恢复
  const seekWatchdogTimerRef = useRef<NodeJS.Timeout | null>(null);
  const pendingSeekTargetRef = useRef<number | null>(null);
  const seekStallChecksRef = useRef(0);

  // 播放恢复相关
  const stuckCountRef = useRef<number>(0);
  // 更稳健的卡死检测：记录上次检查时间与媒体时间
  const lastProgressCheckTsRef = useRef<number>(0);
  const lastMediaTimeForStallRef = useRef<number>(0);

  const artPlayerRef = useRef<any>(null);
  const artRef = useRef<HTMLDivElement | null>(null);
  const progressEnhancerRef = useRef<{ destroy: () => void } | null>(null);
  // 播放器代数：每次重建播放器实例时递增，驱动依赖实例的 effect（如 PiP 监听）重新绑定
  const [playerGeneration, setPlayerGeneration] = useState(0);
  // 当前已加载到播放器的地址（区分"首次创建/原地切源/无需操作"三种分支）
  const loadedUrlRef = useRef('');
  // hls 致命错误重试计数（跨 loadSource 保持，由 FRAG_LOADED/LEVEL_LOADED 清零）
  const hlsFatalRetryCountRef = useRef(0);
  // 整体重建互斥锁：防止 hls 致命错误与 video error 两条路径并发重建
  const rebuildLockRef = useRef(false);
  // 自动切源预算：已被自动切走的源集合 + 本次会话自动切源次数
  // （达到上限后停止自动切源，避免在多个劣质源之间循环切换）
  const autoFailedSourceKeysRef = useRef<Set<string>>(new Set());
  const autoFallbackCountRef = useRef(0);
  // 下一集预取记录：记录已预取过的 manifest 地址，避免重复预取
  const nextEpisodePrefetchRef = useRef<string | null>(null);

  // 播放器控制（全屏 / 倍速）；音量真值统一由 lastVolumeRef 维护（volumechange 监听同步）
  const [playbackRate, setPlaybackRate] = useState<number>(1);

  const handleToggleFullscreen = () => {
    const p = artPlayerRef.current;
    if (!p) return;
    try {
      if (p.fullScreen && typeof p.fullScreen.toggle === 'function') {
        p.fullScreen.toggle('browser');
      } else {
        p.fullscreen = !p.fullscreen;
      }
    } catch (e) {
      /* noop */
    }
  };

  const handleSpeedCycle = () => {
    const p = artPlayerRef.current;
    if (!p) return;
    const idx = speedOptions.findIndex(
      (v) => Math.abs(v - (playbackRate || 1)) < 0.0001
    );
    const next = speedOptions[(idx + 1) % speedOptions.length];
    try {
      if (typeof p.speed === 'function') {
        p.speed(next);
      } else if (p.video) {
        p.video.playbackRate = next;
      } else {
        p.playbackRate = next;
      }
      setPlaybackRate(next);
      if (typeof p.notice === 'function') {
        p.notice(`倍速: ${next}x`);
      } else if (p.notice && typeof p.notice.show === 'function') {
        p.notice.show(`倍速: ${next}x`);
      }
    } catch (e) {
      /* noop */
    }
  };

  // PiP 状态管理
  const [isPiPSupported, setIsPiPSupported] = useState(false);
  const [isPiPActive, setIsPiPActive] = useState(false);
  const [pipApiType, setPipApiType] = useState<'webkit' | 'standard' | 'none'>(
    'none'
  );

  // 检测 PiP 支持
  useEffect(() => {
    const checkPiPSupport = () => {
      if (typeof window === 'undefined') return;

      // 使用新的检测工具函数
      const detection = detectPiPSupport();

      setIsPiPSupported(detection.isSupported);
      setPipApiType(detection.apiType);

      // 调试日志
      console.log('[PiP Detection]', {
        isSupported: detection.isSupported,
        apiType: detection.apiType,
        requiresUserGesture: detection.requiresUserGesture,
        browserInfo: detection.browserInfo,
      });
    };

    checkPiPSupport();
  }, []);

  // 监听 PiP 状态变化
  useEffect(() => {
    if (!isPiPSupported) return;

    const handlePiPChange = () => {
      const video = artPlayerRef.current?.video as HTMLVideoElement;
      if (!video) return;

      let newPiPState = false;

      // 根据 API 类型检测状态
      if (pipApiType === 'webkit') {
        // WebKit API 状态检测
        // @ts-ignore
        if (typeof video.webkitPresentationMode !== 'undefined') {
          // @ts-ignore
          newPiPState = video.webkitPresentationMode === 'picture-in-picture';

          // 调试日志
          console.log('[PiP State Change - WebKit]', {
            // @ts-ignore
            mode: video.webkitPresentationMode,
            isActive: newPiPState,
            timestamp: Date.now(),
          });
        }
      } else if (pipApiType === 'standard') {
        // 标准 PiP API 状态检测
        newPiPState = document.pictureInPictureElement === video;

        // 调试日志
        console.log('[PiP State Change - Standard]', {
          pictureInPictureElement: document.pictureInPictureElement,
          isActive: newPiPState,
          timestamp: Date.now(),
        });
      }

      setIsPiPActive(newPiPState);
    };

    const video = artPlayerRef.current?.video as HTMLVideoElement;
    if (video) {
      // 根据 API 类型添加相应的事件监听器
      if (pipApiType === 'webkit') {
        // WebKit 事件监听
        // @ts-ignore
        if (typeof video.webkitpresentationmodechanged !== 'undefined') {
          // @ts-ignore
          video.addEventListener(
            'webkitpresentationmodechanged',
            handlePiPChange
          );
          console.log('[PiP] WebKit event listener added');
        }
      } else if (pipApiType === 'standard') {
        // 标准 PiP 事件监听
        video.addEventListener('enterpictureinpicture', handlePiPChange);
        video.addEventListener('leavepictureinpicture', handlePiPChange);
        console.log('[PiP] Standard event listeners added');
      }

      return () => {
        // 清理事件监听器
        if (pipApiType === 'webkit') {
          // @ts-ignore
          video.removeEventListener(
            'webkitpresentationmodechanged',
            handlePiPChange
          );
        } else if (pipApiType === 'standard') {
          video.removeEventListener('enterpictureinpicture', handlePiPChange);
          video.removeEventListener('leavepictureinpicture', handlePiPChange);
        }
        console.log('[PiP] Event listeners cleaned up');
      };
    }
  }, [isPiPSupported, pipApiType, playerGeneration]);

  // 画中画切换
  const handleTogglePictureInPicture = async () => {
    const startTime = Date.now();

    try {
      const p = artPlayerRef.current;
      if (!p || !p.video) {
        console.warn('[PiP] Player or video not available');
        return;
      }

      const video = p.video as HTMLVideoElement;
      const showNotice = (msg: string) => {
        if (typeof p.notice === 'function') {
          p.notice(msg);
        } else if (p.notice && typeof p.notice.show === 'function') {
          p.notice.show(msg);
        }
      };

      // 记录调试信息
      console.log('[PiP Toggle] Starting', {
        apiType: pipApiType,
        readyState: video.readyState,
        paused: video.paused,
        currentTime: video.currentTime,
        timestamp: startTime,
      });

      // iOS Safari / WebKit 专用处理
      // 重要：iOS Safari 要求 PiP 必须在用户手势的同步调用栈中触发，不能有任何 await，
      // 否则用户手势上下文丢失会导致 webkitSetPresentationMode 静默失败。
      if (pipApiType === 'webkit') {
        // 在实际 video 上再次确认 API 存在（HLS 等场景下可能与检测时不一致）
        const setMode = (
          video as HTMLVideoElement & {
            webkitSetPresentationMode?: (mode: string) => void;
          }
        ).webkitSetPresentationMode;
        if (typeof setMode !== 'function') {
          console.error('[PiP] WebKit API not available on this video');
          showNotice('当前环境不支持画中画');
          return;
        }

        const minReadyState = getRecommendedReadyState(pipApiType);

        // 不等待：若视频未就绪则直接提示并返回，避免 await 导致用户手势丢失
        if (video.readyState < minReadyState) {
          console.log('[PiP] Video not ready (sync check)', {
            currentReadyState: video.readyState,
            minReadyState,
          });
          showNotice('视频加载中，请稍后再试');
          return;
        }

        const currentMode = (
          video as HTMLVideoElement & { webkitPresentationMode?: string }
        ).webkitPresentationMode;
        const targetMode =
          currentMode === 'picture-in-picture'
            ? 'inline'
            : 'picture-in-picture';

        console.log('[PiP] WebKit mode change', {
          currentMode,
          targetMode,
          readyState: video.readyState,
        });

        setMode.call(video, targetMode);

        showNotice(
          targetMode === 'picture-in-picture' ? '进入画中画' : '退出画中画'
        );

        console.log('[PiP] WebKit toggle completed', {
          duration: Date.now() - startTime,
        });

        return;
      }

      // 标准 PiP API 处理
      if (pipApiType === 'standard') {
        if (!document.pictureInPictureEnabled) {
          console.error('[PiP] Standard API not enabled');
          showNotice('当前浏览器不支持画中画');
          return;
        }

        // 获取推荐的就绪状态
        const minReadyState = getRecommendedReadyState(pipApiType);

        // 退出画中画
        if (document.pictureInPictureElement) {
          console.log('[PiP] Exiting picture-in-picture');

          await (document as any).exitPictureInPicture?.();

          showNotice('退出画中画');

          console.log('[PiP] Standard exit completed', {
            duration: Date.now() - startTime,
          });

          return;
        }

        // 进入画中画
        // 检查视频就绪状态
        if (video.readyState < minReadyState) {
          console.log('[PiP] Video not ready, waiting...', {
            currentReadyState: video.readyState,
            minReadyState,
          });

          showNotice('视频加载中，请稍候...');

          try {
            await waitForVideoReady(video, {
              minReadyState,
              timeout: 5000,
            });
          } catch (waitError) {
            console.error('[PiP] Video ready timeout', waitError);
            showNotice('视频未就绪，请稍后再试');
            return;
          }
        }

        console.log('[PiP] Entering picture-in-picture', {
          readyState: video.readyState,
        });

        await (video as any).requestPictureInPicture?.();

        showNotice('进入画中画');

        console.log('[PiP] Standard enter completed', {
          duration: Date.now() - startTime,
        });

        return;
      }

      // 不支持画中画
      console.warn('[PiP] Picture-in-picture not supported');
      showNotice('当前浏览器不支持画中画');
    } catch (e: any) {
      const duration = Date.now() - startTime;

      // 详细的错误分类和处理
      let errorMessage = '切换画中画失败';
      let errorCode = 'UNKNOWN';

      if (e.name === 'NotAllowedError') {
        errorCode = 'NOT_ALLOWED';
        errorMessage = '请直接点击按钮进入画中画';
        console.error('[PiP] NotAllowedError - User gesture required', {
          error: e,
          duration,
        });
      } else if (e.name === 'InvalidStateError') {
        errorCode = 'INVALID_STATE';
        errorMessage = '视频状态异常，请重试';
        console.error('[PiP] InvalidStateError - Video not ready', {
          error: e,
          duration,
        });
      } else if (e.name === 'NotSupportedError') {
        errorCode = 'NOT_SUPPORTED';
        errorMessage = '当前视频格式不支持画中画';
        console.error('[PiP] NotSupportedError - Format not supported', {
          error: e,
          duration,
        });
      } else if (e.message && e.message.includes('timeout')) {
        errorCode = 'TIMEOUT';
        errorMessage = '视频加载超时，请重试';
        console.error('[PiP] Timeout error', {
          error: e,
          duration,
        });
      } else {
        console.error('[PiP] Unknown error', {
          error: e,
          name: e.name,
          message: e.message,
          duration,
        });
      }

      // 显示用户友好的错误提示
      const p = artPlayerRef.current as any;
      if (p) {
        if (typeof p.notice === 'function') {
          p.notice(errorMessage);
        } else if (p.notice?.show) {
          p.notice.show(errorMessage);
        }
      }

      // 记录错误到控制台（生产环境也保留，便于用户反馈问题）
      console.error('[PiP Error Summary]', {
        errorCode,
        errorMessage,
        apiType: pipApiType,
        duration,
        error: e,
      });
    }
  };

  // -----------------------------------------------------------------------------
  // 工具函数（Utils）
  // -----------------------------------------------------------------------------

  // 优化的播放源优选函数
  const preferBestSource = async (
    sources: SearchResult[]
  ): Promise<SearchResult> => {
    if (sources.length === 1) return sources[0];

    console.log(`开始优化源选择，共 ${sources.length} 个源`);

    // 提取所有有效的播放地址
    const validSources: Array<{ source: SearchResult; episodeUrl: string }> =
      [];

    sources.forEach((source) => {
      if (source.episodes && source.episodes.length > 0) {
        const episodeUrl =
          source.episodes.length > 1 ? source.episodes[1] : source.episodes[0];
        validSources.push({ source, episodeUrl });
      } else {
        console.warn(`播放源 ${source.source_name} 没有可用的播放地址`);
      }
    });

    if (validSources.length === 0) {
      console.warn('没有找到有效的播放源');
      return sources[0];
    }

    try {
      // 记录源测试开始时间
      const testStartTime = performance.now();

      // 使用快速源测试器进行优选（启用CDN优化）
      const fastResults = await fastPreferSources(validSources, 3, true);

      const testEndTime = performance.now();

      // 记录源测试时间
      performanceMonitor.recordSourceTestTime(testEndTime - testStartTime);

      if (fastResults.length === 0) {
        console.warn('快速测试没有找到可用源，使用第一个播放源');
        return sources[0];
      }

      // 保存快速测试结果到 precomputedVideoInfo
      const newVideoInfoMap = new Map<
        string,
        {
          quality: string;
          loadSpeed: string;
          pingTime: number;
          hasError?: boolean;
          cdnOptimized?: boolean;
          cdnInfo?: any;
        }
      >();

      fastResults.forEach(({ source, testResult }) => {
        const sourceKey = `${source.source}-${source.id}`;
        newVideoInfoMap.set(sourceKey, {
          quality: testResult.quality || '未知',
          loadSpeed: testResult.loadSpeed || '未知',
          pingTime: testResult.pingTime,
          hasError: !testResult.available,
          cdnOptimized: testResult.cdnOptimized,
          cdnInfo: testResult.cdnInfo,
        });
      });

      setPrecomputedVideoInfo(newVideoInfoMap);

      // 选择评分最高的源
      const bestResult = fastResults[0];
      const cdnInfo = bestResult.testResult.cdnOptimized
        ? ` (CDN优化: ${bestResult.testResult.cdnInfo?.cdnNode.name})`
        : '';
      console.log(
        `快速选择最佳播放源: ${bestResult.source.source_name} (评分: ${bestResult.testResult.score})${cdnInfo}`
      );
      return bestResult.source;
    } catch (error) {
      console.warn('快速源测试失败，使用第一个播放源:', error);
      return sources[0];
    }
  };

  // 一键测速所有源并按延迟选出最佳源（实现定义放在 handleSourceChange 之后）

  // 更新视频地址
  const updateVideoUrl = (
    detailData: SearchResult | null,
    episodeIndex: number
  ) => {
    if (
      !detailData ||
      !detailData.episodes ||
      episodeIndex >= detailData.episodes.length
    ) {
      setVideoUrl('');
      return;
    }
    const newUrl = detailData?.episodes[episodeIndex] || '';
    if (newUrl !== videoUrl) {
      // 直接设置地址，实际加载由 DPlayer + hls.js 的 loadSource 完成
      setVideoUrl(newUrl);
    }
  };

  const ensureVideoSource = (video: HTMLVideoElement | null, url: string) => {
    if (!video || !url) return;
    const sources = Array.from(video.getElementsByTagName('source'));
    const existed = sources.some((s) => s.src === url);
    if (!existed) {
      // 移除旧的 source，保持唯一
      sources.forEach((s) => s.remove());
      const sourceEl = document.createElement('source');
      sourceEl.src = url;
      // 声明类型：不支持原生 HLS 的浏览器（如 Chrome）会直接跳过该 source，
      // 避免发起一次必然失败的原生加载尝试与视频分片抢带宽；
      // Safari/AirPlay 等原生 HLS 场景仍可正常使用
      sourceEl.type = 'application/vnd.apple.mpegurl';
      video.appendChild(sourceEl);
    }

    // 始终允许远程播放（AirPlay / Cast）
    video.disableRemotePlayback = false;
    // 如果曾经有禁用属性，移除之
    if (video.hasAttribute('disableRemotePlayback')) {
      video.removeAttribute('disableRemotePlayback');
    }
  };

  // 当集数索引变化时自动更新视频地址
  useEffect(() => {
    updateVideoUrl(detail, currentEpisodeIndex);
  }, [detail, currentEpisodeIndex]);

  // 进入页面时直接获取全部源信息
  useEffect(() => {
    const fetchSourceDetail = async (
      source: string,
      id: string
    ): Promise<SearchResult[]> => {
      try {
        const detailResponse = await fetch(
          `/api/detail?source=${source}&id=${id}`
        );
        if (!detailResponse.ok) {
          throw new Error('获取视频详情失败');
        }
        const detailData = (await detailResponse.json()) as SearchResult;
        setAvailableSources([detailData]);
        return [detailData];
      } catch (err) {
        console.error('获取视频详情失败:', err);
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };
    const fetchSourcesData = async (
      query: string,
      options?: { softFail?: boolean }
    ): Promise<SearchResult[]> => {
      // 根据搜索词获取全部源信息
      try {
        const response = await fetch(
          `/api/search?wd=${encodeURIComponent(query.trim())}`
        );
        if (!response.ok) {
          throw new Error('搜索失败');
        }
        const data = await response.json();

        // 处理搜索结果，根据规则过滤
        const results = data.results.filter(
          (result: SearchResult) =>
            result.title.replaceAll(' ', '').toLowerCase() ===
              videoTitleRef.current.replaceAll(' ', '').toLowerCase() &&
            (videoYearRef.current
              ? result.year.toLowerCase() === videoYearRef.current.toLowerCase()
              : true) &&
            (searchType
              ? (searchType === 'tv' && result.episodes.length > 1) ||
                (searchType === 'movie' && result.episodes.length === 1)
              : true)
        );
        setAvailableSources(results);
        return results;
      } catch (err) {
        // 软失败模式：不清空已有源列表、不报错（用于后台补全源列表的场景）
        if (!options?.softFail) {
          setSourceSearchError(err instanceof Error ? err.message : '搜索失败');
          setAvailableSources([]);
        }
        return [];
      } finally {
        setSourceSearchLoading(false);
      }
    };

    const initAll = async () => {
      if (!currentSource && !currentId && !videoTitle && !searchTitle) {
        setError('缺少必要参数');
        setLoading(false);

        // 记录错误
        performanceMonitor.recordError();
        performanceMonitor.recordPlayerStatus('error');
        return;
      }

      // 开始性能监控
      performanceMonitor.startSession();
      const sessionStartTime = performance.now();

      setLoading(true);
      setLoadingStage(currentSource && currentId ? 'fetching' : 'searching');
      setLoadingMessage(
        currentSource && currentId
          ? '🎬 正在获取视频详情...'
          : '🔍 正在搜索播放源...'
      );

      // 直达播放模式：已指定源和 id 且无需优选时，直接拉取详情，
      // 跳过全量搜索（可省去数秒的全源搜索耗时）
      const directMode =
        Boolean(currentSource && currentId) && !needPreferRef.current;
      let sourcesInfo: SearchResult[] = [];

      if (directMode) {
        sourcesInfo = await fetchSourceDetail(currentSource, currentId);
      }

      if (sourcesInfo.length === 0) {
        // 未指定源、或直达拉取失败：回退到全量搜索
        // 记录源搜索开始时间
        const searchStartTime = performance.now();
        sourcesInfo = await fetchSourcesData(searchTitle || videoTitle);
        const searchEndTime = performance.now();

        // 记录源搜索时间
        performanceMonitor.recordSourceSearchTime(
          searchEndTime - searchStartTime
        );
        if (
          currentSource &&
          currentId &&
          !sourcesInfo.some(
            (source) =>
              source.source === currentSource && source.id === currentId
          )
        ) {
          sourcesInfo = await fetchSourceDetail(currentSource, currentId);
        }
      }
      if (sourcesInfo.length === 0) {
        setError('未找到匹配结果');
        setLoading(false);

        // 记录错误
        performanceMonitor.recordError();
        performanceMonitor.recordPlayerStatus('error');
        return;
      }

      let detailData: SearchResult = sourcesInfo[0];
      // 指定源和id且无需优选
      if (currentSource && currentId && !needPreferRef.current) {
        const target = sourcesInfo.find(
          (source) => source.source === currentSource && source.id === currentId
        );
        if (target) {
          detailData = target;
        } else {
          setError('未找到匹配结果');
          setLoading(false);
          return;
        }
      }

      // 直达播放模式：后台补全完整源列表（供换源使用），不阻塞起播主流程；
      // 软失败模式保证失败时不影响已就绪的单源列表
      if (directMode && (searchTitle || videoTitle)) {
        const directSource = detailData.source;
        const directId = detailData.id;
        fetchSourcesData(searchTitle || videoTitle, { softFail: true }).then(
          (results) => {
            if (results.length === 0) return;
            // 确保当前源保留在列表中（搜索过滤规则可能将其排除）
            const hasCurrent = results.some(
              (s) => s.source === directSource && s.id === directId
            );
            setAvailableSources(
              hasCurrent ? results : [detailData, ...results]
            );
          }
        );
      }

      // 未指定源和 id 或需要优选，且开启优选开关
      if (
        (!currentSource || !currentId || needPreferRef.current) &&
        optimizationEnabled
      ) {
        setLoadingStage('preferring');
        setLoadingMessage('⚡ 正在优选最佳播放源...');

        // 如果源数量较少，使用超快速选择
        if (sourcesInfo.length <= 3) {
          setLoadingMessage('🚀 正在快速选择播放源...');
          const validSources = sourcesInfo
            .filter((source) => source.episodes && source.episodes.length > 0)
            .map((source) => ({
              source,
              episodeUrl:
                source.episodes.length > 1
                  ? source.episodes[1]
                  : source.episodes[0],
            }));

          // 记录源测试开始时间
          const testStartTime = performance.now();
          const ultraFastResult = await ultraFastSourceSelect(validSources);
          const testEndTime = performance.now();

          // 记录源测试时间
          performanceMonitor.recordSourceTestTime(testEndTime - testStartTime);

          if (ultraFastResult) {
            detailData = ultraFastResult.source;
            setLoadingMessage('✅ 快速选择完成');
          } else {
            setLoadingMessage('⚡ 正在智能优选播放源...');
            detailData = await preferBestSource(sourcesInfo);
          }
        } else {
          setLoadingMessage('⚡ 正在智能优选播放源...');
          // 记录源测试开始时间
          const testStartTime = performance.now();
          detailData = await preferBestSource(sourcesInfo);
          const testEndTime = performance.now();

          // 记录源测试时间
          performanceMonitor.recordSourceTestTime(testEndTime - testStartTime);
        }
      }

      setNeedPrefer(false);
      setCurrentSource(detailData.source);
      setCurrentId(detailData.id);
      setVideoYear(detailData.year);
      setVideoTitle(detailData.title || videoTitleRef.current);
      setVideoCover(detailData.poster);
      setDetail(detailData);
      if (currentEpisodeIndex >= detailData.episodes.length) {
        setCurrentEpisodeIndex(0);
      }

      // 规范URL参数
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', detailData.source);
      newUrl.searchParams.set('id', detailData.id);
      newUrl.searchParams.set('year', detailData.year);
      newUrl.searchParams.set('title', detailData.title);
      newUrl.searchParams.delete('prefer');
      window.history.replaceState({}, '', newUrl.toString());

      setLoadingStage('ready');
      setLoadingMessage('✨ 准备就绪，即将开始播放...');

      // 记录性能指标
      const sessionEndTime = performance.now();
      const totalLoadTime = sessionEndTime - sessionStartTime;

      performanceMonitor.recordTotalLoadTime(totalLoadTime);
      performanceMonitor.recordSourceCount(sourcesInfo.length);
      performanceMonitor.recordSelectedSource(detailData.source_name || '');

      // 记录实时监控数据
      // 检查CDN优化状态：通过检查URL是否包含CDN标识
      const currentUrl = detailData.source_name || '';
      const cdnOptimized =
        currentUrl.includes('cdn') ||
        currentUrl.includes('cloudflare') ||
        currentUrl.includes('fastly');

      // 检查缓存命中：通过检查加载时间是否很短
      const cacheHit = totalLoadTime < 1000; // 如果总加载时间少于1秒，认为可能使用了缓存

      performanceMonitor.recordCurrentSource(
        currentUrl,
        cdnOptimized,
        cacheHit
      );

      const metrics = performanceMonitor.endSession();

      if (metrics) {
        console.log('播放器加载性能指标:', metrics);
        console.log('性能报告:', performanceMonitor.getPerformanceReport());
      }

      // 立即渲染播放器容器，尽快开始加载视频
      // （原 1 秒延迟仅用于展示"完成状态"，纯属起播耗时浪费）
      setLoading(false);
    };

    initAll();
  }, []);

  // 在离开播放页前，仅写入返回锚点，避免覆盖搜索页的滚动位置
  useEffect(() => {
    const markReturn = () => {
      try {
        console.log('[播放页离开] 开始保存返回状态:', {
          returnAnchor: returnAnchorRef.current,
          timestamp: new Date().toISOString(),
        });

        if (returnAnchorRef.current) {
          const saved = localStorage.getItem('searchPageState');
          const parsed = saved ? JSON.parse(saved) : {};
          parsed.anchorKey = returnAnchorRef.current;

          // 不写入 scrollPosition，避免覆盖搜索页点击时保存的准确滚动
          parsed.timestamp = Date.now();

          localStorage.setItem('searchPageState', JSON.stringify(parsed));
          localStorage.setItem('searchReturnTrigger', String(Date.now()));
        } else {
          console.log('[播放页离开] 没有返回锚点，跳过保存');
        }
      } catch (error) {
        console.error('[播放页离开] 保存返回状态失败:', error);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        console.log('[播放页离开] 页面隐藏，触发保存');
        markReturn();
      }
    };

    window.addEventListener('pagehide', markReturn);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', markReturn);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // 播放记录处理
  const hasInitializedHistoryRef = useRef(false);
  useEffect(() => {
    if (!currentSource || !currentId || hasInitializedHistoryRef.current)
      return;

    const initFromHistory = async () => {
      try {
        const allRecords = await getAllPlayRecords();
        const key = generateStorageKey(currentSource, currentId);
        const record = allRecords[key];

        if (record) {
          hasInitializedHistoryRef.current = true;
          const targetIndex = record.index - 1;
          const targetTime = record.play_time;

          // 更新当前选集索引
          if (
            targetIndex >= 0 &&
            targetIndex !== currentEpisodeIndexRef.current
          ) {
            setCurrentEpisodeIndex(targetIndex);
          }

          // 保存待恢复的播放进度，待播放器就绪后跳转
          if (targetTime > 0) {
            resumeTimeRef.current = targetTime;
          }
        }
      } catch (err) {
        console.error('读取播放记录失败:', err);
      }
    };

    initFromHistory();
  }, [currentSource, currentId]);

  // 处理换源（autoFallback=true 表示由当前源网络劣化触发的自动切换）
  const handleSourceChange = async (
    newSource: string,
    newId: string,
    newTitle: string,
    autoFallback = false
  ) => {
    try {
      // 手动换源：重置自动切源预算与失败源记录；自动切换时保留
      if (!autoFallback) {
        autoFallbackCountRef.current = 0;
        autoFailedSourceKeysRef.current.clear();
      }

      // 显示换源加载状态
      setVideoLoadingStage('sourceChanging');
      setIsVideoLoading(true);

      // 记录当前播放进度（仅在同一集数切换时恢复）
      const currentPlayTime =
        artPlayerRef.current?.video?.currentTime ??
        artPlayerRef.current?.currentTime ??
        0;
      console.log('换源前当前播放时间:', currentPlayTime);

      // 清除前一个历史记录（fire-and-forget：删除本身为乐观更新，
      // 不阻塞换源主流程，避免被存储操作的网络往返拖慢）
      if (currentSourceRef.current && currentIdRef.current) {
        deletePlayRecord(currentSourceRef.current, currentIdRef.current).catch(
          (err) => {
            console.error('清除播放记录失败:', err);
          }
        );
      }

      const newDetail = availableSources.find(
        (source) => source.source === newSource && source.id === newId
      );
      if (!newDetail) {
        setError('未找到匹配结果');
        return;
      }

      // 尝试跳转到当前正在播放的集数
      let targetIndex = currentEpisodeIndex;

      // 如果当前集数超出新源的范围，则跳转到第一集
      if (!newDetail.episodes || targetIndex >= newDetail.episodes.length) {
        targetIndex = 0;
      }

      // 如果仍然是同一集数且播放进度有效，则在播放器就绪后恢复到原始进度
      if (targetIndex !== currentEpisodeIndex) {
        resumeTimeRef.current = 0;
      } else if (
        (!resumeTimeRef.current || resumeTimeRef.current === 0) &&
        currentPlayTime > 1
      ) {
        resumeTimeRef.current = currentPlayTime;
      }

      // 更新URL参数（不刷新页面）
      const newUrl = new URL(window.location.href);
      newUrl.searchParams.set('source', newSource);
      newUrl.searchParams.set('id', newId);
      newUrl.searchParams.set('year', newDetail.year);
      window.history.replaceState({}, '', newUrl.toString());

      setVideoTitle(newDetail.title || newTitle);
      setVideoYear(newDetail.year);
      setVideoCover(newDetail.poster);
      setCurrentSource(newSource);
      setCurrentId(newId);
      setDetail(newDetail);
      setCurrentEpisodeIndex(targetIndex);
    } catch (err) {
      // 隐藏换源加载状态
      setIsVideoLoading(false);
      setError(err instanceof Error ? err.message : '换源失败');
    }
  };

  // 最新的换源函数引用：自动切源等事件处理器经此获取最新函数，避免闭包过期
  const handleSourceChangeRef = useRef(handleSourceChange);
  useEffect(() => {
    handleSourceChangeRef.current = handleSourceChange;
  }, [handleSourceChange]);

  // 自动切换备用源：当前源致命网络错误且重试耗尽时，按测速延迟从源列表中
  // 选出最优的可用源原地切换（比等待用户手动换源恢复更快）。返回是否已发起切换。
  function tryAutoFallbackSource(): boolean {
    const MAX_AUTO_FALLBACK = 3;
    if (autoFallbackCountRef.current >= MAX_AUTO_FALLBACK) return false;

    const currentKey = `${currentSourceRef.current}-${currentIdRef.current}`;
    autoFailedSourceKeysRef.current.add(currentKey);

    const candidates = availableSourcesRef.current
      .filter(
        (s) =>
          `${s.source}-${s.id}` !== currentKey &&
          !autoFailedSourceKeysRef.current.has(`${s.source}-${s.id}`) &&
          s.episodes &&
          s.episodes.length > 0
      )
      .map((s) => {
        const info = precomputedVideoInfoRef.current.get(`${s.source}-${s.id}`);
        // 按测速延迟优先排序；无测速数据的源排在最后
        const ping =
          info && !info.hasError ? info.pingTime : Number.MAX_SAFE_INTEGER - 1;
        return { source: s, ping };
      })
      .sort((a, b) => a.ping - b.ping);

    const next = candidates[0]?.source;
    if (!next) return false;

    autoFallbackCountRef.current += 1;
    notifyUser('当前播放源网络不佳，正在自动切换更快的播放源...', 'info');
    handleSourceChangeRef.current(
      next.source,
      next.id,
      next.title || videoTitleRef.current,
      true
    );
    return true;
  }

  // 一键测速所有源并按延迟选出最佳源
  const handleTestAllSources = useCallback(async () => {
    if (isTestingAllSources) return;
    if (!availableSources || availableSources.length === 0) return;

    try {
      setIsTestingAllSources(true);

      // 为当前集数构造所有有效源的播放地址
      const validSources: Array<{ source: SearchResult; episodeUrl: string }> =
        [];
      availableSources.forEach((source) => {
        if (!source.episodes || source.episodes.length === 0) return;

        let episodeIndex = currentEpisodeIndex;
        if (episodeIndex >= source.episodes.length) {
          episodeIndex = 0;
        }
        const episodeUrl = source.episodes[episodeIndex];
        if (!episodeUrl) return;

        validSources.push({ source, episodeUrl });
      });

      if (validSources.length === 0) {
        console.warn('一键测速失败：没有有效的播放源');
        return;
      }

      const urls = validSources.map((s) => s.episodeUrl);

      // 批量快速测试所有源延迟
      const testResults = await fastSourceTester.batchQuickTest(urls, true);

      // 将测速结果写入预计算表，供换源列表展示
      const newVideoInfoMap = new Map<
        string,
        {
          quality: string;
          loadSpeed: string;
          pingTime: number;
          hasError?: boolean;
        }
      >();

      testResults.forEach((result, index) => {
        const source = validSources[index]?.source;
        if (!source) return;
        const sourceKey = `${source.source}-${source.id}`;
        newVideoInfoMap.set(sourceKey, {
          quality: result.quality || '未知',
          loadSpeed: result.loadSpeed || '未知',
          pingTime: result.pingTime,
          hasError: !result.available,
        });
      });

      setPrecomputedVideoInfo(newVideoInfoMap);

      // 选择延迟最低且可用的源作为最佳源
      const getPing = (s: SearchResult): number => {
        const info = newVideoInfoMap.get(`${s.source}-${s.id}`);
        if (!info) return Number.MAX_SAFE_INTEGER;
        if (info.hasError) return Number.MAX_SAFE_INTEGER - 1;
        return info.pingTime;
      };

      const bestSource =
        [...availableSources]
          .sort((a, b) => getPing(a) - getPing(b))
          .find((s) => {
            const info = newVideoInfoMap.get(`${s.source}-${s.id}`);
            return info && !info.hasError;
          }) || availableSources[0];

      if (
        bestSource &&
        (bestSource.source !== currentSource || bestSource.id !== currentId)
      ) {
        await handleSourceChange(
          bestSource.source,
          bestSource.id,
          bestSource.title || videoTitle
        );
      }
    } catch (err) {
      console.warn('一键测速所有源失败:', err);
    } finally {
      setIsTestingAllSources(false);
    }
  }, [
    availableSources,
    currentEpisodeIndex,
    currentId,
    currentSource,
    handleSourceChange,
    isTestingAllSources,
    videoTitle,
  ]);

  useEffect(() => {
    document.addEventListener('keydown', handleKeyboardShortcuts);
    return () => {
      document.removeEventListener('keydown', handleKeyboardShortcuts);
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 集数切换
  // ---------------------------------------------------------------------------
  // 处理集数切换
  const handleEpisodeChange = (episodeNumber: number) => {
    if (episodeNumber >= 0 && episodeNumber < totalEpisodes) {
      // 在更换集数前立即保存当前播放进度
      if (artPlayerRef.current) {
        saveCurrentPlayProgress(true);
      }
      setVideoLoadingStage('initing');
      setIsVideoLoading(true);
      setCurrentEpisodeIndex(episodeNumber);
    }
  };

  const handlePreviousEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx > 0) {
      if (artPlayerRef.current) {
        saveCurrentPlayProgress(true);
      }
      setVideoLoadingStage('initing');
      setIsVideoLoading(true);
      setCurrentEpisodeIndex(idx - 1);
    }
  };

  const handleNextEpisode = () => {
    const d = detailRef.current;
    const idx = currentEpisodeIndexRef.current;
    if (d && d.episodes && idx < d.episodes.length - 1) {
      if (artPlayerRef.current) {
        saveCurrentPlayProgress(true);
      }
      setVideoLoadingStage('initing');
      setIsVideoLoading(true);
      setCurrentEpisodeIndex(idx + 1);
    }
  };

  // ---------------------------------------------------------------------------
  // 键盘快捷键
  // ---------------------------------------------------------------------------
  // 处理全局快捷键
  const handleKeyboardShortcuts = (e: KeyboardEvent) => {
    // 忽略输入框中的按键事件
    if (
      (e.target as HTMLElement).tagName === 'INPUT' ||
      (e.target as HTMLElement).tagName === 'TEXTAREA'
    )
      return;

    // Alt + 左箭头 = 上一集
    if (e.altKey && e.key === 'ArrowLeft') {
      if (detailRef.current && currentEpisodeIndexRef.current > 0) {
        handlePreviousEpisode();
        e.preventDefault();
      }
    }

    // Alt + 右箭头 = 下一集
    if (e.altKey && e.key === 'ArrowRight') {
      const d = detailRef.current;
      const idx = currentEpisodeIndexRef.current;
      if (d && idx < d.episodes.length - 1) {
        handleNextEpisode();
        e.preventDefault();
      }
    }

    // 左箭头 = 快退 (Shift + 左箭头 = 1秒微调，默认 5 秒)
    if (!e.altKey && e.key === 'ArrowLeft') {
      if (artPlayerRef.current) {
        const step = e.shiftKey ? 1 : 5;
        const cur =
          artPlayerRef.current.video?.currentTime ??
          artPlayerRef.current.currentTime ??
          0;
        const target = Math.max(0, cur - step);
        if (typeof artPlayerRef.current.seek === 'function') {
          artPlayerRef.current.seek(target);
        } else if (artPlayerRef.current.video) {
          artPlayerRef.current.video.currentTime = target;
        } else {
          artPlayerRef.current.currentTime = target;
        }
        if (typeof artPlayerRef.current.notice === 'function') {
          artPlayerRef.current.notice(
            `快退 ${step} 秒 (${formatTime(target)})`,
            1000
          );
        }
        e.preventDefault();
      }
    }

    // 右箭头 = 快进 (Shift + 右箭头 = 1秒微调，默认 5 秒)
    if (!e.altKey && e.key === 'ArrowRight') {
      if (artPlayerRef.current) {
        const step = e.shiftKey ? 1 : 5;
        const cur =
          artPlayerRef.current.video?.currentTime ??
          artPlayerRef.current.currentTime ??
          0;
        const dur =
          artPlayerRef.current.video?.duration ??
          artPlayerRef.current.duration ??
          0;
        const target = dur > 0 ? Math.min(dur, cur + step) : cur + step;
        if (typeof artPlayerRef.current.seek === 'function') {
          artPlayerRef.current.seek(target);
        } else if (artPlayerRef.current.video) {
          artPlayerRef.current.video.currentTime = target;
        } else {
          artPlayerRef.current.currentTime = target;
        }
        if (typeof artPlayerRef.current.notice === 'function') {
          artPlayerRef.current.notice(
            `快进 ${step} 秒 (${formatTime(target)})`,
            1000
          );
        }
        e.preventDefault();
      }
    }

    // 上箭头 = 音量+
    if (e.key === 'ArrowUp') {
      if (artPlayerRef.current) {
        const curVol =
          typeof artPlayerRef.current.volume === 'number'
            ? artPlayerRef.current.volume
            : artPlayerRef.current.video?.volume ?? 0.7;
        if (curVol < 1) {
          const nextVol = Math.min(1, curVol + 0.1);
          if (typeof artPlayerRef.current.volume === 'function') {
            artPlayerRef.current.volume(nextVol, true, true);
          } else if (artPlayerRef.current.video) {
            artPlayerRef.current.video.volume = nextVol;
          } else {
            artPlayerRef.current.volume = nextVol;
          }
          // lastVolumeRef 由 volumechange 监听同步，无需单独记录
          if (typeof artPlayerRef.current.notice === 'function') {
            artPlayerRef.current.notice(`音量: ${Math.round(nextVol * 100)}`);
          } else if (artPlayerRef.current.notice?.show) {
            artPlayerRef.current.notice.show(
              `音量: ${Math.round(nextVol * 100)}`
            );
          }
          e.preventDefault();
        }
      }
    }

    // 下箭头 = 音量-
    if (e.key === 'ArrowDown') {
      if (artPlayerRef.current) {
        const curVol =
          typeof artPlayerRef.current.volume === 'number'
            ? artPlayerRef.current.volume
            : artPlayerRef.current.video?.volume ?? 0.7;
        if (curVol > 0) {
          const nextVol = Math.max(0, curVol - 0.1);
          if (typeof artPlayerRef.current.volume === 'function') {
            artPlayerRef.current.volume(nextVol, true, true);
          } else if (artPlayerRef.current.video) {
            artPlayerRef.current.video.volume = nextVol;
          } else {
            artPlayerRef.current.volume = nextVol;
          }
          // lastVolumeRef 由 volumechange 监听同步，无需单独记录
          if (typeof artPlayerRef.current.notice === 'function') {
            artPlayerRef.current.notice(`音量: ${Math.round(nextVol * 100)}`);
          } else if (artPlayerRef.current.notice?.show) {
            artPlayerRef.current.notice.show(
              `音量: ${Math.round(nextVol * 100)}`
            );
          }
          e.preventDefault();
        }
      }
    }

    // 空格 = 播放/暂停
    if (e.key === ' ') {
      if (artPlayerRef.current) {
        if (typeof artPlayerRef.current.toggle === 'function') {
          artPlayerRef.current.toggle();
        } else {
          const isPaused =
            artPlayerRef.current.video?.paused ?? artPlayerRef.current.paused;
          if (isPaused) artPlayerRef.current.play();
          else artPlayerRef.current.pause();
        }
        e.preventDefault();
      }
    }

    // f 键 = 切换全屏
    if (e.key === 'f' || e.key === 'F') {
      if (artPlayerRef.current) {
        if (
          artPlayerRef.current.fullScreen &&
          typeof artPlayerRef.current.fullScreen.toggle === 'function'
        ) {
          artPlayerRef.current.fullScreen.toggle('browser');
        } else {
          artPlayerRef.current.fullscreen = !artPlayerRef.current.fullscreen;
        }
        e.preventDefault();
      }
    }
  };

  // ---------------------------------------------------------------------------
  // 播放记录相关
  // ---------------------------------------------------------------------------
  // 执行实际的保存操作
  const performSaveProgress = useCallback(async () => {
    const player = artPlayerRef.current;
    if (
      !player ||
      !currentSourceRef.current ||
      !currentIdRef.current ||
      isSeekingRef.current
    ) {
      return;
    }

    const currentTime = player.video?.currentTime ?? player.currentTime ?? 0;
    const duration = player.video?.duration ?? player.duration ?? 0;

    // 如果播放时间太短（少于1秒）或者视频时长无效，不保存
    if (currentTime < 1 || !duration) {
      return;
    }

    const title = videoTitleRef.current || detailRef.current?.title || '';
    const sourceName =
      detailRef.current?.source_name || currentSourceRef.current || '';
    const year = detailRef.current?.year || videoYearRef.current || '';
    const poster = detailRef.current?.poster || videoCover || '';
    const totalEpisodesCount =
      detailRef.current?.episodes?.length || totalEpisodes || 1;

    if (!title || !sourceName) {
      return;
    }

    try {
      await savePlayRecord(currentSourceRef.current, currentIdRef.current, {
        title,
        source_name: sourceName,
        year,
        cover: poster,
        index: currentEpisodeIndexRef.current + 1, // 转换为1基索引
        total_episodes: totalEpisodesCount,
        play_time: Math.floor(currentTime),
        total_time: Math.floor(duration),
        save_time: Date.now(),
        search_title: searchTitle || undefined,
      });

      lastSaveTimeRef.current = Date.now();
      console.log('播放进度已保存:', {
        title,
        episode: currentEpisodeIndexRef.current + 1,
        year,
        progress: `${Math.floor(currentTime)}/${Math.floor(duration)}`,
      });
    } catch (err) {
      console.error('保存播放进度失败:', err);
    }
  }, [searchTitle, totalEpisodes, videoCover]);

  // 最新的进度保存函数引用：清理逻辑仅在组件真正卸载时执行，
  // 事件监听器借此获取最新函数而无需重复注册
  const performSaveProgressRef =
    useRef<() => Promise<void>>(performSaveProgress);
  useEffect(() => {
    performSaveProgressRef.current = performSaveProgress;
  }, [performSaveProgress]);

  // 保存播放进度（带防抖机制）
  const saveCurrentPlayProgress = useCallback(
    async (immediate = false) => {
      if (
        !artPlayerRef.current ||
        !currentSourceRef.current ||
        !currentIdRef.current ||
        isSeekingRef.current // 如果正在拖拽，不保存
      ) {
        return;
      }

      const player = artPlayerRef.current;
      const currentTime = player.video?.currentTime ?? player.currentTime ?? 0;
      const duration = player.video?.duration ?? player.duration ?? 0;

      // 如果播放时间太短（少于1秒）或者视频时长无效，不保存
      if (currentTime < 1 || !duration) {
        return;
      }

      // 如果不是立即保存，使用防抖机制
      if (!immediate) {
        // 清除之前的防抖定时器
        if (saveProgressDebounceRef.current) {
          clearTimeout(saveProgressDebounceRef.current);
        }

        // 设置新的防抖定时器
        saveProgressDebounceRef.current = setTimeout(async () => {
          await performSaveProgress();
        }, 500); // 0.5秒防抖延迟，提供更及时的保存体验
        return;
      }

      if (saveProgressDebounceRef.current) {
        clearTimeout(saveProgressDebounceRef.current);
        saveProgressDebounceRef.current = null;
      }
      await performSaveProgress();
    },
    [performSaveProgress]
  );

  // ---------------------------------------------------------------------------
  // 播放器高精度进度条与手势增强
  // ---------------------------------------------------------------------------
  const setupProgressEnhancer = useCallback(
    (dpInstance: any) => {
      if (progressEnhancerRef.current) {
        progressEnhancerRef.current.destroy();
        progressEnhancerRef.current = null;
      }
      if (!dpInstance) return;

      progressEnhancerRef.current = attachPlayerProgressEnhancer(dpInstance, {
        onSeekingChange: (seeking) => {
          isSeekingRef.current = seeking;
          if (!seeking) {
            seekCooldownUntilRef.current = Date.now() + 800;
          }
        },
        onSeekEnd: (_targetTime) => {
          seekCooldownUntilRef.current = Date.now() + 800;
          setTimeout(() => {
            saveCurrentPlayProgress(true);
          }, 150);
        },
      });
    },
    [saveCurrentPlayProgress]
  );

  // 播放进度保存：统一的卸载/隐藏/页面切换监听（仅注册一次，通过 ref 取最新保存函数）
  useEffect(() => {
    // 暴露保存函数给 window 供外部组件 (如 BackButton) 或退出动作调用
    (window as any).saveCurrentPlayProgress = () => {
      performSaveProgressRef.current();
    };

    // 页面即将卸载时保存播放进度
    const handleBeforeUnload = () => {
      performSaveProgressRef.current();
    };

    // 页面可见性变化时保存播放进度
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        performSaveProgressRef.current();
      }
    };

    const handlePageHide = () => {
      performSaveProgressRef.current();
    };

    // 添加事件监听器
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      // 卸载前保存播放进度
      performSaveProgressRef.current();

      (window as any).saveCurrentPlayProgress = null;
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // 清理定时器
  useEffect(() => {
    return () => {
      // 清理所有定时器
      cleanupTimers();

      if (saveProgressDebounceRef.current) {
        clearTimeout(saveProgressDebounceRef.current);
      }
    };
  }, []);

  // ---------------------------------------------------------------------------
  // 收藏相关
  // ---------------------------------------------------------------------------
  // 每当 source 或 id 变化时检查收藏状态
  useEffect(() => {
    if (!currentSource || !currentId) return;
    (async () => {
      try {
        const fav = await isFavorited(currentSource, currentId);
        setFavorited(fav);
      } catch (err) {
        console.error('检查收藏状态失败:', err);
      }
    })();
  }, [currentSource, currentId]);

  // 监听收藏数据更新事件
  useEffect(() => {
    if (!currentSource || !currentId) return;

    const unsubscribe = subscribeToDataUpdates(
      'favoritesUpdated',
      (favorites: Record<string, any>) => {
        const key = generateStorageKey(currentSource, currentId);
        const isFav = !!favorites[key];
        setFavorited(isFav);
      }
    );

    return unsubscribe;
  }, [currentSource, currentId]);

  // 切换收藏
  const handleToggleFavorite = async () => {
    if (
      !videoTitleRef.current ||
      !detailRef.current ||
      !currentSourceRef.current ||
      !currentIdRef.current
    )
      return;

    try {
      if (favorited) {
        // 如果已收藏，删除收藏
        await deleteFavorite(currentSourceRef.current, currentIdRef.current);
        setFavorited(false);
      } else {
        // 如果未收藏，添加收藏
        await saveFavorite(currentSourceRef.current, currentIdRef.current, {
          title: videoTitleRef.current,
          source_name: detailRef.current?.source_name || '',
          year: detailRef.current?.year,
          cover: detailRef.current?.poster || '',
          total_episodes: detailRef.current?.episodes.length || 1,
          save_time: Date.now(),
          search_title: searchTitle,
        });
        setFavorited(true);
      }
    } catch (err) {
      console.error('切换收藏失败:', err);
    }
  };

  // ---------------------------------------------------------------------------
  // HLS 实例创建与装配（唯一入口）
  // 初始加载、卡死检测"策略5"重初始化都走这里，确保 hls 实例始终带有
  // 错误监听 / 健康监控，杜绝裸 Hls 实例导致的错误静默。
  // ---------------------------------------------------------------------------
  function createAndAttachHls(
    video: HTMLVideoElement,
    sourceUrl: string,
    startLevel?: number
  ): any {
    if (!Hls) {
      console.error('HLS.js 未加载');
      return null;
    }

    // 源头校验：无效播放地址直接拦截，不依赖全局错误兜底
    if (typeof sourceUrl !== 'string' || !sourceUrl) {
      console.error('播放地址无效，拒绝挂载 HLS:', sourceUrl);
      return null;
    }

    // iOS Safari：设置 playsInline 以支持内联播放与画中画
    if (typeof window !== 'undefined' && isIOSSafari()) {
      video.setAttribute('playsinline', 'true');
      video.playsInline = true;
    }

    // 清理旧 hls 实例
    if (video.hls) {
      try {
        video.hls.destroy();
      } catch (e) {
        /* 忽略销毁失败 */
      }
      video.hls = null;
    }

    if (!Hls.isSupported()) {
      if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = sourceUrl;
      } else {
        console.error('当前浏览器不支持 HLS 播放');
      }
      return null;
    }

    const hls = new Hls({
      debug: false, // 关闭日志
      enableWorker: true, // WebWorker 解码，降低主线程压力
      lowLatencyMode: false, // 点播场景：关闭 LL-HLS，避免 playlist 被高频重取

      startLevel: startLevel ?? -1,

      // 按播放器显示尺寸封顶可用档位（选高度≥播放器的最低档，全屏自动放开）：
      // 避免小尺寸播放器拉取超规格分片浪费带宽，弱网下显著降卡顿
      capLevelToPlayerSize: true,

      /* 缓冲/内存相关 - 优化配置 */
      maxBufferLength: 60, // 前向缓冲 60 秒，提供更流畅的播放体验
      backBufferLength: 30, // 后向缓冲收敛到 30 秒，平衡回看体验与内存占用
      maxBufferSize: 60 * 1000 * 1000, // 60MB，降低低端设备内存压力
      maxMaxBufferLength: 90, // 缓冲硬上限 90 秒：原 300 秒在弱网/低码率下会缓冲过多数据，低端设备内存飙升反而更卡

      /* 网络和超时配置 - 针对不稳定网络优化 */
      fragLoadingTimeOut: 30000, // 片段加载超时时间增加到30秒
      manifestLoadingTimeOut: 20000, // manifest加载超时时间增加
      levelLoadingTimeOut: 20000, // 级别加载超时时间增加
      maxLoadingDelay: 8, // 最大加载延迟增加
      maxBufferHole: 2.0, // 允许更大的缓冲空洞（从1.0增加到2.0）
      highBufferWatchdogPeriod: 5, // 高缓冲监控周期增加到5秒
      nudgeOffset: 0.2, // 添加微调偏移增加到0.2

      /* 重试配置 - 更智能的重试策略 */
      fragLoadingMaxRetry: 8, // 片段加载最大重试次数增加到8次
      manifestLoadingMaxRetry: 6, // manifest加载最大重试次数增加到6次
      levelLoadingMaxRetry: 6, // 级别加载最大重试次数增加到6次
      fragLoadingRetryDelay: 1000, // 片段加载重试延迟增加到1秒
      manifestLoadingRetryDelay: 1500, // manifest加载重试延迟增加到1.5秒
      levelLoadingRetryDelay: 1500, // 级别加载重试延迟增加到1.5秒
    });

    // 按当前网络质量初始化缓冲档位：必须在 loadSource/attachMedia 之前完成，
    // 确保首次 manifest 加载与缓冲决策即采用正确档位
    //（此后由 timeupdate 处理器作为唯一调整者）
    const initialQuality = networkQualityRef.current;
    if (initialQuality === 'excellent') {
      hls.config.maxBufferLength = 90;
      hls.config.maxBufferSize = 80 * 1000 * 1000;
    } else if (initialQuality === 'fair') {
      hls.config.maxBufferLength = 30;
      hls.config.maxBufferSize = 60 * 1000 * 1000;
    } else if (initialQuality === 'poor') {
      hls.config.maxBufferLength = 15;
      hls.config.maxBufferSize = 30 * 1000 * 1000;
    }

    // 立即挂载 HLS，避免浏览器原生加载 m3u8 触发 error 事件
    hls.loadSource(sourceUrl);
    hls.attachMedia(video);
    video.hls = hls;

    const maxRetries = 3; // 减少重试次数，避免过度干预

    // 检测浏览器类型
    const isSafari = isSafariBrowser();
    const isWebKit = isWebKitBrowser();

    hls.on(Hls.Events.ERROR, function (event: any, data: any) {
      console.error('HLS Error:', event, data);

      const now = Date.now();

      // 创建错误对象用于健康监控
      const error = new Error(
        `HLS ${data.fatal ? 'Fatal' : 'Non-Fatal'} Error: ${data.type} - ${
          data.details || 'Unknown'
        }`
      );

      // 记录错误到健康监控系统
      playerHealthMonitor.recordError(error);

      // 清除之前的错误防抖定时器
      if (errorDebounceRef.current) {
        clearTimeout(errorDebounceRef.current);
      }

      // 使用防抖机制处理错误计数
      errorDebounceRef.current = setTimeout(() => {
        // 检查是否为连续错误（读 ref 镜像，避免 effect 闭包过期）
        const timeSinceLastError = now - lastErrorTimeRef.current;
        const isConsecutiveError = timeSinceLastError < 5000; // 5秒内认为是连续错误

        // 更新连续错误计数
        setConsecutiveErrorCount((prev) => (isConsecutiveError ? prev + 1 : 1));
        lastErrorTimeRef.current = now;

        // 增加错误计数
        setHlsErrorCount((prev) => prev + 1);

        // 重置恢复提示标志，允许下次显示恢复提示
        hasShownRecoveryNotificationRef.current = false;
        setHasShownRecoveryNotification(false);
      }, 500); // 500ms防抖延迟

      // 设置详细的错误信息
      let errorType = '未知错误';
      let errorMessage = '播放过程中出现错误';
      let errorSuggestion = '正在尝试自动恢复...';

      if (data.fatal) {
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            errorType = '网络连接错误';
            errorMessage = '无法连接到视频服务器';
            errorSuggestion = '网络不稳定，将自动重试，必要时切换备用源...';
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            errorType = '媒体解码错误';
            errorMessage = '视频文件格式不支持或损坏';
            errorSuggestion = '正在尝试重新加载视频...';
            break;
          case Hls.ErrorTypes.MUX_ERROR:
            errorType = '多路复用错误';
            errorMessage = '视频流格式错误';
            errorSuggestion = '正在尝试重新解析视频流...';
            break;
          default:
            errorType = '播放错误';
            errorMessage = '视频播放遇到问题';
            errorSuggestion = '正在尝试自动恢复...';
            break;
        }
      } else {
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            errorType = '网络不稳定';
            errorMessage = '网络连接不稳定';
            errorSuggestion = '正在尝试重新连接...';
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            errorType = '媒体问题';
            errorMessage = '视频片段加载失败';
            errorSuggestion = '正在尝试跳过此片段...';
            break;
          default:
            errorType = '轻微错误';
            errorMessage = '播放过程中出现轻微问题';
            errorSuggestion = '正在自动处理...';
            break;
        }
      }

      setHlsErrorDetails({
        type: errorType,
        message: errorMessage,
        suggestion: errorSuggestion,
      });

      // 处理非致命错误：hls.js 已按配置（fragLoadingMaxRetry /
      // manifestLoadingMaxRetry / levelLoadingMaxRetry）在内部自动重试恢复。
      // 此前在外层另起 startLoad/recoverMediaError 会与内部重试打架——重复下载、
      // 打断进行中的请求，弱网下反而加重卡顿。恢复交由 hls.js 自行处理，这里仅记录。
      if (!data.fatal) {
        console.log(
          '非致命错误，交由 hls.js 内部重试:',
          data.type,
          data.details
        );
        return;
      }

      // 处理致命错误 - 根据浏览器类型采用不同策略
      if (data.fatal) {
        hlsFatalRetryCountRef.current += 1;
        const errorRetryCount = hlsFatalRetryCountRef.current;
        console.log(
          `致命错误重试 ${errorRetryCount}/${maxRetries}:`,
          data.type,
          data.details
        );

        // 重试预算：Safari/WebKit 外部重试 2 次，其他浏览器 maxRetries 次
        const retryBudgetExhausted =
          errorRetryCount > (isSafari || isWebKit ? 2 : maxRetries);
        // hls 被判定不可恢复（直接销毁且未安排任何重试）时置位
        let unrecoverable = false;

        // 网络类致命错误 + 重试预算耗尽：优先自动切换备用源
        //（比重建播放器恢复更便宜、更快）；没有可切换的备用源时
        // 再落入下方的重试/重建/失败提示流程
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          retryBudgetExhausted &&
          tryAutoFallbackSource()
        ) {
          return;
        }

        // Safari浏览器：智能错误处理策略
        if (isSafari) {
          console.log('Safari浏览器：采用智能错误处理策略');

          if (errorRetryCount <= 2) {
            // Safari重试2次，提高成功率
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR:
                console.log('Safari: 网络错误，尝试智能恢复...');
                // 根据错误详情采用不同策略
                if (
                  data.details === 'fragLoadTimeOut' ||
                  data.details === 'manifestLoadTimeOut'
                ) {
                  // 超时错误：增加延迟并重试
                  setTimeout(() => {
                    hls.startLoad();
                  }, 3000 + errorRetryCount * 1000);
                } else {
                  // 其他网络错误：标准重试
                  setTimeout(() => {
                    hls.startLoad();
                  }, 2000);
                }
                break;
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.log('Safari: 媒体错误，尝试恢复...');
                try {
                  hls.recoverMediaError();
                } catch (recoverError) {
                  console.warn(
                    'Safari: 媒体错误恢复失败，尝试重新加载:',
                    recoverError
                  );
                  setTimeout(() => {
                    hls.startLoad();
                  }, 1500);
                }
                break;
              case Hls.ErrorTypes.MUX_ERROR:
                console.log('Safari: 多路复用错误，尝试重新加载...');
                setTimeout(() => {
                  hls.startLoad();
                }, 2500);
                break;
              default:
                console.log('Safari: 未知错误类型，尝试轻量级恢复...');
                setTimeout(() => {
                  hls.startLoad();
                }, 2000);
                break;
            }
          } else {
            console.log('Safari: 达到最大重试次数，交由健康检查重建流程处理');
            // 重试耗尽：标记为播放失败，展示带"重新加载"按钮的提示
            setHlsErrorDetails({
              type: '播放失败',
              message: '当前播放源多次尝试后仍无法恢复',
              suggestion:
                '请点击"重新加载"按钮刷新页面，或在下方手动切换播放源',
            });
          }
        }
        // WebKit浏览器（非Safari）：中等干预
        else if (isWebKit) {
          console.log('WebKit浏览器：采用中等干预策略');

          if (errorRetryCount <= 2) {
            // WebKit重试2次
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR: {
                console.log('WebKit: 网络错误，尝试恢复...');
                const retryDelay = Math.min(1000 * errorRetryCount, 5000);
                setTimeout(() => {
                  hls.startLoad();
                }, retryDelay);
                break;
              }
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.log('WebKit: 媒体错误，尝试恢复...');
                hls.recoverMediaError();
                break;
              default:
                console.log('WebKit: 无法恢复的致命错误');
                hls.destroy();
                unrecoverable = true;
                break;
            }
          } else {
            console.log('WebKit: 达到最大重试次数，交由健康检查重建流程处理');
            // 重试耗尽：标记为播放失败，展示带"重新加载"按钮的提示
            setHlsErrorDetails({
              type: '播放失败',
              message: '当前播放源多次尝试后仍无法恢复',
              suggestion:
                '请点击"重新加载"按钮刷新页面，或在下方手动切换播放源',
            });
          }
        }
        // 其他浏览器：保持原有逻辑但减少重试次数
        else {
          console.log('其他浏览器：采用标准错误处理策略');

          if (errorRetryCount <= maxRetries) {
            switch (data.type) {
              case Hls.ErrorTypes.NETWORK_ERROR: {
                console.log('其他浏览器: 网络错误，尝试恢复...');
                const retryDelay = Math.min(
                  1000 * Math.pow(2, errorRetryCount - 1),
                  8000
                );
                setTimeout(() => {
                  hls.startLoad();
                }, retryDelay);
                break;
              }
              case Hls.ErrorTypes.MEDIA_ERROR:
                console.log('其他浏览器: 媒体错误，尝试恢复...');
                hls.recoverMediaError();
                break;
              default:
                console.log('其他浏览器: 无法恢复的致命错误');
                hls.destroy();
                unrecoverable = true;
                break;
            }
          } else {
            console.log(
              '其他浏览器: 达到最大重试次数，交由健康检查重建流程处理'
            );
            // 重试耗尽：标记为播放失败，展示带"重新加载"按钮的提示
            setHlsErrorDetails({
              type: '播放失败',
              message: '当前播放源多次尝试后仍无法恢复',
              suggestion:
                '请点击"重新加载"按钮刷新页面，或在下方手动切换播放源',
            });
          }
        }

        // 仅在重试预算耗尽或 hls 被判定不可恢复时才重建播放器：重试窗口内
        // 上方浏览器分支已安排 startLoad/recoverMediaError，再并发重建会让
        // 两条恢复路径互相打断，反而造成卡顿。统一走 schedulePlayerRebuild，
        // 复用 customHls + 完整监听装配。
        if (retryBudgetExhausted || unrecoverable) {
          schedulePlayerRebuild();
        }
      }
    });

    // 监听成功事件，重置错误计数器
    hls.on(Hls.Events.FRAG_LOADED, function () {
      hlsFatalRetryCountRef.current = 0; // 重置错误计数器

      // 片段加载成功：若正显示终态"播放失败"提示，说明播放已恢复，予以清除
      setHlsErrorDetails((prev) =>
        prev && prev.type === '播放失败' ? null : prev
      );

      // 优化的恢复提示逻辑：更严格的恢复条件
      // 读取 ref 镜像，避免 effect 闭包过期
      if (
        hlsErrorCountRef.current > 0 &&
        !hasShownRecoveryNotificationRef.current
      ) {
        const now = Date.now();
        const cooldown = getNotificationCooldown();

        // 检查是否在冷却期内，避免频繁提示
        if (now - lastNotificationTimeRef.current >= cooldown) {
          // 只有在连续错误后成功恢复时才重置计数
          if (
            consecutiveErrorCountRef.current >= 2 ||
            hlsErrorCountRef.current >= 3
          ) {
            // 不显示恢复提示，直接重置错误计数
            hasShownRecoveryNotificationRef.current = true;
            setHasShownRecoveryNotification(true);
            lastNotificationTimeRef.current = now;
            setLastNotificationTime(now);

            // 延迟重置错误计数
            setTimeout(() => {
              setHlsErrorCount(0);
              setConsecutiveErrorCount(0);
            }, 1000);
          }
        }
      }
    });

    hls.on(Hls.Events.LEVEL_LOADED, function () {
      hlsFatalRetryCountRef.current = 0; // 重置错误计数器
    });

    return hls;
  }

  // 原地切换播放源（换集/换源）：复用现有播放器实例与全部已装配监听，
  // 不重建 DOM、不重挂事件，切集开销从"整体重建"降为一次 loadSource。
  function switchVideoSource(newUrl: string) {
    // 源头校验：无效播放地址直接拦截，不依赖全局错误兜底
    if (typeof newUrl !== 'string' || !newUrl) {
      console.error('播放地址无效，拒绝切源:', newUrl);
      setError('播放源数据无效');
      setIsVideoLoading(false);
      return;
    }

    const player = artPlayerRef.current;
    const video = player?.video as HTMLVideoElement | undefined;
    if (!player || !video) {
      buildPlayer(newUrl);
      return;
    }

    // 重置错误/卡死相关计数
    hlsFatalRetryCountRef.current = 0;
    stuckCountRef.current = 0;
    // 换源后旧快进目标失效，清除看门狗
    clearSeekWatchdog();

    const hls = video.hls;
    if (hls && !(hls as any).destroyed) {
      try {
        hls.stopLoad();
      } catch (e) {
        console.warn('stopLoad 失败:', e);
      }
      try {
        hls.loadSource(newUrl);
      } catch (e) {
        console.warn('hls 切源失败，回退为整体重建:', e);
        buildPlayer(newUrl);
        return;
      }
    } else if (hls) {
      // hls 实例已处于销毁状态：无法原地切源，整体重建
      buildPlayer(newUrl);
      return;
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // 原生 HLS 模式（Safari 且 hls.js 不可用）
      video.src = newUrl;
      video.load();
    } else {
      console.error('当前浏览器不支持 HLS 播放');
      return;
    }

    // 更新 AirPlay 用的 <source> 标签
    ensureVideoSource(video, newUrl);
    loadedUrlRef.current = newUrl;

    // 继续播放（切集点击本身是用户手势，通常允许自动播放）
    try {
      player.play().catch((playError: any) => {
        console.warn('切源后自动播放失败:', playError);
      });
    } catch (e) {
      /* 忽略 */
    }
  }

  // 统一的播放器整体重建入口（合并原 hls 致命错误与 video error 两处内联
  // recoverPlayer 代码）：复用 customHls + 完整监听装配，杜绝"僵尸播放器"。
  function schedulePlayerRebuild() {
    setTimeout(async () => {
      if (rebuildLockRef.current) return;
      const targetUrl = videoUrlRef.current;
      if (!targetUrl) return;
      try {
        // 检查播放器健康状态
        const healthStatus = getPlayerHealthStatus();
        console.log('播放器健康状态:', healthStatus);

        if (!playerHealthMonitor.shouldRebuildPlayer()) return;

        const container = artRef.current;
        if (!container) {
          console.error('播放器容器不存在，无法重建');
          return;
        }

        rebuildLockRef.current = true;
        console.log(
          '⚠️ 检测到严重错误，开始智能恢复流程（复用创建+装配路径）...'
        );
        buildPlayer(targetUrl);
        // 记录重建时间并清零错误计数（进入30秒重建冷却期）
        playerHealthMonitor.markRebuildCompleted();
        console.log('✅ 播放器自动重建成功');
      } catch (rebuildError) {
        console.error('播放器自动恢复失败:', rebuildError);
        showFatalError({
          title: '播放器无法恢复',
          message: '很抱歉，播放器遇到了严重问题，修复尝试失败',
          suggestion: '请尝试刷新页面或更换浏览器',
          error: rebuildError as Error,
        });
      } finally {
        rebuildLockRef.current = false;
      }
    }, 1000); // 延迟1秒后检查，避免与其他恢复机制冲突
  }

  // ---------------------------------------------------------------------------
  // 快进后卡死看门狗
  // 场景：用户快进到未缓冲位置后网络差，hls.js 长时间取不到数据。
  // 此场景不抛错误（静默卡死），且现有卡死检测以"有缓冲数据"为前提，无法覆盖，
  // 播放器会一直转圈。策略：seek 完成后进入观察窗口，再渐进升级恢复：
  //   档1（约6s）  在目标位置重载流（取消挂起的分片请求）
  //   档2（约9s）  重初始化 HLS 实例并保留播放位置
  //   档3（约13.5s）整体重建播放器并恢复位置
  // ---------------------------------------------------------------------------

  // 清除看门狗与待恢复目标
  function clearSeekWatchdog() {
    if (seekWatchdogTimerRef.current) {
      clearInterval(seekWatchdogTimerRef.current);
      seekWatchdogTimerRef.current = null;
    }
    pendingSeekTargetRef.current = null;
  }

  // seek 完成后布防看门狗
  function armSeekWatchdog(target: number) {
    clearSeekWatchdog();
    pendingSeekTargetRef.current = target;
    seekStallChecksRef.current = 0;

    seekWatchdogTimerRef.current = setInterval(() => {
      const player = artPlayerRef.current;
      const video = player?.video as HTMLVideoElement | undefined;

      // 播放器不可用（重建中）或目标已清除：停止监测
      if (!video || pendingSeekTargetRef.current == null) {
        clearSeekWatchdog();
        return;
      }

      // 播放已结束：正常终态
      if (video.ended) {
        clearSeekWatchdog();
        return;
      }

      // 用户/系统暂停：不判定为卡死，交由暂停/恢复流程处理
      if (video.paused) {
        clearSeekWatchdog();
        return;
      }

      // 网络离线：不消耗预算，等待网络恢复（online 事件的恢复逻辑接管）
      if (networkStatusRef.current === 'offline') {
        return;
      }

      const seekTarget = pendingSeekTargetRef.current;

      // 已恢复正常播放并推进：成功
      if (
        !video.seeking &&
        video.readyState >= 3 &&
        video.currentTime >= seekTarget + 0.25
      ) {
        clearSeekWatchdog();
        return;
      }

      seekStallChecksRef.current += 1;
      const checks = seekStallChecksRef.current;

      // 前3次观察（约4.5秒）为缓冲窗口，不干预
      if (checks < 4) return;

      // 渐进干预：check 4 → 重载流；check 6 → 重初始化 HLS；check 9 → 重建播放器
      if (checks === 4 || checks === 6 || checks === 9) {
        console.warn(
          `⏳ 快进后播放卡死（checks=${checks}，目标=${seekTarget.toFixed(
            1
          )}s），启动恢复`
        );
        recoverAfterSeekStall(seekTarget, checks);
      }
    }, 1500);
  }

  // 快进后卡死的渐进式恢复：checks 决定恢复力度
  function recoverAfterSeekStall(target: number, checks: number) {
    const player = artPlayerRef.current;
    const video = player?.video as HTMLVideoElement | undefined;
    if (!player || !video) return;

    const safePlay = () => {
      try {
        const ret = player.play();
        if (ret && typeof ret.catch === 'function') {
          ret.catch((e: any) => {
            console.warn('快进恢复后播放失败:', e);
          });
        }
      } catch {
        /* 忽略 */
      }
    };

    // 档1：在目标位置重载流（stopLoad 可取消挂起的分片请求，绕过30s超时等待）
    if (checks === 4) {
      notifyUser('网络状况不佳，正在恢复播放...', 'warning');
      const hls = video.hls;
      if (hls && !hls.destroyed) {
        try {
          hls.stopLoad();
          hls.startLoad(target);
          safePlay();
          return;
        } catch (e) {
          console.warn('快进卡死恢复: startLoad 失败:', e);
        }
      }
      // 原生 HLS 模式：重新发起 seek
      try {
        video.currentTime = target;
        safePlay();
      } catch {
        /* 忽略 */
      }
      return;
    }

    // 档2：重初始化 HLS 实例并保留播放位置（复用统一创建入口，自带错误监听）
    if (checks === 6) {
      const hls = video.hls;
      const currentLevel = hls && !hls.destroyed ? hls.currentLevel : -1;
      if (hls) {
        try {
          hls.destroy();
        } catch (e) {
          console.warn('快进卡死恢复: HLS 销毁失败:', e);
        }
      }
      video.hls = null;
      const newHls = createAndAttachHls(
        video,
        videoUrlRef.current,
        currentLevel >= 0 ? currentLevel : -1
      );
      if (newHls) {
        setTimeout(() => {
          const v = artPlayerRef.current?.video as HTMLVideoElement | undefined;
          if (!v) return;
          if (Math.abs(v.currentTime - target) > 1) {
            v.currentTime = target;
          }
          try {
            const ret = artPlayerRef.current?.play();
            if (ret && typeof ret.catch === 'function') {
              ret.catch((e: any) => {
                console.warn('快进恢复后播放失败:', e);
              });
            }
          } catch {
            /* 忽略 */
          }
        }, 500);
      }
      // newHls 为空（原生模式/地址无效）：交由档3 处理
      return;
    }

    // 档3：整体重建播放器，重建后恢复到目标位置
    if (checks === 9) {
      clearSeekWatchdog();
      rebuildPlayerForSeekStall(target);
    }
  }

  // 整体重建播放器（快进卡死恢复专用）：绕过健康检查的"错误计数门槛"
  // （静默卡死没有错误记录，否则永远不满足重建条件），
  // 但仍与致命错误重建路径共享互斥锁，避免并发重建
  function rebuildPlayerForSeekStall(target: number) {
    setTimeout(() => {
      if (rebuildLockRef.current) return;
      const targetUrl = videoUrlRef.current;
      if (!targetUrl || !artRef.current) return;
      rebuildLockRef.current = true;
      try {
        console.log('🚑 快进卡死恢复：重建播放器并恢复位置', target);
        // 重建完成后由 canplay 处理器跳转到该位置
        resumeTimeRef.current = target;
        buildPlayer(targetUrl);
        playerHealthMonitor.markRebuildCompleted();
      } catch (e) {
        console.error('快进卡死恢复: 播放器重建失败:', e);
      } finally {
        rebuildLockRef.current = false;
      }
    }, 300);
  }

  // 创建（或整体重建）播放器实例：唯一的销毁+创建+监听装配入口。
  // 首次加载、自动恢复重建都调用此函数，保证新实例始终带有
  // customHls + 全部事件监听，不会出现"僵尸播放器"。
  function buildPlayer(sourceUrl: string) {
    // 源头校验：无效播放地址直接拦截，不依赖全局错误兜底
    if (typeof sourceUrl !== 'string' || !sourceUrl) {
      console.error('播放地址无效，拒绝创建播放器:', sourceUrl);
      setError('播放源数据无效');
      return;
    }

    // 使用新的工具库创建安全的事件处理包装器
    const createRobustEventHandler = (
      handler: (e: any) => void,
      eventName = ''
    ) => {
      return createSafePlayerHandler(handler, eventName);
    };

    const isHlsManagedVideoError = (err: any): boolean => {
      const videoEl =
        err?.target instanceof HTMLVideoElement
          ? err.target
          : artPlayerRef.current?.video;
      return Boolean(
        videoEl &&
          (videoEl as any).hls &&
          Hls.isSupported() &&
          err?.type === 'error'
      );
    };

    // 销毁旧实例（首次创建时为空）
    if (artPlayerRef.current) {
      try {
        const video = artPlayerRef.current.video as
          | HTMLVideoElement
          | undefined;
        if (video) {
          // Safari 退出 PiP
          // @ts-ignore
          if (typeof video.webkitSetPresentationMode === 'function') {
            // @ts-ignore
            if (video.webkitPresentationMode === 'picture-in-picture') {
              // @ts-ignore
              video.webkitSetPresentationMode('inline');
            }
          }
          // 标准 PiP 退出（非阻塞调用）
          if (document.pictureInPictureElement) {
            try {
              const exit = (document as any).exitPictureInPicture;
              if (typeof exit === 'function') exit.call(document);
            } catch (err) {
              // 忽略退出画中画失败
            }
          }
        }
      } catch (err) {
        // 忽略退出画中画失败，确保销毁流程继续
      }
      if (artPlayerRef.current.video && artPlayerRef.current.video.hls) {
        artPlayerRef.current.video.hls.destroy();
      }
      // 销毁进度条与手势增强器
      if (progressEnhancerRef.current) {
        progressEnhancerRef.current.destroy();
        progressEnhancerRef.current = null;
      }
      // 销毁播放器实例
      artPlayerRef.current.destroy();
      artPlayerRef.current = null;
      // 旧实例已退出画中画，重置状态指示，避免按钮停留在"活跃"
      setIsPiPActive(false);
    }

    // composedPath 兼容性已由全局 initGlobalComposedPathPolyfill 处理（挂载时调用），此处无需重复补丁
    if (!DPlayer) {
      console.error('播放器库尚未加载完成，无法创建播放器');
      setError('播放器初始化失败');
      return;
    }

    const player = new DPlayer({
      container: artRef.current as HTMLElement,
      autoplay: true,
      theme: '#22c55e',
      loop: false,
      lang: 'zh-cn',
      screenshot: false,
      hotkey: false,
      preload: 'auto',
      volume: lastVolumeRef.current,
      playbackSpeed: speedOptions,
      video: {
        url: sourceUrl,
        pic: videoCoverRef.current,
        type: 'customHls',
        customType: {
          // 统一走 createAndAttachHls：hls 实例自带错误监听与健康监控
          customHls: (video: HTMLVideoElement) => {
            createAndAttachHls(video, sourceUrl);
          },
        },
      },
    });

    artPlayerRef.current = player;

    // 将播放器实例暴露到全局，以便其他组件可以访问和清理
    if (typeof window !== 'undefined') {
      (window as any).dPlayerInstance = player;
      (window as any).artPlayerInstance = player;
    }

    // 重置致命错误重试计数，并记录已加载地址
    hlsFatalRetryCountRef.current = 0;
    loadedUrlRef.current = sourceUrl;
    // 播放器重建：旧的快进看门狗失效
    clearSeekWatchdog();

    // 装配高精度进度条与手势系统
    setupProgressEnhancer(player);

    // 监听播放器事件 - 使用增强的安全包装器
    player.on(
      'loadedmetadata',
      createRobustEventHandler((_e: any) => {
        setError(null);
        console.log('🎯 播放器就绪 (loadedmetadata)');

        // 初始化播放器健康监控
        if (artPlayerRef.current) {
          playerHealthMonitor.monitorPlayerHealth(artPlayerRef.current);
          console.log('✅ 播放器健康监控已启动');
        }
      }, 'loadedmetadata')
    );

    player.on(
      'volumechange',
      createRobustEventHandler((_e: any) => {
        const vol =
          typeof artPlayerRef.current?.volume === 'number'
            ? artPlayerRef.current.volume
            : artPlayerRef.current?.video?.volume ?? lastVolumeRef.current;
        lastVolumeRef.current = vol;
      }, 'volumechange')
    );

    // 监听视频可播放事件，这时恢复播放进度更可靠
    player.on(
      'canplay',
      createRobustEventHandler((_e: any) => {
        // 若存在需要恢复的播放进度，则跳转
        if (resumeTimeRef.current && resumeTimeRef.current > 0) {
          try {
            const duration =
              artPlayerRef.current?.video?.duration ||
              artPlayerRef.current?.duration ||
              0;
            let target = resumeTimeRef.current;
            if (duration && target >= duration - 2) {
              target = Math.max(0, duration - 5);
            }
            if (typeof artPlayerRef.current?.seek === 'function') {
              artPlayerRef.current.seek(target);
            } else if (artPlayerRef.current?.video) {
              artPlayerRef.current.video.currentTime = target;
            }
            console.log('⏭️ 成功恢复播放进度到:', resumeTimeRef.current);
          } catch (err) {
            console.warn('⚠️ 恢复播放进度失败:', err);
          }
        }
        resumeTimeRef.current = null;

        setTimeout(() => {
          const vol =
            typeof artPlayerRef.current?.volume === 'number'
              ? artPlayerRef.current.volume
              : artPlayerRef.current?.video?.volume ?? lastVolumeRef.current;
          if (Math.abs(vol - lastVolumeRef.current) > 0.01) {
            if (typeof artPlayerRef.current?.volume === 'function') {
              artPlayerRef.current.volume(lastVolumeRef.current, true, true);
            } else if (artPlayerRef.current?.video) {
              artPlayerRef.current.video.volume = lastVolumeRef.current;
            }
          }
          if (typeof artPlayerRef.current?.notice === 'function') {
            artPlayerRef.current.notice('');
          } else if (artPlayerRef.current?.notice?.show) {
            artPlayerRef.current.notice.show('');
          }
        }, 0);

        // 隐藏加载状态并重置蒙层状态机
        setIsVideoLoading(false);
        setVideoLoadingStage('initing');
      }, 'canplay')
    );

    player.on(
      'error',
      createRobustEventHandler(async (err: any) => {
        if (isHlsManagedVideoError(err)) {
          console.warn('HLS 模式下忽略 video 原生 error，由 hls.js 处理');
          return;
        }
        // 特别处理AbortError，防止播放器卡死
        const isAbortError =
          err?.name === 'AbortError' ||
          (err?.message && err.message.includes('AbortError'));

        if (isAbortError) {
          console.warn('检测到AbortError，尝试恢复播放状态');
          // 重置播放器状态
          stuckCountRef.current = 0;
          isSeekingRef.current = false;
          seekCooldownUntilRef.current = 0;

          // 尝试重新播放
          setTimeout(() => {
            if (artPlayerRef.current && artPlayerRef.current.play) {
              artPlayerRef.current.play().catch((playError: any) => {
                console.warn('AbortError后重新播放失败:', playError);
              });
            }
          }, 100);

          // 不要直接return，继续检查是否需要重建
          // （虽然AbortError本身不严重，但可能有其他累积的错误）
        }
        // 提供更详细的错误信息
        let errorMessage = '播放器错误: ';
        if (err instanceof Error) {
          errorMessage += err.message;
        } else if (err.type) {
          errorMessage += `事件类型: ${err.type}`;
        } else if (err.code) {
          errorMessage += `错误代码: ${err.code}`;
        } else if (err.target && err.target.error) {
          const videoError = err.target.error;
          if (videoError) {
            errorMessage += `视频错误 - 代码: ${videoError.code}, 消息: ${videoError.message}`;
          }
        } else {
          errorMessage += '未知错误';
        }

        console.error('❌', errorMessage, err);

        // 创建错误对象并记录到健康监控系统
        // 但是AbortError不应该被记录为严重错误
        if (!isAbortError) {
          const error = err instanceof Error ? err : new Error(errorMessage);
          playerHealthMonitor.recordError(error);

          // 检查播放器健康状态
          const isHealthy = checkPlayerHealth(artPlayerRef.current);
          if (!isHealthy) {
            console.warn('⚠️ 播放器健康状态异常');
          }
        } else {
          console.log('ℹ️ AbortError不计入错误统计');
        }

        // 如果是视频元素错误，提供更具体的处理
        if (err.target && err.target.error) {
          const videoError = err.target.error;
          switch (videoError.code) {
            case 1: // MEDIA_ERR_ABORTED
              console.warn('📛 视频播放被中止');
              break;
            case 2: // MEDIA_ERR_NETWORK
              console.warn('🌐 网络错误导致视频下载失败');
              break;
            case 3: // MEDIA_ERR_DECODE
              console.warn('🔧 视频解码错误');
              break;
            case 4: // MEDIA_ERR_SRC_NOT_SUPPORTED
              console.warn('❌ 视频格式不支持或文件不存在');
              setError('视频格式不支持或文件不存在');
              break;
            default:
              console.warn('❓ 未知视频错误');
          }
        }

        // 检查是否需要重建播放器：统一走 schedulePlayerRebuild
        schedulePlayerRebuild();
      }, 'error')
    );

    // 监听视频播放结束事件，自动播放下一集
    player.on(
      'ended',
      createRobustEventHandler((_e: any) => {
        saveCurrentPlayProgress(true);
        const d = detailRef.current;
        const idx = currentEpisodeIndexRef.current;
        if (d && d.episodes && idx < d.episodes.length - 1) {
          setTimeout(() => {
            setVideoLoadingStage('initing');
            setIsVideoLoading(true);
            setCurrentEpisodeIndex(idx + 1);
          }, 1000);
        }
      }, 'ended')
    );

    // 监听拖拽开始事件
    player.on(
      'seeking',
      createRobustEventHandler((_e: any) => {
        isSeekingRef.current = true;
        // 降低日志噪声与主线程压力
      }, 'seeking')
    );

    // 监听拖拽结束事件
    player.on(
      'seeked',
      createRobustEventHandler((_e: any) => {
        isSeekingRef.current = false;
        // 设置拖拽后的短冷却窗口，期间跳过卡死检测与频繁保存
        seekCooldownUntilRef.current = Date.now() + 800; // 0.8s 冷却
        // 拖拽结束后延迟保存一次进度，避免与其他事件冲突
        setTimeout(() => {
          saveCurrentPlayProgress(true);
        }, 100);

        // 网络状态检查，如果网络不稳定则增加冷却时间
        if (
          networkStatusRef.current === 'unstable' ||
          networkStatusRef.current === 'offline'
        ) {
          seekCooldownUntilRef.current = Date.now() + 3000; // 网络不稳定时增加到3秒冷却
        }

        // 布防快进后卡死看门狗：快进到未缓冲位置后若网络长时间供不上数据，渐进恢复
        const videoEl = artPlayerRef.current?.video as
          | HTMLVideoElement
          | undefined;
        if (videoEl && !videoEl.paused && !videoEl.ended) {
          armSeekWatchdog(videoEl.currentTime);
        }
      }, 'seeked')
    );

    player.on(
      'timeupdate',
      createRobustEventHandler((_e: any) => {
        // 额外的安全检查
        if (!artPlayerRef.current) {
          return;
        }

        const now = Date.now();
        // 拖拽后冷却期：跳过卡死检测与频繁保存，提升进度条流畅性
        if (now < seekCooldownUntilRef.current || isSeekingRef.current) {
          return;
        }

        const player = artPlayerRef.current;
        if (!player) {
          return;
        }

        // 周期性进度保存（低频，独立于监控逻辑）；播放期间降低写请求频率，
        // 避免弱网下与视频分片抢带宽（存储层已有乐观更新 + keepalive，
        // 页面卸载场景不会丢进度，无需更激进的频率）
        let interval = 10000;
        if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'd1') {
          interval = 10000;
        }
        if (process.env.NEXT_PUBLIC_STORAGE_TYPE === 'upstash') {
          interval = 20000;
        }
        if (now - lastSaveTimeRef.current > interval) {
          saveCurrentPlayProgress(); // 使用防抖机制
          lastSaveTimeRef.current = now;
        }

        // ---- 统一 1 秒节流：以下监控计算（buffered 遍历/缓冲健康度/
        // 缓冲策略调整/卡死检测）每秒最多执行一次 ----
        // 原实现在每个 tick（timeupdate 每秒约 4 次）都执行这些计算，
        // 对主线程压力显著
        const lastCheckTs = lastProgressCheckTsRef.current || 0;
        if (now - lastCheckTs < 1000) {
          return;
        }
        lastProgressCheckTsRef.current = now;

        const currentTime =
          player?.video?.currentTime ?? player?.currentTime ?? 0;

        // 更智能的播放进度卡死检测与恢复机制
        const isPaused = !!player?.paused;
        const isPageVisible =
          typeof document !== 'undefined'
            ? document.visibilityState === 'visible'
            : true;
        const readyState = (player?.video?.readyState as number) ?? 0;
        const buffered = player?.video?.buffered;
        const duration = player?.duration || 0;

        // 检查缓冲状态 - 单次遍历计算（替代原对 TimeRanges 的双遍遍历）
        let hasBufferedData = false;
        let bufferedAhead = 0;
        let totalBuffered = 0;

        if (buffered && buffered.length > 0) {
          for (let i = 0; i < buffered.length; i++) {
            const start = buffered.start(i);
            const end = buffered.end(i);

            // 累加总缓冲时长
            totalBuffered += end - start;

            if (hasBufferedData) continue;

            // 检查当前时间是否在缓冲范围内
            if (currentTime >= start && currentTime <= end) {
              hasBufferedData = true;
              bufferedAhead = end - currentTime; // 计算前方缓冲时长
              continue;
            }

            // 检查是否有前方缓冲（前方 2 秒内的小空洞）
            if (start > currentTime && start - currentTime < 2) {
              bufferedAhead = end - currentTime;
            }
          }
        }

        // 计算缓冲健康度并传递给性能监控系统
        if (duration > 0) {
          const bufferHealth = Math.min(
            1,
            Math.max(0, totalBuffered / duration)
          );
          performanceMonitor.recordBufferHealth(bufferHealth);
        }

        // 预取下一集：播放末段 30 秒时提前拉取下一集 manifest，预热 DNS/TLS
        // 连接与 CDN 边缘缓存，让切集更快起播。只拉 manifest（小文件）不拉
        // 分片，避免与当前播放抢带宽；卡死中（网络已差）不预取
        const nextEpisodeUrl =
          duration > 0 && duration - currentTime < 30
            ? detailRef.current?.episodes?.[currentEpisodeIndexRef.current + 1]
            : undefined;
        if (
          nextEpisodeUrl &&
          nextEpisodePrefetchRef.current !== nextEpisodeUrl &&
          stuckCountRef.current === 0
        ) {
          nextEpisodePrefetchRef.current = nextEpisodeUrl;
          const prefetchController = new AbortController();
          const prefetchTimeout = setTimeout(
            () => prefetchController.abort(),
            8000
          );
          fetch(nextEpisodeUrl, {
            mode: 'cors',
            signal: prefetchController.signal,
          })
            .catch(() => {
              /* 预取失败不影响播放，切集时仍会正常拉取 */
            })
            .finally(() => clearTimeout(prefetchTimeout));
        }

        // 动态调整缓冲策略（节流为最多每 5 秒一次，避免频繁修改 hls 配置）
        if (now - lastBufferAdjustTsRef.current >= 5000) {
          lastBufferAdjustTsRef.current = now;

          if (player?.video?.hls) {
            const hls = player.video.hls;

            // 网络质量判定：优先采用 hls.js 自身的带宽估算（反映视频分片
            // CDN 的真实吞吐），无估算时退回对自家服务器的探测质量。
            // 原实现只用 /api/server-config 的探测延迟，与视频源 CDN 无关，
            // 容易误判（自家服务器快 ≠ 分片下载快）
            let quality: 'excellent' | 'good' | 'fair' | 'poor' =
              networkQualityRef.current;
            const bandwidth = hls.bandwidthEstimate; // bits/s
            const levelIndex =
              hls.currentLevel >= 0 ? hls.currentLevel : hls.nextAutoLevel;
            const levelBitrate = hls.levels?.[levelIndex]?.bitrate ?? 0;
            if (bandwidth > 0 && levelBitrate > 0) {
              // 带宽相对当前档位码率的余量倍数
              const ratio = bandwidth / levelBitrate;
              quality =
                ratio >= 8
                  ? 'excellent'
                  : ratio >= 3
                  ? 'good'
                  : ratio >= 1.5
                  ? 'fair'
                  : 'poor';

              // 带宽已逼近/低于当前档位码率（ABR 尚未降档）时，把下一分片
              // 向下降一档：nextAutoLevel 是一次性强制，分片加载完成后 hls.js
              // 自动恢复自选，网络好转即自然回升；无持久状态，
              // 也不与 capLevelToPlayerSize 的尺寸封顶冲突
              if (ratio < 1.2 && levelIndex > 0) {
                hls.nextAutoLevel = levelIndex - 1;
              }
            }

            // 如果前方缓冲不足且总缓冲较少，增加缓冲长度
            if (bufferedAhead < 10 && totalBuffered < 30) {
              // 根据网络质量调整增加幅度
              let increaseAmount = 5;
              switch (quality) {
                case 'excellent':
                  increaseAmount = 15;
                  break;
                case 'good':
                  increaseAmount = 10;
                  break;
                case 'fair':
                  increaseAmount = 5;
                  break;
                case 'poor':
                  increaseAmount = 3;
                  break;
              }
              hls.config.maxBufferLength = Math.min(
                120,
                hls.config.maxBufferLength + increaseAmount
              );
            }
            // 如果前方缓冲充足，可以适当减少缓冲长度以节省内存
            else if (bufferedAhead > 30 && totalBuffered > 60) {
              // 根据网络质量调整减少幅度
              let decreaseAmount = 5;
              switch (quality) {
                case 'excellent':
                  decreaseAmount = 5;
                  break;
                case 'good':
                  decreaseAmount = 10;
                  break;
                case 'fair':
                  decreaseAmount = 15;
                  break;
                case 'poor':
                  decreaseAmount = 20;
                  break;
              }
              hls.config.maxBufferLength = Math.max(
                30,
                hls.config.maxBufferLength - decreaseAmount
              );
            }
          }
        }

        if (!isPaused && isPageVisible && readyState >= 2) {
          // 卡死评估每秒最多一次（外层 1 秒节流已保证）
          const lastMediaT = lastMediaTimeForStallRef.current || 0;
          const progressed = currentTime - lastMediaT;

          // 更智能的卡死判断条件 - 降低误判率
          const isStuck =
            progressed < 0.05 && // 进度推进极小（从0.03增加到0.05，减少误判）
            (hasBufferedData || bufferedAhead > 0.5) && // 有缓冲数据或前方有足够缓冲（从0.3增加到0.5）
            currentTime > 2 && // 播放时间超过2秒
            readyState >= 3 && // 有足够数据可播放
            !isSeekingRef.current && // 确保不在拖拽中
            isPageVisible && // 页面可见
            totalBuffered > 5 && // 总缓冲时长超过5秒
            !player?.seeking && // 确保不在seeking状态
            networkStatusRef.current !== 'offline'; // 确保网络不是离线状态（读 ref 镜像，避免闭包过期）

          if (isStuck) {
            stuckCountRef.current += 1;
            console.warn(
              `🔍 播放进度检测 ${
                stuckCountRef.current
              }/4: 进度=${progressed.toFixed(3)}s, 时间=${currentTime.toFixed(
                1
              )}s, 缓冲=${hasBufferedData}, 前方缓冲=${bufferedAhead.toFixed(
                1
              )}s, 总缓冲=${totalBuffered.toFixed(1)}s`
            );

            // 根据网络质量调整恢复策略
            const maxStuckCount = networkQualityRef.current === 'poor' ? 5 : 6; // 增加最大卡死检测次数

            if (stuckCountRef.current >= maxStuckCount) {
              // 根据网络质量调整触发阈值
              // 连续评估无进展，进行渐进式恢复
              console.warn('🚑 检测到播放卡死，开始渐进式恢复策略...', {
                stuckCount: stuckCountRef.current,
                currentTime: currentTime.toFixed(2),
                bufferedAhead: bufferedAhead.toFixed(2),
                totalBuffered: totalBuffered.toFixed(2),
                readyState,
                networkQuality: networkQualityRef.current,
              });

              try {
                const hls = player?.video?.hls;

                // 策略 1: 微小跳跃 (根据网络质量调整)
                if (stuckCountRef.current === maxStuckCount) {
                  const jumpAmount =
                    networkQualityRef.current === 'poor' ? 0.05 : 0.1;
                  const smallNudge = Math.min(
                    duration - currentTime,
                    jumpAmount
                  );
                  if (smallNudge > 0) {
                    player.currentTime = currentTime + smallNudge;
                    console.log(
                      '✨ 应用微小跳跃恢复:',
                      smallNudge.toFixed(3),
                      '秒'
                    );
                  }
                }
                // 策略 2: 中等跳跃 (根据网络质量调整)
                else if (stuckCountRef.current === maxStuckCount + 1) {
                  const jumpAmount =
                    networkQualityRef.current === 'poor' ? 0.1 : 0.3;
                  const mediumNudge = Math.min(
                    duration - currentTime,
                    jumpAmount
                  );
                  if (mediumNudge > 0) {
                    player.currentTime = currentTime + mediumNudge;
                    console.log(
                      '⚡ 应用中等跳跃恢复:',
                      mediumNudge.toFixed(3),
                      '秒'
                    );
                  }
                }
                // 策略 3: 大跳跃 (根据网络质量调整)
                else if (stuckCountRef.current === maxStuckCount + 2) {
                  const jumpAmount =
                    networkQualityRef.current === 'poor' ? 0.2 : 0.8;
                  const largeNudge = Math.min(
                    duration - currentTime,
                    jumpAmount
                  );
                  if (largeNudge > 0) {
                    player.currentTime = currentTime + largeNudge;
                    console.log(
                      '🚀 应用大跳跃恢复:',
                      largeNudge.toFixed(3),
                      '秒'
                    );
                  }
                }
                // 策略 4: HLS重载当前片段
                else if (stuckCountRef.current === maxStuckCount + 3) {
                  console.log('🔄 应用HLS重载恢复策略');
                  if (hls && typeof hls.startLoad === 'function') {
                    hls.stopLoad();
                    setTimeout(() => {
                      try {
                        hls.startLoad();
                        console.log('✅ HLS重载成功');
                      } catch (e) {
                        console.warn('⚠️ HLS重载失败:', e);
                      }
                    }, 200);
                  }
                }
                // 策略 5: 强制重新初始化HLS
                // 复用统一创建+装配入口：新实例自带错误监听/健康监控/去广告loader，不再是裸实例
                else if (stuckCountRef.current === maxStuckCount + 4) {
                  console.log('🔥 应用强制HLS重初始化策略');
                  if (hls) {
                    const currentLevel = hls.currentLevel;
                    try {
                      hls.destroy();
                    } catch (e) {
                      console.warn('⚠️ HLS销毁失败:', e);
                    }
                    // 短暂延迟后通过统一入口重新创建HLS实例
                    setTimeout(() => {
                      try {
                        const targetVideo = artPlayerRef.current?.video as
                          | HTMLVideoElement
                          | undefined;
                        if (!targetVideo) return;
                        const newHls = createAndAttachHls(
                          targetVideo,
                          videoUrlRef.current,
                          currentLevel >= 0 ? currentLevel : -1
                        );
                        if (newHls) {
                          // 恢复播放位置
                          setTimeout(() => {
                            const p = artPlayerRef.current;
                            if (p && p.currentTime !== currentTime) {
                              p.currentTime = currentTime;
                              console.log('✅ HLS重初始化成功，已恢复播放位置');
                            }
                          }, 500);
                        }
                      } catch (e) {
                        console.error('❌ HLS重初始化失败:', e);
                      }
                    }, 300);
                  }
                  stuckCountRef.current = 0; // 重置计数器
                }

                // 确保播放状态
                if (player?.play && typeof player.play === 'function') {
                  player.play().catch((playError: any) => {
                    console.warn('⚠️ 自动播放失败:', playError);
                  });
                }
              } catch (err) {
                console.warn('❌ 播放恢复失败:', err);
                stuckCountRef.current = 0;
              }
            }
          } else {
            // 有正常推进，重置计数
            if (stuckCountRef.current > 0) {
              console.log('✅ 播放恢复正常，重置卡死计数器');
            }
            stuckCountRef.current = 0;
          }

          lastMediaTimeForStallRef.current = currentTime;
        } else {
          // 暂停或不可见状态下不进行卡死统计
          stuckCountRef.current = 0;
          lastMediaTimeForStallRef.current = currentTime;
        }
      }, 'timeupdate')
    );

    player.on(
      'pause',
      createRobustEventHandler((_e: any) => {
        saveCurrentPlayProgress(true); // 暂停时立即保存
        // 重置卡死计数器
        stuckCountRef.current = 0;
        // 用户/系统暂停：快进看门狗不再判定卡死
        clearSeekWatchdog();

        // 记录播放器状态
        performanceMonitor.recordPlayerStatus('paused');
      }, 'pause')
    );

    // 添加播放状态监控
    player.on(
      'play',
      createRobustEventHandler((_e: any) => {
        // 重置卡死计数器
        stuckCountRef.current = 0;

        // 记录播放器状态
        performanceMonitor.recordPlayerStatus('playing');
      }, 'play')
    );

    if (player.video) {
      ensureVideoSource(player.video as HTMLVideoElement, sourceUrl);
    }

    // 播放器实例（重新）创建完成：递增代数，驱动 PiP 监听等 effect 重新绑定新实例
    setPlayerGeneration((n) => n + 1);
  }

  // ---------------------------------------------------------------------------
  // 播放器生命周期 effect：首次创建 / 换集换源原地切流 / 重建
  // 播放器实例只在首次加载（或整体重建）时创建；换集、换源通过
  // hls.loadSource 原地切换，不重建 DOM 与监听，显著降低切集开销。
  // ---------------------------------------------------------------------------
  useEffect(() => {
    if (!libsLoaded || !videoUrl || loading || !artRef.current) {
      return;
    }

    // 检查是否需要重置事件监听器
    if (shouldResetPlayerEvents('player')) {
      console.warn('⚠️ 检测到连续错误，重置事件监听器');
      resetPlayerEvents();
    }

    // 确保选集索引有效
    if (
      !detail ||
      !detail.episodes ||
      currentEpisodeIndex >= detail.episodes.length ||
      currentEpisodeIndex < 0
    ) {
      setError(`选集索引无效，当前共 ${totalEpisodes} 集`);
      return;
    }

    // 分支 1：播放器已存在且播放地址未变，无需任何操作
    if (artPlayerRef.current && loadedUrlRef.current === videoUrl) {
      return;
    }

    // 分支 2：播放器已存在但地址变化（换集/换源）：原地切换，不重建播放器
    if (artPlayerRef.current) {
      switchVideoSource(videoUrl);
      return;
    }

    // 分支 3：首次创建（或上次创建失败后重试）
    try {
      buildPlayer(videoUrl);
    } catch (err) {
      console.error('创建播放器失败:', err);
      setError('播放器初始化失败');

      // 增强错误处理，尝试重新初始化
      setTimeout(() => {
        if (!loading && videoUrl && artRef.current) {
          console.log('尝试重新初始化播放器...');
          // 重置播放器引用
          artPlayerRef.current = null;
          // 触发重新渲染
          setVideoUrl('');
          setTimeout(() => setVideoUrl(videoUrl), 100);
        }
      }, 2000);
    } finally {
      // 错误处理器由全局系统管理，无需恢复
    }
  }, [libsLoaded, videoUrl, loading, detail, currentEpisodeIndex]);

  // 当组件卸载时清理定时器和恢复原始处理器
  useEffect(() => {
    return () => {
      if (saveProgressDebounceRef.current) {
        clearTimeout(saveProgressDebounceRef.current);
      }

      // 在完全销毁播放器前保存播放进度
      performSaveProgressRef.current();

      // 确保播放器完全销毁
      if (artPlayerRef.current) {
        try {
          if (progressEnhancerRef.current) {
            progressEnhancerRef.current.destroy();
            progressEnhancerRef.current = null;
          }
          // 销毁HLS实例
          if (artPlayerRef.current.video && artPlayerRef.current.video.hls) {
            artPlayerRef.current.video.hls.destroy();
          }
          // 销毁播放器
          artPlayerRef.current.destroy();
        } catch (e) {
          console.warn('播放器销毁失败:', e);
        } finally {
          artPlayerRef.current = null;
          // 清理全局实例引用
          if (typeof window !== 'undefined') {
            (window as any).dPlayerInstance = null;
            (window as any).artPlayerInstance = null;
          }
        }
      }

      // 恢复原始的错误处理器
      window.onerror = null;
      window.onunhandledrejection = null;
    };
  }, []);

  if (!mounted || loading) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex items-center justify-center min-h-screen bg-transparent'>
          <div className='text-center max-w-md mx-auto px-6'>
            {/* 动画影院图标 */}
            <div className='relative mb-8'>
              <div className='relative mx-auto w-24 h-24 bg-gradient-to-r from-green-500 to-emerald-600 rounded-2xl shadow-2xl flex items-center justify-center transform hover:scale-105 transition-transform duration-300'>
                <div className='text-white text-4xl'>
                  {loadingStage === 'searching' && '🔍'}
                  {loadingStage === 'preferring' && '⚡'}
                  {loadingStage === 'fetching' && '🎬'}
                  {loadingStage === 'ready' && '✨'}
                </div>
                {/* 旋转光环 */}
                <div className='absolute -inset-2 bg-gradient-to-r from-green-500 to-emerald-600 rounded-2xl opacity-20 animate-spin'></div>
              </div>

              {/* 浮动粒子效果 */}
              <div className='absolute top-0 left-0 w-full h-full pointer-events-none'>
                <div className='absolute top-2 left-2 w-2 h-2 bg-green-400 rounded-full animate-bounce'></div>
                <div
                  className='absolute top-4 right-4 w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce'
                  style={{ animationDelay: '0.5s' }}
                ></div>
                <div
                  className='absolute bottom-3 left-6 w-1 h-1 bg-lime-400 rounded-full animate-bounce'
                  style={{ animationDelay: '1s' }}
                ></div>
              </div>
            </div>

            {/* 进度指示器 */}
            <div className='mb-6 w-80 mx-auto'>
              <div className='flex justify-center space-x-2 mb-4'>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'searching' || loadingStage === 'fetching'
                      ? 'bg-green-500 scale-125'
                      : loadingStage === 'preferring' ||
                        loadingStage === 'ready'
                      ? 'bg-green-500'
                      : 'bg-gray-300'
                  }`}
                ></div>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'preferring'
                      ? 'bg-green-500 scale-125'
                      : loadingStage === 'ready'
                      ? 'bg-green-500'
                      : 'bg-gray-300'
                  }`}
                ></div>
                <div
                  className={`w-3 h-3 rounded-full transition-all duration-500 ${
                    loadingStage === 'ready'
                      ? 'bg-green-500 scale-125'
                      : 'bg-gray-300'
                  }`}
                ></div>
              </div>

              {/* 进度条 */}
              <div className='w-full bg-gray-200 dark:bg-gray-700 rounded-full h-2 overflow-hidden'>
                <div
                  className='h-full bg-gradient-to-r from-green-500 to-emerald-600 rounded-full transition-all duration-1000 ease-out'
                  style={{
                    width:
                      loadingStage === 'searching' ||
                      loadingStage === 'fetching'
                        ? '33%'
                        : loadingStage === 'preferring'
                        ? '66%'
                        : '100%',
                  }}
                ></div>
              </div>
            </div>

            {/* 加载消息 */}
            <div className='space-y-2'>
              <p className='text-xl font-semibold text-gray-800 dark:text-gray-200 animate-pulse'>
                {loadingMessage}
              </p>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (error) {
    return (
      <PageLayout activePath='/play'>
        <div className='flex items-center justify-center min-h-screen bg-transparent'>
          <div className='text-center max-w-md mx-auto px-6'>
            {/* 错误图标 */}
            <div className='relative mb-8'>
              <div className='relative mx-auto w-24 h-24 bg-gradient-to-r from-red-500 to-orange-500 rounded-2xl shadow-2xl flex items-center justify-center transform hover:scale-105 transition-transform duration-300'>
                <div className='text-white text-4xl'>😵</div>
                {/* 脉冲效果 */}
                <div className='absolute -inset-2 bg-gradient-to-r from-red-500 to-orange-500 rounded-2xl opacity-20 animate-pulse'></div>
              </div>

              {/* 浮动错误粒子 */}
              <div className='absolute top-0 left-0 w-full h-full pointer-events-none'>
                <div className='absolute top-2 left-2 w-2 h-2 bg-red-400 rounded-full animate-bounce'></div>
                <div
                  className='absolute top-4 right-4 w-1.5 h-1.5 bg-orange-400 rounded-full animate-bounce'
                  style={{ animationDelay: '0.5s' }}
                ></div>
                <div
                  className='absolute bottom-3 left-6 w-1 h-1 bg-yellow-400 rounded-full animate-bounce'
                  style={{ animationDelay: '1s' }}
                ></div>
              </div>
            </div>

            {/* 错误信息 */}
            <div className='space-y-4 mb-8'>
              <h2 className='text-2xl font-bold text-gray-800 dark:text-gray-200'>
                哎呀，出现了一些问题
              </h2>
              <div className='bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-4'>
                <p className='text-red-600 dark:text-red-400 font-medium'>
                  {error}
                </p>
              </div>
              <p className='text-sm text-gray-500 dark:text-gray-400'>
                请检查网络连接或尝试刷新页面
              </p>
            </div>

            {/* 操作按钮 */}
            <div className='space-y-3'>
              <button
                onClick={() =>
                  videoTitle
                    ? router.push(
                        `/search?wd=${encodeURIComponent(videoTitle)}`
                      )
                    : router.back()
                }
                className='w-full px-6 py-3 bg-gradient-to-r from-green-500 to-emerald-600 text-white rounded-xl font-medium hover:from-green-600 hover:to-emerald-700 transform hover:scale-105 transition-all duration-200 shadow-lg hover:shadow-xl'
              >
                {videoTitle ? '🔍 返回搜索' : '← 返回上页'}
              </button>

              <button
                onClick={() => window.location.reload()}
                className='w-full px-6 py-3 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 rounded-xl font-medium hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors duration-200'
              >
                🔄 重新尝试
              </button>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  return (
    <PageLayout activePath='/play'>
      <div className='flex flex-col gap-3 py-4 px-5 lg:px-[3rem] 2xl:px-20'>
        {/* 第一行：影片标题 */}
        <div className='py-1'>
          <h1 className='text-xl font-semibold text-gray-900 dark:text-gray-100'>
            {videoTitle || '影片标题'}
            {totalEpisodes > 1 && (
              <span className='text-gray-500 dark:text-gray-400'>
                {` > 第 ${currentEpisodeIndex + 1} 集`}
              </span>
            )}
          </h1>
        </div>
        {/* 第二行：播放器和选集 */}
        <div className='space-y-2'>
          {/* 折叠控制 - 仅在 lg 及以上屏幕显示 */}
          <div className='hidden lg:flex justify-end'>
            <button
              onClick={() =>
                setIsEpisodeSelectorCollapsed(!isEpisodeSelectorCollapsed)
              }
              className='group relative flex items-center space-x-1.5 px-3 py-1.5 rounded-full bg-white/80 hover:bg-white dark:bg-gray-800/80 dark:hover:bg-gray-800 backdrop-blur-sm border border-gray-200/50 dark:border-gray-700/50 shadow-sm hover:shadow-md transition-all duration-200'
              title={
                isEpisodeSelectorCollapsed ? '显示选集面板' : '隐藏选集面板'
              }
            >
              <svg
                className={`w-3.5 h-3.5 text-gray-500 dark:text-gray-400 transition-transform duration-200 ${
                  isEpisodeSelectorCollapsed ? 'rotate-180' : 'rotate-0'
                }`}
                fill='none'
                stroke='currentColor'
                viewBox='0 0 24 24'
              >
                <path
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  strokeWidth='2'
                  d='M9 5l7 7-7 7'
                />
              </svg>
              <span className='text-xs font-medium text-gray-600 dark:text-gray-300'>
                {isEpisodeSelectorCollapsed ? '显示' : '隐藏'}
              </span>

              {/* 精致的状态指示点 */}
              <div
                className={`absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full transition-all duration-200 ${
                  isEpisodeSelectorCollapsed
                    ? 'bg-orange-400 animate-pulse'
                    : 'bg-green-400'
                }`}
              ></div>
            </button>
          </div>

          <div
            className={`grid gap-4 lg:h-[500px] xl:h-[650px] 2xl:h-[750px] transition-all duration-300 ease-in-out ${
              isEpisodeSelectorCollapsed
                ? 'grid-cols-1'
                : 'grid-cols-1 md:grid-cols-4'
            }`}
          >
            {/* 播放器 */}
            <div
              className={`h-full transition-all duration-300 ease-in-out rounded-xl border border-white/0 dark:border-white/30 ${
                isEpisodeSelectorCollapsed ? 'col-span-1' : 'md:col-span-3'
              }`}
            >
              <div className='relative w-full h-[300px] lg:h-full'>
                <div
                  ref={artRef}
                  className='bg-black w-full h-full rounded-xl overflow-hidden shadow-lg'
                ></div>

                {/* 自定义简易控制栏 */}
                <div className='absolute bottom-0 right-0 z-[550] flex items-center gap-2 bg-black/40 backdrop-blur-sm px-2 py-1 rounded-tl-md'>
                  {isPiPSupported && (
                    <button
                      onClick={handleTogglePictureInPicture}
                      className={`text-sm px-2 py-1 transition-colors ${
                        isPiPActive
                          ? 'text-green-400 hover:text-green-300'
                          : 'text-white/90 hover:text-white'
                      }`}
                      aria-label={isPiPActive ? '退出画中画' : '进入画中画'}
                      title={isPiPActive ? '退出画中画' : '进入画中画'}
                    >
                      {isPiPActive ? '退出画中画' : '画中画'}
                    </button>
                  )}
                  <button
                    onClick={handleSpeedCycle}
                    className='text-white/90 hover:text-white text-sm px-2 py-1'
                    aria-label='倍速'
                  >
                    倍速
                  </button>
                  <button
                    onClick={handleToggleFullscreen}
                    className='text-white/90 hover:text-white text-sm px-2 py-1'
                    aria-label='全屏'
                  >
                    全屏
                  </button>
                </div>

                {/* 换源加载蒙层 */}
                {isVideoLoading && (
                  <div className='absolute inset-0 bg-black/85 backdrop-blur-sm rounded-xl flex items-center justify-center z-[500] transition-all duration-300'>
                    <div className='text-center max-w-md mx-auto px-6'>
                      {/* 动画影院图标 */}
                      <div className='relative mb-8'>
                        <div className='relative mx-auto w-24 h-24 bg-gradient-to-r from-green-500 to-emerald-600 rounded-2xl shadow-2xl flex items-center justify-center transform hover:scale-105 transition-transform duration-300'>
                          <div className='text-white text-4xl'>🎬</div>
                          {/* 旋转光环 */}
                          <div className='absolute -inset-2 bg-gradient-to-r from-green-500 to-emerald-600 rounded-2xl opacity-20 animate-spin'></div>
                        </div>

                        {/* 浮动粒子效果 */}
                        <div className='absolute top-0 left-0 w-full h-full pointer-events-none'>
                          <div className='absolute top-2 left-2 w-2 h-2 bg-green-400 rounded-full animate-bounce'></div>
                          <div
                            className='absolute top-4 right-4 w-1.5 h-1.5 bg-emerald-400 rounded-full animate-bounce'
                            style={{ animationDelay: '0.5s' }}
                          ></div>
                          <div
                            className='absolute bottom-3 left-6 w-1 h-1 bg-lime-400 rounded-full animate-bounce'
                            style={{ animationDelay: '1s' }}
                          ></div>
                        </div>
                      </div>

                      {/* 换源消息 */}
                      <div className='space-y-2'>
                        <p className='text-xl font-semibold text-white animate-pulse'>
                          {videoLoadingStage === 'sourceChanging'
                            ? '🔄 切换播放源...'
                            : '🔄 视频加载中...'}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {/* HLS错误/恢复提示 */}
                {showHlsErrorTip && hlsErrorDetails && (
                  <div
                    className={`absolute top-4 right-4 backdrop-blur-sm text-white px-4 py-3 rounded-lg shadow-lg z-[600] transition-all duration-300 max-w-sm ${
                      hlsErrorDetails.type === '播放失败'
                        ? 'bg-red-500/90'
                        : 'bg-orange-500/90'
                    }`}
                  >
                    <div className='flex items-start space-x-3'>
                      <span className='text-lg'>
                        {hlsErrorDetails.type === '播放失败' ? '❌' : '⚠️'}
                      </span>
                      <div className='flex-1'>
                        <div className='flex items-center justify-between mb-1'>
                          <p className='text-sm font-medium'>
                            {hlsErrorDetails.type}
                          </p>
                          <button
                            onClick={() => {
                              setShowHlsErrorTip(false);
                              setHlsErrorDetails(null);
                            }}
                            className='ml-2 text-white/80 hover:text-white text-sm'
                          >
                            ✕
                          </button>
                        </div>
                        <p className='text-xs opacity-90 mb-2'>
                          {hlsErrorDetails.message}
                        </p>
                        <p className='text-xs opacity-75'>
                          {hlsErrorDetails.suggestion}
                        </p>
                        {hlsErrorDetails.type === '播放失败' && (
                          <div className='mt-3'>
                            <button
                              onClick={() => {
                                // 重新加载页面以重试播放
                                window.location.reload();
                              }}
                              className='bg-white/20 hover:bg-white/30 text-white text-xs px-3 py-1 rounded transition-colors duration-200'
                            >
                              重新加载
                            </button>
                          </div>
                        )}
                        {hlsErrorCount > 0 &&
                          hlsErrorDetails.type !== '播放失败' && (
                            <div className='mt-2 flex items-center space-x-2'>
                              <div className='flex space-x-1'>
                                {Array.from({
                                  length: Math.min(hlsErrorCount, 5),
                                }).map((_, i) => (
                                  <div
                                    key={i}
                                    className='w-1 h-1 bg-white/60 rounded-full animate-pulse'
                                    style={{ animationDelay: `${i * 0.2}s` }}
                                  />
                                ))}
                              </div>
                              <span className='text-xs opacity-60'>
                                错误次数: {hlsErrorCount}
                              </span>
                            </div>
                          )}
                      </div>
                    </div>
                  </div>
                )}

                {/* 网络状态指示器 */}
                {networkStatus === 'offline' && (
                  <div className='absolute top-4 left-4 bg-red-500/90 backdrop-blur-sm text-white px-3 py-2 rounded-lg shadow-lg z-[600] transition-all duration-300'>
                    <div className='flex items-center space-x-2'>
                      <span className='text-sm'>🚫</span>
                      <div>
                        <p className='text-sm font-medium'>网络连接断开</p>
                        <p className='text-xs opacity-90'>请检查网络连接</p>
                      </div>
                    </div>
                  </div>
                )}

                {networkStatus === 'unstable' && (
                  <div className='absolute top-4 left-4 bg-yellow-500/90 backdrop-blur-sm text-white px-3 py-2 rounded-lg shadow-lg z-[600] transition-all duration-300'>
                    <div className='flex items-center space-x-2'>
                      <span className='text-sm'>⚠️</span>
                      <div>
                        <p className='text-sm font-medium'>网络不稳定</p>
                        <p className='text-xs opacity-90'>可能影响播放效果</p>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* 选集和换源 - 在移动端始终显示，在 lg 及以上可折叠 */}
            <div
              className={`h-[400px] lg:h-full md:overflow-hidden transition-all duration-300 ease-in-out ${
                isEpisodeSelectorCollapsed
                  ? 'md:col-span-1 lg:hidden lg:opacity-0 lg:scale-95'
                  : 'md:col-span-1 lg:opacity-100 lg:scale-100'
              }`}
            >
              <EpisodeSelector
                totalEpisodes={totalEpisodes}
                value={currentEpisodeIndex + 1}
                onChange={handleEpisodeChange}
                onSourceChange={handleSourceChange}
                currentSource={currentSource}
                currentId={currentId}
                videoTitle={searchTitle || videoTitle}
                availableSources={availableSources}
                sourceSearchLoading={sourceSearchLoading}
                sourceSearchError={sourceSearchError}
                precomputedVideoInfo={precomputedVideoInfo}
                onTestAllSources={handleTestAllSources}
                testingSources={isTestingAllSources}
                currentDetail={detail}
                favorited={favorited}
                onToggleFavorite={handleToggleFavorite}
              />
            </div>
          </div>
        </div>
      </div>
    </PageLayout>
  );
}

export default function PlayPage() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <PlayPageClient />
    </Suspense>
  );
}
