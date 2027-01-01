type EscapeState = 'text' | 'escape' | 'escape-intermediate' | 'csi' | 'osc' | 'osc-escape';

export class TerminalOutputSanitizer {
  private state: EscapeState = 'text';
  private previousWasCarriageReturn = false;

  reset(): void {
    this.state = 'text';
    this.previousWasCarriageReturn = false;
  }

  write(chunk: string): string {
    let text = '';

    for (const character of chunk) {
      const code = character.codePointAt(0)!;

      if (this.state === 'escape') {
        if (character === '[') this.state = 'csi';
        else if (character === ']') this.state = 'osc';
        else if (code >= 0x20 && code <= 0x2f) this.state = 'escape-intermediate';
        else this.state = 'text';
        continue;
      }

      if (this.state === 'escape-intermediate') {
        if (code >= 0x30 && code <= 0x7e) this.state = 'text';
        continue;
      }

      if (this.state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) this.state = 'text';
        continue;
      }

      if (this.state === 'osc') {
        if (character === '\u0007') this.state = 'text';
        else if (character === '\u001b') this.state = 'osc-escape';
        continue;
      }

      if (this.state === 'osc-escape') {
        this.state = character === '\\' ? 'text' : 'osc';
        continue;
      }

      if (character === '\u001b') {
        this.previousWasCarriageReturn = false;
        this.state = 'escape';
      } else if (character === '\r') {
        text += '\n';
        this.previousWasCarriageReturn = true;
      } else if (character === '\n') {
        if (!this.previousWasCarriageReturn) text += '\n';
        this.previousWasCarriageReturn = false;
      } else {
        this.previousWasCarriageReturn = false;
        if (character === '\t' || (code >= 0x20 && !(code >= 0x7f && code <= 0x9f))) {
          text += character;
        }
      }
    }

    return text;
  }
}
