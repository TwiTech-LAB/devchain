import assert from 'node:assert/strict';
import test from 'node:test';
import { importSource } from './relay.fixture.mjs';

const { selectVm } = await importSource('vm-routing.ts');

const first = { remoteId: 'vm-a', name: 'First VM' };
const second = { remoteId: 'vm-b', name: 'Second VM' };
const directory = {
  dirVersion: 1,
  vms: [first, second].map((peer) => ({
    ...peer,
    instanceId: `${peer.remoteId}-instance`,
    publicKey: `${peer.remoteId}-key`,
    kid: `${peer.remoteId}-kid`,
  })),
};
const eligible = ['vm-a', 'vm-b'];

function read(args) {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'devchain_operations_read', arguments: args },
  };
}

// Test receiver selection directly so peer eligibility can vary independently of the relay.
for (const [scenario, message, ids, expected] of [
  ['explicit target', read({ target: { remoteId: 'vm-b' } }), eligible, second],
  ['result owner', read({ resultId: 'vm-b:result' }), eligible, second],
  [
    'agreeing target and owner',
    read({ target: { remoteId: 'vm-b' }, resultId: 'vm-b:result' }),
    eligible,
    second,
  ],
  ['single eligible VM', read({}), ['vm-a'], first],
  ['discovery', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, eligible, first],
  [
    'catalog tool',
    { ...read({}), params: { name: 'devchain_operations_find' } },
    eligible,
    first,
  ],
]) {
  test(`selects the receiver for ${scenario}`, () => {
    const vm = directory.vms.find(({ remoteId }) => remoteId === expected.remoteId);
    assert.deepEqual(selectVm(message, ids, directory), {
      kind: 'vm',
      vm,
      candidateCount: ids.length,
    });
  });
}

for (const [scenario, args, ids, peers] of [
  ['multiple eligible VMs without a target', {}, eligible, [first, second]],
  ['malformed target', { target: 'vm-b' }, eligible, [first, second]],
  [
    'conflicting target and result owner',
    { target: { remoteId: 'vm-a' }, resultId: 'vm-b:result' },
    eligible,
    [first, second],
  ],
  ['ineligible target', { target: { remoteId: 'vm-b' } }, ['vm-a'], [first]],
  ['ineligible result owner', { resultId: 'vm-b:result' }, ['vm-a'], [first]],
  [
    'eligible target missing its key',
    { target: { remoteId: 'vm-c' } },
    ['vm-a', 'vm-c'],
    [first],
  ],
  ['multiple eligible VMs with one known key', {}, ['vm-a', 'vm-c'], [first]],
]) {
  test(`requires a target for ${scenario}`, () => {
    assert.deepEqual(selectVm(read(args), ids, directory), { kind: 'target-required', peers });
  });
}

test('reports no receiver when the directory or the eligible list is empty', () => {
  const discovery = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.deepEqual(selectVm(discovery, [], directory), { kind: 'unavailable' });
  assert.deepEqual(selectVm(discovery, eligible, null), { kind: 'unavailable' });
});

test('discovery skips tried VMs while a target stays bound to its receiver', () => {
  const discovery = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const tried = new Set(['vm-a']);
  assert.deepEqual(selectVm(discovery, eligible, directory, tried), {
    kind: 'vm',
    vm: directory.vms[1],
    candidateCount: 1,
  });
  for (const args of [{ target: { remoteId: 'vm-a' } }, { resultId: 'vm-a:result' }]) {
    assert.deepEqual(selectVm(read(args), eligible, directory, tried), { kind: 'unavailable' });
  }
});
