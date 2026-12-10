import { Module } from '@nestjs/common';
import { AUDIT_WRITE_CONTRACT } from '@shared/contracts/audit-write.contract';
import { AuditWriterService } from './application/audit-writer.service';

@Module({
  providers: [
    AuditWriterService,
    { provide: AUDIT_WRITE_CONTRACT, useExisting: AuditWriterService },
  ],
  exports: [AUDIT_WRITE_CONTRACT, AuditWriterService],
})
export class AuditModule {}
