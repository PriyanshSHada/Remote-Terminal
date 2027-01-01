#!/usr/bin/env python3
"""Input events for an explicitly approved X11 screen-sharing session."""
import ctypes
import ctypes.util
import json
import os
import sys

if os.environ.get('XDG_SESSION_TYPE', '').lower() == 'wayland':
    raise SystemExit('Remote input is not supported on Wayland. Sign in with an X11 session.')
x11 = ctypes.CDLL(ctypes.util.find_library('X11') or 'libX11.so.6')
xtst = ctypes.CDLL(ctypes.util.find_library('Xtst') or 'libXtst.so.6')
x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
x11.XOpenDisplay.restype = ctypes.c_void_p
x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]
x11.XKeysymToKeycode.restype = ctypes.c_ubyte
x11.XStringToKeysym.argtypes = [ctypes.c_char_p]
x11.XStringToKeysym.restype = ctypes.c_ulong
x11.XFlush.argtypes = [ctypes.c_void_p]
x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
xtst.XTestQueryExtension.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int), ctypes.POINTER(ctypes.c_int)]
xtst.XTestQueryExtension.restype = ctypes.c_int
display = x11.XOpenDisplay(None)
if not display:
    raise SystemExit('Cannot open the X11 display.')
event_base, error_base, major, minor = ctypes.c_int(), ctypes.c_int(), ctypes.c_int(), ctypes.c_int()
if not xtst.XTestQueryExtension(display, ctypes.byref(event_base), ctypes.byref(error_base), ctypes.byref(major), ctypes.byref(minor)):
    x11.XCloseDisplay(display)
    raise SystemExit('The X11 XTest extension is not available.')
held = set()
print('READY', flush=True)


def key(name, down):
    symbol = x11.XStringToKeysym(name.encode('ascii'))
    code = x11.XKeysymToKeycode(display, symbol) if symbol else 0
    if not code:
        return False
    xtst.XTestFakeKeyEvent(display, code, int(down), 0)
    return True


def type_char(character):
    # KeySyms for Latin-1 use the Unicode code point directly. X11 maps the
    # symbol to the active layout; Shift is needed for common ASCII symbols.
    if ord(character) < 32 or ord(character) > 126:
        return
    shifted = character.isupper() or character in '~!@#$%^&*()_+{}|:"<>?'
    code = x11.XKeysymToKeycode(display, ord(character))
    if not code:
        return
    if shifted:
        key('Shift_L', True)
    xtst.XTestFakeKeyEvent(display, code, 1, 0)
    xtst.XTestFakeKeyEvent(display, code, 0, 0)
    if shifted:
        key('Shift_L', False)


try:
    for line in sys.stdin:
        try:
            event = json.loads(line)
            kind = event.get('type')
            if kind == 'move':
                xtst.XTestFakeMotionEvent(display, -1, int(event['x']), int(event['y']), 0)
            elif kind in ('down', 'up'):
                button = int(event['button'])
                if button in (1, 2, 3):
                    xtst.XTestFakeButtonEvent(display, button, int(kind == 'down'), 0)
                    (held.add if kind == 'down' else held.discard)(button)
            elif kind == 'scroll':
                button = 4 if int(event['delta']) < 0 else 5
                for _ in range(min(abs(int(event['delta'])), 5)):
                    xtst.XTestFakeButtonEvent(display, button, 1, 0)
                    xtst.XTestFakeButtonEvent(display, button, 0, 0)
            elif kind == 'text':
                for character in event.get('text', '')[:256]:
                    type_char(character)
            elif kind == 'key':
                names = {'Enter': 'Return', 'Backspace': 'BackSpace', 'Tab': 'Tab', 'Escape': 'Escape', 'ArrowUp': 'Up', 'ArrowDown': 'Down', 'ArrowLeft': 'Left', 'ArrowRight': 'Right', 'Delete': 'Delete', 'Home': 'Home', 'End': 'End', 'PageUp': 'Prior', 'PageDown': 'Next'}
                name = names.get(event.get('key'))
                if name:
                    key(name, True)
                    key(name, False)
            elif kind == 'hotkey' and event.get('key') in ('A', 'C', 'V', 'X', 'Z'):
                key('Control_L', True)
                key(event['key'].lower(), True)
                key(event['key'].lower(), False)
                key('Control_L', False)
            x11.XFlush(display)
        except (ValueError, KeyError, TypeError, UnicodeError):
            continue
finally:
    for button in held:
        xtst.XTestFakeButtonEvent(display, button, 0, 0)
    x11.XFlush(display)
    x11.XCloseDisplay(display)
