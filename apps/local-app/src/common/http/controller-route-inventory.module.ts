import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ControllerRouteInventory } from './controller-route-inventory';

@Module({
  imports: [DiscoveryModule],
  providers: [ControllerRouteInventory],
  exports: [ControllerRouteInventory],
})
export class ControllerRouteInventoryModule {}
