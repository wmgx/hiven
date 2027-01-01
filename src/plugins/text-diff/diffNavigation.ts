export function clampDiffHunkIndex(index: number, total: number): number {
  if (total <= 0) return 0
  return Math.max(0, Math.min(Math.floor(index), total - 1))
}

export function moveDiffHunkIndex(index: number, total: number, direction: -1 | 1): number | null {
  if (total <= 0) return null
  const current = clampDiffHunkIndex(index, total)
  return (current + direction + total) % total
}
