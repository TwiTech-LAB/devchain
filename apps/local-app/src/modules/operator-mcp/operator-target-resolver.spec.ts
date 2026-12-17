import { Test } from '@nestjs/testing';
import { StorageError } from '../../common/errors/error-types';
import { STORAGE_SERVICE } from '../storage/interfaces/storage.interface';
import type { RemoteBindingState, RemoteProjectBinding } from '../storage/models/domain.models';
import { OperatorTargetResolver, type OperatorDestination } from './operator-target-resolver';

type ResolveArgs = Parameters<OperatorTargetResolver['resolve']>;
type Row = {
  label: string;
  contract: ResolveArgs[0];
  input: ResolveArgs[1];
  bindingState?: RemoteBindingState;
  fallback?: ResolveArgs[2];
  lookup?: string;
  projectError?: Error;
  expected: OperatorDestination | { code: string } | Error;
};

const home = { kind: 'home' } as const;
const remote = { kind: 'remote', remoteId: 'owner' } as const;
const project = { routing: 'project' } as const;
const instance = { routing: 'instance' } as const;
const fallback = { remoteId: 'owner', peers: [{ remoteId: 'owner', name: 'VM' }] };
const homeReadWithFallback = { routing: 'home', projectParam: 'id', homeOfflineVm: true } as const;
const storageFailure = new StorageError('Project storage is unavailable.');

const rows: Row[] = [
  { label: 'a home operation', contract: { routing: 'home' }, input: {}, expected: home },
  {
    label: 'a target on a home operation',
    contract: { routing: 'home' },
    input: { target: {} },
    expected: { code: 'TARGET_NOT_ALLOWED' },
  },
  {
    label: 'a matching target, path, query and body',
    contract: project,
    input: {
      target: { projectId: 'p', remoteId: 'owner' },
      params: { projectId: 'p' },
      query: { projectId: 'p' },
      body: { projectId: 'p' },
    },
    lookup: 'p',
    bindingState: 'remote',
    expected: remote,
  },
  {
    label: 'a default path parameter during detach',
    contract: project,
    input: { params: { projectId: 'p' } },
    lookup: 'p',
    bindingState: 'detaching',
    expected: remote,
  },
  {
    label: 'a custom path parameter during attach',
    contract: { ...project, projectParam: 'id' },
    input: { params: { id: 'p' } },
    lookup: 'p',
    bindingState: 'attaching',
    expected: home,
  },
  {
    label: 'a query project after a failed bind',
    contract: project,
    input: { query: { projectId: 'p' } },
    lookup: 'p',
    bindingState: 'failed',
    expected: home,
  },
  {
    label: 'a body project without a binding',
    contract: project,
    input: { body: { projectId: 'p' } },
    lookup: 'p',
    expected: home,
  },
  {
    label: 'a project ID alone in an instance target',
    contract: instance,
    input: { target: { projectId: 'p' } },
    lookup: 'p',
    bindingState: 'remote',
    expected: remote,
  },
  {
    label: 'a target that disagrees with the project input',
    contract: project,
    input: { target: { projectId: 'p' }, body: { projectId: 'other' } },
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'conflicting project inputs',
    contract: project,
    input: { params: { projectId: 'p' }, query: { projectId: 'other' } },
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a remote target that disagrees with the binding',
    contract: project,
    input: { target: { projectId: 'p', remoteId: 'other' } },
    lookup: 'p',
    bindingState: 'remote',
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a remote target for a home-owned project',
    contract: project,
    input: { target: { projectId: 'p', remoteId: 'owner' } },
    lookup: 'p',
    bindingState: 'attaching',
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a remote ID without a project',
    contract: project,
    input: { target: { remoteId: 'owner' } },
    expected: remote,
  },
  {
    label: 'an instance remote ID without a project',
    contract: instance,
    input: { target: { remoteId: 'owner' } },
    expected: remote,
  },
  {
    label: 'a project operation without routing input',
    contract: project,
    input: {},
    expected: { code: 'TARGET_REQUIRED' },
  },
  {
    label: 'an instance operation without routing input',
    contract: instance,
    input: {},
    expected: home,
  },
  {
    label: 'an instance call targeting the VM handling the fallback',
    contract: instance,
    input: { target: { remoteId: 'owner' } },
    fallback,
    expected: home,
  },
  {
    label: 'a fallback project call whose project belongs to a downstream VM',
    contract: project,
    input: { params: { projectId: 'p' } },
    lookup: 'p',
    bindingState: 'remote',
    fallback,
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a fallback home read that names another VM before checking the project',
    contract: homeReadWithFallback,
    input: { target: { remoteId: 'other', projectId: 'other-project' }, params: { id: 'p' } },
    fallback,
    expected: { code: 'TARGET_REQUIRED' },
  },
  {
    label: 'a fallback project call naming a project without choosing among several VMs',
    contract: project,
    input: { query: { projectId: 'p' } },
    fallback: { ...fallback, peers: [...fallback.peers, { remoteId: 'other', name: 'Other VM' }] },
    expected: { code: 'TARGET_REQUIRED' },
  },
  {
    label: 'a fallback home read that disagrees with the project path parameter',
    contract: homeReadWithFallback,
    input: { target: { remoteId: 'owner', projectId: 'other-project' }, params: { id: 'p' } },
    fallback,
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a fallback home read whose project belongs to a downstream VM',
    contract: homeReadWithFallback,
    input: { params: { id: 'p' } },
    lookup: 'p',
    bindingState: 'remote',
    fallback,
    expected: { code: 'TARGET_MISMATCH' },
  },
  {
    label: 'a fallback call whose project lookup fails with a storage error',
    contract: instance,
    input: { target: { projectId: 'p' } },
    lookup: 'p',
    fallback,
    projectError: storageFailure,
    expected: storageFailure,
  },
];

// Storage fixtures expose which target checks run and allow the project read to fail independently.
describe('OperatorTargetResolver', () => {
  it.each(rows)(
    'resolves $label',
    async ({ contract, input, bindingState, fallback, lookup, projectError, expected }) => {
      const binding: RemoteProjectBinding | null = bindingState
        ? {
            projectId: 'p',
            remoteId: 'owner',
            state: bindingState,
            hostCursor: null,
            syncError: null,
            syncFailedAt: null,
            createdAt: '',
            updatedAt: '',
          }
        : null;
      const getRemoteProjectBinding = jest.fn().mockResolvedValue(binding);
      const getProject = jest
        .fn()
        .mockRejectedValue(projectError ?? new Error('Unexpected project lookup'));
      const moduleRef = await Test.createTestingModule({
        providers: [
          OperatorTargetResolver,
          { provide: STORAGE_SERVICE, useValue: { getRemoteProjectBinding, getProject } },
        ],
      }).compile();

      try {
        const result = moduleRef.get(OperatorTargetResolver).resolve(contract, input, fallback);
        if (expected instanceof Error) {
          await expect(result).rejects.toBe(expected);
        } else if ('code' in expected) {
          await expect(result).rejects.toMatchObject(expected);
        } else {
          await expect(result).resolves.toEqual(expected);
        }
        if (lookup === undefined) {
          expect(getRemoteProjectBinding).not.toHaveBeenCalled();
        } else {
          expect(getRemoteProjectBinding).toHaveBeenCalledTimes(1);
          expect(getRemoteProjectBinding).toHaveBeenCalledWith(lookup);
        }
        expect(getProject.mock.calls).toEqual(projectError ? [[lookup]] : []);
      } finally {
        await moduleRef.close();
      }
    },
  );
});
