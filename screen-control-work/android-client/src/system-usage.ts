export type SystemSample = {
  cpu: number | null;
  memory: number | null;
  disk: number | null;
  download: number | null;
  upload: number | null;
};

/** The desktop sends CPU, RAM, disk, download and upload as positional arguments. */
export function parseSystemSample(report: unknown): SystemSample | undefined {
  if (!Array.isArray(report) || report.length < 5) return undefined;
  const number = (value: unknown, max = Infinity): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
  return {
    cpu: number(report[0], 100), memory: number(report[1], 100), disk: number(report[2], 100),
    download: number(report[3]), upload: number(report[4])
  };
}

export function formatRate(value: number | null): string {
  if (value === null) return 'Not reported';
  const units = ['B/s', 'KiB/s', 'MiB/s', 'GiB/s'];
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++; }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: index ? 1 : 0 })} ${units[index]}`;
}
