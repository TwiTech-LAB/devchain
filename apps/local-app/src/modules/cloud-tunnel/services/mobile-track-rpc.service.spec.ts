import { Test } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { STORAGE_SERVICE } from '../../storage/interfaces/storage.interface';
import { ProjectWriteGate } from '../../storage/write-gate/project-write-gate';
import { TracksService } from '../../tracks/tracks.service';
import { MobileTrackRpcService } from './mobile-track-rpc.service';

// Capacity is per adapter. Holding the downstream writes open avoids hundreds of Git checkouts.
it('refuses overflow before starting work and evicts only settled operations', async () => {
  const projectId = randomUUID();
  const ctx = { senderKid: 'phone' };
  const writes = Array.from({ length: 501 }, (_, i) => ({
    projectId,
    operationId: randomUUID(),
    name: 'Feature ' + i,
  }));
  let finish!: () => void;
  const slow = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let settleOne!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    settleOne = resolve;
  });
  const create = jest.fn(async (_id: string, { name }: { name: string }) => {
    await (name === writes[1].name ? firstDone : slow);
    return { id: randomUUID(), name, baseBranch: 'main' };
  });
  const moduleRef = await Test.createTestingModule({
    providers: [
      MobileTrackRpcService,
      ProjectWriteGate,
      { provide: STORAGE_SERVICE, useValue: { getProject: async () => ({ id: projectId }) } },
      { provide: TracksService, useValue: { create } },
    ],
  }).compile();
  try {
    const rpc = moduleRef.get(MobileTrackRpcService);
    const start = (input: (typeof writes)[number]) => rpc.start('create', input, ctx);
    await Promise.all(writes.slice(0, 500).map(start));
    await expect(start(writes[500])).rejects.toMatchObject({ code: 'TRACK_OPERATION_BUSY' });
    await expect(start(writes[0])).resolves.toEqual({ operationId: writes[0].operationId });
    expect(create).toHaveBeenCalledTimes(500);

    settleOne();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(start(writes[500])).resolves.toEqual({ operationId: writes[500].operationId });
    await expect(rpc.operation(writes[1], ctx)).rejects.toMatchObject({ code: 'not_found' });
    await expect(rpc.operation(writes[0], ctx)).resolves.toMatchObject({ status: 'pending' });
    expect(create).toHaveBeenCalledTimes(501);
  } finally {
    settleOne();
    finish();
    await moduleRef.close();
  }
});
