import { Injectable, RequestMethod, type Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { addLeadingSlash, stripEndSlash } from '@nestjs/common/utils/shared.utils';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { API_ROUTE_DECLARATION, type ApiRouteDeclaration } from './api-contract';

export type ControllerRoute = {
  controller: Type<unknown>;
  handlerName: string;
  method: string;
  path: string;
} & (ApiRouteDeclaration | { classification: 'none' });

@Injectable()
export class ControllerRouteInventory {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  listRoutes(): ControllerRoute[] {
    const routes: ControllerRoute[] = [];

    for (const { metatype } of this.discovery.getControllers()) {
      const controller = metatype as Type<unknown>;
      const controllerPaths = this.reflector.get<string | string[]>(PATH_METADATA, controller);
      const prototype = controller.prototype as Record<string, () => unknown>;

      for (const handlerName of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[handlerName];
        const handlerPaths = this.reflector.get<string | string[] | undefined>(
          PATH_METADATA,
          handler,
        );
        const requestMethod = this.reflector.get<RequestMethod | undefined>(
          METHOD_METADATA,
          handler,
        );
        if (handlerPaths === undefined || requestMethod === undefined) continue;

        const declaration = this.reflector.getAllAndOverride<ApiRouteDeclaration | undefined>(
          API_ROUTE_DECLARATION,
          [handler, controller],
        );

        // Local App declares the full route in its controller and method paths.
        for (const controllerPath of [controllerPaths].flat()) {
          for (const handlerPath of [handlerPaths].flat()) {
            const joined =
              stripEndSlash(addLeadingSlash(controllerPath)) + addLeadingSlash(handlerPath);
            routes.push({
              controller,
              handlerName,
              method: RequestMethod[requestMethod],
              path: stripEndSlash(joined) || '/',
              ...(declaration ?? { classification: 'none' }),
            });
          }
        }
      }
    }

    return routes;
  }
}
