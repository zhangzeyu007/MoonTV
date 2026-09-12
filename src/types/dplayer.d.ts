declare module 'dplayer' {
  export interface DPlayerVideoQuality {
    name: string;
    url: string;
    type?: string;
  }

  export interface DPlayerVideo {
    url: string;
    pic?: string;
    thumbnails?: string;
    type?: string;
    customType?: {
      [key: string]: (video: HTMLVideoElement, player: DPlayer) => void;
    };
    quality?: DPlayerVideoQuality[];
    defaultQuality?: number;
  }

  export interface DPlayerDanmaku {
    id: string;
    api: string;
    token?: string;
    maximum?: number;
    user?: string;
    bottom?: string;
    unlimited?: boolean;
    speedRate?: number;
  }

  export interface DPlayerSubtitle {
    url: string;
    type?: 'webvtt' | 'ass';
    fontSize?: string;
    bottom?: string;
    color?: string;
  }

  export interface DPlayerOptions {
    container: HTMLElement;
    live?: boolean;
    autoplay?: boolean;
    theme?: string;
    loop?: boolean;
    lang?: 'en' | 'zh-cn' | 'zh-tw';
    screenshot?: boolean;
    hotkey?: boolean;
    airplay?: boolean;
    chromecast?: boolean;
    preload?: 'none' | 'metadata' | 'auto';
    volume?: number;
    playbackSpeed?: number[];
    logo?: string;
    apiBackend?: any;
    video: DPlayerVideo;
    danmaku?: DPlayerDanmaku;
    subtitle?: DPlayerSubtitle;
    contextmenu?: Array<{
      text: string;
      link?: string;
      click?: (player: DPlayer) => void;
    }>;
    highlight?: Array<{
      time: number;
      text: string;
    }>;
    mutex?: boolean;
  }

  export interface DPlayerFullScreen {
    request(type?: 'web' | 'browser'): void;
    cancel(type?: 'web' | 'browser'): void;
    isFullScreen(type?: 'web' | 'browser'): boolean;
    toggle(type?: 'web' | 'browser'): void;
  }

  export default class DPlayer {
    constructor(options: DPlayerOptions);

    options: DPlayerOptions;
    container: HTMLElement;
    video: HTMLVideoElement;
    danmaku?: any;
    fullScreen: DPlayerFullScreen;
    paused: boolean;

    play(): Promise<void> | void;
    pause(): void;
    seek(time: number): void;
    toggle(): void;
    on(event: string, callback: (...args: any[]) => void): void;
    off(event: string, callback?: (...args: any[]) => void): void;
    switchVideo(video: DPlayerVideo, danmaku?: DPlayerDanmaku): void;
    destroy(): void;
    speed(rate: number): void;
    volume(percentage: number, nonotice?: boolean, nosave?: boolean): void;
    notice(text: string, time?: number, opacity?: number): void;
    resize(): void;
  }
}
