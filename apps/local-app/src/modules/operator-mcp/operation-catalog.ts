import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import { z, type ZodTypeAny } from 'zod';
import type { ApiContractSpec } from '../../common/http/api-contract';
import { ControllerRouteInventory } from '../../common/http/controller-route-inventory';
import { toOperatorJsonSchema } from './operator-json-schema';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
export const PATH_PARAMETER = /:([a-zA-Z0-9_]+)/g;

interface OperationSchema {
  jsonSchema: JsonSchemaType;
  validate: JsonSchemaValidator<unknown>;
}

export interface OperationRouteIdentity {
  id: string;
  method: (typeof METHODS)[number];
  path: string;
}

export interface OperationCatalogEntry
  extends OperationRouteIdentity,
    Omit<ApiContractSpec, 'id' | 'query' | 'body' | 'headers'> {
  domain: string;
  pathParams: string[];
  query?: OperationSchema;
  body?: OperationSchema;
  headers?: OperationSchema;
}

@Injectable()
export class OperationCatalog implements OnApplicationBootstrap {
  private readonly validator = new AjvJsonSchemaValidator();
  private operations = new Map<string, OperationCatalogEntry>();
  private sorted: readonly OperationCatalogEntry[] = [];

  constructor(private readonly inventory: ControllerRouteInventory) {}

  onApplicationBootstrap(): void {
    const operations = new Map<string, OperationCatalogEntry>();
    for (const route of this.inventory.listRoutes()) {
      if (route.classification !== 'contract') continue;

      const { query, body, headers, ...contract } = route.contract;
      if (operations.has(contract.id)) {
        throw new Error(`Duplicate operator operation "${contract.id}"`);
      }
      if (
        contract.homeOfflineVm &&
        (contract.routing !== 'home' || contract.effect !== 'read' || contract.localOnly)
      ) {
        throw new Error(
          `Operator operation "${contract.id}" can set homeOfflineVm only on a home-routed read available to token callers.`,
        );
      }

      const method = METHODS.find((candidate) => candidate === route.method);
      if (!method || /[?*#\\()]/.test(route.path) || route.path.startsWith('//')) {
        throw new Error(
          `Unsupported operator route "${contract.id}": ${route.method} ${route.path}`,
        );
      }

      operations.set(contract.id, {
        ...contract,
        localOnly: contract.localOnly === true,
        domain: contract.id.split('.', 1)[0],
        method,
        path: route.path,
        pathParams: [
          ...new Set(Array.from(route.path.matchAll(PATH_PARAMETER), (match) => match[1])),
        ],
        query: this.compile(contract.id, 'query', query),
        body: this.compile(contract.id, 'body', body),
        headers: headers && this.compile(contract.id, 'headers', z.object(headers)),
      });
    }

    this.operations = operations;
    this.sorted = Array.from(operations.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): OperationCatalogEntry | undefined {
    return this.operations.get(id);
  }

  /** Every operation, sorted by id. The catalog does not change after bootstrap. */
  list(): readonly OperationCatalogEntry[] {
    return this.sorted;
  }

  private compile(id: string, field: string, schema?: ZodTypeAny): OperationSchema | undefined {
    if (!schema) return undefined;
    try {
      const jsonSchema = toOperatorJsonSchema(schema);
      return { jsonSchema, validate: this.validator.getValidator(jsonSchema) };
    } catch (cause) {
      throw new Error(`Cannot build ${field} schema for operator operation "${id}"`, { cause });
    }
  }
}
