#!/usr/bin/env python3
"""Wayland screen/control bridge using the desktop portal and PipeWire."""
import base64
import json
import os
import sys
import threading
import uuid

import gi
gi.require_version('Gst', '1.0')
from gi.repository import Gio, GLib, Gst

DEST = 'org.freedesktop.portal.Desktop'
PATH = '/org/freedesktop/portal/desktop'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
CAST = 'org.freedesktop.portal.ScreenCast'
REQUEST = 'org.freedesktop.portal.Request'
SESSION = 'org.freedesktop.portal.Session'


def emit(kind, **values):
    print(json.dumps({'type': kind, **values}, separators=(',', ':')), flush=True)


class Portal:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.session = None
        self.node = None
        self.pipeline = None
        self.fd = None
        self.loop = GLib.MainLoop()
        self.closing = False
        self.width = 0
        self.height = 0

    def call(self, iface, method, signature, args):
        return self.bus.call_sync(DEST, PATH, iface, method, GLib.Variant(signature, args), None, Gio.DBusCallFlags.NONE, 30000, None)

    def request(self, iface, method, signature, args, options):
        token = 'rt' + uuid.uuid4().hex
        options['handle_token'] = GLib.Variant('s', token)
        sender = self.bus.get_unique_name().lstrip(':').replace('.', '_')
        expected = '/org/freedesktop/portal/desktop/request/' + sender + '/' + token
        loop = GLib.MainLoop()
        result = {}
        def response(_bus, _sender, _path, _iface, _signal, params):
            result['value'] = params.unpack()
            loop.quit()
        sub = self.bus.signal_subscribe(DEST, REQUEST, 'Response', expected, None, Gio.DBusSignalFlags.NONE, response)
        try:
            reply = self.call(iface, method, signature, (*args, options)).unpack()[0]
            if reply != expected:
                raise RuntimeError('Desktop portal returned an unexpected request handle')
            timeout = GLib.timeout_add_seconds(120, lambda: (loop.quit(), False)[1])
            loop.run()
            GLib.source_remove(timeout)
            if 'value' not in result:
                raise RuntimeError('Desktop permission request timed out')
            code, values = result['value']
            if code:
                raise RuntimeError('Screen sharing permission was denied or cancelled')
            return values
        finally:
            self.bus.signal_unsubscribe(sub)

    def setup(self):
        created = self.request(REMOTE, 'CreateSession', '(a{sv})', (), {'session_handle_token': GLib.Variant('s', 'rt' + uuid.uuid4().hex)})
        self.session = created['session_handle']
        self.bus.signal_subscribe(DEST, SESSION, 'Closed', self.session, None, Gio.DBusSignalFlags.NONE, self.closed)
        self.request(REMOTE, 'SelectDevices', '(oa{sv})', (self.session,), {'types': GLib.Variant('u', 3)})
        self.request(CAST, 'SelectSources', '(oa{sv})', (self.session,), {'types': GLib.Variant('u', 1), 'multiple': GLib.Variant('b', False), 'cursor_mode': GLib.Variant('u', 2)})
        started = self.request(REMOTE, 'Start', '(osa{sv})', (self.session, ''), {})
        if (started.get('devices', 0) & 3) != 3:
            raise RuntimeError('Desktop did not grant both mouse and keyboard control')
        streams = started.get('streams', [])
        if len(streams) != 1:
            raise RuntimeError('No display was selected for screen sharing')
        self.node, props = streams[0]
        size = props.get('logical_size') or props.get('size')
        if not size or len(size) != 2 or min(size) <= 0:
            raise RuntimeError('The desktop did not provide display dimensions')
        self.width, self.height = size
        reply, fds = self.bus.call_with_unix_fd_list_sync(DEST, PATH, CAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})), GLib.VariantType.new('(h)'), Gio.DBusCallFlags.NONE, 30000, None, None)
        self.fd = fds.get(reply.unpack()[0])
        Gst.init(None)
        self.pipeline = Gst.parse_launch('pipewiresrc name=source do-timestamp=true ! videoconvert ! videoscale ! video/x-raw,width=1280,height=720,pixel-aspect-ratio=1/1 ! videorate drop-only=true ! video/x-raw,framerate=5/2 ! jpegenc quality=60 ! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false')
        source = self.pipeline.get_by_name('source')
        source.set_property('fd', self.fd)
        source.set_property('path', str(self.node))
        self.pipeline.get_by_name('sink').connect('new-sample', self.frame)
        gstbus = self.pipeline.get_bus()
        gstbus.add_signal_watch()
        gstbus.connect('message::error', self.gst_error)
        if self.pipeline.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            raise RuntimeError('Could not start the PipeWire screen stream')
        emit('ready', width=self.width, height=self.height)

    def frame(self, sink):
        sample = sink.emit('pull-sample')
        if sample:
            buffer = sample.get_buffer()
            success, data = buffer.map(Gst.MapFlags.READ)
            if success:
                try:
                    if len(data.data) <= 1024 * 1024:
                        emit('frame', data=base64.b64encode(data.data).decode('ascii'))
                finally:
                    buffer.unmap(data)
        return Gst.FlowReturn.OK

    def gst_error(self, _bus, msg):
        error, _debug = msg.parse_error()
        emit('error', message='Screen capture failed: ' + str(error.message))
        self.loop.quit()

    def closed(self, *_args):
        if not self.closing:
            emit('error', message='Screen sharing was stopped on the laptop')
            self.loop.quit()

    def notify(self, method, signature, values):
        self.call(REMOTE, method, signature, (self.session, {}, *values))

    def key(self, keysym, down):
        self.notify('NotifyKeyboardKeysym', '(oa{sv}iu)', (keysym, int(down)))

    def input(self, event):
        try:
            kind = event.get('type')
            if kind == 'move':
                self.notify('NotifyPointerMotionAbsolute', '(oa{sv}udd)', (self.node, float(event['x']), float(event['y'])))
            elif kind in ('down', 'up'):
                self.notify('NotifyPointerButton', '(oa{sv}iu)', ({1: 272, 2: 274, 3: 273}[event['button']], int(kind == 'down')))
            elif kind == 'scroll':
                self.notify('NotifyPointerAxisDiscrete', '(oa{sv}ui)', (0, int(event['delta'])))
            elif kind in ('key', 'hotkey', 'text'):
                special = {'Enter': 0xff0d, 'Backspace': 0xff08, 'Tab': 0xff09, 'Escape': 0xff1b, 'ArrowUp': 0xff52, 'ArrowDown': 0xff54, 'ArrowLeft': 0xff51, 'ArrowRight': 0xff53, 'Delete': 0xffff, 'Home': 0xff50, 'End': 0xff57, 'PageUp': 0xff55, 'PageDown': 0xff56}
                text = event.get('text', '') if kind == 'text' else event.get('key', '')
                keys = [special[text]] if text in special else [ord(c) for c in text]
                if kind == 'hotkey': self.key(0xffe3, True)
                try:
                    for key in keys:
                        self.key(key, True)
                        self.key(key, False)
                finally:
                    if kind == 'hotkey': self.key(0xffe3, False)
        except Exception as error:
            emit('error', message='Remote input failed: ' + str(error)[:300])
            self.loop.quit()
        return False

    def read_input(self):
        for line in sys.stdin:
            try:
                event = json.loads(line)
                GLib.idle_add(self.input, event)
            except (ValueError, TypeError):
                continue
        GLib.idle_add(self.loop.quit)

    def close(self):
        self.closing = True
        if self.pipeline:
            self.pipeline.set_state(Gst.State.NULL)
        if self.session:
            try:
                self.bus.call_sync(DEST, self.session, SESSION, 'Close', GLib.Variant('()', ()), None, Gio.DBusCallFlags.NONE, 3000, None)
            except GLib.Error:
                pass
        if self.fd is not None:
            os.close(self.fd)


def main():
    portal = Portal()
    try:
        portal.setup()
        threading.Thread(target=portal.read_input, daemon=True).start()
        portal.loop.run()
    finally:
        portal.close()


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        emit('error', message=str(error)[:300])
        sys.exit(1)
