/** Rolling frame-time statistics for the office's performance panel (ARCHITECTURE.md §10.4). */
export class FrameStats {
  private readonly samples: number[] = [];
  constructor(private readonly capacity = 240) {}

  push(frameMs: number): void {
    if (!Number.isFinite(frameMs) || frameMs <= 0) return;
    this.samples.push(frameMs);
    if (this.samples.length > this.capacity) this.samples.shift();
  }

  reset(): void {
    this.samples.length = 0;
  }

  /** Average frames per second and 95th-percentile frame time over the window. */
  snapshot(): { fps: number; frameMsP95: number; samples: number } {
    const n = this.samples.length;
    if (n === 0) return { fps: 0, frameMsP95: 0, samples: 0 };
    const mean = this.samples.reduce((a, b) => a + b, 0) / n;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0;
    return { fps: round(1000 / mean), frameMsP95: round(p95), samples: n };
  }
}

const round = (v: number) => Math.round(v * 10) / 10;

export interface AssetTiming {
  name: string;
  bytes: number;
  fetchMs: number;
  parseMs: number;
}

export interface OfficePerf {
  fps: number;
  frameMsP95: number;
  samples: number;
  drawCalls: number;
  triangles: number;
  pixelRatio: number;
  /** Time from starting to load until the first frame was drawn. */
  readyMs: number;
  assets: AssetTiming[];
  instancedGroups: number;
  continuous: boolean;
}
