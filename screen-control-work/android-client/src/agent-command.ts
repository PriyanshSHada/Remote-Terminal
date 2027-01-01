/** Keep the original command visible to desktop command policies and append a completion probe. */
export function buildCompletionCommand(command: string, windows: boolean, marker: string): string {
  if (!/^RTDONE_[a-f0-9]{32}$/.test(marker)) throw new Error('Invalid command marker.');
  const split = Math.floor(marker.length / 2);
  const first = marker.slice(0, split);
  const second = marker.slice(split);
  // Splitting the marker prevents terminal input echo from looking like completion.
  // A single shell line avoids sending extra input to an interactive program.
  if (windows) return `${command} & powershell.exe -NoProfile -NonInteractive -Command "Write-Output ('${first}' + '${second}')"`;
  return `${command}; printf '\\n%s%s\\n' '${first}' '${second}'`;
}

export function findCommandCompletion(output: string, marker: string): string | undefined {
  const position = output.indexOf(`\n${marker}\n`);
  return position < 0 ? undefined : output.slice(0, position);
}
