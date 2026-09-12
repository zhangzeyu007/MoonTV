/**
 * 播放器进度条与手势增强器
 * 解决 DPlayer 原生进度条滑动不流畅、点击不精准、移动端无法看时间提示等问题
 * 并提供屏幕手势操作（水平滑动精准调进度、垂直滑动调音量/亮度、双击快进快退）
 */

export interface PlayerProgressEnhancerOptions {
  onSeekingChange?: (isSeeking: boolean) => void;
  onSeekEnd?: (targetTime: number) => void;
  enableScreenGestures?: boolean; // 是否开启屏幕滑动手势，默认 true
}

export interface PlayerProgressEnhancerInstance {
  destroy: () => void;
}

/**
 * 将秒数格式化为 hh:mm:ss 或 mm:ss
 */
export function formatTime(seconds: number): string {
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const sec = Math.floor(seconds % 60);
  const min = Math.floor((seconds / 60) % 60);
  const hour = Math.floor(seconds / 3600);

  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  if (hour > 0) {
    return `${pad(hour)}:${pad(min)}:${pad(sec)}`;
  }
  return `${pad(min)}:${pad(sec)}`;
}

/**
 * 为 DPlayer 实例装配高精度进度条与手势系统
 */
export function attachPlayerProgressEnhancer(
  dp: any,
  options: PlayerProgressEnhancerOptions = {}
): PlayerProgressEnhancerInstance {
  if (!dp || !dp.container) {
    return {
      destroy: () => {
        /* noop */
      },
    };
  }

  const { onSeekingChange, onSeekEnd, enableScreenGestures = true } = options;

  const container: HTMLElement = dp.container;
  const playedBarWrap: HTMLElement | null =
    dp.template?.playedBarWrap || container.querySelector('.dplayer-bar-wrap');
  const playedBar: HTMLElement | null =
    dp.template?.playedBar || container.querySelector('.dplayer-played');
  const playedBarTime: HTMLElement | null =
    dp.template?.playedBarTime || container.querySelector('.dplayer-bar-time');
  const video: HTMLVideoElement | null = dp.video;

  if (!playedBarWrap) {
    return {
      destroy: () => {
        /* noop */
      },
    };
  }

  let isDestroyed = false;
  let isDragging = false;
  let currentPercentage = 0;
  let rafId: number | null = null;

  // ---------------------------------------------------------------------------
  // 1. 进度条高精度控制与平滑交互
  // ---------------------------------------------------------------------------

  const updateTooltip = (
    clientX: number,
    targetTime: number,
    wrapRect: DOMRect
  ) => {
    if (!playedBarTime) return;

    playedBarTime.innerText = formatTime(targetTime);
    playedBarTime.classList.remove('hidden');

    // 测量提示框自身宽度，确保居中并防止超出左右边缘
    const tooltipWidth = playedBarTime.offsetWidth || 48;
    const halfWidth = tooltipWidth / 2;
    const rawLeft = clientX - wrapRect.left;
    const clampedLeft = Math.max(
      halfWidth,
      Math.min(wrapRect.width - halfWidth, rawLeft)
    );

    playedBarTime.style.left = `${clampedLeft - halfWidth}px`;
  };

  const getPercentageFromClientX = (clientX: number): number => {
    const rect = playedBarWrap.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const offset = clientX - rect.left;
    return Math.max(0, Math.min(1, offset / rect.width));
  };

  const applyProgress = (clientX: number, isDirectClick = false) => {
    const rect = playedBarWrap.getBoundingClientRect();
    const percentage = getPercentageFromClientX(clientX);
    currentPercentage = percentage;

    // 实时更新视觉进度条与时间文本
    if (dp.bar && typeof dp.bar.set === 'function') {
      dp.bar.set('played', percentage, 'width');
    } else if (playedBar) {
      playedBar.style.width = `${percentage * 100}%`;
    }

    const duration = video?.duration || dp.duration || 0;
    const targetTime = percentage * duration;

    if (dp.template?.ptime) {
      dp.template.ptime.innerHTML = formatTime(targetTime);
    }

    updateTooltip(clientX, targetTime, rect);

    // 如果是快速单次点击，立即执行 seek
    if (isDirectClick && duration > 0) {
      if (typeof dp.seek === 'function') {
        dp.seek(targetTime);
      } else if (video) {
        video.currentTime = targetTime;
      }
      onSeekEnd?.(targetTime);
    }
  };

  // 悬停预选条（Ghost bar）
  let previewGhostBar = container.querySelector(
    '.dplayer-preview-ghost-bar'
  ) as HTMLElement | null;
  if (!previewGhostBar && playedBarWrap) {
    previewGhostBar = document.createElement('div');
    previewGhostBar.className = 'dplayer-preview-ghost-bar';
    const bar = playedBarWrap.querySelector('.dplayer-bar');
    if (bar) {
      bar.insertBefore(previewGhostBar, bar.firstChild);
    }
  }

  const onPointerMoveHover = (e: MouseEvent) => {
    if (isDragging) return;
    const duration = video?.duration || dp.duration || 0;
    if (!duration) return;

    const rect = playedBarWrap.getBoundingClientRect();
    const clientX = e.clientX;
    if (clientX < rect.left || clientX > rect.right) {
      if (playedBarTime) playedBarTime.classList.add('hidden');
      if (previewGhostBar) previewGhostBar.style.width = '0';
      return;
    }

    const percentage = getPercentageFromClientX(clientX);
    const targetTime = percentage * duration;

    if (previewGhostBar) {
      previewGhostBar.style.width = `${percentage * 100}%`;
    }
    updateTooltip(clientX, targetTime, rect);
  };

  const onPointerLeaveHover = () => {
    if (isDragging) return;
    if (playedBarTime) playedBarTime.classList.add('hidden');
    if (previewGhostBar) previewGhostBar.style.width = '0';
  };

  // 拖拽移动处理（通过 requestAnimationFrame 保证 60fps/120fps 平滑）
  const onDragMove = (clientX: number) => {
    if (!isDragging) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      applyProgress(clientX, false);
    });
  };

  const onMouseMove = (e: MouseEvent) => {
    e.preventDefault();
    onDragMove(e.clientX);
  };

  const onTouchMove = (e: TouchEvent) => {
    if (e.touches.length > 0) {
      // 阻止移动端页面滚动，确保滑动进度条顺滑
      if (e.cancelable) e.preventDefault();
      onDragMove(e.touches[0].clientX);
    }
  };

  const stopDragging = (clientX?: number) => {
    if (!isDragging) return;
    isDragging = false;
    container.classList.remove('dplayer-scrubbing');

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchEnd);

    if (clientX !== undefined) {
      const percentage = getPercentageFromClientX(clientX);
      currentPercentage = percentage;
    }

    const duration = video?.duration || dp.duration || 0;
    const targetTime = currentPercentage * duration;

    // 恢复 DPlayer 内部计时器
    if (dp.timer && typeof dp.timer.enable === 'function') {
      dp.timer.enable('progress');
    }

    // 执行精准 Seek
    if (duration > 0) {
      if (typeof dp.seek === 'function') {
        dp.seek(targetTime);
      } else if (video) {
        video.currentTime = targetTime;
      }
      onSeekEnd?.(targetTime);
    }

    // 隐藏时间提示
    setTimeout(() => {
      if (!isDragging && playedBarTime) {
        playedBarTime.classList.add('hidden');
      }
    }, 400);

    onSeekingChange?.(false);
  };

  const onMouseUp = (e: MouseEvent) => {
    stopDragging(e.clientX);
  };

  const onTouchEnd = (e: TouchEvent) => {
    const clientX =
      e.changedTouches && e.changedTouches.length > 0
        ? e.changedTouches[0].clientX
        : undefined;
    stopDragging(clientX);
  };

  // 进度条 Pointer/Touch/Mouse 按下处理（采用捕获阶段，拦截 DPlayer 缺陷逻辑）
  const startDrag = (clientX: number, isTouch = false) => {
    isDragging = true;
    onSeekingChange?.(true);

    container.classList.add('dplayer-scrubbing');

    // 暂停 DPlayer 自身定时器刷新，避免与拖动产生竞争跳动
    if (dp.timer && typeof dp.timer.disable === 'function') {
      dp.timer.disable('progress');
    }

    // 立即响应位置更新，解决点击迟缓不精准问题
    applyProgress(clientX, false);

    if (isTouch) {
      window.addEventListener('touchmove', onTouchMove, { passive: false });
      window.addEventListener('touchend', onTouchEnd, { passive: true });
      window.addEventListener('touchcancel', onTouchEnd, { passive: true });
    } else {
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    }
  };

  const handleWrapMouseDown = (e: MouseEvent) => {
    // 只响应鼠标主键
    if (e.button !== 0) return;
    // 拦截 DPlayer 原生事件，防止其 buggy 的 offset 坐标计算
    e.stopImmediatePropagation();
    e.preventDefault();
    startDrag(e.clientX, false);
  };

  const handleWrapTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1) return;
    e.stopImmediatePropagation();
    // 阻止移动端拉动页面
    if (e.cancelable) e.preventDefault();
    startDrag(e.touches[0].clientX, true);
  };

  // 在捕获阶段绑定，彻底取代原生 DPlayer 的进度条监听
  playedBarWrap.addEventListener('mousedown', handleWrapMouseDown, true);
  playedBarWrap.addEventListener('touchstart', handleWrapTouchStart, {
    capture: true,
    passive: false,
  });
  playedBarWrap.addEventListener('mousemove', onPointerMoveHover);
  playedBarWrap.addEventListener('mouseleave', onPointerLeaveHover);

  // ---------------------------------------------------------------------------
  // 2. 屏幕滑动手势系统（移动端/触摸屏：横向滑动快进/快退，纵向滑动调音量/亮度）
  // ---------------------------------------------------------------------------

  // 手势 HUD DOM 节点
  let gestureHud = container.querySelector(
    '.dplayer-gesture-hud'
  ) as HTMLElement | null;
  if (!gestureHud) {
    gestureHud = document.createElement('div');
    gestureHud.className = 'dplayer-gesture-hud hidden';
    gestureHud.innerHTML = `
      <div class="dplayer-gesture-hud-icon"></div>
      <div class="dplayer-gesture-hud-text"></div>
      <div class="dplayer-gesture-hud-bar-wrap">
        <div class="dplayer-gesture-hud-bar-inner"></div>
      </div>
    `;
    container.appendChild(gestureHud);
  }

  // 亮度遮罩层
  let brightnessOverlay = container.querySelector(
    '.dplayer-brightness-overlay'
  ) as HTMLElement | null;
  if (!brightnessOverlay) {
    brightnessOverlay = document.createElement('div');
    brightnessOverlay.className = 'dplayer-brightness-overlay';
    container.appendChild(brightnessOverlay);
  }

  let gestureType: 'none' | 'seek' | 'volume' | 'brightness' = 'none';
  let touchStartX = 0;
  let touchStartY = 0;
  let gestureStartTime = 0;
  let gestureTargetTime = 0;
  let gestureStartVolume = 0;
  let gestureCurrentVolume = 0;
  let gestureStartBrightness = 1;
  let gestureCurrentBrightness = 1;
  let lastTapTime = 0;
  let lastTapX = 0;
  let touchMoved = false;

  const showGestureHud = (
    type: 'seek' | 'volume' | 'brightness',
    iconHtml: string,
    text: string,
    percentage: number
  ) => {
    if (!gestureHud) return;
    gestureHud.className = `dplayer-gesture-hud dplayer-gesture-hud-${type}`;
    const iconEl = gestureHud.querySelector('.dplayer-gesture-hud-icon');
    const textEl = gestureHud.querySelector('.dplayer-gesture-hud-text');
    const barEl = gestureHud.querySelector(
      '.dplayer-gesture-hud-bar-inner'
    ) as HTMLElement;

    if (iconEl) iconEl.innerHTML = iconHtml;
    if (textEl) textEl.innerHTML = text;
    if (barEl)
      barEl.style.width = `${Math.max(0, Math.min(1, percentage)) * 100}%`;
  };

  const hideGestureHud = () => {
    if (gestureHud) {
      gestureHud.classList.add('hidden');
    }
  };

  const handleVideoTouchStart = (e: TouchEvent) => {
    if (!enableScreenGestures) return;
    // 忽略多点触控与控制栏上的触摸
    if (e.touches.length !== 1) return;
    const target = e.target as HTMLElement;
    if (
      target.closest('.dplayer-controller') ||
      target.closest('.dplayer-menu') ||
      target.closest('.dplayer-setting-box')
    ) {
      return;
    }

    const touch = e.touches[0];
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchMoved = false;
    gestureType = 'none';

    gestureStartTime = video?.currentTime || 0;
    gestureTargetTime = gestureStartTime;
    gestureStartVolume =
      typeof dp.volume === 'function' ? video?.volume ?? 0.7 : 0.7;
    gestureCurrentVolume = gestureStartVolume;

    // 检查双击（300ms内）
    const now = Date.now();
    const timeDiff = now - lastTapTime;
    const distDiff = Math.abs(touchStartX - lastTapX);

    if (timeDiff < 300 && distDiff < 50) {
      // 触发双击
      const containerRect = container.getBoundingClientRect();
      const relativeX = touchStartX - containerRect.left;
      const thirdWidth = containerRect.width / 3;

      if (relativeX < thirdWidth) {
        // 双击左侧：快退 10 秒
        const target = Math.max(0, (video?.currentTime || 0) - 10);
        if (typeof dp.seek === 'function') dp.seek(target);
        showGestureHud(
          'seek',
          '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z"/></svg>',
          `-10s (${formatTime(target)})`,
          target / (video?.duration || 1)
        );
        setTimeout(hideGestureHud, 800);
      } else if (relativeX > thirdWidth * 2) {
        // 双击右侧：快进 10 秒
        const target = Math.min(
          video?.duration || 0,
          (video?.currentTime || 0) + 10
        );
        if (typeof dp.seek === 'function') dp.seek(target);
        showGestureHud(
          'seek',
          '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/></svg>',
          `+10s (${formatTime(target)})`,
          target / (video?.duration || 1)
        );
        setTimeout(hideGestureHud, 800);
      } else {
        // 双击中央：播放/暂停
        if (typeof dp.toggle === 'function') {
          dp.toggle();
        }
      }

      lastTapTime = 0;
      return;
    }

    lastTapTime = now;
    lastTapX = touchStartX;
  };

  const handleVideoTouchMove = (e: TouchEvent) => {
    if (!enableScreenGestures || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const dx = touch.clientX - touchStartX;
    const dy = touch.clientY - touchStartY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);

    // 初始移动判定阈值
    if (!touchMoved) {
      if (absX > 12 || absY > 12) {
        touchMoved = true;
        const containerRect = container.getBoundingClientRect();
        const touchRelX = touchStartX - containerRect.left;

        if (absX > absY) {
          // 水平滑动：调整播放进度
          gestureType = 'seek';
          onSeekingChange?.(true);
        } else {
          // 垂直滑动：左半屏调亮度，右半屏调音量
          if (touchRelX < containerRect.width * 0.5) {
            gestureType = 'brightness';
          } else {
            gestureType = 'volume';
          }
        }
      } else {
        return;
      }
    }

    if (e.cancelable) e.preventDefault();

    const duration = video?.duration || dp.duration || 0;
    const containerRect = container.getBoundingClientRect();

    if (gestureType === 'seek') {
      if (duration <= 0) return;
      // 动态滑动手势曲线：满屏横滑约为 90 秒，或者较长视频的 15%
      const maxSeekDelta = Math.min(180, Math.max(60, duration * 0.15));
      const seekRatio = dx / (containerRect.width || 360);
      const deltaSeconds = seekRatio * maxSeekDelta;

      gestureTargetTime = Math.max(
        0,
        Math.min(duration, gestureStartTime + deltaSeconds)
      );

      const sign = deltaSeconds >= 0 ? '+' : '';
      const formattedDiff = `${sign}${Math.round(deltaSeconds)}s`;
      const currentFormatted = formatTime(gestureTargetTime);
      const totalFormatted = formatTime(duration);

      const icon =
        deltaSeconds >= 0
          ? '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z"/></svg>'
          : '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M11 18V6l-8.5 6 8.5 6zm.5-6l8.5 6V6l-8.5 6z"/></svg>';

      showGestureHud(
        'seek',
        icon,
        `<span class="dplayer-hud-seek-diff">${formattedDiff}</span> <span class="dplayer-hud-seek-time">${currentFormatted} / ${totalFormatted}</span>`,
        gestureTargetTime / duration
      );

      // 同步更新底部进度条视觉预览
      if (dp.bar && typeof dp.bar.set === 'function') {
        dp.bar.set('played', gestureTargetTime / duration, 'width');
      }
    } else if (gestureType === 'volume') {
      // 垂直向上增加音量，向下降低音量
      const volDelta = -dy / (containerRect.height * 0.7);
      gestureCurrentVolume = Math.max(
        0,
        Math.min(1, gestureStartVolume + volDelta)
      );

      if (typeof dp.volume === 'function') {
        dp.volume(gestureCurrentVolume, true, true);
      } else if (video) {
        video.volume = gestureCurrentVolume;
      }

      const percent = Math.round(gestureCurrentVolume * 100);
      const icon =
        gestureCurrentVolume === 0
          ? '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>'
          : '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';

      showGestureHud('volume', icon, `音量 ${percent}%`, gestureCurrentVolume);
    } else if (gestureType === 'brightness') {
      // 垂直向上增加亮度，向下降低亮度
      const brightDelta = -dy / (containerRect.height * 0.7);
      gestureCurrentBrightness = Math.max(
        0.2,
        Math.min(1.5, gestureStartBrightness + brightDelta)
      );

      if (brightnessOverlay) {
        // 亮度低于 1 时叠加黑色遮罩，高于 1 时增亮
        if (gestureCurrentBrightness < 1) {
          brightnessOverlay.style.background = `rgba(0, 0, 0, ${
            1 - gestureCurrentBrightness
          })`;
        } else {
          brightnessOverlay.style.background = 'transparent';
        }
      }

      if (video) {
        video.style.filter = `brightness(${gestureCurrentBrightness})`;
      }

      const percent = Math.round((gestureCurrentBrightness / 1.5) * 100);
      const icon =
        '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M20 15.31L23.31 12 20 8.69V4h-4.69L12 .69 8.69 4H4v4.69L.69 12 4 15.31V20h4.69L12 23.31 15.31 20H20v-4.69zM12 18c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6z"/></svg>';

      showGestureHud(
        'brightness',
        icon,
        `亮度 ${Math.round(gestureCurrentBrightness * 100)}%`,
        percent / 100
      );
    }
  };

  const handleVideoTouchEnd = () => {
    if (gestureType === 'seek') {
      const duration = video?.duration || dp.duration || 0;
      if (duration > 0) {
        if (typeof dp.seek === 'function') {
          dp.seek(gestureTargetTime);
        } else if (video) {
          video.currentTime = gestureTargetTime;
        }
        onSeekEnd?.(gestureTargetTime);
      }
      onSeekingChange?.(false);
    } else if (gestureType === 'brightness') {
      gestureStartBrightness = gestureCurrentBrightness;
    }

    hideGestureHud();
    gestureType = 'none';
  };

  container.addEventListener('touchstart', handleVideoTouchStart, {
    passive: true,
  });
  container.addEventListener('touchmove', handleVideoTouchMove, {
    passive: false,
  });
  container.addEventListener('touchend', handleVideoTouchEnd, {
    passive: true,
  });
  container.addEventListener('touchcancel', handleVideoTouchEnd, {
    passive: true,
  });

  // ---------------------------------------------------------------------------
  // 3. 销毁与资源释放
  // ---------------------------------------------------------------------------
  const destroy = () => {
    if (isDestroyed) return;
    isDestroyed = true;

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }

    playedBarWrap.removeEventListener('mousedown', handleWrapMouseDown, true);
    playedBarWrap.removeEventListener('touchstart', handleWrapTouchStart, true);
    playedBarWrap.removeEventListener('mousemove', onPointerMoveHover);
    playedBarWrap.removeEventListener('mouseleave', onPointerLeaveHover);

    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    window.removeEventListener('touchmove', onTouchMove);
    window.removeEventListener('touchend', onTouchEnd);
    window.removeEventListener('touchcancel', onTouchEnd);

    container.removeEventListener('touchstart', handleVideoTouchStart);
    container.removeEventListener('touchmove', handleVideoTouchMove);
    container.removeEventListener('touchend', handleVideoTouchEnd);
    container.removeEventListener('touchcancel', handleVideoTouchEnd);

    if (previewGhostBar && previewGhostBar.parentNode) {
      previewGhostBar.parentNode.removeChild(previewGhostBar);
    }
    if (gestureHud && gestureHud.parentNode) {
      gestureHud.parentNode.removeChild(gestureHud);
    }
    if (brightnessOverlay && brightnessOverlay.parentNode) {
      brightnessOverlay.parentNode.removeChild(brightnessOverlay);
    }
    if (video) {
      video.style.filter = '';
    }
  };

  return { destroy };
}
