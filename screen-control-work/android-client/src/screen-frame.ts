// Some desktop capture sources emit only when the screen changes. A quiet
// stream does not make the last image unusable, unless input was sent after it.
export function screenFrameState(hasFrame: boolean, frameAt: number, lastActionAt: number): 'missing' | 'waiting' | 'ready' {
  if (!hasFrame) return 'missing';
  if (lastActionAt > 0 && frameAt <= lastActionAt) return 'waiting';
  return 'ready';
}
