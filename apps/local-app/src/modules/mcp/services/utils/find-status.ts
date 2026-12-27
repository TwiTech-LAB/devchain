import type { StatusStorage } from '../../../storage/interfaces/storage.interface';
import type { Status } from '../../../storage/models/domain.models';
import type { McpResponse } from '../../dtos/mcp.dto';

/** The status with this name, or a refusal that lists the statuses of the project. */
export async function findStatusInProject(
  storage: Pick<StatusStorage, 'findStatusByName' | 'listStatuses'>,
  projectId: string,
  statusName: string,
): Promise<{ status: Status } | McpResponse> {
  const status = await storage.findStatusByName(projectId, statusName);
  if (status) return { status };
  const { items } = await storage.listStatuses(projectId, { limit: 1000, offset: 0 });
  return {
    success: false,
    error: {
      code: 'STATUS_NOT_FOUND',
      message: `Status "${statusName}" was not found for project.`,
      data: { availableStatuses: items.map(({ id, label }) => ({ id, name: label })) },
    },
  };
}
