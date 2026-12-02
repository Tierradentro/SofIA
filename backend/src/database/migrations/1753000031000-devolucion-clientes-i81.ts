import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * I81: tipo de documento DEVOLUCION_CLIENTES — la «Devolución de clientes»
 * (DMC) de World Office se procesa por OCR para el ingreso de la mercancía
 * devuelta en el módulo de Devoluciones (PQRS).
 */
export class DevolucionClientesI811753000031000 implements MigrationInterface {
  name = 'DevolucionClientesI811753000031000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE document_type_enum ADD VALUE IF NOT EXISTS 'DEVOLUCION_CLIENTES'`,
    );
  }

  public async down(): Promise<void> {
    // Los valores de un enum no se pueden eliminar en PostgreSQL; el valor
    // DEVOLUCION_CLIENTES queda sin uso tras el down (inofensivo).
  }
}
