import { Module } from '@nestjs/common';
import { PqrsService } from './pqrs.service';
import { PqrsController } from './pqrs.controller';
import { MovementsModule } from '../movements/movements.module';
import { AuditModule } from '../audit/audit.module';
import { DocumentsModule } from '../documents/documents.module';
import { OcrModule } from '../ocr/ocr.module';

/** M11 (EP-08): devoluciones (PQRS). */
@Module({
  // I81: OcrModule para procesar la «Devolución de clientes» de WO
  imports: [MovementsModule, AuditModule, DocumentsModule, OcrModule],
  controllers: [PqrsController],
  providers: [PqrsService],
  exports: [PqrsService],
})
export class PqrsModule {}
