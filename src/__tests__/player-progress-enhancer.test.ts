import {
  attachPlayerProgressEnhancer,
  formatTime,
} from '../lib/player-progress-enhancer';

describe('Player Progress Enhancer', () => {
  describe('formatTime', () => {
    it('formats seconds below 1 minute correctly', () => {
      expect(formatTime(0)).toBe('00:00');
      expect(formatTime(9)).toBe('00:09');
      expect(formatTime(59)).toBe('00:59');
    });

    it('formats minutes and seconds correctly', () => {
      expect(formatTime(60)).toBe('01:00');
      expect(formatTime(75)).toBe('01:15');
      expect(formatTime(599)).toBe('09:59');
      expect(formatTime(3599)).toBe('59:59');
    });

    it('formats hours, minutes and seconds correctly', () => {
      expect(formatTime(3600)).toBe('01:00:00');
      expect(formatTime(3665)).toBe('01:01:05');
      expect(formatTime(7322)).toBe('02:02:02');
    });

    it('handles negative or NaN inputs safely', () => {
      expect(formatTime(-10)).toBe('00:00');
      expect(formatTime(NaN)).toBe('00:00');
    });
  });

  describe('attachPlayerProgressEnhancer', () => {
    it('returns empty destroy if dp is invalid', () => {
      const instance = attachPlayerProgressEnhancer(null);
      expect(instance).toHaveProperty('destroy');
      expect(() => instance.destroy()).not.toThrow();
    });

    it('attaches and cleanly destroys with mock DPlayer', () => {
      const container = document.createElement('div');
      const playedBarWrap = document.createElement('div');
      playedBarWrap.className = 'dplayer-bar-wrap';
      const playedBar = document.createElement('div');
      playedBar.className = 'dplayer-played';
      const playedBarTime = document.createElement('div');
      playedBarTime.className = 'dplayer-bar-time';
      const bar = document.createElement('div');
      bar.className = 'dplayer-bar';

      playedBarWrap.appendChild(bar);
      bar.appendChild(playedBar);
      playedBarWrap.appendChild(playedBarTime);
      container.appendChild(playedBarWrap);

      const mockVideo = document.createElement('video');
      Object.defineProperty(mockVideo, 'duration', {
        value: 100,
        writable: true,
      });
      Object.defineProperty(mockVideo, 'currentTime', {
        value: 20,
        writable: true,
      });

      const seekMock = jest.fn();
      const setPlayedMock = jest.fn();

      const mockDp = {
        container,
        video: mockVideo,
        template: {
          playedBarWrap,
          playedBar,
          playedBarTime,
          ptime: document.createElement('span'),
        },
        bar: {
          set: setPlayedMock,
        },
        timer: {
          enable: jest.fn(),
          disable: jest.fn(),
        },
        seek: seekMock,
        duration: 100,
      };

      const enhancer = attachPlayerProgressEnhancer(mockDp);
      expect(enhancer).toBeDefined();

      // Verify destroy cleans up correctly
      expect(() => enhancer.destroy()).not.toThrow();
    });
  });
});
