/**
 * 播放器状态管理器
 * 捕获和恢复播放器状态
 */

/**
 * 播放器状态接口
 */
export interface PlayerState {
  // 基本播放信息
  videoUrl: string;
  currentTime: number;
  volume: number;
  playbackRate: number;
  muted: boolean;
  paused: boolean;

  // 字幕信息
  subtitles?: {
    enabled: boolean;
    track?: number;
  };

  // 质量信息
  quality?: string;

  // UI 状态
  fullscreen?: boolean;
  pip?: boolean;
  aspectRatio?: string;
  flip?: string;

  // 自定义配置
  customConfig?: {
    autoplay?: boolean;
    loop?: boolean;
    screenshot?: boolean;
    hotkey?: boolean;
    [key: string]: any;
  };

  // 时间戳
  capturedAt: number;
}

/**
 * 播放器状态管理器类
 */
export class PlayerStateManager {
  private static instance: PlayerStateManager | null = null;

  // 最后捕获的状态
  private lastCapturedState: PlayerState | null = null;

  // 存储键名
  private readonly STORAGE_KEY = 'player_recovery_state';

  /**
   * 获取单例实例
   */
  public static getInstance(): PlayerStateManager {
    if (!PlayerStateManager.instance) {
      PlayerStateManager.instance = new PlayerStateManager();
    }
    return PlayerStateManager.instance;
  }

  /**
   * 捕获当前播放器状态
   */
  public captureState(player: any): PlayerState {
    try {
      if (!player) {
        throw new Error('播放器实例不存在');
      }

      const video = player.video as HTMLVideoElement | undefined;
      const currentUrl =
        player.url || player.options?.video?.url || video?.src || '';
      const currentTime =
        typeof player.currentTime === 'number'
          ? player.currentTime
          : video?.currentTime || 0;
      const currentVolume =
        typeof player.volume === 'number'
          ? player.volume
          : video?.volume ?? 0.7;
      const playbackRate =
        typeof player.playbackRate === 'number'
          ? player.playbackRate
          : video?.playbackRate || 1;
      const isPaused =
        player.paused !== undefined
          ? player.paused
          : video
          ? video.paused
          : true;
      const isMuted =
        player.muted !== undefined ? player.muted : video ? video.muted : false;

      const state: PlayerState = {
        // 基本播放信息
        videoUrl: currentUrl,
        currentTime: currentTime,
        volume: currentVolume,
        playbackRate: playbackRate,
        muted: isMuted,
        paused: isPaused !== false,

        // 字幕信息
        subtitles: {
          enabled: player.subtitle?.show || false,
          track: player.subtitle?.index ?? 0,
        },

        // 质量信息
        quality: player.quality?.name || 'auto',

        // UI 状态
        fullscreen:
          (typeof player.fullScreen?.isFullScreen === 'function'
            ? player.fullScreen.isFullScreen('browser')
            : player.fullscreen) || false,
        pip: player.pip || false,
        aspectRatio: player.aspectRatio || 'default',
        flip: player.flip || 'normal',

        // 自定义配置
        customConfig: {
          autoplay: player.options?.autoplay ?? player.autoplay,
          loop: player.options?.loop ?? player.loop,
          screenshot: player.options?.screenshot ?? player.screenshot,
          hotkey: player.options?.hotkey ?? player.hotkey,
        },

        // 时间戳
        capturedAt: Date.now(),
      };

      // 保存到内存
      this.lastCapturedState = state;

      console.log('✅ 已捕获播放器状态:', {
        url: state.videoUrl.substring(0, 50) + '...',
        time: state.currentTime,
        volume: state.volume,
        paused: state.paused,
      });

      return state;
    } catch (error) {
      console.error('捕获播放器状态失败:', error);

      // 返回最小状态
      const minimalState: PlayerState = {
        videoUrl: '',
        currentTime: 0,
        volume: 0.7,
        playbackRate: 1,
        muted: false,
        paused: true,
        capturedAt: Date.now(),
      };

      this.lastCapturedState = minimalState;
      return minimalState;
    }
  }

