$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RemoteScreenInput {
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion data; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public KEYBDINPUT keyboard; [FieldOffset(0)] public MOUSEINPUT mouse; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort vk; public ushort scan; public uint flags; public uint time; public UIntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint flags; public uint time; public UIntPtr extra; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  public static void Text(string value) {
    foreach (char c in value) {
      INPUT down = new INPUT(); down.type = 1; down.data.keyboard.scan = c; down.data.keyboard.flags = 4;
      INPUT up = down; up.data.keyboard.flags = 6;
      SendInput(2, new INPUT[] { down, up }, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
'@
$keys = @{ Enter=0x0D; Backspace=0x08; Tab=0x09; Escape=0x1B; ArrowUp=0x26; ArrowDown=0x28; ArrowLeft=0x25; ArrowRight=0x27; Delete=0x2E; Home=0x24; End=0x23; PageUp=0x21; PageDown=0x22 }
$held = @{}
[Console]::Out.WriteLine('READY')
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $event = $line | ConvertFrom-Json
    switch ($event.type) {
      'move' { [void][RemoteScreenInput]::SetCursorPos([int]$event.x, [int]$event.y) }
      'down' { $flags = switch ([int]$event.button) { 1 {2} 2 {32} 3 {8} default {0} }; if ($flags) { [RemoteScreenInput]::mouse_event($flags,0,0,0,[UIntPtr]::Zero); $held[[int]$event.button] = $true } }
      'up' { $flags = switch ([int]$event.button) { 1 {4} 2 {64} 3 {16} default {0} }; if ($flags) { [RemoteScreenInput]::mouse_event($flags,0,0,0,[UIntPtr]::Zero); [void]$held.Remove([int]$event.button) } }
      'scroll' { $delta = [Math]::Max(-5,[Math]::Min(5,[int]$event.delta)); [RemoteScreenInput]::mouse_event(0x0800,0,0,(-120 * $delta),[UIntPtr]::Zero) }
      'text' { $text = [string]$event.text; if ($text.Length -gt 256) { $text = $text.Substring(0,256) }; [RemoteScreenInput]::Text($text) }
      'key' { $vk = $keys[[string]$event.key]; if ($vk) { [RemoteScreenInput]::keybd_event($vk,0,0,[UIntPtr]::Zero); [RemoteScreenInput]::keybd_event($vk,0,2,[UIntPtr]::Zero) } }
      'hotkey' { $name = [string]$event.key; if ($name -in @('A','C','V','X','Z')) { $vk = [byte][char]$name; [RemoteScreenInput]::keybd_event(0x11,0,0,[UIntPtr]::Zero); [RemoteScreenInput]::keybd_event($vk,0,0,[UIntPtr]::Zero); [RemoteScreenInput]::keybd_event($vk,0,2,[UIntPtr]::Zero); [RemoteScreenInput]::keybd_event(0x11,0,2,[UIntPtr]::Zero) } }
    }
  } catch { [Console]::Error.WriteLine('Input event failed: ' + $_.Exception.Message) }
}
foreach ($button in @($held.Keys)) { $flags = switch ($button) { 1 {4} 2 {64} 3 {16} }; if ($flags) { [RemoteScreenInput]::mouse_event($flags,0,0,0,[UIntPtr]::Zero) } }
