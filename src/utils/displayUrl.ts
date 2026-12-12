export function displayUrl(url: string): string {
  try {
    const { origin } = new URL(url);
    if (origin !== 'null') return origin;
  } catch {
    // Invalid endpoints can still contain credentials.
  }
  return '[invalid URL]';
}
