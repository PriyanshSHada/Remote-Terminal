export type ControlPosition = { x: number; y: number };
export const DEFAULT_CONTROL_POSITIONS = {
  up: { x: 10, y: 69 }, left: { x: 5, y: 82 }, down: { x: 10, y: 82 }, right: { x: 15, y: 82 },
  escape: { x: 10, y: 92 }, trackpad: { x: 88, y: 60 }, mouseLeft: { x: 76, y: 79 },
  mouseRight: { x: 82, y: 79 }, scrollUp: { x: 88, y: 79 }, scrollDown: { x: 94, y: 79 },
  keyboard: { x: 87, y: 92 }
} satisfies Record<string, ControlPosition>;
export type ControlId = keyof typeof DEFAULT_CONTROL_POSITIONS;
export type ControlLayout = Record<ControlId, ControlPosition>;

export function readControlLayout(raw: string | null): ControlLayout {
  let saved: Record<string, unknown> = {};
  try { const parsed: unknown = raw ? JSON.parse(raw) : {}; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed as Record<string, unknown>; } catch { /* Keep defaults for invalid storage. */ }
  return Object.fromEntries(Object.entries(DEFAULT_CONTROL_POSITIONS).map(([id, fallback]) => {
    const point = saved[id] as Partial<ControlPosition> | undefined;
    const valid = point && typeof point.x === 'number' && Number.isFinite(point.x) && point.x >= 0 && point.x <= 100 && typeof point.y === 'number' && Number.isFinite(point.y) && point.y >= 0 && point.y <= 100;
    return [id, valid ? { x: point.x, y: point.y } : { ...fallback }];
  })) as ControlLayout;
}

export function moveControl(clientX: number, clientY: number, bounds: { left: number; top: number; width: number; height: number }, size: { width: number; height: number }): ControlPosition | undefined {
  if (![clientX, clientY, bounds.left, bounds.top, bounds.width, bounds.height, size.width, size.height].every(Number.isFinite) || bounds.width <= 0 || bounds.height <= 0 || size.width < 0 || size.height < 0) return undefined;
  const halfX = Math.min(.5, size.width / bounds.width / 2);
  const halfY = Math.min(.5, size.height / bounds.height / 2);
  return { x: Math.max(halfX, Math.min(1 - halfX, (clientX - bounds.left) / bounds.width)) * 100, y: Math.max(halfY, Math.min(1 - halfY, (clientY - bounds.top) / bounds.height)) * 100 };
}

export function readMouseSensitivity(raw: string | null): number {
  if (raw === null || raw.trim() === '') return 100;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 25 && value <= 250 ? value : 100;
}

export function moveTrackpadPointer(point: ControlPosition, deltaX: number, deltaY: number, width: number, height: number, sensitivity: number): ControlPosition | undefined {
  if (![point.x, point.y, deltaX, deltaY, width, height, sensitivity].every(Number.isFinite) || width <= 0 || height <= 0 || sensitivity < 25 || sensitivity > 250) return undefined;
  const scale = sensitivity / 100;
  return { x: Math.max(0, Math.min(1, point.x + deltaX / width * scale)), y: Math.max(0, Math.min(1, point.y + deltaY / height * scale)) };
}
