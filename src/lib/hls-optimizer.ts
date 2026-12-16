/**
 * 预加载 HLS 资源
 */
export async function preloadHlsResource(
  url: string,
  timeout = 5000
): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    const response = await fetch(url, {
      method: 'HEAD',
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0.1 Safari/605.1.15',
        Accept: '*/*',
      },
    });

    clearTimeout(timeoutId);
    return response.ok;
  } catch (error) {
    console.warn('HLS 资源预加载失败:', error);
    return false;
  }
}
