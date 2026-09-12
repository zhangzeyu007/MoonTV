'use client';

import { ArrowLeft } from 'lucide-react';
import { useCallback } from 'react';

export function BackButton() {
  const handleBack = useCallback(() => {
    // 标记一次"从播放页返回搜索"的触发点，便于搜索页在 iOS 上加固恢复
    try {
      const triggerTime = Date.now();
      localStorage.setItem('searchReturnTrigger', String(triggerTime));
      // console.log('[返回按钮] 设置返回触发标记:', {
      //   triggerTime,
      //   timestamp: new Date().toISOString()
      // });
    } catch (error) {
      // console.error('[返回按钮] 设置返回触发标记失败:', error);
    }

    // 在执行返回操作前，先保存当前播放进度
    try {
      if (
        typeof window !== 'undefined' &&
        typeof (window as any).saveCurrentPlayProgress === 'function'
      ) {
        (window as any).saveCurrentPlayProgress();
      }
    } catch (error) {
      console.warn('[返回按钮] 保存播放记录失败:', error);
    }

    // 暂停播放，避免在页面切换过程中继续播放声音
    try {
      if (typeof window !== 'undefined') {
        const player =
          (window as any).dPlayerInstance || (window as any).artPlayerInstance;
        if (player && typeof player.pause === 'function') {
          player.pause();
        } else if (player?.video && typeof player.video.pause === 'function') {
          player.video.pause();
        }
      }
    } catch (error) {
      console.warn('[返回按钮] 暂停播放器失败:', error);
    }

    // console.log('[返回按钮] 执行返回操作');
    // 直接使用浏览器历史记录返回，让搜索页面自己处理状态恢复
    window.history.back();
  }, []);

  return (
    <button
      onClick={handleBack}
      className='w-10 h-10 p-2 rounded-full flex items-center justify-center text-gray-600 hover:bg-gray-200/50 dark:text-gray-300 dark:hover:bg-gray-700/50 transition-colors'
      aria-label='Back'
    >
      <ArrowLeft className='w-full h-full' />
    </button>
  );
}