  /**
   * 恢复播放器状态
   */
  public async restoreState(player: any, state: PlayerState): Promise<void> {
    try {
      if (!player) {
        throw new Error('播放器实例不存在');
      }

      if (!state) {
        throw new Error('状态对象不存在');
      }

      console.log('开始恢复播放器状态...');

      // 1. 恢复视频 URL（如果不同）
      const currentUrl =
        player.url || player.options?.video?.url || player.video?.src || '';
      if (state.videoUrl && currentUrl !== state.videoUrl) {
        console.log('恢复视频 URL...');
        if (typeof player.switchVideo === 'function') {
          player.switchVideo({ url: state.videoUrl });
        } else if (typeof player.switchUrl === 'function') {
          player.switchUrl(state.videoUrl);
        } else if (player.video) {
          player.video.src = state.videoUrl;
        }
      }

      // 2. 等待视频加载
      await this.waitForVideoReady(player);

      // 3. 恢复播放时间
      if (state.currentTime > 0) {
        if (typeof player.seek === 'function') {
          player.seek(state.currentTime);
        } else if (player.video) {
          player.video.currentTime = state.currentTime;
        } else {
          player.currentTime = state.currentTime;
        }
        console.log(`✅ 已恢复播放时间: ${state.currentTime.toFixed(2)}秒`);
      }

      // 4. 恢复音量
      if (
        typeof state.volume === 'number' &&
        state.volume >= 0 &&
        state.volume <= 1
      ) {
        if (typeof player.volume === 'function') {
          player.volume(state.volume, true, true);
        } else if (player.video) {
          player.video.volume = state.volume;
        } else {
          player.volume = state.volume;
        }
        console.log(`✅ 已恢复音量: ${(state.volume * 100).toFixed(0)}%`);
      }

      // 5. 恢复播放速率
      if (state.playbackRate && state.playbackRate > 0) {
        if (typeof player.speed === 'function') {
          player.speed(state.playbackRate);
        } else if (player.video) {
          player.video.playbackRate = state.playbackRate;
        } else {
          player.playbackRate = state.playbackRate;
        }
        console.log(`✅ 已恢复播放速率: ${state.playbackRate}x`);
      }

      // 6. 恢复静音状态
      if (state.muted !== undefined) {
        if (player.video) {
          player.video.muted = state.muted;
        } else {
          player.muted = state.muted;
        }
        console.log(`✅ 已恢复静音状态: ${state.muted}`);
      }

      // 7. 恢复字幕
      if (state.subtitles?.enabled && player.subtitle) {
        try {
          player.subtitle.show = true;
          if (
            state.subtitles.track !== undefined &&
            typeof player.subtitle.switch === 'function'
          ) {
            player.subtitle.switch(state.subtitles.track);
          }
          console.log('✅ 已恢复字幕设置');
        } catch (e) {
          console.warn('恢复字幕失败:', e);
        }
      }

      // 8. 恢复全屏状态
      if (state.fullscreen) {
        try {
          if (
            player.fullScreen &&
            typeof player.fullScreen.request === 'function'
          ) {
            player.fullScreen.request('browser');
          } else if (player.fullscreen !== state.fullscreen) {
            player.fullscreen = state.fullscreen;
          }
          console.log('✅ 已恢复全屏状态');
        } catch (e) {
          console.warn('恢复全屏状态失败:', e);
        }
      }

      // 9. 恢复画中画状态
      if (state.pip && player.pip !== state.pip) {
        try {
          player.pip = state.pip;
          console.log('✅ 已恢复画中画状态');
        } catch (e) {
          console.warn('恢复画中画状态失败:', e);
        }
      }

      // 10. 恢复宽高比
      if (state.aspectRatio && player.aspectRatio !== state.aspectRatio) {
        try {
          player.aspectRatio = state.aspectRatio;
          console.log('✅ 已恢复宽高比');
        } catch (e) {
          console.warn('恢复宽高比失败:', e);
        }
      }

      console.log('✅ 播放器状态恢复完成');
    } catch (error) {
      console.error('恢复播放器状态失败:', error);
      // 不抛出错误，允许播放器以默认状态运行
    }
  }

