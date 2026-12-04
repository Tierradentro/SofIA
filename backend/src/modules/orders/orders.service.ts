import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, IsNull, Repository } from 'typeorm';
import * as XLSX from 'xlsx';
import { Order, OrderStatus } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderCounter } from './entities/order-counter.entity';
import { OrderDraft } from './entities/order-draft.entity';
import {
  AdjustPricesDto,
  AjusteFacturaDto,
  CancelOrderDto,
  CorrectOrderDto,
  CreateOrderDto,
  OrderItemDto,
  PickMode,
  SaveOrderDraftDto,
  ScanPickDto,
} from './dto/order.dto';
import { Product } from '../products/entities/product.entity';
import { ProductBarcode } from '../products/entities/product-barcode.entity';
import { ProductsService } from '../products/products.service';
import { OcrDocument, OcrDocumentStatus } from '../ocr/entities/ocr-document.entity';
import { ClientAddress } from '../clients/entities/client-address.entity';
import { Client } from '../clients/entities/client.entity';
import { Comercial } from '../comerciales/entities/comercial.entity';
import { Company } from '../companies/entities/company.entity';
import { DocumentType } from '../../common/enums/document-type.enum';
import { MovementsService } from '../movements/movements.service';
import { MovementType } from '../../common/enums/movement-type.enum';
import { AuditService } from '../audit/audit.service';
import { User } from '../users/entities/user.entity';
import { InventoriesService } from '../inventories/inventories.service';
import { InboundMatcher } from '../inbound/inbound-matcher';
import { compararFacturaConPedido } from './order-compare';
import { BarcodeOrigin } from '../../common/enums/barcode-origin.enum';
import { Role } from '../../common/enums/role.enum';
import { asegurarAreaEmpaque, descontarDeEmpaque, sacarDeEmpaque, sumarEnEmpaque, trasladarAEmpaque } from '../warehouses/empaque';

const TABLA = 'Pedidos';

type Usuario = { id: string; username: string; rol?: string; comercialId?: string | null };

interface ItemResuelto {
  producto: Product;
  cantidad: number;
  valorUnidad: number;
}

/**
 * M08/EP-07: pedidos y alistamiento.
 * Ciclo (respuesta 4.2): ABIERTO → ALISTADO → APROBADO, con
 * PENDIENTE_CORRECCION (permite agregar/eliminar productos) y CANCELADO.
 * - Creación (HU-028): manual, OCR (orden/cotización), Excel o API; valida
 *   disponibilidad (cantidad − bloqueada) y asigna consecutivo SIGLAS-####
 *   independiente por empresa (P-09). Comercial automático para rol Comercial.
 * - Alistamiento (HU-029/030/031): escaneo modo INICIAL/COMPLETO; cada lectura
 *   descuenta el pendiente y bloquea existencias en una transacción
 *   (BLOQUEO_ALISTAMIENTO); alerta excedentes; asocia barcode si no tiene.
 * - Confirmación (HU-032): factura de venta por OCR, comparación estricta;
 *   con diferencias reporta y no cambia estado. Generador aprueba → APROBADO.
 * - Cancelación (Generador): libera las cantidades bloqueadas.
 */
