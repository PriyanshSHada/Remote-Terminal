const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('server.js', 'utf8');
const start = source.indexOf('function relayInvocation(');
const end = source.indexOf('\nfunction handleRelayCompletion(', start);
const events = [];
const context = {
  process: { env: {} },
  connectionLabel: () => '',
  sendInvocation: (...args) => events.push(['invoke', ...args]),
  sendCompletion: (...args) => events.push(['complete', ...args])
};
vm.runInNewContext(source.slice(start, end) + '\nthis.relay = relayInvocation;', context);
const agent = { ws: 'agent' };
const mobile = { ws: 'mobile' };
const session = { hubs: { terminalHub: { agent, mobile }, filesHub: { agent, mobile }, screenHub: { agent, mobile } } };
function check(sourceConn, hub, method, args, expectedTarget, expectedArgs) {
  events.length = 0;
  context.relay(sourceConn, { target: method, arguments: args, invocationId: '1' }, session, hub);
  assert.equal(events[0][0], 'invoke');
  assert.equal(events[0][2], expectedTarget);
  assert.deepEqual(Array.from(events[0][3]), expectedArgs);
  assert.equal(events[1][0], 'complete');
}
check({ role: 'mobile', ws: 'mobile' }, '/terminalHub', 'SendCommand', ['123', 'ls'], 'OnCommand', ['123', 'ls']);
check({ role: 'agent', ws: 'agent' }, '/terminalHub', 'StreamOutput', ['123', 'hello', null], 'ReceiveOutput', ['hello', null]);
check({ role: 'mobile', ws: 'mobile' }, '/filesHub', 'RequestListDirectory', ['123', 'req', '/'], 'OnListDirectory', ['123', 'req', '/']);
check({ role: 'agent', ws: 'agent' }, '/filesHub', 'ReportDirectoryListing', ['123', 'req', {}], 'DirectoryListResult', ['req', {}]);
check({ role: 'mobile', ws: 'mobile' }, '/terminalHub', 'RequestProgramList', ['123', 'req', 0, 50, false], 'OnListPrograms', ['123', 'req', 0, 50, false]);
check({ role: 'agent', ws: 'agent' }, '/terminalHub', 'ReportProgramList', ['123', 'req', {}], 'ProgramListResult', ['req', {}]);
check({ role: 'mobile', ws: 'mobile' }, '/screenHub', 'SendMouseEvent', [{ type: 'move', x: 0.5, y: 0.25 }], 'OnMouseEvent', [{ type: 'move', x: 0.5, y: 0.25 }]);
check({ role: 'mobile', ws: 'mobile' }, '/screenHub', 'SendKeyboardEvent', [{ type: 'keydown', key: 'a', code: 'KeyA' }], 'OnKeyboardEvent', [{ type: 'keydown', key: 'a', code: 'KeyA' }]);
check({ role: 'agent', ws: 'agent' }, '/screenHub', 'ScreenFrame', ['123', { mimeType: 'image/jpeg', data: [1, 2] }], 'ReceiveScreenFrame', [{ mimeType: 'image/jpeg', data: [1, 2] }]);
console.log('Relay protocol checks passed');

const clearStart = source.indexOf('function clearHubConnection(');
const clearEnd = source.indexOf('\nfunction getPeerConnection(', clearStart);
const cleanupContext = { refreshSessionState: () => {} };
vm.runInNewContext(source.slice(clearStart, clearEnd) + '\nthis.clear = clearHubConnection;', cleanupContext);
assert.doesNotThrow(() => cleanupContext.clear(session, null, 'mobile', mobile));
const boundSession = { hubs: { terminalHub: { mobile } } };
cleanupContext.clear(boundSession, '/terminalHub', 'mobile', mobile);
assert.equal(boundSession.hubs.terminalHub.mobile, null);
console.log('Connection cleanup checks passed');

const handlerStart = source.indexOf('function handleRelayHubInvocation(');
const handlerEnd = source.indexOf('\nfunction handleInvocation(', handlerStart);
const authorizationEvents = [];
const ownedSession = { sessionId: '123', agentId: 'owner', status: 'active' };
const authorizationContext = {
  process: { env: {} },
  sessions: new Map([['123', ownedSession]]),
  mobileTokens: new Map([['phone-token', { sessionId: '456' }]]),
  extractSessionIdFromMessage: () => '123',
  sendCompletion: (...args) => authorizationEvents.push(args),
  setHubConnection: () => { throw new Error('Unauthorized connection was bound'); }
};
vm.runInNewContext(source.slice(handlerStart, handlerEnd) + '\nthis.handle = handleRelayHubInvocation;', authorizationContext);
authorizationContext.handle({ role: 'mobile', token: 'phone-token', ws: 'phone' }, { target: 'BindMobileChannel', invocationId: '1' }, '/screenHub');
authorizationContext.handle({ role: 'agent', agentId: 'other', ws: 'agent' }, { target: 'BindAgentChannel', invocationId: '2' }, '/screenHub');
assert.equal(authorizationEvents.length, 2);
assert.equal(authorizationEvents[0][3], 'Unauthorized session');
assert.equal(authorizationEvents[1][3], 'Unauthorized session');
console.log('Session ownership checks passed');

const scanStart = source.indexOf('function handleMobileScan(');
const scanEnd = source.indexOf('\napp.post("/api/pairing/', scanStart);
const scanContext = { JOIN_PASSWORD: null, verifyPassword: () => false };
vm.runInNewContext(source.slice(scanStart, scanEnd) + '\nthis.scan = handleMobileScan;', scanContext);
function scanStatus(session, body) {
  let status;
  const response = { status(value) { status = value; return this; }, json() { return this; } };
  scanContext.scan({ body }, response, session);
  return status;
}
assert.equal(scanStatus({ status: 'active' }, {}), 403);
assert.equal(scanStatus({ status: 'closed', qrPairingToken: 'secret' }, { qrPairingToken: 'secret' }), 403);
console.log('Pairing authorization checks passed');
