export function nowMs(): number {
  return Date.now();
}

export function nowSeconds(): number {
  return Math.floor(nowMs() / 1000);
}

export function secondsAgo(n: number): number {
  return nowSeconds() - n;
}

export function daysAgoSeconds(n: number): number {
  return secondsAgo(n * 24 * 60 * 60);
}