@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orders: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly items: Repository<OrderItem>,
    @InjectRepository(OrderDraft)
    private readonly drafts: Repository<OrderDraft>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly products: ProductsService,
    private readonly movements: MovementsService,
    private readonly audit: AuditService,
    private readonly inventories: InventoriesService,
  ) {}

  // ---------------------------------------------------------------
  // Creación (HU-028)
  // ---------------------------------------------------------------

  async create(
    dto: CreateOrderDto,
    user: Usuario,
    via?: 'MANUAL' | 'OCR' | 'EXCEL' | 'API',
  ) {
    const comercialId = this.resolveComercial(dto, user);
    // I29: validar que empresa, cliente y comercial existan — un UUID
    // inventado (típico en integraciones por API) debe responder
    // "no encontrado" con el recurso exacto, no una violación de FK.
    await this.validarCatalogosPedido(dto, comercialId);
    // H-7: procedencia del pedido (spec §7); por defecto OCR si trae
    // documento OCR, si no MANUAL
    const createdVia = via ?? (dto.ocrDocumentId ? 'OCR' : 'MANUAL');
    let itemsDto = dto.items ?? [];
    let ordenPedido = dto.ordenPedido ?? null;

    if (dto.ocrDocumentId) {
      const ocrDoc = await this.dataSource
        .getRepository(OcrDocument)
        .findOne({ where: { id: dto.ocrDocumentId } });
      if (!ocrDoc) throw new NotFoundException('Documento OCR no encontrado');
      if (
        ocrDoc.tipoDocumento !== DocumentType.ORDEN_PEDIDO &&
        ocrDoc.tipoDocumento !== DocumentType.COTIZACION
      ) {
        throw new BadRequestException(
          'El documento OCR debe ser ORDEN_PEDIDO o COTIZACION',
        );
      }
      const d = ocrDoc.datosExtraidos as any;
      ordenPedido = ordenPedido ?? d.numeroFactura ?? null;
      if (!itemsDto.length && Array.isArray(d.items)) {
        itemsDto = d.items.map((i: any) => ({
          referencia: String(i.referencia ?? ''),
          cantidad: Number(i.cantidad) || 0,
        }));
      }
    }
    if (!itemsDto.length) {
      throw new BadRequestException('El pedido requiere al menos un producto');
    }

    // QA Func. 4.1: dirección de despacho elegida en el pedido (foto)
    let direccionDespacho: string | null = null;
    if (dto.direccionId) {
      const direccion = await this.dataSource
        .getRepository(ClientAddress)
        .findOne({ where: { id: dto.direccionId, activo: true } });
      if (!direccion) throw new NotFoundException('Dirección no encontrada');
      if (direccion.clientId !== dto.clienteId) {
        throw new BadRequestException('La dirección no pertenece al cliente del pedido');
      }
      direccionDespacho = direccion.direccion;
    } else {
      // Sin selección explícita: la principal del cliente (si existe)
      const principal = await this.dataSource
        .getRepository(ClientAddress)
        .findOne({ where: { clientId: dto.clienteId, esPrincipal: true, activo: true } });
      direccionDespacho = principal?.direccion ?? null;
    }

    const resueltos = await this.resolverItems(dto.empresaId, itemsDto);
    const numero = await this.dataSource.transaction(async (em) => {
      const numero = await this.siguienteConsecutivo(em, dto.empresaId);
      const order = await em.save(
        em.create(Order, {
          empresaId: dto.empresaId,
          numero,
          ordenPedido,
          ciudad: dto.ciudad?.trim() || null,
          direccionDespacho,
          clienteId: dto.clienteId,
          comercialId,
          notas: dto.notas?.trim() || null,
          estado: OrderStatus.ABIERTO,
          ocrDocumentId: dto.ocrDocumentId ?? null,
          createdVia,
          createdBy: user.id,
        }),
      );
      for (const r of resueltos) {
        await em.save(
          em.create(OrderItem, {
            orderId: order.id,
            productId: r.producto.id,
            codigo: r.producto.codigo,
            marca: r.producto.marca ?? null,
            descripcion: r.producto.descripcion,
            cantidad: r.cantidad,
            cantidadAlistada: 0,
            valorUnidad: r.valorUnidad,
            valorTotal: r.cantidad * r.valorUnidad,
          }),
        );
      }
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_CREADO',
          tabla: TABLA,
          registroId: order.id,
          valorNuevo: {
            numero,
            clienteId: dto.clienteId,
            comercialId,
            items: resueltos.map((r) => ({
              codigo: r.producto.codigo,
              cantidad: r.cantidad,
              valorUnidad: r.valorUnidad,
            })),
            origen: createdVia,
          },
        },
        em,
      );
      return numero;
    });
    const creado = await this.orders.findOne({
      where: { empresaId: dto.empresaId, numero },
    });
    return this.getDetalle(creado!.id);
  }

  /** HU-028 (Excel): crea pedido desde archivo con columnas Referencia/Cantidad. */
  async createFromExcel(
    file: { buffer: Buffer; originalname: string },
    dto: Omit<CreateOrderDto, 'items'>,
    user: Usuario,
  ) {
    if (!file) throw new BadRequestException('Archivo Excel requerido');
    let filas: Record<string, unknown>[];
    try {
      const wb = XLSX.read(file.buffer, { type: 'buffer' });
      filas = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
    } catch {
      throw new BadRequestException('No se pudo leer el archivo Excel');
    }
    if (!filas.length) {
      throw new BadRequestException('El archivo no tiene filas de datos');
    }
    const items: OrderItemDto[] = filas.map((f, idx) => {
      const referencia = String(
        f['Referencia'] ?? f['referencia'] ?? f['Codigo'] ?? f['Código'] ?? f['codigo'] ?? '',
      ).trim();
      const cantidad = Number(f['Cantidad'] ?? f['cantidad'] ?? 0);
      if (!referencia || !Number.isInteger(cantidad) || cantidad < 1) {
        throw new BadRequestException(
          `Fila ${idx + 2}: se requiere Referencia y Cantidad entera ≥ 1`,
        );
      }
      const vu = Number(f['ValorUnidad'] ?? f['valor_unidad'] ?? NaN);
      return { referencia, cantidad, valorUnidad: Number.isFinite(vu) ? vu : undefined };
    });
    return this.create({ ...dto, items }, user, 'EXCEL');
  }

  /**
   * H-4 (spec §7): PUT /api/orders/{id} — modifica un pedido SOLO si está
   * ABIERTO y fue creado por la API externa. Reemplaza ítems y datos de
   * cabecera en una transacción.
   */
  async updateFromApi(id: string, dto: CreateOrderDto, user: Usuario) {
    const order = await this.findOne(id);
    if (order.createdVia !== 'API') {
      throw new ForbiddenException(
        'Solo se pueden modificar por esta vía los pedidos creados por la API',
      );
    }
    if (order.estado !== OrderStatus.ABIERTO) {
      throw new ConflictException(
        `Solo se puede modificar un pedido Abierto (actual: ${order.estado})`,
      );
    }
    const itemsDto = dto.items ?? [];
    if (!itemsDto.length) {
      throw new BadRequestException('El pedido requiere al menos un producto');
    }
    const comercialId = this.resolveComercial(dto, user);
    // I29: misma validación de catálogos que en create()
    await this.validarCatalogosPedido(dto, comercialId);
    const actuales = await this.items.find({ where: { orderId: id } });
    const resueltos = await this.resolverItems(dto.empresaId, itemsDto, actuales);

    await this.dataSource.transaction(async (em) => {
      await em.delete(OrderItem, { orderId: id });
      for (const r of resueltos) {
        await em.save(
          em.create(OrderItem, {
            orderId: id,
            productId: r.producto.id,
            codigo: r.producto.codigo,
            marca: r.producto.marca ?? null,
            descripcion: r.producto.descripcion,
            cantidad: r.cantidad,
            cantidadAlistada: 0,
            valorUnidad: r.valorUnidad,
            valorTotal: r.cantidad * r.valorUnidad,
          }),
        );
      }
      await em.update(Order, { id }, {
        clienteId: dto.clienteId,
        comercialId,
        ciudad: dto.ciudad?.trim() || null,
        ordenPedido: dto.ordenPedido ?? order.ordenPedido,
        notas: dto.notas?.trim() || null,
      });
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_MODIFICADO_API',
          tabla: TABLA,
          registroId: id,
          valorAnterior: { items: actuales.map((i) => ({ codigo: i.codigo, cantidad: i.cantidad })) },
          valorNuevo: {
            clienteId: dto.clienteId,
            comercialId,
            items: resueltos.map((r) => ({ codigo: r.producto.codigo, cantidad: r.cantidad })),
          },
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // Alistamiento (HU-029/030/031)
  // ---------------------------------------------------------------

  /**
   * HU-030: cada lectura cuenta unidades, descuenta el pendiente y bloquea
   * existencias en una transacción. Alerta excedentes. Si el producto no
   * tiene barcode y está seleccionado (modo INICIAL / HU-031), lo asocia.
   */
  async scan(id: string, dto: ScanPickDto, user: Usuario) {
    const order = await this.findOne(id);
    if (order.estado !== OrderStatus.ABIERTO) {
      throw new BadRequestException(
        `Solo se puede alistar un pedido Abierto (actual: ${order.estado})`,
      );
    }
    const cantidad = dto.cantidad ?? 1;
    const items = await this.items.find({ where: { orderId: id } });

    let item: OrderItem | undefined;
    if (dto.modo === PickMode.INICIAL) {
      if (!dto.productId) {
        throw new BadRequestException('En modo INICIAL debe seleccionar el producto (productId)');
      }
      item = items.find((i) => i.productId === dto.productId);
      if (!item) throw new BadRequestException('El producto seleccionado no está en el pedido');
      // HU-031/CU-002: asociar código si el producto no tiene barcode
      const registrados = await this.dataSource
        .getRepository(ProductBarcode)
        .find({ where: { productId: item.productId } });
      if (registrados.length === 0) {
        await this.products.assignBarcode(
          item.productId,
          { barcode: dto.codigo.trim(), origen: BarcodeOrigin.MANUAL },
          user,
        );
      } else if (
        // I26: una vez registrado el código, las siguientes unidades del mismo
        // producto solo cuentan si la lectura coincide con lo registrado
        !registrados.some(
          (b) => b.barcode.trim().toUpperCase() === dto.codigo.trim().toUpperCase(),
        )
      ) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'CODIGO_NO_COINCIDE',
          message: `El código leído no coincide con el código de barras registrado para ${item.codigo}; verifique la etiqueta`,
        });
      }
    } else {
      // MODO COMPLETO: ubicar por barcode; si no, por código/OE/cruzadas
      const barcode = await this.dataSource
        .getRepository(ProductBarcode)
        .findOne({ where: { barcode: dto.codigo.trim() } });
      if (barcode) {
        item = items.find((i) => i.productId === barcode.productId);
        if (!item) {
          throw new BadRequestException(
            'El código pertenece a un producto que no está en este pedido',
          );
        }
      } else {
        const matcher = await this.buildMatcher(order.empresaId);
        const { producto } = matcher.match(dto.codigo);
        if (producto) {
          // I26: si el producto ya tiene código(s) de barras registrado(s),
          // solo esos códigos descuentan — cualquier otro se rechaza
          const registrados = await this.dataSource
            .getRepository(ProductBarcode)
            .findOne({ where: { productId: producto.id } });
          if (registrados) {
            throw new BadRequestException({
              statusCode: 400,
              code: 'CODIGO_NO_COINCIDE',
              message: `El producto ${producto.codigo} ya tiene código de barras registrado; lea el código de la etiqueta`,
            });
          }
        }
        if (!producto) {
          // HU-030: código no asociado → seleccionar el producto correspondiente
          throw new BadRequestException({
            statusCode: 400,
            code: 'CODIGO_NO_ASOCIADO',
            message:
              'El código leído no está asociado a ningún producto; seleccione el producto a que corresponde (modo INICIAL)',
          });
        }
        item = items.find((i) => i.productId === producto.id);
        if (!item) {
          throw new BadRequestException(
            `El producto ${producto.codigo} no está en este pedido`,
          );
        }
      }
    }

    // M12: durante un inventario EN_CONTEO el alistamiento queda en espera
    await this.inventories.assertNoBloqueo(item.productId, 'El alistamiento');

    // Bloqueo + conteo en una única transacción (UPDATE condicional atómico).
    // H-6: lock transaccional por línea de pedido — serializa los escaneos
    // concurrentes de la misma línea: el segundo espera al primero y ve su
    // commit, así el UPDATE condicional y el contador nunca divergen del
    // bloqueo aplicado (sin bloqueo huérfano ni incremento perdido).
    await this.dataSource.transaction(async (em) => {
      await em.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [item!.id]);
      await this.movements.apply(
        {
          productId: item!.productId,
          tipo: MovementType.BLOQUEO_ALISTAMIENTO,
          cantidadBloqueadaDelta: cantidad,
          docTipo: 'PEDIDO',
          docId: order.id,
          usuarioId: user.id,
        },
        em,
      );
      // TypeORM devuelve [rows, rowCount] en UPDATE … RETURNING
      const upd: [{ id: string }[], number] = await em.query(
        `UPDATE order_items SET cantidad_alistada = cantidad_alistada + $2
         WHERE id = $1 AND cantidad_alistada + $2 <= cantidad
         RETURNING id`,
        [item!.id, cantidad],
      );
      if (upd[1] === 0) {
        // Rollback de toda la transacción: también se revierte el bloqueo
        throw new BadRequestException(
          `Excedente: ${item!.codigo} ya tiene ${item!.cantidadAlistada}/${item!.cantidad} alistadas; no se pueden alistar ${cantidad} más`,
        );
      }
    });
    return this.getDetalle(id);
  }

  /** Operador confirma: pedido completo → ALISTADO (M08 paso 4). */
  async finalizarPicking(id: string, user: Usuario) {
    const order = await this.findOne(id);
    if (order.estado !== OrderStatus.ABIERTO) {
      throw new BadRequestException(
        `Solo se puede finalizar el alistamiento de un pedido Abierto (actual: ${order.estado})`,
      );
    }
    const items = await this.items.find({ where: { orderId: id } });
    const faltantes = items
      .filter((i) => i.cantidadAlistada < i.cantidad)
      .map((i) => ({ codigo: i.codigo, pendiente: i.cantidad - i.cantidadAlistada }));
    if (faltantes.length) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'ALISTAMIENTO_INCOMPLETO',
        message: 'El pedido tiene productos pendientes de alistar',
        faltantes,
      });
    }
    order.estado = OrderStatus.ALISTADO;
    order.alistadoPor = user.id;
    order.alistadoAt = new Date();
    // I36: el cambio de estado y el traslado de la mercancía alistada a la
    // bahía de empaque son atómicos (una sola transacción).
    await this.dataSource.transaction(async (em) => {
      await em.getRepository(Order).save(order);
      const areaEmpaqueId = await asegurarAreaEmpaque(em);
      if (areaEmpaqueId) {
        for (const item of items) {
          if (item.cantidadAlistada > 0) {
            await trasladarAEmpaque(em, item.productId, areaEmpaqueId, item.cantidadAlistada);
          }
        }
      }
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_ALISTADO',
          tabla: TABLA,
          registroId: id,
          valorNuevo: { estado: OrderStatus.ALISTADO, ubicacion: 'BAHIA_EMPAQUE' },
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  /**
   * I65b: reversión Alistado → Abierto (todos los perfiles), para corregir
   * el pedido. Espejo de la cancelación (I63) sin cancelar:
   *  - libera el bloqueo de cada unidad alistada,
   *  - las saca de la bahía de empaque de regreso a su ubicación (o tránsito),
   *  - reinicia cantidad_alistada para que el operador vuelva a alistar.
   * No procede si el pedido ya tiene unidades empacadas en cajas (despacho).
   */
  async revertirAlistamiento(id: string, user: Usuario) {
    const order = await this.findOne(id);
    // I75: el endpoint admite COMERCIAL pero solo sobre pedidos de su
    // comercial (antes podía devolver a Abierto pedidos de cualquiera).
    this.assertAccesoComercial(order, user);
    if (order.estado !== OrderStatus.ALISTADO) {
      throw new BadRequestException(
        `Solo se puede devolver a Abierto un pedido Alistado (actual: ${order.estado})`,
      );
    }
    const empacadas = await this.dataSource.query(
      `SELECT 1 FROM box_items bi
         JOIN order_items oi ON oi.id = bi.order_item_id
        WHERE oi.order_id = $1 LIMIT 1`,
      [id],
    );
    if (empacadas.length > 0) {
      throw new BadRequestException(
        'El pedido ya tiene unidades empacadas en cajas de un despacho; no se puede devolver a Abierto',
      );
    }
    const items = await this.items.find({ where: { orderId: id } });
    await this.dataSource.transaction(async (em) => {
      for (const item of items) {
        const alistadas = item.cantidadAlistada - item.cantidadDespachada;
        if (alistadas > 0) {
          await this.movements.apply(
            {
              productId: item.productId,
              tipo: MovementType.LIBERACION_BLOQUEO,
              cantidadBloqueadaDelta: -alistadas,
              docTipo: 'PEDIDO',
              docId: order.id,
              usuarioId: user.id,
            },
            em,
          );
          await sacarDeEmpaque(em, item.productId, alistadas);
          item.cantidadAlistada = item.cantidadDespachada;
          await em.save(item);
        }
      }
      const estadoAnterior = order.estado;
      order.estado = OrderStatus.ABIERTO;
      order.alistadoPor = null;
      order.alistadoAt = null;
      await em.save(order);
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_REVERTIDO_A_ABIERTO',
          tabla: TABLA,
          registroId: id,
          valorAnterior: { estado: estadoAnterior },
          valorNuevo: { estado: OrderStatus.ABIERTO },
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  /** Producto no encontrado o cantidades inferiores → Pendiente_Corrección. */
  async reportar(id: string, user: Usuario) {
    const order = await this.findOne(id);
    if (order.estado !== OrderStatus.ABIERTO) {
      throw new BadRequestException(
        `Solo se puede reportar un pedido Abierto (actual: ${order.estado})`,
      );
    }
    order.estado = OrderStatus.PENDIENTE_CORRECCION;
    await this.orders.save(order);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PEDIDO_REPORTADO',
      tabla: TABLA,
      registroId: id,
      valorAnterior: { estado: OrderStatus.ABIERTO },
      valorNuevo: { estado: OrderStatus.PENDIENTE_CORRECCION },
      motivo: 'Producto no encontrado o cantidades inferiores durante el alistamiento',
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // Corrección del creador (respuesta 4.2) → vuelve a ABIERTO
  // ---------------------------------------------------------------

  async correct(id: string, dto: CorrectOrderDto, user: Usuario) {
    const order = await this.findOne(id);
    // I75: un COMERCIAL creador solo corrige pedidos que sigan siendo de su
    // comercial (un Generador pudo reasignarlo después de la creación).
    this.assertAccesoComercial(order, user);
    if (order.estado !== OrderStatus.PENDIENTE_CORRECCION) {
      throw new BadRequestException(
        'Solo se puede corregir un pedido en estado Pendiente_Corrección',
      );
    }
    const esCreador = order.createdBy === user.id;
    const esGenerador = user.rol === Role.GENERADOR || user.rol === Role.ADMINISTRADOR;
    if (!esCreador && !esGenerador) {
      throw new ForbiddenException(
        'La corrección la realiza el usuario que creó el pedido (o el Generador)',
      );
    }

    // I68: cliente y vendedor solo los cambian Generador/Administrador; el
    // operador (o el comercial creador) solo puede cambiar los productos.
    // Enviar el mismo valor que ya tiene el pedido no cuenta como cambio,
    // así el frontend puede reenviar la cabecera completa sin restricción.
    const cambiaCliente =
      dto.clienteId !== undefined && dto.clienteId !== order.clienteId;
    const cambiaComercial =
      dto.comercialId !== undefined &&
      (dto.comercialId ?? null) !== (order.comercialId ?? null);
    if ((cambiaCliente || cambiaComercial) && !esGenerador) {
      throw new ForbiddenException(
        'Solo el Generador o el Administrador pueden cambiar el cliente o el vendedor del pedido; el operador solo puede cambiar los productos',
      );
    }

    // I68: validar catálogos de la nueva cabecera
    let nuevoCliente: Client | null = null;
    if (cambiaCliente) {
      nuevoCliente = await this.dataSource
        .getRepository(Client)
        .findOne({ where: { id: dto.clienteId } });
      if (!nuevoCliente) {
        throw new NotFoundException(`Cliente no encontrado (${dto.clienteId})`);
      }
    }
    if (cambiaComercial && dto.comercialId) {
      const comercial = await this.dataSource
        .getRepository(Comercial)
        .findOne({ where: { id: dto.comercialId } });
      if (!comercial) {
        throw new NotFoundException(`Comercial no encontrado (${dto.comercialId})`);
      }
    }

    // I68: al cambiar el cliente la dirección anterior ya no aplica — se
    // toma la elegida (validada contra el NUEVO cliente) o la principal del
    // nuevo cliente. También permite corregir solo la dirección.
    const clienteEfectivo = cambiaCliente ? dto.clienteId! : order.clienteId;
    const cabeceraAnterior = {
      clienteId: order.clienteId,
      comercialId: order.comercialId ?? null,
      direccionDespacho: order.direccionDespacho ?? null,
    };
    let direccionDespacho = order.direccionDespacho;
    if (dto.direccionId !== undefined || cambiaCliente) {
      direccionDespacho = null;
      if (dto.direccionId) {
        const direccion = await this.dataSource
          .getRepository(ClientAddress)
          .findOne({ where: { id: dto.direccionId, activo: true } });
        if (!direccion) throw new NotFoundException('Dirección no encontrada');
        if (direccion.clientId !== clienteEfectivo) {
          throw new BadRequestException('La dirección no pertenece al cliente del pedido');
        }
        direccionDespacho = direccion.direccion;
      } else {
        const principal = await this.dataSource
          .getRepository(ClientAddress)
          .findOne({ where: { clientId: clienteEfectivo, esPrincipal: true, activo: true } });
        direccionDespacho = principal?.direccion ?? null;
      }
    }

    const actuales = await this.items.find({ where: { orderId: id } });
    const resueltos = await this.resolverItems(
      order.empresaId,
      dto.items,
      actuales,
    );
    const anterior = actuales.map((i) => ({
      codigo: i.codigo,
      cantidad: i.cantidad,
      cantidadAlistada: i.cantidadAlistada,
    }));
    // I69: las unidades ya alistadas se conservan al corregir (el
    // alistamiento no vuelve a empezar de cero); quedan en la auditoría.
    const alistadaConservada = new Map<string, number>();

    await this.dataSource.transaction(async (em) => {
      const nuevosPorProducto = new Map(resueltos.map((r) => [r.producto.id, r]));
      // Eliminar o ajustar líneas actuales
      for (const actual of actuales) {
        const nuevo = nuevosPorProducto.get(actual.productId);
        if (!nuevo) {
          // Producto eliminado: liberar lo bloqueado por este pedido
          if (actual.cantidadAlistada > 0) {
            await this.movements.apply(
              {
                productId: actual.productId,
                tipo: MovementType.LIBERACION_BLOQUEO,
                cantidadBloqueadaDelta: -actual.cantidadAlistada,
                docTipo: 'PEDIDO',
                docId: order.id,
                usuarioId: user.id,
              },
              em,
            );
          }
          await em.remove(actual);
        } else {
          if (nuevo.cantidad < actual.cantidadAlistada) {
            // Reducción por debajo de lo alistado: liberar la diferencia
            await this.movements.apply(
              {
                productId: actual.productId,
                tipo: MovementType.LIBERACION_BLOQUEO,
                cantidadBloqueadaDelta: -(actual.cantidadAlistada - nuevo.cantidad),
                docTipo: 'PEDIDO',
                docId: order.id,
                usuarioId: user.id,
              },
              em,
            );
            actual.cantidadAlistada = nuevo.cantidad;
          }
          // I69: lo alistado se conserva (solo se recorta si la nueva
          // cantidad quedó por debajo)
          alistadaConservada.set(actual.productId, actual.cantidadAlistada);
          actual.cantidad = nuevo.cantidad;
          actual.valorUnidad = nuevo.valorUnidad;
          actual.valorTotal = nuevo.cantidad * nuevo.valorUnidad;
          await em.save(actual);
          nuevosPorProducto.delete(actual.productId);
        }
      }
      // Agregar productos nuevos al pedido
      for (const r of nuevosPorProducto.values()) {
        await em.save(
          em.create(OrderItem, {
            orderId: order.id,
            productId: r.producto.id,
            codigo: r.producto.codigo,
            marca: r.producto.marca ?? null,
            descripcion: r.producto.descripcion,
            cantidad: r.cantidad,
            cantidadAlistada: 0,
            valorUnidad: r.valorUnidad,
            valorTotal: r.cantidad * r.valorUnidad,
          }),
        );
      }
      if (dto.clienteId !== undefined) order.clienteId = dto.clienteId;
      if (dto.comercialId !== undefined) order.comercialId = dto.comercialId ?? null;
      if (dto.direccionId !== undefined || cambiaCliente) {
        order.direccionDespacho = direccionDespacho;
      }
      if (dto.ciudad !== undefined) order.ciudad = dto.ciudad?.trim() || null;
      if (dto.notas !== undefined) order.notas = dto.notas?.trim() || null;
      order.estado = OrderStatus.ABIERTO;
      await em.save(order);
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_CORREGIDO',
          tabla: TABLA,
          registroId: id,
          valorAnterior: {
            estado: OrderStatus.PENDIENTE_CORRECCION,
            items: anterior,
            ...(cambiaCliente || cambiaComercial
              ? {
                  clienteId: cabeceraAnterior.clienteId,
                  comercialId: cabeceraAnterior.comercialId,
                  direccionDespacho: cabeceraAnterior.direccionDespacho,
                }
              : {}),
          },
          valorNuevo: {
            estado: OrderStatus.ABIERTO,
            items: resueltos.map((r) => ({
              codigo: r.producto.codigo,
              cantidad: r.cantidad,
              cantidadAlistada: alistadaConservada.get(r.producto.id) ?? 0,
            })),
            ...(cambiaCliente || cambiaComercial
              ? {
                  clienteId: order.clienteId,
                  comercialId: order.comercialId ?? null,
                  direccionDespacho: order.direccionDespacho ?? null,
                }
              : {}),
          },
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // Factura de venta y aprobación (HU-032)
  // ---------------------------------------------------------------

  async loadInvoice(id: string, ocrDocumentId: string, user: Usuario) {
    const order = await this.findOne(id);
    if (order.estado !== OrderStatus.ALISTADO) {
      throw new BadRequestException(
        `Solo se puede cargar factura a un pedido Alistado (actual: ${order.estado})`,
      );
    }
    const ocrDoc = await this.dataSource
      .getRepository(OcrDocument)
      .findOne({ where: { id: ocrDocumentId } });
    if (!ocrDoc) throw new NotFoundException('Documento OCR no encontrado');
    if (ocrDoc.tipoDocumento !== DocumentType.FACTURA_VENTA) {
      throw new BadRequestException('El documento OCR debe ser una factura de venta');
    }

    // Matchear las referencias de la factura contra productos de la empresa
    const matcher = await this.buildMatcher(order.empresaId);
    const d = ocrDoc.datosExtraidos as any;
    const itemsFactura: { codigo: string; cantidad: number }[] = [];
    // I60: World Office trunca el código en la factura; los cruces parciales
    // (por letras del código y/o parte del nombre) quedan en la auditoría.
    const crucesParciales: { referencia: string; codigo: string; criterio: string }[] = [];
    for (const i of d.items ?? []) {
      const referencia = String(i.referencia ?? '');
      let { producto, criterio } = matcher.match(referencia);
      if (!producto) {
        const parcial = matcher.matchParcial(referencia, i.descripcion);
        producto = parcial.producto;
        criterio = parcial.criterio;
      }
      if (producto && criterio && criterio.includes('PARCIAL')) {
        crucesParciales.push({ referencia, codigo: producto.codigo, criterio });
      }
      itemsFactura.push({
        codigo: producto ? producto.codigo : referencia,
        cantidad: Number(i.cantidad) || 0,
      });
    }
    const itemsPedido = (await this.items.find({ where: { orderId: id } })).map(
      (i) => ({ codigo: i.codigo, cantidad: i.cantidad }),
    );
    const diferencias = compararFacturaConPedido(itemsPedido, itemsFactura);
    if (diferencias.length) {
      // M08: con diferencias muestra el error y no deja cambiar de estado.
      // I84: el pedido queda amarrado a ESE documento OCR: se corrige en el
      // módulo OCR (PATCH /ocr/documents/:id) y se reintenta la aprobación
      // con el MISMO documento — sin volver a subir el archivo (la respuesta
      // incluye ocrDocumentId para ese reintento).
      order.facturaOcrDocumentId = ocrDocumentId;
      await this.orders.save(order);
      throw new BadRequestException({
        statusCode: 400,
        code: 'FACTURA_CON_DIFERENCIAS',
        message:
          'La factura de venta tiene diferencias contra el pedido; no se puede aprobar',
        diferencias,
        ocrDocumentId,
      });
    }

    order.numeroFactura = d.numeroFactura ?? null;
    order.facturaOcrDocumentId = ocrDocumentId;
    order.estado = OrderStatus.APROBADO;
    order.aprobadoPor = user.id;
    order.aprobadoAt = new Date();
    await this.orders.save(order);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PEDIDO_APROBADO',
      tabla: TABLA,
      registroId: id,
      valorAnterior: { estado: OrderStatus.ALISTADO },
      valorNuevo: {
        estado: OrderStatus.APROBADO,
        numeroFactura: order.numeroFactura,
        ...(crucesParciales.length ? { crucesParciales } : {}),
      },
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // I84: facturas OCR pendientes de corrección (continuidad del ciclo)
  // ---------------------------------------------------------------

  /**
   * Documentos OCR de tipo FACTURA_VENTA en estado Creado de la empresa del
   * pedido — los que ya se procesaron (y pueden haberse corregido a mano en
   * el módulo OCR) y sirven para aprobar sin volver a subir el archivo.
   * El primero de la lista es el que ya está amarrado al pedido, si hay.
   */
  async facturasOcrPendientes(id: string) {
    const order = await this.findOne(id);
    const docs = await this.dataSource.getRepository(OcrDocument).find({
      where: [
        {
          tipoDocumento: DocumentType.FACTURA_VENTA,
          estado: OcrDocumentStatus.CREADO,
          empresaId: order.empresaId,
        },
        {
          tipoDocumento: DocumentType.FACTURA_VENTA,
          estado: OcrDocumentStatus.CREADO,
          empresaId: IsNull(),
        },
      ],
      relations: { document: true },
      order: { createdAt: 'DESC' },
      take: 50,
    });
    return docs.map((d) => ({
      id: d.id,
      nombreOriginal: (d as any).document?.nombreOriginal ?? null,
      numeroFactura: (d.datosExtraidos as any)?.numeroFactura ?? null,
      cliente: (d.datosExtraidos as any)?.cliente ?? null,
      total: (d.datosExtraidos as any)?.total ?? null,
      createdAt: d.createdAt,
      esLaDelPedido: order.facturaOcrDocumentId === d.id,
    }));
  }

  // ---------------------------------------------------------------
  // I69: ajuste post-factura en Aprobado/Despachado (Generador/Admin)
  // ---------------------------------------------------------------

  /**
   * I69/I70: el pedido y el despacho se corrigieron «en directo» y la
   * factura se corrigió en World Office (mismo número); este ajuste refleja
   * esa nueva factura en Sofía EN AMBOS SENTIDOS:
   *  - Salidas: las unidades de más retornan al inventario (salen de las
   *    cajas del despacho —incluidas las cerradas— o se desbloquean del
   *    alistamiento) y la línea se elimina si queda en cero.
   *  - Entradas: las unidades de menos y los productos nuevos de la factura
   *    salen del inventario; si el pedido está Despachado se empacan en la
   *    ÚLTIMA caja creada del despacho (si ya está cerrada, quedan
   *    despachadas; si está abierta, bloqueadas en la bahía), y si está
   *    Aprobado quedan alistadas/bloqueadas en la bahía de empaque.
   * El pedido conserva su estado (Aprobado/Despachado).
   */
  private assertAjustableFactura(order: Order) {
    if (
      order.estado !== OrderStatus.APROBADO &&
      order.estado !== OrderStatus.DESPACHADO
    ) {
      throw new BadRequestException(
        `El ajuste por factura solo aplica a pedidos Aprobado o Despachado (actual: ${order.estado})`,
      );
    }
  }

  /** Documento OCR de la nueva factura (debe ser FACTURA_VENTA). */
  private async ocrFactura(ocrDocumentId: string): Promise<OcrDocument> {
    const ocrDoc = await this.dataSource
      .getRepository(OcrDocument)
      .findOne({ where: { id: ocrDocumentId } });
    if (!ocrDoc) throw new NotFoundException('Documento OCR no encontrado');
    if (ocrDoc.tipoDocumento !== DocumentType.FACTURA_VENTA) {
      throw new BadRequestException(
        'El documento OCR debe ser una factura de venta',
      );
    }
    return ocrDoc;
  }

  /**
   * I70: cruza la nueva factura (OCR) con el catálogo —mismo cruce de la
   * aprobación (HU-032/I60): exacto y luego parcial— y valida que su número
   * sea EL MISMO de la factura del pedido: la corrección en World Office
   * conserva el número; un número distinto es otra factura y no aplica.
   */
  private async cruzarFacturaCorregida(order: Order, ocrDoc: OcrDocument) {
    const d = ocrDoc.datosExtraidos as any;
    const numeroOcr = String(d?.numeroFactura ?? '').trim().toUpperCase();
    const numeroPedido = String(order.numeroFactura ?? '').trim().toUpperCase();
    if (!numeroOcr || numeroOcr !== numeroPedido) {
      throw new BadRequestException(
        `La nueva factura (${d?.numeroFactura ?? 'sin número'}) no coincide con la factura del pedido (${order.numeroFactura ?? 'sin factura'}): el número debe ser el mismo`,
      );
    }

    const matcher = await this.buildMatcher(order.empresaId);
    const facturadaPorProducto = new Map<string, number>();
    const productosFactura = new Map<
      string,
      { codigo: string; descripcion: string; valorUnitario: number | null }
    >();
    const sinCruce: { referencia: string; descripcion: string | null; cantidad: number }[] = [];
    for (const i of d.items ?? []) {
      const referencia = String(i.referencia ?? '');
      let { producto } = matcher.match(referencia);
      if (!producto) {
        producto = matcher.matchParcial(referencia, i.descripcion).producto;
      }
      const cantidad = Number(i.cantidad) || 0;
      if (!producto) {
        sinCruce.push({ referencia, descripcion: i.descripcion ?? null, cantidad });
        continue;
      }
      facturadaPorProducto.set(
        producto.id,
        (facturadaPorProducto.get(producto.id) ?? 0) + cantidad,
      );
      productosFactura.set(producto.id, {
        codigo: producto.codigo,
        descripcion: producto.descripcion,
        valorUnitario: i.valorUnitario != null ? Number(i.valorUnitario) : null,
      });
    }
    return { d, facturadaPorProducto, productosFactura, sinCruce };
  }

  /** Existencias disponibles (cantidad − bloqueada) por producto. */
  private async disponibles(productIds: string[]): Promise<Map<string, number>> {
    const mapa = new Map<string, number>();
    if (productIds.length === 0) return mapa;
    const rows: { id: string; cantidad: number; cantidad_bloqueada: number }[] =
      await this.dataSource.query(
        `SELECT id, cantidad, cantidad_bloqueada FROM products WHERE id = ANY($1)`,
        [productIds],
      );
    for (const r of rows) {
      mapa.set(r.id, Number(r.cantidad) - Number(r.cantidad_bloqueada));
    }
    return mapa;
  }

  /**
   * Revisión previa del ajuste: cruza la nueva factura con el pedido y
   * muestra qué cambiaría por ítem — unidades que RETORNAN al inventario
   * (salidas) y unidades/productos que se AGREGAN desde el inventario
   * (entradas), con las existencias disponibles para cada entrada.
   * No modifica nada; la aplicación la confirma ajustarPorFactura().
   */
  async preverAjusteFactura(id: string, ocrDocumentId: string) {
    const order = await this.findOne(id);
    this.assertAjustableFactura(order);
    const ocrDoc = await this.ocrFactura(ocrDocumentId);
    const { d, facturadaPorProducto, productosFactura, sinCruce } =
      await this.cruzarFacturaCorregida(order, ocrDoc);

    const items = await this.items.find({ where: { orderId: id } });
    const disponible = await this.disponibles([
      ...new Set([...items.map((i) => i.productId), ...facturadaPorProducto.keys()]),
    ]);

    // I70: productos de la factura que existen en el catálogo pero NO en el
    // pedido (agregados en la corrección de WO, p. ej. los amortiguadores
    // IZQ del FEIR 10349): ahora SÍ se pueden ingresar con el ajuste.
    const enPedido = new Set(items.map((i) => i.productId));
    const nuevosEnFactura = [...facturadaPorProducto.entries()]
      .filter(([productId]) => !enPedido.has(productId))
      .map(([productId, cantidad]) => ({
        productId,
        codigo: productosFactura.get(productId)!.codigo,
        descripcion: productosFactura.get(productId)!.descripcion,
        cantidad,
        valorUnitario: productosFactura.get(productId)!.valorUnitario,
        stockDisponible: disponible.get(productId) ?? 0,
      }));

    return {
      pedidoId: order.id,
      numero: order.numero,
      estado: order.estado,
      numeroFactura: d.numeroFactura ?? null,
      ocrDocumentId,
      items: items.map((i) => {
        const facturada = facturadaPorProducto.get(i.productId) ?? 0;
        return {
          itemId: i.id,
          codigo: i.codigo,
          descripcion: i.descripcion,
          cantidadPedida: i.cantidad,
          cantidadAlistada: i.cantidadAlistada,
          cantidadDespachada: i.cantidadDespachada,
          cantidadFacturada: facturada,
          // Salida: lo alistado por encima de la factura retorna al inventario
          retornar: Math.max(0, i.cantidadAlistada - facturada),
          // Entrada: lo facturado por encima de lo alistado sale del inventario
          agregar: Math.max(0, facturada - i.cantidadAlistada),
          stockDisponible: disponible.get(i.productId) ?? 0,
          valorUnidad: Number(i.valorUnidad),
        };
      }),
      // Ítems de la factura sin cruce con el catálogo: no se pueden ingresar
      // (el producto no existe en Sofía); se gestionan aparte en WO
      sinCruce,
      nuevosEnFactura,
    };
  }

  /**
   * Aplica el ajuste revisado (entradas y salidas afectan el inventario):
   *
   * SALIDAS — por cada ítem, el exceso (alistada − facturada) se retira
   * primero de las cajas del despacho —de la más reciente a la más antigua—
   * y luego del remanente alistado sin empacar:
   *  - Unidad de caja CERRADA: ya había salido del stock → reingresa
   *    (cantidad += n) y cantidad_despachada baja.
   *  - Unidad de caja ABIERTA o sin empacar: seguía bloqueada → se libera
   *    (bloqueada -= n) sin tocar la cantidad.
   *  - Las unidades retornadas salen de la bahía de empaque a la ubicación
   *    oficial del producto (o a tránsito si no tiene).
   *  - Una caja CERRADA que quede sin ítems se reabre (ABIERTA).
   *  - La línea cuya cantidad quede en cero se elimina del pedido.
   *
   * ENTRADAS — lo facturado por encima de lo alistado y los productos
   * nuevos salen del inventario (requieren existencias disponibles):
   *  - Pedido DESPACHADO: se empacan en la ÚLTIMA caja creada del despacho.
   *    Si la caja está CERRADA, las unidades quedan despachadas (salen del
   *    stock); si está ABIERTA, quedan bloqueadas en la bahía de empaque.
   *  - Pedido APROBADO: quedan alistadas/bloqueadas en la bahía de empaque,
   *    listas para empacar.
   *  - Producto nuevo: se crea la línea del pedido con el valor unitario de
   *    la factura (o el precio del catálogo si la factura no lo trae).
   */
  async ajustarPorFactura(id: string, dto: AjusteFacturaDto, user: Usuario) {
    const order = await this.findOne(id);
    this.assertAjustableFactura(order);
    const ocrDoc = await this.ocrFactura(dto.ocrDocumentId);
    const { d, facturadaPorProducto, productosFactura } =
      await this.cruzarFacturaCorregida(order, ocrDoc);

    const items = await this.items.find({ where: { orderId: id } });
    const porId = new Map(items.map((i) => [i.id, i]));
    const porProducto = new Map(items.map((i) => [i.productId, i]));
    const anterior = items.map((i) => ({
      codigo: i.codigo,
      cantidad: i.cantidad,
      cantidadAlistada: i.cantidadAlistada,
      cantidadDespachada: i.cantidadDespachada,
    }));

    // Validar todo antes de tocar nada. delta = facturada − alistada
    // (negativo: salida/retorno; positivo: entrada desde el inventario).
    const cambios: { item: OrderItem; delta: number; facturada: number }[] = [];
    const nuevos: { productId: string; cantidad: number }[] = [];
    for (const a of dto.ajustes) {
      const facturada = Number(a.cantidadFacturada);
      if (!Number.isInteger(facturada) || facturada < 0) {
        throw new BadRequestException(
          'cantidadFacturada debe ser un entero mayor o igual a cero',
        );
      }
      if (a.itemId) {
        const item = porId.get(a.itemId);
        if (!item) {
          throw new BadRequestException(
            `El ítem ${a.itemId} no pertenece a este pedido`,
          );
        }
        const segunFactura = facturadaPorProducto.get(item.productId) ?? 0;
        if (facturada !== segunFactura) {
          throw new BadRequestException(
            `La cantidad de ${item.codigo} (${facturada}) no coincide con la nueva factura (${segunFactura}); vuelva a revisar el ajuste`,
          );
        }
        const delta = facturada - item.cantidadAlistada;
        if (delta !== 0) cambios.push({ item, delta, facturada });
      } else if (a.productId) {
        const info = productosFactura.get(a.productId);
        if (porProducto.has(a.productId)) {
          throw new BadRequestException(
            `El producto ${info?.codigo ?? a.productId} ya está en el pedido: ajuste la línea existente`,
          );
        }
        if (!info) {
          throw new BadRequestException(
            'El producto no está en la nueva factura o no tiene cruce en el catálogo',
          );
        }
        const segunFactura = facturadaPorProducto.get(a.productId) ?? 0;
        if (facturada !== segunFactura || facturada <= 0) {
          throw new BadRequestException(
            `La cantidad de ${info.codigo} (${facturada}) no coincide con la nueva factura (${segunFactura}); vuelva a revisar el ajuste`,
          );
        }
        nuevos.push({ productId: a.productId, cantidad: facturada });
      } else {
        throw new BadRequestException(
          'Cada ajuste debe indicar itemId (línea del pedido) o productId (producto nuevo)',
        );
      }
    }

    // Las entradas necesitan existencias disponibles (cantidad − bloqueada)
    const entradas = [
      ...cambios
        .filter((c) => c.delta > 0)
        .map((c) => ({ productId: c.item.productId, codigo: c.item.codigo, n: c.delta })),
      ...nuevos.map((n) => ({
        productId: n.productId,
        codigo: productosFactura.get(n.productId)!.codigo,
        n: n.cantidad,
      })),
    ];
    const disponible = await this.disponibles([...new Set(entradas.map((e) => e.productId))]);
    for (const e of entradas) {
      const disp = disponible.get(e.productId) ?? 0;
      if (e.n > disp) {
        throw new BadRequestException(
          `Existencias insuficientes para ${e.codigo}: se necesitan ${e.n} y hay ${disp} disponibles`,
        );
      }
    }
    const facturaAnterior = order.numeroFactura ?? null;

    const cajasPorPk = new Map<
      string,
      { caja: string; estado: string; retiradas: number; agregadas: number; reabierta: boolean }
    >();
    await this.dataSource.transaction(async (em) => {
      const areaEmpaqueId = await asegurarAreaEmpaque(em);

      // I70: si el pedido está DESPACHADO, las entradas se empacan en la
      // ÚLTIMA caja creada de su despacho (las salidas retiran de la más
      // reciente a la más antigua — ver el paso 1).
      let ultimaCaja: {
        id: string;
        box_id: string;
        estado: string;
        dispatch_id: string;
      } | null = null;
      if (order.estado === OrderStatus.DESPACHADO) {
        const filasCaja: {
          id: string;
          box_id: string;
          estado: string;
          dispatch_id: string;
        }[] = await em.query(
          `SELECT b.id, b.box_id, b.estado, b.dispatch_id
             FROM boxes b
             JOIN dispatch_orders dso ON dso.dispatch_id = b.dispatch_id
            WHERE dso.order_id = $1
            ORDER BY b.created_at DESC, b.numero_en_despacho DESC
            LIMIT 1`,
          [id],
        );
        ultimaCaja = filasCaja[0] ?? null;
      }

      const marcarCaja = (pk: string, boxRef: string, estado: string) => {
        const caja = cajasPorPk.get(pk) ?? {
          caja: boxRef,
          estado,
          retiradas: 0,
          agregadas: 0,
          reabierta: false,
        };
        cajasPorPk.set(pk, caja);
        return caja;
      };

      /**
       * Entrada de n unidades a una línea: salen del inventario. Las líneas
       * nuevas ya se crean con sus cantidades finales (contar = false) y aquí
       * solo reciben el efecto de inventario/caja.
       */
      const agregarUnidades = async (item: OrderItem, n: number, contar = true) => {
        const cajaDestino = ultimaCaja;
        if (cajaDestino && cajaDestino.estado === 'CERRADA') {
          // La caja ya salió de la bodega: las unidades salen del stock y
          // quedan despachadas en ella (trazabilidad como cierre de caja)
          await this.movements.apply(
            {
              productId: item.productId,
              tipo: MovementType.DESPACHO_CIERRE_CAJA,
              cantidadDelta: -n,
              docTipo: 'DESPACHO',
              docId: cajaDestino.dispatch_id,
              usuarioId: user.id,
            },
            em,
          );
          // Salen físicamente de sus ubicaciones (vía bahía, neto cero allí)
          if (areaEmpaqueId) {
            await trasladarAEmpaque(em, item.productId, areaEmpaqueId, n);
            await descontarDeEmpaque(em, item.productId, n);
          }
          item.cantidadDespachada += n;
        } else {
          // Caja ABIERTA o pedido APROBADO: las unidades quedan bloqueadas
          // en la bahía de empaque, como recién alistadas
          await this.movements.apply(
            {
              productId: item.productId,
              tipo: MovementType.BLOQUEO_ALISTAMIENTO,
              cantidadBloqueadaDelta: n,
              docTipo: 'PEDIDO',
              docId: order.id,
              usuarioId: user.id,
            },
            em,
          );
          if (areaEmpaqueId) {
            await trasladarAEmpaque(em, item.productId, areaEmpaqueId, n);
          }
        }
        if (cajaDestino) {
          // Empacar en la última caja creada (upsert del conteo por línea)
          await em.query(
            `INSERT INTO box_items (id, box_id, order_item_id, product_id, empresa_id, codigo, cantidad)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6)
             ON CONFLICT (box_id, order_item_id)
             DO UPDATE SET cantidad = box_items.cantidad + EXCLUDED.cantidad`,
            [cajaDestino.id, item.id, item.productId, order.empresaId, item.codigo, n],
          );
          marcarCaja(cajaDestino.id, cajaDestino.box_id, cajaDestino.estado).agregadas += n;
        }
        if (contar) {
          item.cantidad += n;
          item.cantidadAlistada += n;
        }
      };

      // 1) SALIDAS: el exceso (alistada − facturada) retorna al inventario
      for (const { item, delta } of cambios.filter((c) => c.delta < 0)) {
        const exceso = -delta;
        let restante = exceso;
        let retornoDespachadas = 0; // venían de cajas CERRADAS (salieron del stock)
        let retornoBloqueadas = 0;  // alistadas sin despachar (aún bloqueadas)

        // 1) Retirar de las cajas del despacho, de la más reciente a la más
        //    antigua (las unidades de caja abierta siguen bloqueadas; las de
        //    caja cerrada ya habían salido del inventario).
        const filas: {
          box_item_id: string;
          box_pk: string;
          cantidad: number;
          box_ref: string;
          box_estado: string;
        }[] = await em.query(
          `SELECT bi.id AS box_item_id, bi.box_id AS box_pk, bi.cantidad,
                  b.box_id AS box_ref, b.estado AS box_estado
             FROM box_items bi
             JOIN boxes b ON b.id = bi.box_id
            WHERE bi.order_item_id = $1
            ORDER BY b.numero_en_despacho DESC`,
          [item.id],
        );
        for (const fila of filas) {
          if (restante <= 0) break;
          const tomar = Math.min(Number(fila.cantidad), restante);
          const nuevaCant = Number(fila.cantidad) - tomar;
          if (nuevaCant <= 0) {
            await em.query(`DELETE FROM box_items WHERE id = $1`, [
              fila.box_item_id,
            ]);
          } else {
            await em.query(
              `UPDATE box_items SET cantidad = $2 WHERE id = $1`,
              [fila.box_item_id, nuevaCant],
            );
          }
          marcarCaja(fila.box_pk, fila.box_ref, fila.box_estado).retiradas += tomar;
          if (fila.box_estado === 'CERRADA') {
            retornoDespachadas += tomar;
            item.cantidadDespachada -= tomar;
            // La unidad vuelve a existir físicamente en la bodega (bahía,
            // de donde sale a su ubicación oficial más abajo)
            if (areaEmpaqueId) {
              await sumarEnEmpaque(em, item.productId, areaEmpaqueId, tomar);
            }
          } else {
            retornoBloqueadas += tomar;
          }
          restante -= tomar;
        }

        // 2) Lo que no estaba en cajas: alistado y bloqueado en la bahía
        retornoBloqueadas += restante;

        // 3) Movimiento de reingreso: las despachadas vuelven a sumar en
        //    Cantidad; las bloqueadas se liberan del bloqueo
        await this.movements.apply(
          {
            productId: item.productId,
            tipo: MovementType.REINGRESO_DEVOLUCION,
            cantidadDelta: retornoDespachadas,
            cantidadBloqueadaDelta: -retornoBloqueadas,
            docTipo: 'PEDIDO',
            docId: order.id,
            usuarioId: user.id,
          },
          em,
        );

        // 4) Las unidades retornadas salen de la bahía de empaque a la
        //    ubicación oficial del producto (o a tránsito si no tiene)
        await sacarDeEmpaque(em, item.productId, exceso);

        // 5) La línea del pedido refleja la factura corregida; si queda en
        //    cero, se elimina
        item.cantidad -= exceso;
        item.cantidadAlistada -= exceso;
        if (item.cantidad <= 0) {
          await em.remove(item);
        } else {
          item.valorTotal = (item.cantidad * Number(item.valorUnidad)) as any;
          await em.save(item);
        }
      }

      // 6) ENTRADAS en líneas existentes: lo facturado por encima de lo
      //    alistado sale del inventario (a la última caja si está
      //    Despachado; a la bahía bloqueada si está Aprobado)
      for (const { item, delta } of cambios.filter((c) => c.delta > 0)) {
        await agregarUnidades(item, delta);
        item.valorTotal = (item.cantidad * Number(item.valorUnidad)) as any;
        await em.save(item);
      }

      // 7) Productos NUEVOS de la factura: se crea la línea ya ajustada
      //    (valor unitario de la factura; si no lo trae, el precio del
      //    catálogo) y sus unidades entran como cualquier otra entrada
      for (const n of nuevos) {
        const info = productosFactura.get(n.productId)!;
        const producto = await em.findOne(Product, { where: { id: n.productId } });
        const valor = info.valorUnitario ?? Number(producto?.precio ?? 0);
        const item = em.create(OrderItem, {
          orderId: id,
          productId: n.productId,
          codigo: info.codigo,
          descripcion: info.descripcion,
          marca: producto?.marca ?? null,
          cantidad: n.cantidad,
          cantidadAlistada: n.cantidad,
          cantidadDespachada: 0,
          valorUnidad: valor as any,
          valorTotal: (n.cantidad * valor) as any,
        });
        await em.save(item);
        // Efecto de inventario/caja (despachada en caja cerrada, bloqueada
        // en bahía si no); las cantidades de la línea ya quedaron creadas
        await agregarUnidades(item, n.cantidad, false);
        await em.save(item);
      }

      // 8) Una caja CERRADA que quedó sin ítems se reabre (afecta la caja,
      //    como pide el ajuste); las que conservan ítems quedan cerradas
      //    con su nuevo conteo
      for (const [boxPk, caja] of cajasPorPk) {
        if (caja.estado !== 'CERRADA') continue;
        const quedan: { total: string }[] = await em.query(
          `SELECT COALESCE(SUM(cantidad), 0)::text AS total FROM box_items WHERE box_id = $1`,
          [boxPk],
        );
        if (Number(quedan[0].total) === 0) {
          await em.query(
            `UPDATE boxes SET estado = 'ABIERTA', cerrada_at = NULL WHERE id = $1`,
            [boxPk],
          );
          caja.reabierta = true;
        }
      }

      // 9) El pedido queda amarrado a la factura corregida (mismo número),
      //    sin cambiar de estado (sigue Aprobado o Despachado)
      order.numeroFactura = d.numeroFactura ?? order.numeroFactura;
      order.facturaOcrDocumentId = dto.ocrDocumentId;
      await em.save(order);

      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_AJUSTADO_POR_FACTURA',
          tabla: TABLA,
          registroId: id,
          valorAnterior: {
            estado: order.estado,
            numeroFactura: facturaAnterior,
            items: anterior,
          },
          valorNuevo: {
            estado: order.estado,
            numeroFactura: order.numeroFactura,
            ajustes: cambios.map(({ item, delta, facturada }) => ({
              codigo: item.codigo,
              cantidadFacturada: facturada,
              retornadas: delta < 0 ? -delta : 0,
              agregadas: delta > 0 ? delta : 0,
            })),
            nuevos: nuevos.map((n) => ({
              codigo: productosFactura.get(n.productId)!.codigo,
              cantidad: n.cantidad,
            })),
            cajasAfectadas: [...cajasPorPk.values()].map((c) => ({
              caja: c.caja,
              retiradas: c.retiradas,
              agregadas: c.agregadas,
              reabierta: c.reabierta,
            })),
          },
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  /**
   * I61: ajuste de precios del pedido por el Administrador, en CUALQUIER
   * estado (incluidos Alistado, Aprobado y Despachado). Solo cambia los
   * valores unitarios/totales de las líneas indicadas; no toca cantidades,
   * alistamiento ni estado. Cada cambio queda en auditoría con antes/después.
   */
  async adjustPrices(id: string, dto: AdjustPricesDto, user: Usuario) {
    const order = await this.findOne(id);
    const items = await this.items.find({ where: { orderId: id } });
    const porId = new Map(items.map((i) => [i.id, i]));
    const cambios: { itemId: string; codigo: string; antes: number; despues: number }[] = [];
    for (const ajuste of dto.items) {
      const item = porId.get(ajuste.itemId);
      if (!item) {
        throw new BadRequestException(
          `El ítem ${ajuste.itemId} no pertenece a este pedido`,
        );
      }
      const valor = Number(ajuste.valorUnidad);
      if (!Number.isFinite(valor) || valor < 0) {
        throw new BadRequestException('valorUnidad debe ser un número mayor o igual a cero');
      }
      const antes = Number(item.valorUnidad);
      if (antes !== valor) {
        cambios.push({ itemId: item.id, codigo: item.codigo, antes, despues: valor });
      }
      item.valorUnidad = valor as any;
      item.valorTotal = (item.cantidad * valor) as any;
    }
    await this.items.save([...porId.values()]);
    await this.audit.log({
      usuarioId: user.id,
      usuarioUsername: user.username,
      accion: 'PEDIDO_PRECIOS_AJUSTADOS',
      tabla: TABLA,
      registroId: id,
      valorAnterior: { estado: order.estado, precios: cambios.map((c) => ({ codigo: c.codigo, valor: c.antes })) },
      valorNuevo: { estado: order.estado, precios: cambios.map((c) => ({ codigo: c.codigo, valor: c.despues })) },
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // Cancelación (Generador): libera cantidades bloqueadas
  // ---------------------------------------------------------------

  async cancel(id: string, motivo: string | undefined, user: Usuario) {
    const order = await this.findOne(id);
    // B-2: la cancelación solo procede antes del empaque (whitelist acordada)
    const cancelables: OrderStatus[] = [
      OrderStatus.ABIERTO,
      OrderStatus.PENDIENTE_CORRECCION,
      OrderStatus.ALISTADO,
    ];
    if (!cancelables.includes(order.estado)) {
      throw new BadRequestException(
        `No se puede cancelar un pedido en estado ${order.estado}; solo Abierto, Pendiente corrección o Alistado`,
      );
    }
    const estadoAnterior = order.estado;
    const items = await this.items.find({ where: { orderId: id } });
    await this.dataSource.transaction(async (em) => {
      for (const item of items) {
        // C-2: solo se libera lo alistado NO despachado. Las unidades ya
        // despachadas liberaron su bloqueo en el cierre de caja; liberarlas
        // de nuevo corrompería cantidad_bloqueada (doble liberación).
        const pendienteLiberar = item.cantidadAlistada - item.cantidadDespachada;
        if (pendienteLiberar > 0) {
          await this.movements.apply(
            {
              productId: item.productId,
              tipo: MovementType.LIBERACION_BLOQUEO,
              cantidadBloqueadaDelta: -pendienteLiberar,
              docTipo: 'PEDIDO',
              docId: order.id,
              usuarioId: user.id,
            },
            em,
          );
        }
        // I63: las unidades liberadas salen de la bahía de empaque: si el
        // producto tiene ubicación asignada, regresan a ella; si no, quedan
        // en tránsito. No deben quedar visibles en el área de empaque.
        if (pendienteLiberar > 0) {
          await sacarDeEmpaque(em, item.productId, pendienteLiberar);
        }
        // Se conserva cantidadAlistada = cantidadDespachada como registro
        // histórico de lo ya entregado (constraint: despachada <= alistada)
        if (item.cantidadAlistada !== item.cantidadDespachada) {
          item.cantidadAlistada = item.cantidadDespachada;
          await em.save(item);
        }
      }
      order.estado = OrderStatus.CANCELADO;
      order.motivoCancelacion = motivo?.trim() || null;
      order.canceladoAt = new Date();
      await em.save(order);
      await this.audit.log(
        {
          usuarioId: user.id,
          usuarioUsername: user.username,
          accion: 'PEDIDO_CANCELADO',
          tabla: TABLA,
          registroId: id,
          valorAnterior: { estado: estadoAnterior },
          valorNuevo: { estado: OrderStatus.CANCELADO },
          motivo: motivo ?? null,
        },
        em,
      );
    });
    return this.getDetalle(id);
  }

  // ---------------------------------------------------------------
  // I67: borradores de digitación (sin número y sin bloqueo de stock)
  // ---------------------------------------------------------------

  /**
   * Mis borradores, el más reciente primero. El borrador es personal: solo
   * su creador lo ve y lo retoma (cada operario recupera SU trabajo).
   */
  async listarBorradores(user: Usuario) {
    const drafts = await this.drafts.find({
      where: { userId: user.id },
      order: { updatedAt: 'DESC' },
    });
    return drafts.map((d) => {
      const p = (d.payload ?? {}) as Record<string, any>;
      const items = Array.isArray(p.items) ? p.items : [];
      return {
        id: d.id,
        empresaId: d.empresaId,
        clienteId: typeof p.clienteId === 'string' ? p.clienteId : null,
        productos: items.filter(
          (i: any) =>
            String(i?.referencia ?? '').trim() || String(i?.descripcion ?? '').trim(),
        ).length,
        via: p.via === 'OCR' ? 'OCR' : 'MANUAL',
        payload: d.payload,
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      };
    });
  }

  /** Crea el borrador del formulario (primera vez que hay contenido). */
  async guardarBorrador(dto: SaveOrderDraftDto, user: Usuario) {
    const draft = await this.drafts.save(
      this.drafts.create({
        userId: user.id,
        empresaId: dto.empresaId ?? null,
        payload: dto.payload,
      }),
    );
    return { id: draft.id, updatedAt: draft.updatedAt };
  }

  /** Reemplaza el contenido del borrador (guardado automático sucesivo). */
  async actualizarBorrador(id: string, dto: SaveOrderDraftDto, user: Usuario) {
    const draft = await this.borradorPropio(id, user);
    draft.empresaId = dto.empresaId ?? draft.empresaId;
    draft.payload = dto.payload;
    const saved = await this.drafts.save(draft);
    return { id: saved.id, updatedAt: saved.updatedAt };
  }

  /** Descarta el borrador (el usuario decide empezar de cero). */
  async eliminarBorrador(id: string, user: Usuario) {
    const draft = await this.borradorPropio(id, user);
    await this.drafts.delete(draft.id);
    return { eliminado: true };
  }

  /**
   * Convierte el borrador en pedido real: mapea el formulario guardado al
   * DTO de creación y pasa por create() (mismas validaciones de catálogos,
   * existencias y OCR de siempre); el consecutivo SIGLAS-#### se asigna en
   * ese momento — nunca antes. Si la creación falla, el borrador se
   * conserva intacto para corregir y reintentar.
   */
  async confirmarBorrador(id: string, user: Usuario) {
    const draft = await this.borradorPropio(id, user);
    const p = (draft.payload ?? {}) as Record<string, any>;
    if (!draft.empresaId) {
      throw new BadRequestException('El borrador no tiene empresa asociada');
    }
    if (typeof p.clienteId !== 'string' || !p.clienteId) {
      throw new BadRequestException('El borrador no tiene cliente seleccionado');
    }
    const items = (Array.isArray(p.items) ? p.items : [])
      .filter((i: any) => String(i?.referencia ?? '').trim())
      .map((i: any) => ({
        referencia: String(i.referencia).trim(),
        cantidad: Number(i.cantidad) || 0,
        ...(i.valorUnidad !== '' && i.valorUnidad != null
          ? { valorUnidad: Number(i.valorUnidad) }
          : {}),
      }));
    const via = p.via === 'OCR' ? 'OCR' : 'MANUAL';
    const dto: CreateOrderDto = {
      empresaId: draft.empresaId,
      clienteId: String(p.clienteId),
      ...(typeof p.comercialId === 'string' && p.comercialId
        ? { comercialId: p.comercialId }
        : {}),
      ...(typeof p.ciudad === 'string' && p.ciudad.trim() ? { ciudad: p.ciudad } : {}),
      ...(typeof p.direccionId === 'string' && p.direccionId
        ? { direccionId: p.direccionId }
        : {}),
      ...(typeof p.notas === 'string' && p.notas.trim() ? { notas: p.notas } : {}),
      ...(typeof p.ocrDocumentId === 'string' && p.ocrDocumentId
        ? { ocrDocumentId: p.ocrDocumentId }
        : {}),
      items,
    };
    const pedido = await this.create(dto, user, via);
    await this.drafts.delete(draft.id);
    return pedido;
  }

  /** El borrador es personal: otro usuario no lo encuentra (404). */
  private async borradorPropio(id: string, user: Usuario): Promise<OrderDraft> {
    const draft = await this.drafts.findOne({ where: { id } });
    if (!draft || draft.userId !== user.id) {
      throw new NotFoundException('Borrador no encontrado');
    }
    return draft;
  }

  // ---------------------------------------------------------------
  // Listado y detalle
  // ---------------------------------------------------------------

  async findAll(
    empresaId?: string,
    estado?: OrderStatus,
    clienteId?: string,
    comercialId?: string | null,
    limite?: number,
    pagina = 1,
  ) {
    // I75: un COMERCIAL sin comercial asociado no ve ningún pedido
    // (fail-closed; antes el filtro se omitía y veía todos los pedidos).
    if (comercialId === null) return { items: [], total: 0 };
    const where: any = {};
    if (empresaId) where.empresaId = empresaId;
    if (estado) where.estado = estado;
    if (clienteId) where.clienteId = clienteId;
    // Tablero del comercial (M02): solo pedidos asociados a su comercial
    if (comercialId) where.comercialId = comercialId;
    // I43: limite=0 (o «todos») quita el tope; sin parámetro se conserva 200.
    // I56: skip/take por página y total para el paginador del frontend.
    const take = limite === 0 ? undefined : (limite ?? 200);
    const [pedidos, total] = await this.orders.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      ...(take === undefined ? {} : { skip: (pagina - 1) * take, take }),
    });
    // I21: la tabla de pedidos necesita el nombre del cliente — el listado
    // no cargaba la relación y la columna salía siempre vacía ("—").
    const ids = [...new Set(pedidos.map((p) => p.clienteId))];
    const clientes = ids.length
      ? await this.dataSource.getRepository(Client).find({
          where: ids.map((id) => ({ id })),
        })
      : [];
    const porId = new Map(clientes.map((c) => [c.id, c]));
    const items = pedidos.map((p) => {
      const cliente = porId.get(p.clienteId);
      return {
        ...p,
        cliente: cliente
          ? { id: cliente.id, nombre: cliente.nombre, identificacion: cliente.identificacion }
          : null,
      };
    });
    return { items, total };
  }

  /**
   * I75: un COMERCIAL solo alcanza pedidos de su comercial. Fail-closed:
   * si no tiene comercial asociado no alcanza ninguno (respuesta 404 para
   * no revelar la existencia del registro).
   */
  private assertAccesoComercial(order: { comercialId: string | null }, user?: Usuario) {
    if (user?.rol === 'COMERCIAL'
        && (!(user as any).comercialId || order.comercialId !== (user as any).comercialId)) {
      throw new NotFoundException('Pedido no encontrado');
    }
  }

  async getDetalle(id: string, user?: Usuario) {
    const order = await this.findOne(id);
    // Tablero del comercial (M02): solo pedidos de su comercial
    this.assertAccesoComercial(order, user);
    const items = await this.items.find({
      where: { orderId: id },
      order: { createdAt: 'ASC' },
    });
    const itemsConPendiente = items.map((i) => ({
      ...i,
      pendiente: i.cantidad - i.cantidadAlistada,
    }));
    const valorTotal = items.reduce((acc, i) => acc + Number(i.valorTotal), 0);
    const cliente = await this.dataSource
      .getRepository('clients')
      .findOne({ where: { id: order.clienteId } }) as any;
    // I19: trazabilidad de usuario en cada hito del pedido (nombres, no UUIDs)
    const usuarios = await this.resolverUsuarios([
      order.createdBy,
      order.alistadoPor,
      order.aprobadoPor,
    ]);
    return {
      ...order,
      items: itemsConPendiente,
      valorTotal,
      cliente: cliente
        ? {
            id: cliente.id,
            nombre: cliente.nombre,
            identificacion: cliente.identificacion,
            direccion: cliente.direccion,
            telefonos: cliente.telefonos,
            ciudad: cliente.ciudad,
          }
        : null,
      trazabilidad: {
        creadoPor: usuarios.get(order.createdBy) ?? null,
        alistadoPor: usuarios.get(order.alistadoPor) ?? null,
        aprobadoPor: usuarios.get(order.aprobadoPor) ?? null,
      },
    };
  }

  /** I19: UUID de usuario → { id, nombre, username } en una sola consulta. */
  private async resolverUsuarios(
    ids: (string | null | undefined)[],
  ): Promise<Map<string, { id: string; nombre: string; username: string }>> {
    const unicos = [...new Set(ids.filter((x): x is string => !!x))];
    const mapa = new Map<string, { id: string; nombre: string; username: string }>();
    if (!unicos.length) return mapa;
    const usuarios = await this.dataSource.getRepository(User).find({
      where: unicos.map((id) => ({ id })),
    });
    for (const u of usuarios) {
      mapa.set(u.id, { id: u.id, nombre: u.nombre, username: u.username });
    }
    return mapa;
  }

  private async findOne(id: string): Promise<Order> {
    const order = await this.orders.findOne({ where: { id } });
    if (!order) throw new NotFoundException('Pedido no encontrado');
    return order;
  }

  /** M08: Comercial automático para usuarios Comercial; manual para otros. */
  /** I29: empresa, cliente y comercial del pedido deben existir. */
  private async validarCatalogosPedido(
    dto: CreateOrderDto,
    comercialId: string | null,
  ): Promise<void> {
    const empresa = await this.dataSource
      .getRepository(Company)
      .findOne({ where: { id: dto.empresaId } });
    if (!empresa) throw new NotFoundException(`Empresa no encontrada (${dto.empresaId})`);
    const cliente = await this.dataSource
      .getRepository(Client)
      .findOne({ where: { id: dto.clienteId } });
    if (!cliente) throw new NotFoundException(`Cliente no encontrado (${dto.clienteId})`);
    if (comercialId) {
      const comercial = await this.dataSource
        .getRepository(Comercial)
        .findOne({ where: { id: comercialId } });
      if (!comercial) throw new NotFoundException(`Comercial no encontrado (${comercialId})`);
    }
  }

  private resolveComercial(dto: CreateOrderDto, user: Usuario): string | null {
    if (user.rol === Role.COMERCIAL) {
      if (!user.comercialId) {
        throw new BadRequestException(
          'El usuario Comercial no tiene un comercial asociado',
        );
      }
      return user.comercialId;
    }
    if (!dto.comercialId) {
      throw new BadRequestException(
        'Debe indicar el comercial del pedido',
      );
    }
    return dto.comercialId;
  }

  /**
   * Resuelve referencias a productos de la empresa y valida disponibilidad
   * (cantidad − bloqueada, excluyendo lo ya alistado por este mismo pedido
   * en correcciones).
   */
  private async resolverItems(
    empresaId: string,
    itemsDto: OrderItemDto[],
    actuales: OrderItem[] = [],
  ): Promise<ItemResuelto[]> {
    const matcher = await this.buildMatcher(empresaId);
    const alistadaPropia = new Map(actuales.map((i) => [i.productId, i.cantidadAlistada]));
    const agregados = new Map<string, number>();
    const resueltos: ItemResuelto[] = [];
    for (const it of itemsDto) {
      const { producto } = matcher.match(it.referencia);
      if (!producto) {
        throw new BadRequestException(
          `Producto no encontrado en la empresa para la referencia '${it.referencia}'`,
        );
      }
      agregados.set(producto.id, (agregados.get(producto.id) ?? 0) + it.cantidad);
      resueltos.push({
        producto,
        cantidad: it.cantidad,
        valorUnidad: it.valorUnidad ?? Number(producto.precio),
      });
    }
    // Disponibilidad por producto agregado (M08 paso 2: cantidad − bloqueada)
    for (const [productId, total] of agregados) {
      const r = resueltos.find((x) => x.producto.id === productId)!;
      const disponible =
        r.producto.cantidad -
        (r.producto.cantidadBloqueada - (alistadaPropia.get(productId) ?? 0));
      if (total > disponible) {
        throw new BadRequestException(
          `Sin disponibilidad para ${r.producto.codigo}: pedida ${total}, disponible ${disponible} ` +
            `(cantidad ${r.producto.cantidad} − bloqueada ${r.producto.cantidadBloqueada})`,
        );
      }
    }
    return resueltos;
  }

  /** Consecutivo SIGLAS-#### independiente por empresa (UPSERT atómico). */
  private async siguienteConsecutivo(em: EntityManager, empresaId: string): Promise<string> {
    const empresa = await em
      .getRepository('companies')
      .findOne({ where: { id: empresaId } }) as any;
    if (!empresa) throw new NotFoundException('Empresa no encontrada');
    const rows: { ultimo: number }[] = await em.query(
      `INSERT INTO order_counters (empresa_id, ultimo) VALUES ($1, 1)
       ON CONFLICT (empresa_id) DO UPDATE SET ultimo = order_counters.ultimo + 1
       RETURNING ultimo`,
      [empresaId],
    );
    return `${empresa.siglas}-${String(rows[0].ultimo).padStart(4, '0')}`;
  }

  private async buildMatcher(empresaId: string): Promise<InboundMatcher> {
    const productos = await this.dataSource.getRepository(Product).find({
      where: { empresaId },
    });
    const ids = new Set(productos.map((p) => p.id));
    const barcodes = await this.dataSource.getRepository(ProductBarcode).find();
    const map = new Map<string, string>();
    for (const b of barcodes) {
      if (ids.has(b.productId)) map.set(b.barcode.trim().toUpperCase(), b.productId);
    }
    return new InboundMatcher(productos, map);
  }
}
