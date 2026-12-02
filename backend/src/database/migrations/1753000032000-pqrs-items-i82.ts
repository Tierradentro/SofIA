import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * I82: ítems del caso PQRS (multi-producto). Un caso puede devolver varios
 * productos — todos los del documento «Devolución de clientes» de WO o los
 * seleccionados de un despacho. Los casos existentes quedan con un ítem
 * (sus columnas de producto se conservan como resumen del primer ítem).
 */
export class PqrsItemsI821753000032000 implements MigrationInterface {
  name = 'PqrsItemsI821753000032000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE pqrs_case_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        case_id uuid NOT NULL REFERENCES pqrs_cases(id) ON DELETE CASCADE,
        product_id uuid NOT NULL REFERENCES products(id),
        codigo varchar(60) NOT NULL,
        marca varchar(120),
        descripcion varchar(250) NOT NULL,
        cantidad int NOT NULL DEFAULT 1,
        cantidad_reingresada int NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now(),
        CHECK (cantidad > 0),
        CHECK (cantidad_reingresada >= 0)
      )
    `);
    await queryRunner.query(
      `CREATE INDEX pqrs_case_items_case_idx ON pqrs_case_items (case_id)`,
    );
    // Un ítem por cada caso existente (las columnas del caso quedan como
    // resumen del primer ítem y total del caso)
    await queryRunner.query(`
      INSERT INTO pqrs_case_items
        (case_id, product_id, codigo, marca, descripcion, cantidad, cantidad_reingresada)
      SELECT id, product_id, codigo, marca, descripcion, cantidad, cantidad_reingresada
      FROM pqrs_cases
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS pqrs_case_items`);
  }
}
