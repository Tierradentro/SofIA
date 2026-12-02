import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { existsSync } from 'fs';
import { PqrsCase, PqrsStatus } from './entities/pqrs-case.entity';
import { PqrsCaseItem } from './entities/pqrs-case-item.entity';
import { PqrsSupport, PqrsSupportType } from './entities/pqrs-support.entity';
import { PqrsReason } from './entities/pqrs-reason.entity';
import { Product } from '../products/entities/product.entity';
import { ProductBarcode } from '../products/entities/product-barcode.entity';
import { WarehouseArea, AreaTipo } from '../warehouses/entities/warehouse-area.entity';
import { WarehouseProductLocation } from '../warehouses/entities/warehouse-product-location.entity';
import { Order } from '../orders/entities/order.entity';
import { InboundMatcher } from '../inbound/inbound-matcher';
import { MovementsService } from '../movements/movements.service';
import { MovementType } from '../../common/enums/movement-type.enum';
import { AuditService } from '../audit/audit.service';
import { OcrService } from '../ocr/ocr.service';
import { OcrExtractedData } from '../ocr/ocr-field-parser';
import { User } from '../users/entities/user.entity';
import { DocumentsService, UploadedFilePayload, mimeImagenSegura } from '../documents/documents.service';
import { resolverFacturaCaso, validarReingreso } from './pqrs-helpers';
import { DocumentType } from '../../common/enums/document-type.enum';
import {
  CancelPqrsCaseDto,
  ClosePqrsCaseDto,
  CorrectPqrsCaseDto,
  CreatePqrsCaseDto,
  ReingresoDto,
  RequestCorrectionDto,
  SupportMetaDto,
} from './dto/pqrs.dto';

type Usuario = { id: string; username: string; rol?: string };

const TABLA = 'Casos PQRS';

export interface BusquedaResultado {
  pedidos: { id: string; numero: string; numeroFactura: string | null; clienteId: string; estado: string }[];
  despachos: { id: string; numero: string; clienteId: string; estado: string }[];
  cajas: { boxId: string; dispatchId: string; estado: string }[];
  /**
   * I82: productos que se pueden devolver — los empacados en los despachos
   * encontrados (o del pedido si aún no hay despacho), con su cantidad.
   */
  productos: {
    productId: string;
    codigo: string;
    descripcion: string;
    cantidad: number;
  }[];
}

/**
 * M11 (EP-08): devoluciones (PQRS).
 * - Creación (Operador, HU-043): producto escaneado o seleccionado; búsqueda
 *   de pedido/despacho/caja/factura asociados (HU-044); sin coincidencia,
 *   factura manual (HU-045) u observación obligatoria (CU-007). Motivo
 *   obligatorio del catálogo G01–G40/N01–N18 (HU-047).
 * - Corrección: se solicita (PENDIENTE_CORRECCION) y el Generador corrige y
 *   devuelve a ABIERTA.
 * - Solución (Operador): registra el resultado y cierra (CERRADA), con
 *   soporte opcional de respuesta del proveedor.
 * - Cancelación: Generador, en cualquier punto del flujo.
 * - Reingreso al inventario: manual por el Generador como movimiento
 *   REINGRESO_DEVOLUCION (M11: "el Generador realiza el ajuste manualmente").
 */
