/** Keep the original command visible to desktop command policies and append a completion probe. */
export function buildCompletionCommand(command: string, windows: boolean, marker: string): string {
  if (!/^RTDONE_[a-f0-9]{32}$/.test(marker)) throw new Error('Invalid command marker.');
  const split = Math.floor(marker.length / 2);
  const first = marker.slice(0, split);
  const second = marker.slice(split);
  // Splitting the marker prevents terminal input echo from looking like completion.
  // A single shell line avoids sending extra input to an interactive program.
  if (windows) return `${command} & powershell.exe -NoProfile -NonInteractive -Command "Write-Output ('${first}' + '${second}')"`;
  // A trailing unquoted shell operator already separates the next command:
  // `program &; printf` is invalid, whereas `program & printf` is valid.
  let quote = '';
  let escaped = false;
  let trailingOperator = false;
  for (const character of command.trimEnd()) {
    if (escaped) { escaped = false; trailingOperator = false; continue; }
    if (character === '\\' && quote !== "'") { escaped = true; trailingOperator = false; continue; }
    if (quote) { if (character === quote) quote = ''; trailingOperator = false; continue; }
    if (character === "'" || character === '"') { quote = character; trailingOperator = false; continue; }
    if (!/\s/.test(character)) trailingOperator = character === '&' || character === ';';
  }
  const separator = trailingOperator && !/[;&]{2}\s*$/.test(command) ? ' ' : '; ';
  return `${command}${separator}printf '\\n%s%s\\n' '${first}' '${second}'`;
}

export function findCommandCompletion(output: string, marker: string): string | undefined {
  const position = output.indexOf(`\n${marker}\n`);
  return position < 0 ? undefined : output.slice(0, position);
}

/** The desktop rejects blocked commands before the shell can print the completion marker. */
export function hasDesktopCommandBlock(output: string): boolean {
  return /(?:^|\n)● This command is blocked(?: \([^\n]*\))?\n/i.test(output);
}
