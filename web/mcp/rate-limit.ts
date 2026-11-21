// Sliding window; a single instance is shared by every client and write tool.
export class RateLimit {
  private hits = new Map<string, number[]>();
  constructor(private limit: number, private windowMs = 60_000, private now = Date.now) {}

  allowed(key = "global"): boolean {
    const now = this.now();
    for (const [k, times] of this.hits) {
      const active = times.filter(t => t > now - this.windowMs);
      if (active.length) this.hits.set(k, active); else this.hits.delete(k);
    }
    const active = this.hits.get(key) ?? [];
    if (active.length >= this.limit) return false;
    // Bound memory even if callers provide many different addresses.
    if (!this.hits.has(key) && this.hits.size >= 10_000) return false;
    return true;
  }

  take(key = "global"): boolean {
    if (!this.allowed(key)) return false;
    const active = this.hits.get(key) ?? [];
    active.push(this.now());
    this.hits.set(key, active);
    return true;
  }
}