@Injectable()
export class PqrsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly movements: MovementsService,
    private readonly audit: AuditService,
    private readonly documents: DocumentsService,
    // I81: OCR para la «Devolución de clientes» (DMC) de World Office
    private readonly ocr: OcrService,
  ) {}

  /** Catálogo de motivos (G01–G40 Garantía, N01–N18 Garantía No Aplica). */
  listReasons() {
    return this.dataSource.getRepository(PqrsReason).find({ order: { codigo: 'ASC' } });
  }

  // ------------------------------------------------------------------
  // HU-044: búsqueda automática por producto, caja, factura o despacho
  // ------------------------------------------------------------------
  async buscar(params: { codigo?: string; boxId?: string; factura?: string; despacho?: string }): Promise<BusquedaResultado> {
    const resultado: BusquedaResultado = { pedidos: [], despachos: [], cajas: [], productos: [] };
    const { codigo, boxId, factura, despacho } = params;

    if (codigo?.trim()) {
      // Producto (en cualquiera de las empresas) → despachos que lo movieron
      const productos = await this.resolverProductos(codigo);
      for (const p of productos) {
        const rows: any[] = await this.dataSource.query(
          `SELECT DISTINCT o.id, o.numero, o.numero_factura AS "numeroFactura", o.cliente_id AS "clienteId", o.estado
           FROM order_items oi
           JOIN orders o ON o.id = oi.order_id
           WHERE oi.product_id = $1`,
          [p.id],
        );
        resultado.pedidos.push(...rows);
        const desp: any[] = await this.dataSource.query(
          `SELECT DISTINCT d.id, d.numero, d.cliente_id AS "clienteId", d.estado
           FROM box_items bi
           JOIN boxes b ON b.id = bi.box_id
           JOIN dispatches d ON d.id = b.dispatch_id
           WHERE bi.product_id = $1`,
          [p.id],
        );
        resultado.despachos.push(...desp);
      }
    }

    if (boxId?.trim()) {
      const cajas: any[] = await this.dataSource.query(
        `SELECT box_id AS "boxId", dispatch_id AS "dispatchId", estado FROM boxes WHERE box_id = $1`,
        [boxId.trim().toUpperCase()],
      );
      resultado.cajas.push(...cajas);
      for (const c of cajas) {
        const d: any[] = await this.dataSource.query(
          `SELECT id, numero, cliente_id AS "clienteId", estado FROM dispatches WHERE id = $1`,
          [c.dispatchId],
        );
        resultado.despachos.push(...d);
      }
    }

    if (factura?.trim()) {
      // I81: con la factura se recupera toda la cadena — pedido, despachos
      // y cajas. La comparación ignora espacios ("FEIR 10302" = "FEIR10302",
      // formato en que WO imprime el número en la DMC).
      const clave = factura.trim().toUpperCase().replace(/\s+/g, '');
      const rows: any[] = await this.dataSource.query(
        `SELECT id, numero, numero_factura AS "numeroFactura", cliente_id AS "clienteId", estado
         FROM orders WHERE REPLACE(UPPER(numero_factura), ' ', '') = $1`,
        [clave],
      );
      resultado.pedidos.push(...rows);
      if (rows.length) {
        const ids = rows.map((r) => r.id);
        const desp: any[] = await this.dataSource.query(
          `SELECT DISTINCT d.id, d.numero, d.cliente_id AS "clienteId", d.estado
           FROM dispatch_orders do2
           JOIN dispatches d ON d.id = do2.dispatch_id
           WHERE do2.order_id = ANY($1)`,
          [ids],
        );
        resultado.despachos.push(...desp);
        for (const d of desp) {
          const cajas: any[] = await this.dataSource.query(
            `SELECT box_id AS "boxId", dispatch_id AS "dispatchId", estado FROM boxes WHERE dispatch_id = $1`,
            [d.id],
          );
          resultado.cajas.push(...cajas);
        }
      }
    }

    if (despacho?.trim()) {
      const rows: any[] = await this.dataSource.query(
        `SELECT id, numero, cliente_id AS "clienteId", estado FROM dispatches WHERE numero = $1`,
        [despacho.trim().toUpperCase()],
      );
      resultado.despachos.push(...rows);
      for (const d of rows) {
        const cajas: any[] = await this.dataSource.query(
          `SELECT box_id AS "boxId", dispatch_id AS "dispatchId", estado FROM boxes WHERE dispatch_id = $1`,
          [d.id],
        );
        resultado.cajas.push(...cajas);
      }
    }

    // De-duplicar
    resultado.pedidos = [...new Map(resultado.pedidos.map((p) => [p.id, p])).values()];
    resultado.despachos = [...new Map(resultado.despachos.map((d) => [d.id, d])).values()];
    resultado.cajas = [...new Map(resultado.cajas.map((c) => [c.boxId, c])).values()];

    // I82: productos devolvibles — los empacados en los despachos
    // encontrados; sin despacho, los del pedido (puede estar sin despachar).
    if (resultado.despachos.length) {
      const ids = resultado.despachos.map((d) => d.id);
      resultado.productos = await this.dataSource.query(
        `SELECT bi.product_id AS "productId", bi.codigo, MAX(p.descripcion) AS descripcion,
                SUM(bi.cantidad)::int AS cantidad
         FROM box_items bi
         JOIN boxes b ON b.id = bi.box_id
         JOIN products p ON p.id = bi.product_id
         WHERE b.dispatch_id = ANY($1)
         GROUP BY bi.product_id, bi.codigo
         ORDER BY bi.codigo`,
        [ids],
      );
    } else if (resultado.pedidos.length) {
      const ids = resultado.pedidos.map((p) => p.id);
      resultado.productos = await this.dataSource.query(
        `SELECT oi.product_id AS "productId", p.codigo, MAX(p.descripcion) AS descripcion,
                SUM(oi.cantidad)::int AS cantidad
         FROM order_items oi
         JOIN products p ON p.id = oi.product_id
         WHERE oi.order_id = ANY($1)
         GROUP BY oi.product_id, p.codigo
         ORDER BY p.codigo`,
        [ids],
      );
    }
    return resultado;
  }

  // ------------------------------------------------------------------
  // I81: ingreso con documento «Devolución de clientes» (DMC) de WO
  // ------------------------------------------------------------------
  /**
   * Procesa la DMC generada por World Office: OCR → productos devueltos
   * cruzados con el catálogo (por descripción estricta, la DMC no trae
   * referencia), cliente por NIT/nombre y, con la factura aplicada, la
   * cadena pedido → despachos → cajas (misma búsqueda del modo manual).
   */
  async procesarDocumentoWo(file: UploadedFilePayload, user: Usuario) {
    if (!file) throw new BadRequestException('Archivo requerido');
    const proc = await this.ocr.process(DocumentType.DEVOLUCION_CLIENTES, file, user);
    const d = (proc.datosExtraidos ?? {}) as OcrExtractedData;

    // Cruce de ítems contra el catálogo (todas las empresas)
    const productos = await this.dataSource.getRepository(Product).find();
    const barcodes = await this.dataSource.getRepository(ProductBarcode).find();
    const map = new Map<string, string>();
    for (const b of barcodes) map.set(b.barcode.trim().toUpperCase(), b.productId);
    const matcher = new InboundMatcher(productos, map);
    const empresas = new Map<string, string>();
    const filasEmpresas: any[] = await this.dataSource.query(
      `SELECT id, nombre FROM companies`,
    );
    for (const e of filasEmpresas) empresas.set(e.id, e.nombre);
    const items = (d.items ?? []).map((i) => {
      // La DMC no trae referencia: cruce por descripción estricta (las
      // familias WO difieren solo en la medida — «(STD)», «(0.50)»…)
      const m = matcher.matchPorDescripcionEstricta(i.descripcion);
      return {
        descripcion: i.descripcion,
        cantidad: i.cantidad,
        valorUnitario: i.valorUnitario ?? null,
        valorTotal: i.valorTotal ?? null,
        producto: m.producto
          ? {
              id: m.producto.id,
              codigo: m.producto.codigo,
              descripcion: m.producto.descripcion,
              marca: m.producto.marca ?? null,
              empresaNombre: empresas.get(m.producto.empresaId) ?? null,
            }
          : null,
        criterio: m.criterio,
      };
    });

    // Cliente: por NIT (con y sin dígito de verificación), luego por nombre
    let cliente: { id: string; nombre: string; identificacion: string | null } | null = null;
    const nitDigitos = (d.nit ?? '').replace(/\D/g, '');
    if (nitDigitos.length >= 5) {
      const nits = [nitDigitos];
      if (nitDigitos.length > 5) nits.push(nitDigitos.slice(0, -1));
      const rows: any[] = await this.dataSource.query(
        `SELECT id, nombre, identificacion FROM clients
         WHERE REGEXP_REPLACE(COALESCE(identificacion, ''), '[^0-9]', '', 'g') = ANY($1)`,
        [nits],
      );
      cliente = rows[0] ?? null;
    }
    if (!cliente && d.cliente?.trim()) {
      const nombre = d.cliente.trim();
      const exactos: any[] = await this.dataSource.query(
        `SELECT id, nombre, identificacion FROM clients WHERE UPPER(nombre) = UPPER($1)`,
        [nombre],
      );
      if (exactos.length) {
        cliente = exactos[0];
      } else {
        const parciales: any[] = await this.dataSource.query(
          `SELECT id, nombre, identificacion FROM clients WHERE nombre ILIKE $1`,
          [`%${nombre}%`],
        );
        if (parciales.length === 1) cliente = parciales[0];
      }
    }

    // Con la factura aplicada se recupera pedido, despachos y cajas
    const asociacion: BusquedaResultado = d.facturaAplicada
      ? await this.buscar({ factura: d.facturaAplicada })
      : { pedidos: [], despachos: [], cajas: [], productos: [] };

    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_DOCUMENTO_WO',
      tabla: TABLA,
      registroId: proc.id,
      valorNuevo: {
        documento: d.numeroFactura ?? null,
        factura: d.facturaAplicada ?? null,
        items: items.length,
        cruzados: items.filter((i) => i.producto).length,
        clienteId: cliente?.id ?? null,
      },
    });

    return {
      ocrDocumentId: proc.id,
      documento: d.numeroFactura ?? null,
      factura: d.facturaAplicada ?? null,
      fecha: d.fecha ?? null,
      clienteTexto: d.cliente ?? null,
      cliente,
      total: d.total ?? null,
      items,
      asociacion,
    };
  }

  // ------------------------------------------------------------------
  // HU-043 / CU-006 / CU-007: crear caso (Operador) → ABIERTA
  // ------------------------------------------------------------------
  async create(dto: CreatePqrsCaseDto, user: Usuario) {
    const cliente = await this.dataSource
      .getRepository('clients')
      .findOne({ where: { id: dto.clienteId } });
    if (!cliente) throw new NotFoundException('Cliente no encontrado');

    // I82: uno o varios productos por caso. El atajo codigo+cantidad sigue
    // sirviendo para el caso de un solo ítem.
    const itemsEntrada: { codigo: string; cantidad: number }[] = dto.items?.length
      ? dto.items.map((i) => ({ codigo: i.codigo, cantidad: i.cantidad ?? 1 }))
      : dto.codigo
        ? [{ codigo: dto.codigo, cantidad: dto.cantidad ?? 1 }]
        : [];
    if (!itemsEntrada.length) {
      throw new BadRequestException(
        'El caso debe incluir al menos un producto (items o código)',
      );
    }
    // Un mismo producto aparece una sola vez (las cantidades se acumulan)
    const agrupados = new Map<string, number>();
    for (const i of itemsEntrada) {
      const clave = i.codigo.trim().toUpperCase();
      agrupados.set(clave, (agrupados.get(clave) ?? 0) + i.cantidad);
    }
    // Resolver cada producto del caso
    const productosCaso: { producto: Product; cantidad: number }[] = [];
    for (const [codigo, cantidad] of agrupados) {
      const producto = await this.resolverProductoUnico(codigo);
      if (!producto) {
        throw new NotFoundException(
          `El código ${codigo} no corresponde a ningún producto registrado`,
        );
      }
      productosCaso.push({ producto, cantidad });
    }
    const producto = productosCaso[0].producto;

    const motivo = await this.dataSource
      .getRepository(PqrsReason)
      .findOne({ where: { codigo: dto.motivoCodigo.trim().toUpperCase() } });
    if (!motivo) {
      throw new BadRequestException(`Motivo ${dto.motivoCodigo} no existe en el catálogo`);
    }

    // Validar asociaciones confirmadas por el Operador
    let order: Order | null = null;
    if (dto.orderId) {
      order = await this.dataSource
        .getRepository(Order)
        .findOne({ where: { id: dto.orderId } });
      if (!order) throw new NotFoundException('Pedido no encontrado');
      for (const { producto: p } of productosCaso) {
        const enPedido = await this.dataSource.query(
          `SELECT 1 FROM order_items WHERE order_id = $1 AND product_id = $2 LIMIT 1`,
          [order.id, p.id],
        );
        if (enPedido.length === 0) {
          throw new BadRequestException(`El producto ${p.codigo} no está en el pedido ${order.numero}`);
        }
      }
    }
    if (dto.dispatchId) {
      const d = await this.dataSource
        .getRepository('dispatches')
        .findOne({ where: { id: dto.dispatchId } });
      if (!d) throw new NotFoundException('Despacho no encontrado');
    }

    // Factura: de la asociación o manual (HU-045). Sin ninguna → observación
    // obligatoria (CU-007).
    const { factura, facturaManual } = resolverFacturaCaso({
      facturaDigitada: dto.factura,
      facturaPedido: order?.numeroFactura ?? null,
      observacion: dto.facturaObservacion,
    });

    const cantidadTotal = productosCaso.reduce((a, i) => a + i.cantidad, 0);
    const caso = await this.dataSource.getRepository(PqrsCase).save(
      this.dataSource.getRepository(PqrsCase).create({
        clienteId: dto.clienteId,
        comercialId: dto.comercialId ?? null,
        // Las columnas del caso quedan como resumen: primer ítem + total
        productId: producto.id,
        codigo: producto.codigo,
        marca: producto.marca ?? null,
        descripcion: producto.descripcion,
        cantidad: cantidadTotal,
        factura,
        facturaManual,
        facturaObservacion: dto.facturaObservacion?.trim() || null,
        motivoCodigo: motivo.codigo,
        detalle: dto.detalle?.trim() || null,
        descripcionCaso: dto.descripcionCaso.trim(),
        documento: dto.documento?.trim() || null,
        notas: dto.notas?.trim() || null,
        prioridad: dto.prioridad ?? undefined,
        estado: PqrsStatus.ABIERTA,
        orderId: dto.orderId ?? null,
        dispatchId: dto.dispatchId ?? null,
        boxId: dto.boxId?.trim().toUpperCase() || null,
        createdBy: user.id,
      }),
    );
    // I82: ítems del caso (snapshots del producto)
    const repoItems = this.dataSource.getRepository(PqrsCaseItem);
    for (const { producto: p, cantidad } of productosCaso) {
      await repoItems.save(
        repoItems.create({
          caseId: caso.id,
          productId: p.id,
          codigo: p.codigo,
          marca: p.marca ?? null,
          descripcion: p.descripcion,
          cantidad,
        }),
      );
    }
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_CREADO',
      tabla: TABLA,
      registroId: caso.id,
      valorNuevo: {
        clienteId: caso.clienteId,
        codigo: caso.codigo,
        cantidad: caso.cantidad,
        items: productosCaso.map((i) => ({ codigo: i.producto.codigo, cantidad: i.cantidad })),
        motivo: caso.motivoCodigo,
        factura: caso.factura,
        orderId: caso.orderId,
      },
    });
    return this.get(caso.id);
  }

  // ------------------------------------------------------------------
  // HU-046: soportes fotográficos (recepción) y de respuesta (solución)
  // ------------------------------------------------------------------
  async addSupport(id: string, meta: SupportMetaDto, file: UploadedFilePayload, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado === PqrsStatus.CANCELADA) {
      throw new BadRequestException('No se adjuntan soportes a un caso CANCELADO');
    }
    const tipo = meta.tipo ?? PqrsSupportType.RECEPCION;
    if (tipo === PqrsSupportType.SOLUCION && caso.estado !== PqrsStatus.ABIERTA && caso.estado !== PqrsStatus.CERRADA) {
      throw new BadRequestException('El soporte de solución se adjunta con el caso ABIERTO o CERRADO');
    }
    if (!file) throw new BadRequestException('Archivo requerido');
    // Seguridad (auditoría #3): lista blanca por magic bytes — el tipo que
    // declara quien sube no es confiable (un SVG con <script> roba la sesión)
    if (!mimeImagenSegura(file.buffer)) {
      throw new BadRequestException('El soporte debe ser una imagen PNG, JPEG o WEBP');
    }
    const doc = await this.documents.store('pqrs', DocumentType.SOPORTE_PQRS, file, user.id);
    const soporte = await this.dataSource.getRepository(PqrsSupport).save(
      this.dataSource.getRepository(PqrsSupport).create({
        caseId: id,
        documentId: doc.id,
        tipo,
        observacion: meta.observacion?.trim() || null,
        createdBy: user.id,
      }),
    );
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_SOPORTE_ADJUNTADO',
      tabla: TABLA,
      registroId: id,
      valorNuevo: { soporteId: soporte.id, tipo, nombre: doc.nombreOriginal },
    });
    return soporte;
  }

  /**
   * I25: el Generador (o el Administrador) retira un soporte cargado por
   * error. Solo en casos abiertos (ABIERTA o PENDIENTE_CORRECCION); el
   * retiro elimina el archivo físico y queda en auditoría.
   */
  async removeSupport(supportId: string, user: Usuario) {
    const soporte = await this.dataSource
      .getRepository(PqrsSupport)
      .findOne({ where: { id: supportId } });
    if (!soporte) throw new NotFoundException('Soporte no encontrado');
    const caso = await this.findCase(soporte.caseId);
    if (caso.estado !== PqrsStatus.ABIERTA && caso.estado !== PqrsStatus.PENDIENTE_CORRECCION) {
      throw new BadRequestException(
        `No se pueden retirar soportes de un caso en estado ${caso.estado}`,
      );
    }
    const doc = (await this.dataSource
      .getRepository('documents')
      .findOne({ where: { id: soporte.documentId } })) as any;
    await this.dataSource.getRepository(PqrsSupport).remove(soporte);
    if (doc) await this.documents.removeFile(doc);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_SOPORTE_ELIMINADO',
      tabla: TABLA,
      registroId: caso.id,
      valorAnterior: {
        soporteId: soporte.id,
        tipo: soporte.tipo,
        nombre: doc?.nombreOriginal ?? null,
      },
    });
    return this.get(caso.id);
  }

  /** Descarga de un soporte (imagen almacenada). */
  async getSupportFile(supportId: string) {
    const soporte = await this.dataSource
      .getRepository(PqrsSupport)
      .findOne({ where: { id: supportId } });
    if (!soporte) throw new NotFoundException('Soporte no encontrado');
    const doc = await this.dataSource
      .getRepository('documents')
      .findOne({ where: { id: soporte.documentId } }) as any;
    if (!doc) throw new NotFoundException('Archivo no encontrado');
    const absolutePath = this.documents.absolutePath(doc);
    if (!existsSync(absolutePath)) throw new NotFoundException('Archivo no disponible');
    return { doc, absolutePath };
  }

  // ------------------------------------------------------------------
  // M11 corrección: solicitar (→ PENDIENTE_CORRECCION) y corregir (→ ABIERTA)
  // ------------------------------------------------------------------
  async solicitarCorreccion(id: string, dto: RequestCorrectionDto, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado !== PqrsStatus.ABIERTA) {
      throw new BadRequestException('Solo se solicita corrección de un caso ABIERTO');
    }
    caso.estado = PqrsStatus.PENDIENTE_CORRECCION;
    await this.dataSource.getRepository(PqrsCase).save(caso);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_CORRECCION_SOLICITADA',
      tabla: TABLA,
      registroId: id,
      motivo: dto.motivo,
      valorNuevo: { estado: PqrsStatus.PENDIENTE_CORRECCION },
    });
    return this.get(id);
  }

  /** Generador corrige la información y devuelve el caso a ABIERTA. */
  async corregir(id: string, dto: CorrectPqrsCaseDto, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado !== PqrsStatus.PENDIENTE_CORRECCION) {
      throw new BadRequestException('Solo se corrige un caso PENDIENTE_CORRECCION');
    }
    const anterior: Record<string, any> = {};
    const nuevo: Record<string, any> = {};
    const campos: (keyof CorrectPqrsCaseDto)[] = [
      'comercialId', 'cantidad', 'factura', 'facturaObservacion', 'motivoCodigo',
      'detalle', 'descripcionCaso', 'documento', 'notas', 'prioridad',
    ];
    if (dto.motivoCodigo) {
      const motivo = await this.dataSource
        .getRepository(PqrsReason)
        .findOne({ where: { codigo: dto.motivoCodigo.trim().toUpperCase() } });
      if (!motivo) throw new BadRequestException(`Motivo ${dto.motivoCodigo} no existe en el catálogo`);
    }
    for (const campo of campos) {
      const valor = (dto as any)[campo];
      if (valor !== undefined) {
        anterior[campo] = (caso as any)[campo];
        (caso as any)[campo] = typeof valor === 'string' ? valor.trim() || null : valor;
        nuevo[campo] = (caso as any)[campo];
      }
    }
    // I82: ajuste de cantidades por ítem (casos multi-producto)
    const repoItems = this.dataSource.getRepository(PqrsCaseItem);
    const itemsCaso = await repoItems.find({ where: { caseId: id } });
    if (dto.items?.length) {
      for (const corr of dto.items) {
        const item = itemsCaso.find((i) => i.id === corr.itemId);
        if (!item) {
          throw new BadRequestException('Un ítem de la corrección no pertenece al caso');
        }
        if (corr.cantidad < item.cantidadReingresada) {
          throw new BadRequestException(
            `El ítem ${item.codigo} ya tiene ${item.cantidadReingresada} unidades aceptadas: la cantidad no puede ser menor`,
          );
        }
      }
      for (const corr of dto.items) {
        const item = itemsCaso.find((i) => i.id === corr.itemId)!;
        anterior[`cantidad:${item.codigo}`] = item.cantidad;
        await repoItems.update(item.id, { cantidad: corr.cantidad });
        item.cantidad = corr.cantidad;
        nuevo[`cantidad:${item.codigo}`] = corr.cantidad;
      }
      // El total del caso se recalcula con los ítems
      caso.cantidad = itemsCaso.reduce((a, i) => a + i.cantidad, 0);
    } else if (dto.cantidad !== undefined && itemsCaso.length === 1) {
      // Caso de un solo ítem: la corrección clásica se refleja en el ítem
      const item = itemsCaso[0];
      if (dto.cantidad < item.cantidadReingresada) {
        throw new BadRequestException(
          `La cantidad (${dto.cantidad}) no puede ser menor que lo ya reingresado (${item.cantidadReingresada})`,
        );
      }
      await repoItems.update(item.id, { cantidad: dto.cantidad });
      item.cantidad = dto.cantidad;
    }
    // La cantidad reingresada no puede superar la nueva cantidad
    if (caso.cantidadReingresada > caso.cantidad) {
      throw new BadRequestException(
        `La cantidad (${caso.cantidad}) no puede ser menor que lo ya reingresado (${caso.cantidadReingresada})`,
      );
    }
    caso.estado = PqrsStatus.ABIERTA;
    caso.corregidoPor = user.id;
    await this.dataSource.getRepository(PqrsCase).save(caso);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_CORREGIDO',
      tabla: TABLA,
      registroId: id,
      motivo: dto.motivoCorreccion,
      valorAnterior: anterior,
      valorNuevo: { ...nuevo, estado: PqrsStatus.ABIERTA },
    });
    return this.get(id);
  }

  // ------------------------------------------------------------------
  // M11 Solución: Operador registra el resultado y cierra (→ CERRADA)
  // ------------------------------------------------------------------
  async cerrar(id: string, dto: ClosePqrsCaseDto, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado !== PqrsStatus.ABIERTA) {
      throw new BadRequestException('Solo se cierra un caso ABIERTO');
    }
    caso.solucionCaso = dto.solucionCaso.trim();
    caso.estado = PqrsStatus.CERRADA;
    caso.cerradoPor = user.id;
    caso.cerradaAt = new Date();
    await this.dataSource.getRepository(PqrsCase).save(caso);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_CERRADO',
      tabla: TABLA,
      registroId: id,
      valorNuevo: { estado: PqrsStatus.CERRADA, solucionCaso: caso.solucionCaso },
    });
    return this.get(id);
  }

  // ------------------------------------------------------------------
  // Cancelación (Generador, en cualquier parte del flujo)
  // ------------------------------------------------------------------
  async cancel(id: string, dto: CancelPqrsCaseDto, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado === PqrsStatus.CERRADA || caso.estado === PqrsStatus.CANCELADA) {
      throw new BadRequestException(`No se puede cancelar un caso ${caso.estado}`);
    }
    caso.estado = PqrsStatus.CANCELADA;
    caso.motivoCancelacion = dto.motivo?.trim() || null;
    caso.canceladoAt = new Date();
    await this.dataSource.getRepository(PqrsCase).save(caso);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PQRS_CANCELADO',
      tabla: TABLA,
      registroId: id,
      motivo: dto.motivo,
      valorAnterior: { estado: PqrsStatus.ABIERTA },
    });
    return this.get(id);
  }

  // ------------------------------------------------------------------
  // Reingreso manual al inventario (M11: el Generador realiza el ajuste)
  // Movimiento REINGRESO_DEVOLUCION con trazabilidad al caso (D-01).
  // ------------------------------------------------------------------
  async reingresar(id: string, dto: ReingresoDto, user: Usuario) {
    const caso = await this.findCase(id);
    if (caso.estado === PqrsStatus.CANCELADA) {
      throw new BadRequestException('No se reingresa mercancía de un caso CANCELADO');
    }
    // I82: el reingreso es por ítem del caso. Sin itemId se usa el único
    // ítem pendiente; con varios pendientes hay que indicar el producto.
    const repoItems = this.dataSource.getRepository(PqrsCaseItem);
    const itemsCaso = await repoItems.find({ where: { caseId: id } });
    let item: PqrsCaseItem | null = null;
    if (itemsCaso.length) {
      if (dto.itemId) {
        item = itemsCaso.find((i) => i.id === dto.itemId) ?? null;
        if (!item) throw new BadRequestException('El ítem no pertenece al caso');
      } else {
        const pendientes = itemsCaso.filter(
          (i) => i.cantidad - i.cantidadReingresada > 0,
        );
        if (pendientes.length > 1) {
          throw new BadRequestException(
            'El caso tiene varios productos pendientes: indique cuál se acepta',
          );
        }
        item = pendientes[0] ?? null;
      }
    }
    // Ítem destino del movimiento (caso con ítems) o el resumen del caso
    const productoId = item?.productId ?? caso.productId;
    const codigoItem = item?.codigo ?? caso.codigo;
    const cantidadCaso = item ? item.cantidad : caso.cantidad;
    const reingresadaItem = item ? item.cantidadReingresada : caso.cantidadReingresada;
    const cantidad = dto.cantidad ?? cantidadCaso - reingresadaItem;
    validarReingreso(cantidadCaso, reingresadaItem, cantidad);
    // I42: la mercancía aceptada se ingresa físicamente a una bahía de
    // devoluciones (área activa, con productos y de ese tipo).
    const area = await this.dataSource.getRepository(WarehouseArea).findOne({
      where: { id: dto.areaId },
    });
    if (!area || !area.activo) throw new NotFoundException('Bahía de devoluciones no encontrada');
    if (!area.permiteProductos) {
      throw new BadRequestException('Esta área no almacena productos');
    }
    if (area.tipo !== AreaTipo.BAHIA_DEVOLUCIONES) {
      throw new BadRequestException('La mercancía devuelta solo se acepta en una bahía de devoluciones');
    }
    await this.dataSource.transaction(async (em) => {
      await this.movements.apply(
        {
          productId: productoId,
          tipo: MovementType.REINGRESO_DEVOLUCION,
          cantidadDelta: cantidad,
          docTipo: 'PQRS',
          docId: caso.id,
          usuarioId: user.id,
        },
        em,
      );
      // I42: ubicación física en la bahía de devoluciones. Si el producto ya
      // tiene mercancía devuelta en esa bahía, se acumula; la ubicación
      // oficial se recalcula como en cualquier asignación (mayor cantidad).
      const repoLoc = em.getRepository(WarehouseProductLocation);
      const existente = await repoLoc.findOne({
        where: { productId: productoId, areaId: area.id },
      });
      if (existente) {
        await repoLoc.update(existente.id, { cantidad: existente.cantidad + cantidad });
      } else {
        await repoLoc.save(
          repoLoc.create({
            productId: productoId,
            rackId: null,
            nivel: null,
            areaId: area.id,
            zoneId: null,
            transito: false,
            cantidad,
            esOficial: false,
          } as Partial<WarehouseProductLocation>),
        );
      }
      const todas = await repoLoc.find({ where: { productId: productoId } });
      let max = -1;
      let oficialId: string | null = null;
      for (const t of todas) {
        if (t.cantidad > max) {
          max = t.cantidad;
          oficialId = t.id;
        }
      }
      await repoLoc.update({ productId: productoId }, { esOficial: false });
      if (oficialId) await repoLoc.update(oficialId, { esOficial: true });
      if (item) {
        await em.query(
          `UPDATE pqrs_case_items SET cantidad_reingresada = cantidad_reingresada + $2 WHERE id = $1`,
          [item.id, cantidad],
        );
      }
      await em.query(
        `UPDATE pqrs_cases SET cantidad_reingresada = cantidad_reingresada + $2 WHERE id = $1`,
        [caso.id, cantidad],
      );
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PQRS_REINGRESO',
          tabla: TABLA,
          registroId: id,
          valorNuevo: {
            codigo: codigoItem,
            cantidad,
            notas: dto.notas,
            bahiaId: area.id,
            bahia: area.alias ?? area.tipo,
          },
        },
        em,
      );
    });
    return this.get(id);
  }

  // ------------------------------------------------------------------
  // Consultas (M11: consultar caso; dashboard del cliente muestra sus PQRS)
  // ------------------------------------------------------------------
  async list(filters: { estado?: PqrsStatus; clienteId?: string; comercialId?: string | null }) {
    // I75: un COMERCIAL sin comercial asociado no ve ningún caso
    // (fail-closed; antes el filtro se omitía y los veía todos).
    if (filters.comercialId === null) return [];
    const qb = this.dataSource
      .getRepository(PqrsCase)
      .createQueryBuilder('c')
      .orderBy('c.createdAt', 'DESC');
    if (filters.estado) qb.andWhere('c.estado = :estado', { estado: filters.estado });
    if (filters.clienteId) qb.andWhere('c.clienteId = :clienteId', { clienteId: filters.clienteId });
    // Tablero del comercial (M02): solo casos asociados a su comercial
    if (filters.comercialId) qb.andWhere('c.comercialId = :comercialId', { comercialId: filters.comercialId });
    const casos = await qb.getMany();
    const clientes = await this.dataSource.getRepository('clients').find();
    const mapa = new Map(clientes.map((c: any) => [c.id, c.nombre]));
    // I42: empresa de cada caso (la del producto devuelto)
    const productos = await this.dataSource.query(
      `SELECT p.id, e.nombre AS empresa FROM products p JOIN companies e ON e.id = p.empresa_id`,
    );
    const empresas = new Map(productos.map((p: any) => [p.id, p.empresa]));
    // I82: cuántos productos tiene cada caso (multi-ítem)
    const conteos: any[] = casos.length
      ? await this.dataSource.query(
          `SELECT case_id AS "caseId", COUNT(*)::int AS n FROM pqrs_case_items
           WHERE case_id = ANY($1) GROUP BY case_id`,
          [casos.map((c) => c.id)],
        )
      : [];
    const mapaItems = new Map(conteos.map((r: any) => [r.caseId, r.n]));
    return casos.map((c) => ({
      ...c,
      clienteNombre: mapa.get(c.clienteId) ?? null,
      empresaNombre: empresas.get(c.productId) ?? null,
      itemsCount: mapaItems.get(c.id) ?? 1,
    }));
  }

  async get(id: string, user?: Usuario) {
    const caso = await this.findCase(id);
    // Tablero del comercial (M02): solo casos de su comercial.
    // I75 fail-closed: sin comercial asociado no alcanza ningún caso.
    if (user?.rol === 'COMERCIAL'
        && (!(user as any).comercialId || caso.comercialId !== (user as any).comercialId)) {
      throw new NotFoundException('Caso PQRS no encontrado');
    }
    const cliente = await this.dataSource
      .getRepository('clients')
      .findOne({ where: { id: caso.clienteId } });
    const comercial = caso.comercialId
      ? await this.dataSource.getRepository('comerciales').findOne({ where: { id: caso.comercialId } })
      : null;
    const motivo = await this.dataSource
      .getRepository(PqrsReason)
      .findOne({ where: { codigo: caso.motivoCodigo } });
    const soportes = await this.dataSource
      .getRepository(PqrsSupport)
      .find({ where: { caseId: id }, order: { createdAt: 'ASC' } });
    const docsRepo = this.dataSource.getRepository('documents');
    const soportesDetalle: any[] = [];
    for (const s of soportes) {
      const doc = (await docsRepo.findOne({ where: { id: s.documentId } })) as any;
      soportesDetalle.push({
        ...s,
        nombreOriginal: doc?.nombreOriginal ?? null,
        mime: doc?.mime ?? null,
      });
    }
    let pedido: any = null;
    if (caso.orderId) {
      pedido = await this.dataSource.query(
        `SELECT numero, numero_factura AS "numeroFactura", estado FROM orders WHERE id = $1`,
        [caso.orderId],
      );
      pedido = pedido[0] ?? null;
    }
    let despacho: any = null;
    if (caso.dispatchId) {
      despacho = await this.dataSource.query(
        `SELECT numero, estado FROM dispatches WHERE id = $1`,
        [caso.dispatchId],
      );
      despacho = despacho[0] ?? null;
    }
    // I25: trazabilidad del caso — quién lo creó/recibió y quién lo atendió
    const usersRepo = this.dataSource.getRepository(User);
    const creadoPor = caso.createdBy
      ? await usersRepo.findOne({ where: { id: caso.createdBy } })
      : null;
    const atendidoPor = caso.cerradoPor
      ? await usersRepo.findOne({ where: { id: caso.cerradoPor } })
      : null;
    const publico = (u: User | null) =>
      u ? { id: u.id, username: u.username, nombre: u.nombre, rol: u.rol } : null;
    // I42: la empresa de la devolución es la del producto del caso.
    let empresa: { id: string; nombre: string } | null = null;
    if (caso.productId) {
      const filas = await this.dataSource.query(
        `SELECT e.id, e.nombre FROM products p JOIN companies e ON e.id = p.empresa_id WHERE p.id = $1`,
        [caso.productId],
      );
      empresa = filas[0] ?? null;
    }
    // I82: ítems del caso (multi-producto) con su empresa
    const items = await this.dataSource.getRepository(PqrsCaseItem).find({
      where: { caseId: id },
      order: { createdAt: 'ASC' },
    });
    const itemsDetalle: any[] = [];
    for (const it of items) {
      const fila = await this.dataSource.query(
        `SELECT e.id, e.nombre FROM products p JOIN companies e ON e.id = p.empresa_id WHERE p.id = $1`,
        [it.productId],
      );
      itemsDetalle.push({ ...it, empresa: fila[0] ?? null });
    }
    return {
      ...caso,
      cliente,
      comercial,
      motivo,
      soportes: soportesDetalle,
      pedido,
      despacho,
      empresa,
      items: itemsDetalle,
      trazabilidad: { creadoPor: publico(creadoPor), atendidoPor: publico(atendidoPor) },
    };
  }

  // ------------------------------------------------------------------
  // Helpers privados
  // ------------------------------------------------------------------
  private async findCase(id: string): Promise<PqrsCase> {
    const caso = await this.dataSource.getRepository(PqrsCase).findOne({ where: { id } });
    if (!caso) throw new NotFoundException('Caso PQRS no encontrado');
    return caso;
  }

  /** Producto(s) que coinciden con el código en cualquiera de las empresas. */
  private async resolverProductos(codigo: string): Promise<Product[]> {
    const productos = await this.dataSource.getRepository(Product).find();
    const barcodes = await this.dataSource.getRepository(ProductBarcode).find();
    const map = new Map<string, string>();
    for (const b of barcodes) map.set(b.barcode.trim().toUpperCase(), b.productId);
    const matcher = new InboundMatcher(productos, map);
    const { producto } = matcher.match(codigo);
    return producto ? [producto] : [];
  }

  /** Un solo producto por código (si hay duplicados entre empresas, el primero). */
  private async resolverProductoUnico(codigo: string): Promise<Product | null> {
    const encontrados = await this.resolverProductos(codigo);
    return encontrados[0] ?? null;
  }
}