  /**
   * 保存状态到存储
   */
  public saveState(state: PlayerState): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        console.warn('localStorage 不可用，无法保存状态');
        return;
      }

      const stateJson = JSON.stringify(state);
      localStorage.setItem(this.STORAGE_KEY, stateJson);
      console.log('✅ 状态已保存到 localStorage');
    } catch (error) {
      console.warn('保存状态到 localStorage 失败:', error);
    }
  }

  /**
   * 从存储加载状态
   */
  public loadState(): PlayerState | null {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        console.warn('localStorage 不可用，无法加载状态');
        return null;
      }

      const stateJson = localStorage.getItem(this.STORAGE_KEY);
      if (!stateJson) {
        return null;
      }

      const state = JSON.parse(stateJson) as PlayerState;

      // 验证状态有效性
      if (!this.validateState(state)) {
        console.warn('加载的状态无效');
        return null;
      }

      console.log('✅ 从 localStorage 加载状态成功');
      return state;
    } catch (error) {
      console.warn('从 localStorage 加载状态失败:', error);
      return null;
    }
  }

  /**
   * 清除保存的状态
   */
  public clearState(): void {
    try {
      if (typeof window === 'undefined' || !window.localStorage) {
        return;
      }

      localStorage.removeItem(this.STORAGE_KEY);
      this.lastCapturedState = null;
      console.log('✅ 已清除保存的状态');
    } catch (error) {
      console.warn('清除状态失败:', error);
    }
  }

  /**
   * 获取最后捕获的状态
   */
  public getLastCapturedState(): PlayerState | null {
    return this.lastCapturedState;
  }

  /**
   * 等待视频加载就绪
   */
  private async waitForVideoReady(player: any, timeout = 10000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        reject(new Error('视频加载超时'));
      }, timeout);

      const checkReady = () => {
        try {
          if (!player || !player.video) {
            clearTimeout(timeoutId);
            reject(new Error('播放器或视频元素不存在'));
            return;
          }

          // 检查视频是否就绪（readyState >= 2 表示有足够数据可以播放）
          if (player.video.readyState >= 2) {
            clearTimeout(timeoutId);
            resolve();
          } else {
            setTimeout(checkReady, 100);
          }
        } catch (error) {
          clearTimeout(timeoutId);
          reject(error);
        }
      };

      checkReady();
    });
  }

  /**
   * 验证状态有效性
   */
  private validateState(state: any): state is PlayerState {
    if (!state || typeof state !== 'object') {
      return false;
    }

    // 检查必需字段
    if (
      typeof state.videoUrl !== 'string' ||
      typeof state.currentTime !== 'number' ||
      typeof state.volume !== 'number' ||
      typeof state.playbackRate !== 'number' ||
      typeof state.muted !== 'boolean' ||
      typeof state.paused !== 'boolean'
    ) {
      return false;
    }

    // 检查数值范围
    if (
      state.currentTime < 0 ||
      state.volume < 0 ||
      state.volume > 1 ||
      state.playbackRate <= 0
    ) {
      return false;
    }

    // 检查状态是否过期（超过1小时）
    if (state.capturedAt && Date.now() - state.capturedAt > 3600000) {
      console.warn('状态已过期（超过1小时）');
      return false;
    }

    return true;
  }
}

// 导出单例实例
export const playerStateManager = PlayerStateManager.getInstance();

/**
 * 快捷函数：捕获播放器状态
 */
export function capturePlayerState(player: any): PlayerState {
  return playerStateManager.captureState(player);
}

/**
 * 快捷函数：恢复播放器状态
 */
export async function restorePlayerState(
  player: any,
  state: PlayerState
): Promise<void> {
  return playerStateManager.restoreState(player, state);
}

/**
 * 快捷函数：保存状态到存储
 */
export function savePlayerState(state: PlayerState): void {
  playerStateManager.saveState(state);
}

/**
 * 快捷函数：从存储加载状态
 */
export function loadPlayerState(): PlayerState | null {
  return playerStateManager.loadState();
}
