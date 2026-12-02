import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

/**
 * I82: ítem de un caso PQRS / devolución. Un caso puede incluir varios
 * productos (todos los del documento «Devolución de clientes» de WO, o
 * varios seleccionados del mismo despacho). Los campos código/marca/
 * descripción son snapshots del producto (trazabilidad, campos M11).
 * El reingreso al inventario se hace por ítem (movimiento
 * REINGRESO_DEVOLUCION por cada producto aceptado).
 */
@Entity('pqrs_case_items')
@Index(['caseId'])
export class PqrsCaseItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'case_id', type: 'uuid' })
  caseId: string;

  @Column({ name: 'product_id', type: 'uuid' })
  productId: string;

  /** Snapshots del producto (trazabilidad, campos M11). */
  @Column({ length: 60 })
  codigo: string;

  @Column({ length: 120, nullable: true })
  marca: string | null;

  @Column({ length: 250 })
  descripcion: string;

  @Column({ type: 'int', default: 1 })
  cantidad: number;

  /** Unidades de este ítem ya aceptadas de vuelta al inventario. */
  @Column({ name: 'cantidad_reingresada', type: 'int', default: 0 })
  cantidadReingresada: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
