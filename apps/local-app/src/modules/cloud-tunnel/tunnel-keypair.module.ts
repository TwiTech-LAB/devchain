import { Module } from '@nestjs/common';
import { TunnelKeypairService } from './services/tunnel-keypair.service';

@Module({
  providers: [TunnelKeypairService],
  exports: [TunnelKeypairService],
})
export class TunnelKeypairModule {}
