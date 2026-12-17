import { SetMetadata } from '@nestjs/common';
import type { ZodTypeAny } from 'zod';

export type ApiEffect = 'read' | 'write' | 'destructive';

export interface ApiContractInput {
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, unknown>;
}

export interface ApiContractSpec {
  id: string;
  summary: string;
  description?: string;
  effect: ApiEffect | ((input: ApiContractInput) => ApiEffect);
  routing: 'home' | 'project' | 'instance';
  projectParam?: string;
  homeOfflineVm?: true;
  query?: ZodTypeAny;
  body?: ZodTypeAny;
  headers?: Record<string, ZodTypeAny>;
  secrets?: {
    response?: string[];
    request?: string[];
    /**
     * The refusal message for a `request` path, keyed by that path. The default message sends
     * the person to the UI, so give one for each refused field that the UI cannot set.
     */
    requestGuidance?: Record<string, string>;
  };
  /**
   * Set to true for operations that create, change or remove a stored credential or login,
   * or exclude the route from the catalog. Route guards do not set this field.
   */
  localOnly?: boolean;
}

export interface ApiExclusion {
  reason: 'machine' | 'secret' | 'human-only' | 'non-json' | 'presentation';
  note: string;
}

export type ApiRouteDeclaration =
  | { classification: 'contract'; contract: ApiContractSpec }
  | { classification: 'excluded'; exclusion: ApiExclusion };

export const API_ROUTE_DECLARATION = Symbol('api-route-declaration');

export function ApiContract(spec: ApiContractSpec): MethodDecorator {
  return SetMetadata<typeof API_ROUTE_DECLARATION, ApiRouteDeclaration>(API_ROUTE_DECLARATION, {
    classification: 'contract',
    contract: spec,
  });
}

export function ApiExcluded(exclusion: ApiExclusion): ClassDecorator & MethodDecorator {
  return SetMetadata<typeof API_ROUTE_DECLARATION, ApiRouteDeclaration>(API_ROUTE_DECLARATION, {
    classification: 'excluded',
    exclusion,
  });
}
