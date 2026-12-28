/**
 * Neural-network links between nearby nodes: each node connects to its closest neighbours
 * within a radius. A spatial hash keeps this linear in the node count.
 */
export function buildLinks(
  positions: Float32Array,
  radius: number,
  maxLinksPerNode: number,
): Uint32Array {
  const count = positions.length / 3;
  const cell = radius;
  const key = (x: number, y: number, z: number) =>
    `${String(Math.floor(x / cell))},${String(Math.floor(y / cell))},${String(Math.floor(z / cell))}`;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const k = key(positions[i * 3] ?? 0, positions[i * 3 + 1] ?? 0, positions[i * 3 + 2] ?? 0);
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  }

  const r2 = radius * radius;
  const seen = new Set<number>();
  const links: number[] = [];
  const candidates: { j: number; d2: number }[] = [];
  for (let i = 0; i < count; i++) {
    const x = positions[i * 3] ?? 0;
    const y = positions[i * 3 + 1] ?? 0;
    const z = positions[i * 3 + 2] ?? 0;
    const cx = Math.floor(x / cell);
    const cy = Math.floor(y / cell);
    const cz = Math.floor(z / cell);
    candidates.length = 0;
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(`${String(cx + dx)},${String(cy + dy)},${String(cz + dz)}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j === i) continue;
            const ex = (positions[j * 3] ?? 0) - x;
            const ey = (positions[j * 3 + 1] ?? 0) - y;
            const ez = (positions[j * 3 + 2] ?? 0) - z;
            const d2 = ex * ex + ey * ey + ez * ez;
            if (d2 <= r2) candidates.push({ j, d2 });
          }
        }
    candidates.sort((a, b) => a.d2 - b.d2);
    for (const { j } of candidates.slice(0, maxLinksPerNode)) {
      const a = Math.min(i, j);
      const b = Math.max(i, j);
      const id = a * count + b;
      if (seen.has(id)) continue;
      seen.add(id);
      links.push(a, b);
    }
  }
  return new Uint32Array(links);
}
