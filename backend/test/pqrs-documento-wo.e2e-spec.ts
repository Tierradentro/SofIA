import { readFileSync } from 'fs';
import { join } from 'path';
import {
  createTestApp,
  loginAndSetPassword,
  resetTestDatabase,
  TestApp,
  ADMIN,
  ADMIN_NUEVA_CLAVE,
} from './helpers/test-app';

const PDF_DMC = readFileSync(join(__dirname, 'fixtures', 'devolucion-clientes-dmc857.pdf'));

/**
 * I81: ingreso de la mercancía devuelta con el documento WO «Devolución de
 * clientes» (DMC). El documento (PDF real DMC 857) se procesa por OCR; con
 * la factura aplicada (FEIR 10302) se recuperan pedido, despacho y cajas,
 * los productos devueltos se cruzan con el catálogo por descripción y el
 * cliente por NIT/nombre. La búsqueda manual por factura también recupera
 * el despacho y las cajas (tolerante a espacios: «FEIR 10302»).
 */
describe('Devoluciones — documento WO (DMC) (e2e)', () => {
  let t: TestApp;
  let adminToken: string;
  let generadorToken: string;
  let operadorToken: string;
  let comercialToken: string;
  let ireId: string;
  let clienteId: string;
  let pedido: any;
  let despacho: any;
  let caja: any;

  beforeAll(async () => {
    await resetTestDatabase();
    t = await createTestApp();
    adminToken = await loginAndSetPassword(t.http, ADMIN.username, ADMIN.password, ADMIN_NUEVA_CLAVE);
    const empresas = await t.dataSource.query(`SELECT id, nombre FROM companies`);
    ireId = empresas.find((e: any) => e.nombre === 'IRE').id;

    // Cliente del DMC: NIT con dígito de verificación en el documento
    // («901650443 6») — en SofIA queda la base sin el DV
    const cli = await t.http
      .post('/api/v1/clients')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ nombre: 'RECAM PARTES S.A.S', identificacion: '901650443', ciudad: 'Cali', direccion: 'CL 19 16 22' });
    expect(cli.status).toBe(201);
    clienteId = cli.body.id;
    const com = await t.http
      .post('/api/v1/comerciales')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ nombre: 'Comercial DMC', identificacion: 'C-DMC' });

    for (const [username, rol, extra] of [
      ['generador.i81', 'GENERADOR', {}],
      ['operador.i81', 'OPERADOR', {}],
      ['comercial.i81', 'COMERCIAL', { comercialId: com.body.id }],
    ] as const) {
      await t.http
        .post('/api/v1/users')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          nombre: `Usuario ${username}`,
          username,
          email: `${username}@sofia.local`,
          rol,
          claveInicial: 'ClaveInicial1',
          ...(extra as any),
        });
    }
    generadorToken = await loginAndSetPassword(t.http, 'generador.i81', 'ClaveInicial1', 'ClaveNueva123');
    operadorToken = await loginAndSetPassword(t.http, 'operador.i81', 'ClaveInicial1', 'ClaveNueva123');
    comercialToken = await loginAndSetPassword(t.http, 'comercial.i81', 'ClaveInicial1', 'ClaveNueva123');

    // Dos productos del DMC con la descripción exacta del catálogo
    for (const [codigo, descripcion, barcode] of [
      ['PIST-001', 'JGO PISTONES CHEVROLET AVEO SAIL 1.4 (STD) SULOY', '7700001'],
      ['PIST-012', 'JGO PISTONES MOTOR KIA PICANTO - SANTRO 1.1 (STD) SULOY', '7700012'],
    ] as const) {
      const p = await t.http
        .post('/api/v1/products')
        .set('Authorization', `Bearer ${generadorToken}`)
        .send({ empresaId: ireId, codigo, descripcion, unidadMedida: 'UND', precio: 142000 });
      expect(p.status).toBe(201);
      await t.dataSource.query(`UPDATE products SET cantidad=20 WHERE id=$1`, [p.body.id]);
      const b = await t.http
        .post(`/api/v1/products/${p.body.id}/barcode`)
        .set('Authorization', `Bearer ${generadorToken}`)
        .send({ barcode, origen: 'MANUAL' });
      expect(b.status).toBe(201);
    }

    // Pedido facturado con la factura que abona el DMC (FEIR 10302) y
    // despachado con una caja cerrada
    const ped = await t.http
      .post('/api/v1/orders')
      .set('Authorization', `Bearer ${generadorToken}`)
      .send({
        empresaId: ireId,
        clienteId,
        comercialId: com.body.id,
        items: [
          { referencia: 'PIST-001', cantidad: 1 },
          { referencia: 'PIST-012', cantidad: 15 },
        ],
      });
    expect(ped.status).toBe(201);
    for (const [scanCode, cantidad] of [['7700001', 1], ['7700012', 15]] as const) {
      const scan = await t.http
        .post(`/api/v1/orders/${ped.body.id}/scan`)
        .set('Authorization', `Bearer ${operadorToken}`)
        .send({ modo: 'COMPLETO', codigo: scanCode, cantidad });
      expect(scan.status).toBe(201);
    }
    await t.http.post(`/api/v1/orders/${ped.body.id}/finalizar-picking`).set('Authorization', `Bearer ${operadorToken}`);
    await t.dataSource.query(
      `UPDATE orders SET estado='APROBADO', aprobado_at=now(), numero_factura='FEIR10302' WHERE id=$1`,
      [ped.body.id],
    );
    pedido = ped.body;

    const d = await t.http
      .post('/api/v1/dispatches')
      .set('Authorization', `Bearer ${generadorToken}`)
      .send({ orderId: pedido.id });
    expect(d.status).toBe(201);
    despacho = d.body;
    await t.http.post(`/api/v1/dispatches/${despacho.id}/aprobar`).set('Authorization', `Bearer ${generadorToken}`);
    const box = await t.http.post(`/api/v1/dispatches/${despacho.id}/boxes`).set('Authorization', `Bearer ${operadorToken}`);
    caja = box.body;
    for (const [scanCode, cantidad] of [['7700001', 1], ['7700012', 15]] as const) {
      await t.http
        .post(`/api/v1/dispatches/${despacho.id}/boxes/${caja.id}/scan`)
        .set('Authorization', `Bearer ${operadorToken}`)
        .send({ codigo: scanCode, cantidad });
    }
    await t.http.post(`/api/v1/dispatches/${despacho.id}/boxes/${caja.id}/cerrar`).set('Authorization', `Bearer ${operadorToken}`);
    await t.http.post(`/api/v1/dispatches/${despacho.id}/finalizar-empaque`).set('Authorization', `Bearer ${operadorToken}`);
    const salida = await t.http
      .post(`/api/v1/dispatches/${despacho.id}/transporte`)
      .set('Authorization', `Bearer ${generadorToken}`)
      .send({ tipo: 'INTERNA', nombreTransporte: 'Flota Propia' });
    expect(salida.status).toBe(201);
  }, 120000);

  afterAll(async () => {
    await t.app.close();
    await t.dataSource.destroy().catch(() => undefined);
  });

  it('procesa el DMC: productos devueltos, cliente y asociación por la factura', async () => {
    const res = await t.http
      .post('/api/v1/pqrs/documento-wo')
      .set('Authorization', `Bearer ${operadorToken}`)
      .attach('file', PDF_DMC, { filename: 'DMC 857.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(201);

    // Cabecera del documento
    expect(res.body.documento).toBe('857');
    expect(res.body.factura).toBe('FEIR10302');
    expect(res.body.fecha).toBe('2026-11-25');
    expect(res.body.clienteTexto).toBe('RECAM PARTES S.A.S');
    // Cliente cruzado por NIT (el del documento trae DV: 901650443 6)
    expect(res.body.cliente?.id).toBe(clienteId);

    // Productos devueltos: los 13 del documento, cruzados por descripción
    expect(res.body.items).toHaveLength(13);
    const pistones = res.body.items.find((i: any) => i.descripcion?.includes('AVEO SAIL 1.4 (STD)'));
    expect(pistones.producto?.codigo).toBe('PIST-001');
    expect(pistones.cantidad).toBe(1);
    expect(pistones.producto?.empresaNombre).toBe('IRE');
    const santro = res.body.items.find((i: any) => i.descripcion?.includes('SANTRO'));
    expect(santro.producto?.codigo).toBe('PIST-012');
    expect(santro.cantidad).toBe(15);
    // Los que no están en el catálogo quedan marcados sin cruce (nunca se adivina)
    const sinCruce = res.body.items.filter((i: any) => !i.producto);
    expect(sinCruce.length).toBe(11);

    // Con la factura aplicada se recuperan pedido, despacho y cajas
    expect(res.body.asociacion.pedidos.map((p: any) => p.id)).toContain(pedido.id);
    expect(res.body.asociacion.despachos.map((d: any) => d.id)).toContain(despacho.id);
    expect(res.body.asociacion.cajas.map((c: any) => c.boxId)).toContain(caja.boxId);

    // Auditoría del procesamiento
    const audit = await t.dataSource.query(
      `SELECT accion FROM audit_logs WHERE accion='PQRS_DOCUMENTO_WO'`,
    );
    expect(audit).toHaveLength(1);

    // El documento queda almacenado como soporte permanente
    const doc = await t.dataSource.query(
      `SELECT es_temporal FROM documents d
       JOIN ocr_documents o ON o.document_id = d.id WHERE o.id=$1`,
      [res.body.ocrDocumentId],
    );
    expect(doc[0].es_temporal).toBe(false);
  });

  it('RBAC: el Comercial no puede procesar el documento WO', async () => {
    const res = await t.http
      .post('/api/v1/pqrs/documento-wo')
      .set('Authorization', `Bearer ${comercialToken}`)
      .attach('file', PDF_DMC, { filename: 'DMC 857.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(403);
  });

  it('búsqueda manual por factura recupera pedido, despacho y cajas (tolerante a espacios)', async () => {
    // Con espacio, como viene impreso en el documento («FEIR 10302»)
    const res = await t.http
      .get('/api/v1/pqrs/buscar?factura=FEIR%2010302')
      .set('Authorization', `Bearer ${operadorToken}`);
    expect(res.status).toBe(200);
    expect(res.body.pedidos.map((p: any) => p.id)).toContain(pedido.id);
    expect(res.body.despachos.map((d: any) => d.id)).toContain(despacho.id);
    expect(res.body.cajas.map((c: any) => c.boxId)).toContain(caja.boxId);

    // Sin espacio, como quedó almacenada
    const sinEspacio = await t.http
      .get('/api/v1/pqrs/buscar?factura=FEIR10302')
      .set('Authorization', `Bearer ${generadorToken}`);
    expect(sinEspacio.body.despachos.map((d: any) => d.id)).toContain(despacho.id);
  });

  it('flujo completo: caso creado con los datos del documento (producto, factura, despacho y caja)', async () => {
    const res = await t.http
      .post('/api/v1/pqrs')
      .set('Authorization', `Bearer ${operadorToken}`)
      .send({
        clienteId,
        codigo: 'PIST-001',
        cantidad: 1,
        motivoCodigo: 'N04',
        descripcionCaso: 'Devolución de cliente según DMC 857',
        factura: 'FEIR10302',
        documento: 'DMC 857',
        orderId: pedido.id,
        dispatchId: despacho.id,
        boxId: caja.boxId,
      });
    expect(res.status).toBe(201);
    expect(res.body.estado).toBe('ABIERTA');
    expect(res.body.documento).toBe('DMC 857');
    // La factura coincide con la del pedido: automática, no manual
    expect(res.body.factura).toBe('FEIR10302');
    expect(res.body.facturaManual).toBe(false);
    expect(res.body.pedido.numero).toBe(pedido.numero);
    expect(res.body.despacho.numero).toBe(despacho.numero);
    expect(res.body.boxId).toBe(caja.boxId);
  });
});
