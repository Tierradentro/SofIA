'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { api, obtenerSesion, Sesion, mensajeError } from '@/lib/api';
import { AppShell } from '@/components/app-shell';
import { PaginadorLista, usePaginacionLista, CLASE_BOTON_PRIMARIO, CLASE_BOTON_SECUNDARIO, EncabezadoPagina, LimiteLista, SelectorLimiteLista } from '@/components/ui';

interface Cliente { id: string; nombre: string }
interface Comercial { id: string; nombre: string }
interface Motivo { codigo: string; concepto: 'GARANTIA' | 'GARANTIA_NO_APLICA'; descripcion: string }

interface Soporte {
  id: string;
  tipo: 'RECEPCION' | 'SOLUCION';
  observacion: string | null;
  nombreOriginal: string | null;
}

/** I82: ítem del caso (caso multi-producto). */
interface CasoItem {
  id: string;
  codigo: string;
  descripcion: string;
  marca: string | null;
  cantidad: number;
  cantidadReingresada: number;
  empresa?: { id: string; nombre: string } | null;
}

interface Caso {
  id: string;
  clienteId: string;
  clienteNombre?: string;
  cliente?: { id: string; nombre: string } | null;
  comercial?: { id: string; nombre: string } | null;
  codigo: string;
  marca: string | null;
  descripcion: string;
  cantidad: number;
  cantidadReingresada: number;
  factura: string | null;
  facturaManual: boolean;
  facturaObservacion: string | null;
  /** I81: documento WO asociado al caso («DMC 857»). */
  documento?: string | null;
  motivoCodigo: string;
  motivo?: Motivo | null;
  detalle: string | null;
  descripcionCaso: string;
  solucionCaso: string | null;
  notas: string | null;
  prioridad: 'ALTA' | 'MEDIA' | 'BAJA';
  estado: 'ABIERTA' | 'PENDIENTE_CORRECCION' | 'CERRADA' | 'CANCELADA';
  orderId: string | null;
  dispatchId: string | null;
  boxId: string | null;
  pedido?: { numero: string; numeroFactura: string | null; estado: string } | null;
  despacho?: { numero: string; estado: string } | null;
  /** I42: empresa a la que corresponde la devolución (la del producto). */
  empresa?: { id: string; nombre: string } | null;
  empresaNombre?: string | null;
  soportes?: Soporte[];
  /** I82: productos del caso (multi-ítem); el caso conserva el resumen del primero. */
  items?: CasoItem[];
  itemsCount?: number;
  createdAt: string;
  cerradaAt: string | null;
  /** I25: quién creó/recibió el caso y quién lo atendió */
  trazabilidad?: {
    creadoPor: { id: string; username: string; nombre: string; rol: string } | null;
    atendidoPor: { id: string; username: string; nombre: string; rol: string } | null;
  };
}

interface Busqueda {
  pedidos: { id: string; numero: string; numeroFactura: string | null }[];
  despachos: { id: string; numero: string; estado: string }[];
  cajas: { boxId: string; dispatchId: string; estado: string }[];
  /** I82: productos empacados en los despachos/pedidos encontrados. */
  productos: { productId: string; codigo: string; descripcion: string; cantidad: number }[];
}

/** I81: resultado del procesamiento de la «Devolución de clientes» (DMC) de WO. */
interface DocWo {
  ocrDocumentId: string;
  documento: string | null;
  factura: string | null;
  fecha: string | null;
  clienteTexto: string | null;
  cliente: { id: string; nombre: string; identificacion: string | null } | null;
  total: number | null;
  items: {
    descripcion: string | null;
    cantidad: number;
    valorUnitario: number | null;
    valorTotal: number | null;
    producto: {
      id: string;
      codigo: string;
      descripcion: string;
      marca: string | null;
      empresaNombre: string | null;
    } | null;
    criterio: string | null;
  }[];
  asociacion: Busqueda;
}

const ESTADOS: Record<Caso['estado'], string> = {
  ABIERTA: 'Abierta',
  PENDIENTE_CORRECCION: 'Pendiente corrección',
  CERRADA: 'Cerrada',
  CANCELADA: 'Cancelada',
};

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api/v1';

/**
 * M11/EP-08: devoluciones (PQRS).
 * Operador: crea el caso, adjunta soportes, solicita corrección, registra solución y cierra.
 * Generador: corrige, cancela y reingresa mercancía al inventario.
 */
export default function DevolucionesPage() {
  const router = useRouter();
  const [sesion, setSesion] = useState<Sesion | null>(null);
  const [lista, setLista] = useState<Caso[]>([]);
  // I43: cuántos registros muestra la lista (100, 500 o todos)
  const [limite, setLimite] = useState<LimiteLista>(100);
  // I56: paginación en cliente sobre la lista completa
  const { items: listaPagina, pagina, totalPaginas, irA } = usePaginacionLista(lista, limite);
  const [filtroEstado, setFiltroEstado] = useState('');
  const [caso, setCaso] = useState<Caso | null>(null);

  const [clientes, setClientes] = useState<Cliente[]>([]);
  const [comerciales, setComerciales] = useState<Comercial[]>([]);
  const [motivos, setMotivos] = useState<Motivo[]>([]);

  // Creación
  const [mostrarCrear, setMostrarCrear] = useState(false);
  const [clienteId, setClienteId] = useState('');
  const [comercialId, setComercialId] = useState('');
  const [codigo, setCodigo] = useState('');
  const [cantidad, setCantidad] = useState('1');
  const [motivoCodigo, setMotivoCodigo] = useState('');
  const [detalle, setDetalle] = useState('');
  const [descripcionCaso, setDescripcionCaso] = useState('');
  const [prioridad, setPrioridad] = useState<'ALTA' | 'MEDIA' | 'BAJA'>('MEDIA');
  const [factura, setFactura] = useState('');
  const [facturaObservacion, setFacturaObservacion] = useState('');
  const [notas, setNotas] = useState('');

  // Búsqueda de asociación (HU-044)
  const [terminoBusqueda, setTerminoBusqueda] = useState('');
  const [tipoBusqueda, setTipoBusqueda] = useState<'codigo' | 'boxId' | 'factura' | 'despacho'>('codigo');
  const [busqueda, setBusqueda] = useState<Busqueda | null>(null);
  const [orderIdSel, setOrderIdSel] = useState('');
  const [dispatchIdSel, setDispatchIdSel] = useState('');
  const [boxIdSel, setBoxIdSel] = useState('');
  // I81: ingreso con el documento «Devolución de clientes» (DMC) de WO
  const [archivoWo, setArchivoWo] = useState<File | null>(null);
  const [procesandoWo, setProcesandoWo] = useState(false);
  const [docWo, setDocWo] = useState<DocWo | null>(null);
  const [documentoWo, setDocumentoWo] = useState('');
  // I82: caso multi-producto — ítems a devolver y selección desde el despacho
  const [itemsCaso, setItemsCaso] = useState<{ codigo: string; descripcion: string; cantidad: number }[]>([]);
  const [selDespacho, setSelDespacho] = useState<Record<string, number>>({});
  const [itemReingresoId, setItemReingresoId] = useState('');

  // Soportes
  const [archivoSoporte, setArchivoSoporte] = useState<File | null>(null);
  const [obsSoporte, setObsSoporte] = useState('');
  const [tipoSoporte, setTipoSoporte] = useState<'RECEPCION' | 'SOLUCION'>('RECEPCION');

  // Corrección / cierre / cancelación / reingreso
  const [motivoSolCorreccion, setMotivoSolCorreccion] = useState('');
  const [corrCantidad, setCorrCantidad] = useState('');
  const [corrMotivo, setCorrMotivo] = useState('');
  const [corrNota, setCorrNota] = useState('');
  const [solucion, setSolucion] = useState('');
  const [motivoCancelar, setMotivoCancelar] = useState('');
  const [cantidadReingreso, setCantidadReingreso] = useState('');
  const [notasReingreso, setNotasReingreso] = useState('');
  // I42: bahías de devoluciones configuradas en la bodega y la elegida
  // para el ingreso de la mercancía aceptada.
  const [bahias, setBahias] = useState<{ id: string; etiqueta: string }[]>([]);
  const [bahiaId, setBahiaId] = useState('');
  // I43: sin bahías de devoluciones configuradas, el reingreso no se puede
  // hacer y el administrador debe crear una en «Bodega»; se muestra el aviso.
  const [sinBahias, setSinBahias] = useState(false);

  const [mensaje, setMensaje] = useState('');
  const [error, setError] = useState('');

  const rol = sesion?.usuario.rol;
  const esOperador = rol === 'OPERADOR' || rol === 'ADMINISTRADOR';
  const esGenerador = rol === 'GENERADOR' || rol === 'ADMINISTRADOR';

  useEffect(() => {
    const s = obtenerSesion();
    if (!s) return router.replace('/login');
    if (s.usuario.rol === 'API') return router.replace('/dashboard');
    setSesion(s);
    cargarLista();
    api<Cliente[]>('/clients').then(({ status, body }) => {
      if (status === 200 && body.length) {
        setClientes(body);
        setClienteId(body[0].id);
      }
    });
    api<Comercial[]>('/comerciales').then(({ status, body }) => {
      if (status === 200 && body.length) {
        setComerciales(body);
        setComercialId(body[0].id);
      }
    });
    api<Motivo[]>('/pqrs/motivos').then(({ status, body }) => {
      if (status === 200 && body.length) {
        setMotivos(body);
        setMotivoCodigo(body[0].codigo);
      }
    });
    // I42: catálogo de bahías de devoluciones (del mapa de la bodega)
    api<any>('/warehouses/map').then(({ status, body }) => {
      if (status !== 200) return;
      const lista: { id: string; etiqueta: string }[] = [];
      for (const piso of body.pisos ?? []) {
        for (const a of piso.areas ?? []) {
          if (a.tipo === 'BAHIA_DEVOLUCIONES' && a.activo !== false) {
            lista.push({
              id: a.id,
              etiqueta: `${a.alias || 'Bahía de devoluciones'} · Piso ${piso.numero}`,
            });
          }
        }
      }
      setBahias(lista);
      if (lista.length) setBahiaId(lista[0].id);
      setSinBahias(lista.length === 0);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function limpiarAvisos() {
    setMensaje('');
    setError('');
  }

  async function cargarLista(estado = filtroEstado) {
    const q = estado ? `?estado=${estado}` : '';
    const { status, body } = await api<Caso[]>(`/pqrs${q}`);
    if (status === 200) setLista(body);
  }

  async function cargarDetalle(id: string) {
    const { status, body } = await api<Caso>(`/pqrs/${id}`);
    if (status === 200) {
      setCaso(body);
      setItemReingresoId('');
    }
  }

  /** I25: el Generador retira un soporte cargado por error (casos abiertos). */
  async function eliminarSoporte(soporteId: string, nombre: string) {
    if (!caso) return;
    if (!window.confirm(`¿Retirar el soporte "${nombre}"? Esta acción no se puede deshacer.`)) return;
    limpiarAvisos();
    const ses = obtenerSesion();
    const res = await fetch(`${API_BASE}/pqrs/soportes/${soporteId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ses?.token}` },
    });
    if (res.ok) {
      setMensaje('Soporte retirado');
      cargarDetalle(caso.id);
    } else {
      const body = await res.json().catch(() => null);
      setError(body?.message ?? 'No se pudo retirar el soporte');
    }
  }

  async function buscar() {
    limpiarAvisos();
    setBusqueda(null);
    if (!terminoBusqueda.trim()) return;
    const { status, body } = await api<Busqueda>(
      `/pqrs/buscar?${tipoBusqueda}=${encodeURIComponent(terminoBusqueda.trim())}`,
    );
    if (status === 200) {
      setBusqueda(body);
      if (!body.pedidos.length && !body.despachos.length && !body.cajas.length) {
        setMensaje('Sin coincidencias: registre la factura manual u observación');
      }
    } else setError(mensajeError(body, 'Búsqueda fallida'));
  }

  /**
   * I81: procesa la «Devolución de clientes» (DMC) de World Office. El
   * documento trae la factura aplicada; con ella el backend recupera pedido,
   * despacho y cajas (igual que la búsqueda manual por factura).
   */
  async function procesarWo() {
    limpiarAvisos();
    if (!archivoWo) return setError('Seleccione el documento WO (PDF o imagen)');
    setProcesandoWo(true);
    setDocWo(null);
    try {
      const ses = obtenerSesion();
      const form = new FormData();
      form.append('file', archivoWo);
      const res = await fetch(`${API_BASE}/pqrs/documento-wo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ses?.token}` },
        body: form,
      });
      const body = await res.json().catch(() => null);
      if (res.status === 201 && body) {
        const doc = body as DocWo;
        setDocWo(doc);
        setDocumentoWo(doc.documento ? `DMC ${doc.documento}` : '');
        setBusqueda(doc.asociacion);
        // Preselecciona la primera coincidencia de la factura aplicada
        setOrderIdSel(doc.asociacion.pedidos[0]?.id ?? '');
        setDispatchIdSel(doc.asociacion.despachos[0]?.id ?? '');
        setBoxIdSel(doc.asociacion.cajas[0]?.boxId ?? '');
        if (doc.cliente) setClienteId(doc.cliente.id);
        if (doc.factura) setFactura(doc.factura);
        const cruzados = doc.items.filter((i) => i.producto).length;
        setMensaje(
          `Documento procesado: ${doc.items.length} productos devueltos ` +
            `(${cruzados} cruzados con el catálogo). ` +
            (doc.asociacion.pedidos.length
              ? `Factura ${doc.factura}: pedido, despacho y caja recuperados.`
              : 'Sin pedido asociado a la factura: puede buscarla manual.'),
        );
      } else {
        setError(mensajeError(body, 'No se pudo procesar el documento WO'));
      }
    } finally {
      setProcesandoWo(false);
    }
  }

  /** I82: agrega un producto al caso (mismo código → acumula la cantidad). */
  function agregarItem(cod: string, desc: string, cant: number) {
    const c = cod.trim();
    if (!c || cant < 1) return;
    setItemsCaso((prev) => {
      const i = prev.findIndex((x) => x.codigo.toUpperCase() === c.toUpperCase());
      if (i >= 0) {
        const copia = [...prev];
        copia[i] = { ...copia[i], cantidad: copia[i].cantidad + cant };
        return copia;
      }
      return [...prev, { codigo: c, descripcion: desc, cantidad: cant }];
    });
  }

  /** I82: agrega los productos marcados del despacho/pedido encontrado. */
  function agregarSeleccionados() {
    if (!busqueda) return;
    let n = 0;
    for (const p of busqueda.productos) {
      const cant = selDespacho[p.productId] ?? 0;
      if (cant > 0) {
        agregarItem(p.codigo, p.descripcion, cant);
        n++;
      }
    }
    if (n) {
      setMensaje(`${n} producto(s) agregados al caso`);
      setSelDespacho({});
    }
  }

  /** I82: un SOLO caso con todos los productos cruzados del documento WO. */
  function crearCasoDocumento() {
    if (!docWo) return;
    const cruzados = docWo.items.filter((i) => i.producto);
    if (!cruzados.length) {
      return setError('Ningún producto del documento cruza con el catálogo');
    }
    setItemsCaso(
      cruzados.map((i) => ({
        codigo: i.producto!.codigo,
        descripcion: i.producto!.descripcion,
        cantidad: i.cantidad,
      })),
    );
    setMostrarCrear(true);
    if (docWo.cliente) setClienteId(docWo.cliente.id);
    if (docWo.factura) setFactura(docWo.factura);
    setBusqueda(docWo.asociacion);
    setOrderIdSel(docWo.asociacion.pedidos[0]?.id ?? '');
    setDispatchIdSel(docWo.asociacion.despachos[0]?.id ?? '');
    setBoxIdSel(docWo.asociacion.cajas[0]?.boxId ?? '');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function crear() {
    limpiarAvisos();
    if (!itemsCaso.length && !codigo.trim()) {
      return setError('Agregue al menos un producto al caso');
    }
    const { status, body } = await api<any>('/pqrs', {
      method: 'POST',
      body: JSON.stringify({
        clienteId,
        comercialId: comercialId || undefined,
        // I82: lista de productos; codigo+cantidad queda como atajo de uno solo
        ...(itemsCaso.length
          ? { items: itemsCaso.map((i) => ({ codigo: i.codigo, cantidad: i.cantidad })) }
          : { codigo: codigo.trim(), cantidad: parseInt(cantidad, 10) || 1 }),
        motivoCodigo,
        detalle: detalle || undefined,
        descripcionCaso,
        prioridad,
        factura: factura || undefined,
        facturaObservacion: facturaObservacion || undefined,
        notas: notas || undefined,
        documento: documentoWo || undefined,
        orderId: orderIdSel || undefined,
        dispatchId: dispatchIdSel || undefined,
        boxId: boxIdSel || undefined,
      }),
    });
    if (status === 201) {
      setMensaje('Caso creado: ABIERTO');
      setMostrarCrear(false);
      setCodigo('');
      setCantidad('1');
      setDescripcionCaso('');
      setFactura('');
      setFacturaObservacion('');
      setBusqueda(null);
      setOrderIdSel('');
      setDispatchIdSel('');
      setBoxIdSel('');
      setDocumentoWo('');
      setItemsCaso([]);
      setSelDespacho({});
      cargarLista();
      cargarDetalle(body.id);
    } else setError(mensajeError(body, 'No se pudo crear el caso'));
  }

  async function adjuntarSoporte() {
    limpiarAvisos();
    if (!caso || !archivoSoporte) return setError('Seleccione la imagen del soporte');
    const ses = obtenerSesion();
    const form = new FormData();
    form.append('tipo', tipoSoporte);
    if (obsSoporte) form.append('observacion', obsSoporte);
    form.append('file', archivoSoporte);
    const res = await fetch(`${API_BASE}/pqrs/${caso.id}/soportes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ses?.token}` },
      body: form,
    });
    if (res.status === 201) {
      setMensaje('Soporte adjuntado');
      setArchivoSoporte(null);
      setObsSoporte('');
      cargarDetalle(caso.id);
    } else {
      const body = await res.json();
      setError(mensajeError(body, 'No se pudo adjuntar'));
    }
  }

  async function accion(path: string, textoOk: string, body: any = {}) {
    limpiarAvisos();
    if (!caso) return;
    const { status, body: resp } = await api<any>(`/pqrs/${caso.id}${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (status === 201) {
      setMensaje(textoOk);
      cargarDetalle(caso.id);
      cargarLista();
    } else setError(mensajeError(resp, 'Operación rechazada'));
  }

  if (!sesion) return null;

  // ---------------------------------------------------------------
  // Detalle del caso
  // ---------------------------------------------------------------
  if (caso) {
    return (
      <AppShell sesion={sesion}>
      <EncabezadoPagina
        titulo={`Caso ${caso.codigo}${(caso.items?.length ?? 1) > 1 ? ` (+${(caso.items?.length ?? 1) - 1} productos)` : ''} × ${caso.cantidad}`}
        acciones={
          <button onClick={() => { setCaso(null); cargarLista(); }} className={CLASE_BOTON_SECUNDARIO}>
            ← Volver
          </button>
        }
      />
        <div className="mb-4">
          <p className="text-sm text-slate-600">
            {caso.cliente?.nombre} · <span className="font-medium">{ESTADOS[caso.estado]}</span>
            {' '}· {caso.motivoCodigo} ({caso.motivo?.concepto === 'GARANTIA' ? 'Garantía' : 'Garantía no aplica'}: {caso.motivo?.descripcion})
            {' '}· Prioridad {caso.prioridad}
          </p>
        </div>

        {mensaje && <p className="mb-3 rounded bg-green-100 p-2 text-sm text-green-800">{mensaje}</p>}
        {error && <p className="mb-3 rounded bg-red-100 p-2 text-sm text-red-800">{error}</p>}

        <section className="mb-4 rounded-lg bg-white p-4 shadow text-sm">
          <h2 className="mb-2 font-semibold">Información del caso</h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <p><b>Producto:</b> {caso.codigo} — {caso.descripcion}{caso.marca ? ` (${caso.marca})` : ''}</p>
            <p><b>Empresa:</b> {caso.empresa?.nombre ?? caso.empresaNombre ?? '—'}</p>
            <p><b>Cantidad:</b> {caso.cantidad} · <b>Reingresada:</b> {caso.cantidadReingresada}</p>
            <p><b>Factura:</b> {caso.factura ? `${caso.factura}${caso.facturaManual ? ' (manual)' : ''}` : '—'}</p>
            <p><b>Comercial:</b> {caso.comercial?.nombre ?? '—'}</p>
            {caso.documento && <p><b>Documento:</b> {caso.documento}</p>}
            {caso.facturaObservacion && <p className="sm:col-span-2"><b>Observación factura:</b> {caso.facturaObservacion}</p>}
            <p className="sm:col-span-2"><b>Descripción:</b> {caso.descripcionCaso}</p>
            {caso.detalle && <p className="sm:col-span-2"><b>Detalle:</b> {caso.detalle}</p>}
            {caso.notas && <p className="sm:col-span-2"><b>Notas:</b> {caso.notas}</p>}
            {caso.pedido && <p><b>Pedido:</b> {caso.pedido.numero}</p>}
            {caso.despacho && <p><b>Despacho:</b> {caso.despacho.numero}{caso.boxId ? ` · caja ${caso.boxId}` : ''}</p>}
            {caso.solucionCaso && <p className="sm:col-span-2"><b>Solución:</b> {caso.solucionCaso}</p>}
            {/* I25: trazabilidad del caso */}
            {caso.trazabilidad?.creadoPor && (
              <p className="sm:col-span-2 text-slate-500">
                <b className="text-slate-600">Trazabilidad:</b>{' '}
                Creado/recibido por {caso.trazabilidad.creadoPor.nombre} ({caso.trazabilidad.creadoPor.username})
                {' · '}{new Date(caso.createdAt).toLocaleString('es-CO')}
                {caso.trazabilidad.atendidoPor && (
                  <>
                    {' · '}Atendido por {caso.trazabilidad.atendidoPor.nombre} ({caso.trazabilidad.atendidoPor.username})
                    {caso.cerradaAt && <> {' · '}{new Date(caso.cerradaAt).toLocaleString('es-CO')}</>}
                  </>
                )}
              </p>
            )}
          </div>
        </section>

        {/* I82: productos del caso (multi-ítem) */}
        {caso.items && caso.items.length > 0 && (
          <section className="mb-4 rounded-lg bg-white p-4 shadow text-sm">
            <h2 className="mb-2 font-semibold">Productos del caso ({caso.items.length})</h2>
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b text-left text-slate-500">
                    <th className="py-1">Código</th>
                    <th>Descripción</th>
                    <th>Empresa</th>
                    <th>Cant.</th>
                    <th>Aceptadas</th>
                  </tr>
                </thead>
                <tbody>
                  {caso.items.map((i) => (
                    <tr key={i.id} className="border-b last:border-0">
                      <td className="py-1 font-medium">{i.codigo}</td>
                      <td>{i.descripcion}{i.marca ? ` (${i.marca})` : ''}</td>
                      <td>{i.empresa?.nombre ?? '—'}</td>
                      <td>{i.cantidad}</td>
                      <td>{i.cantidadReingresada}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Soportes (HU-046) */}
        <section className="mb-4 rounded-lg bg-white p-4 shadow">
          <h2 className="mb-2 font-semibold">Soportes ({caso.soportes?.length ?? 0})</h2>
          <ul className="mb-3 space-y-1 text-sm">
            {caso.soportes?.map((s) => (
              <li key={s.id} className="flex items-center justify-between rounded border p-2">
                <span>
                  <span className="font-medium">{s.nombreOriginal}</span>
                  <span className="text-slate-500"> · {s.tipo === 'RECEPCION' ? 'Recepción' : 'Solución'}</span>
                  {s.observacion && <span className="text-slate-500"> · {s.observacion}</span>}
                </span>
                <span className="flex items-center gap-3">
                  <a
                    href={`${API_BASE}/pqrs/soportes/${s.id}/archivo`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sofia-700 hover:underline"
                    onClick={async (e) => {
                      e.preventDefault();
                      const ses = obtenerSesion();
                      const res = await fetch(`${API_BASE}/pqrs/soportes/${s.id}/archivo`, {
                        headers: { Authorization: `Bearer ${ses?.token}` },
                      });
                      const blob = await res.blob();
                      window.open(URL.createObjectURL(blob), '_blank');
                    }}
                  >
                    Ver
                  </a>
                  {esGenerador && (caso.estado === 'ABIERTA' || caso.estado === 'PENDIENTE_CORRECCION') && (
                    <button
                      onClick={() => eliminarSoporte(s.id, s.nombreOriginal ?? 'soporte')}
                      className="text-red-600 hover:underline"
                      title="Retirar el soporte cargado por error"
                    >
                      Retirar
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
          {esOperador && caso.estado !== 'CANCELADA' && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <select value={tipoSoporte} onChange={(e) => setTipoSoporte(e.target.value as any)} className="rounded border px-2 py-1">
                <option value="RECEPCION">Recepción</option>
                <option value="SOLUCION">Solución (proveedor)</option>
              </select>
              <input value={obsSoporte} onChange={(e) => setObsSoporte(e.target.value)} placeholder="Observación…" className="flex-1 rounded border px-2 py-1" />
              <input type="file" accept="image/*" onChange={(e) => setArchivoSoporte(e.target.files?.[0] ?? null)} className="text-xs" />
              <button onClick={adjuntarSoporte} className="rounded bg-sofia-600 px-3 py-1 text-white">Adjuntar</button>
            </div>
          )}
        </section>

        {/* Acciones del Operador */}
        {esOperador && caso.estado === 'ABIERTA' && (
          <section className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-lg bg-white p-4 shadow text-sm">
              <h2 className="mb-2 font-semibold">Solicitar corrección</h2>
              <input value={motivoSolCorreccion} onChange={(e) => setMotivoSolCorreccion(e.target.value)} placeholder="Qué está incorrecto…" className="mb-2 w-full rounded border px-2 py-1" />
              <button onClick={() => accion('/solicitar-correccion', 'Corrección solicitada al Generador', { motivo: motivoSolCorreccion })} className="rounded bg-amber-600 px-3 py-1 text-white">
                Solicitar corrección
              </button>
            </div>
            <div className="rounded-lg bg-white p-4 shadow text-sm">
              <h2 className="mb-2 font-semibold">Solución y cierre</h2>
              <textarea value={solucion} onChange={(e) => setSolucion(e.target.value)} placeholder="Resultado de la validación…" className="mb-2 w-full rounded border px-2 py-1" rows={2} />
              <button onClick={() => accion('/cerrar', 'Caso cerrado', { solucionCaso: solucion })} className="rounded bg-green-600 px-3 py-1 text-white">
                Registrar solución y cerrar
              </button>
            </div>
          </section>
        )}

        {/* Acciones del Generador */}
        {esGenerador && caso.estado === 'PENDIENTE_CORRECCION' && (
          <section className="mb-4 rounded-lg border-2 border-amber-300 bg-amber-50 p-4 text-sm">
            <h2 className="mb-2 font-semibold">Corregir caso (Generador)</h2>
            <div className="flex flex-wrap gap-2">
              <input value={corrCantidad} onChange={(e) => setCorrCantidad(e.target.value)} placeholder="Cantidad" type="number" min={1} className="w-24 rounded border px-2 py-1" />
              <select value={corrMotivo} onChange={(e) => setCorrMotivo(e.target.value)} className="rounded border px-2 py-1">
                <option value="">Motivo (sin cambio)</option>
                {motivos.map((m) => <option key={m.codigo} value={m.codigo}>{m.codigo} — {m.descripcion}</option>)}
              </select>
              <input value={corrNota} onChange={(e) => setCorrNota(e.target.value)} placeholder="Motivo de la corrección (obligatorio)…" className="flex-1 rounded border px-2 py-1" />
              <button
                onClick={() =>
                  accion('/corregir', 'Caso corregido: vuelve a Abierta', {
                    motivoCorreccion: corrNota,
                    cantidad: corrCantidad ? parseInt(corrCantidad, 10) : undefined,
                    motivoCodigo: corrMotivo || undefined,
                  })
                }
                className="rounded bg-amber-600 px-3 py-1 text-white"
              >
                Corregir y devolver
              </button>
            </div>
          </section>
        )}

        {/* I41: aceptar la mercancía devuelta que vuelve al inventario.
            Solo el Generador (y el Administrador) la aprueba; queda
            disponible mientras haya unidades pendientes, incluso si el
            caso ya se cerró sin reingresar todo. */}
        {esGenerador && caso.estado !== 'CANCELADA' && caso.cantidad - caso.cantidadReingresada > 0 && (
          <section className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-lg border-2 border-menta-300 bg-menta-50 p-4 text-sm">
              <h2 className="mb-1 font-semibold">Aceptar mercancía al inventario</h2>
              <p className="mb-2 text-xs text-slate-500">
                La aceptación la aprueba el Generador; las unidades aceptadas vuelven
                a la existencia del producto (movimiento Reingreso por devolución) y
                quedan ubicadas en la bahía de devoluciones seleccionada.
              </p>
              <p className="mb-2 text-slate-500">Pendiente por aceptar: <span className="font-semibold text-slate-700">{caso.cantidad - caso.cantidadReingresada}</span></p>
              {/* I82: con varios productos se indica cuál se acepta */}
              {caso.items && caso.items.length > 1 && (
                <div className="mb-2">
                  <select
                    value={itemReingresoId}
                    onChange={(e) => setItemReingresoId(e.target.value)}
                    className="rounded border px-2 py-1"
                    title="Producto del caso que se acepta"
                  >
                    <option value="">Producto a aceptar…</option>
                    {caso.items
                      .filter((i) => i.cantidad - i.cantidadReingresada > 0)
                      .map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.codigo} — pendiente {i.cantidad - i.cantidadReingresada}
                        </option>
                      ))}
                  </select>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <input value={cantidadReingreso} onChange={(e) => setCantidadReingreso(e.target.value)} placeholder="Cantidad" type="number" min={1} className="w-24 rounded border px-2 py-1" />
                <select
                  value={bahiaId}
                  onChange={(e) => setBahiaId(e.target.value)}
                  className="rounded border px-2 py-1"
                  title="Bahía de devoluciones donde ingresa la mercancía"
                >
                  {bahias.length === 0 && <option value="">Sin bahías de devoluciones configuradas</option>}
                  {bahias.map((b) => <option key={b.id} value={b.id}>{b.etiqueta}</option>)}
                </select>
                <input value={notasReingreso} onChange={(e) => setNotasReingreso(e.target.value)} placeholder="Notas…" className="flex-1 rounded border px-2 py-1" />
                <button
                  onClick={() =>
                    accion('/reingresar', 'Mercancía aceptada: volvió al inventario', {
                      cantidad: cantidadReingreso ? parseInt(cantidadReingreso, 10) : undefined,
                      areaId: bahiaId || undefined,
                      notas: notasReingreso || undefined,
                      itemId: itemReingresoId || undefined,
                    })
                  }
                  className="rounded bg-menta-600 px-3 py-1 font-medium text-white hover:bg-menta-500"
                >
                  Aceptar al inventario
                </button>
              </div>
              {sinBahias && (
                <p className="mt-2 rounded bg-amber-50 px-2 py-1 text-xs text-amber-700">
                  No hay bahías de devoluciones configuradas en la bodega. El administrador
                  puede crear una en «Bodega → Estructura» (área adicional de tipo
                  «Bahía de devoluciones») y organizarla en «Organizar cajones».
                </p>
              )}
            </div>
            {caso.estado !== 'CERRADA' && (
            <div className="rounded-lg bg-white p-4 shadow text-sm">
              <h2 className="mb-2 font-semibold">Cancelar caso</h2>
              <div className="flex gap-2">
                <input value={motivoCancelar} onChange={(e) => setMotivoCancelar(e.target.value)} placeholder="Motivo…" className="flex-1 rounded border px-2 py-1" />
                <button onClick={() => accion('/cancelar', 'Caso cancelado', { motivo: motivoCancelar || undefined })} className="rounded bg-red-600 px-3 py-1 text-white">
                  Cancelar
                </button>
              </div>
            </div>
            )}
          </section>
        )}
        {/* Mercancía ya aceptada en su totalidad */}
        {caso.estado !== 'CANCELADA' && caso.cantidadReingresada > 0 && caso.cantidad - caso.cantidadReingresada === 0 && (
          <p className="mb-4 rounded-lg bg-menta-50 px-3 py-2 text-sm text-menta-700">
            Mercancía aceptada en su totalidad: {caso.cantidadReingresada} und volvieron al inventario.
          </p>
        )}
        {/* Cancelación (Generador) cuando no hay tarjeta de aceptación al lado */}
        {esGenerador && caso.estado !== 'CANCELADA' && caso.estado !== 'CERRADA' && caso.cantidad - caso.cantidadReingresada <= 0 && (
          <section className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="rounded-lg bg-white p-4 shadow text-sm">
              <h2 className="mb-2 font-semibold">Cancelar caso</h2>
              <div className="flex gap-2">
                <input value={motivoCancelar} onChange={(e) => setMotivoCancelar(e.target.value)} placeholder="Motivo…" className="flex-1 rounded border px-2 py-1" />
                <button onClick={() => accion('/cancelar', 'Caso cancelado', { motivo: motivoCancelar || undefined })} className="rounded bg-red-600 px-3 py-1 text-white">
                  Cancelar
                </button>
              </div>
            </div>
          </section>
        )}
            </AppShell>
    );
  }

  // ---------------------------------------------------------------
  // Lista de casos + creación
  // ---------------------------------------------------------------
  return (
    <AppShell sesion={sesion}>
      <EncabezadoPagina
        titulo="Devoluciones (PQRS)"
        acciones={
          esOperador ? (
            <button onClick={() => setMostrarCrear(!mostrarCrear)} className={CLASE_BOTON_PRIMARIO}>
              Nuevo caso
            </button>
          ) : undefined
        }
      />

      {mensaje && <p className="mb-3 rounded bg-green-100 p-2 text-sm text-green-800">{mensaje}</p>}
      {error && <p className="mb-3 rounded bg-red-100 p-2 text-sm text-red-800">{error}</p>}

      {/* I81: ingreso de la mercancía devuelta con el documento WO */}
      {esOperador && (
        <section className="mb-4 rounded-lg bg-white p-4 shadow text-sm">
          <h2 className="mb-1 font-semibold">Ingresar con documento WO — Devolución de clientes</h2>
          <p className="mb-2 text-slate-500">
            Cargue la «Devolución de clientes» generada por World Office (PDF o imagen): se muestran los
            productos devueltos y, con el número de factura del documento, se recuperan el pedido, el
            despacho y la caja. También puede escribir la factura a mano en «Buscar asociación» del formulario.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="file"
              accept="application/pdf,image/*"
              onChange={(e) => setArchivoWo(e.target.files?.[0] ?? null)}
              className="text-xs"
            />
            <button
              onClick={procesarWo}
              disabled={procesandoWo}
              className="rounded bg-sofia-600 px-3 py-1 text-white disabled:opacity-50"
            >
              {procesandoWo ? 'Procesando…' : 'Procesar documento'}
            </button>
          </div>

          {docWo && (
            <div className="mt-3 rounded border p-3">
              <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                <p><b>Documento:</b> {docWo.documento ? `DMC ${docWo.documento}` : '—'}</p>
                <p><b>Factura aplicada:</b> {docWo.factura ?? '—'}</p>
                <p><b>Fecha:</b> {docWo.fecha ?? '—'}</p>
                <p><b>Total:</b> {docWo.total != null ? docWo.total.toLocaleString('es-CO') : '—'}</p>
                <p className="sm:col-span-2">
                  <b>Cliente:</b> {docWo.clienteTexto ?? '—'}{' '}
                  {docWo.cliente ? (
                    <span className="ml-1 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">
                      Cruzado: {docWo.cliente.nombre}
                    </span>
                  ) : (
                    <span className="ml-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-700">
                      Sin cruce en el catálogo de clientes
                    </span>
                  )}
                </p>
              </div>

              {docWo.asociacion.pedidos.length > 0 ? (
                <p className="mt-2 rounded bg-green-50 p-2 text-green-800">
                  Con la factura {docWo.factura}: pedido {docWo.asociacion.pedidos[0].numero}
                  {docWo.asociacion.despachos[0] ? ` · despacho ${docWo.asociacion.despachos[0].numero}` : ''}
                  {docWo.asociacion.cajas.length
                    ? ` · cajas ${docWo.asociacion.cajas.map((c) => c.boxId).join(', ')}`
                    : ''}
                </p>
              ) : (
                <p className="mt-2 rounded bg-amber-50 p-2 text-amber-800">
                  No se encontró pedido para la factura {docWo.factura ?? '—'}: verifique el número o
                  regístrela de forma manual en el caso.
                </p>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <p className="font-medium">Productos devueltos ({docWo.items.length})</p>
                <span className="text-slate-400">·</span>
                <button
                  onClick={crearCasoDocumento}
                  className="rounded bg-sofia-600 px-3 py-1 font-medium text-white"
                  title="Un solo caso con todos los productos que cruzaron con el catálogo"
                >
                  Crear un caso con todos los productos cruzados
                </button>
                {docWo.items.some((i) => !i.producto) && (
                  <span className="text-xs text-amber-700">
                    Los ítems sin cruce no se incluyen: regístrelos primero en el catálogo.
                  </span>
                )}
              </div>
              <div className="mt-1 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-slate-500">
                      <th className="py-1">Descripción</th>
                      <th>Cant.</th>
                      <th>V. unitario</th>
                      <th>Producto en SofIA</th>
                    </tr>
                  </thead>
                  <tbody>
                    {docWo.items.map((i, idx) => (
                      <tr key={idx} className="border-b last:border-0">
                        <td className="py-1 pr-2">{i.descripcion}</td>
                        <td>{i.cantidad}</td>
                        <td>{i.valorUnitario != null ? i.valorUnitario.toLocaleString('es-CO') : '—'}</td>
                        <td>
                          {i.producto ? (
                            <span>
                              {i.producto.codigo}
                              {i.producto.empresaNombre ? ` · ${i.producto.empresaNombre}` : ''}
                            </span>
                          ) : (
                            <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">
                              Sin cruce
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </section>
      )}

      {mostrarCrear && (
        <section className="mb-4 rounded-lg bg-white p-4 shadow text-sm">
          <h2 className="mb-3 font-semibold">Crear caso de devolución</h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select value={clienteId} onChange={(e) => setClienteId(e.target.value)} className="rounded border px-2 py-1">
              {clientes.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>
            <select value={comercialId} onChange={(e) => setComercialId(e.target.value)} className="rounded border px-2 py-1">
              <option value="">Comercial…</option>
              {comerciales.map((c) => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>
            <select value={motivoCodigo} onChange={(e) => setMotivoCodigo(e.target.value)} className="rounded border px-2 py-1">
              <optgroup label="Garantía">
                {motivos.filter((m) => m.concepto === 'GARANTIA').map((m) => (
                  <option key={m.codigo} value={m.codigo}>{m.codigo} — {m.descripcion}</option>
                ))}
              </optgroup>
              <optgroup label="Garantía no aplica">
                {motivos.filter((m) => m.concepto === 'GARANTIA_NO_APLICA').map((m) => (
                  <option key={m.codigo} value={m.codigo}>{m.codigo} — {m.descripcion}</option>
                ))}
              </optgroup>
            </select>
            <select value={prioridad} onChange={(e) => setPrioridad(e.target.value as any)} className="rounded border px-2 py-1">
              <option value="ALTA">Prioridad alta</option>
              <option value="MEDIA">Prioridad media</option>
              <option value="BAJA">Prioridad baja</option>
            </select>
          </div>

          {/* I82: productos a devolver — el caso admite uno o varios */}
          <div className="mt-3 rounded border p-2">
            <p className="mb-1 font-medium">Productos a devolver ({itemsCaso.length})</p>
            {itemsCaso.length > 0 && (
              <ul className="mb-2 space-y-1">
                {itemsCaso.map((i) => (
                  <li key={i.codigo.toUpperCase()} className="flex items-center justify-between rounded bg-slate-50 px-2 py-1">
                    <span>
                      <span className="font-medium">{i.codigo}</span>
                      {i.descripcion && <span className="text-slate-500"> — {i.descripcion}</span>}
                      <span className="text-slate-500"> × {i.cantidad}</span>
                    </span>
                    <button
                      onClick={() =>
                        setItemsCaso((prev) => prev.filter((x) => x.codigo.toUpperCase() !== i.codigo.toUpperCase()))
                      }
                      className="text-red-600 hover:underline"
                    >
                      Quitar
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-2">
              <input
                value={codigo}
                onChange={(e) => setCodigo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    agregarItem(codigo, '', parseInt(cantidad, 10) || 1);
                    setCodigo('');
                    setCantidad('1');
                  }
                }}
                placeholder="Código del producto…"
                className="flex-1 rounded border px-2 py-1"
              />
              <input
                value={cantidad}
                onChange={(e) => setCantidad(e.target.value)}
                type="number"
                min={1}
                placeholder="Cant."
                className="w-24 rounded border px-2 py-1"
              />
              <button
                onClick={() => {
                  agregarItem(codigo, '', parseInt(cantidad, 10) || 1);
                  setCodigo('');
                  setCantidad('1');
                }}
                className={CLASE_BOTON_SECUNDARIO}
              >
                Agregar producto
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-500">
              El caso puede incluir varios productos: agréguelos uno a uno, selecciónelos desde la
              búsqueda por despacho o cárguelos todos con el documento WO.
            </p>
          </div>

          <textarea value={descripcionCaso} onChange={(e) => setDescripcionCaso(e.target.value)} placeholder="Descripción del caso (obligatoria)…" className="mt-2 w-full rounded border px-2 py-1" rows={2} />
          <input value={detalle} onChange={(e) => setDetalle(e.target.value)} placeholder="Detalle del motivo…" className="mt-2 w-full rounded border px-2 py-1" />

          {/* HU-044: búsqueda de pedido/despacho/caja/factura */}
          <div className="mt-3 rounded border p-2">
            <p className="mb-1 font-medium">Buscar asociación</p>
            <div className="flex gap-2">
              <select value={tipoBusqueda} onChange={(e) => setTipoBusqueda(e.target.value as any)} className="rounded border px-2 py-1">
                <option value="codigo">Por producto</option>
                <option value="boxId">Por caja</option>
                <option value="factura">Por factura (recupera pedido, despacho y cajas)</option>
                <option value="despacho">Por despacho</option>
              </select>
              <input value={terminoBusqueda} onChange={(e) => setTerminoBusqueda(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && buscar()} placeholder="Término…" className="flex-1 rounded border px-2 py-1" />
              <button onClick={buscar} className="rounded bg-sofia-600 px-3 py-1 text-white">Buscar</button>
            </div>
            {busqueda && (
              <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-3">
                <select value={orderIdSel} onChange={(e) => setOrderIdSel(e.target.value)} className="rounded border px-2 py-1">
                  <option value="">Pedido…</option>
                  {busqueda.pedidos.map((p) => <option key={p.id} value={p.id}>{p.numero}{p.numeroFactura ? ` · ${p.numeroFactura}` : ''}</option>)}
                </select>
                <select value={dispatchIdSel} onChange={(e) => setDispatchIdSel(e.target.value)} className="rounded border px-2 py-1">
                  <option value="">Despacho…</option>
                  {busqueda.despachos.map((d) => <option key={d.id} value={d.id}>{d.numero}</option>)}
                </select>
                <select value={boxIdSel} onChange={(e) => setBoxIdSel(e.target.value)} className="rounded border px-2 py-1">
                  <option value="">Caja…</option>
                  {busqueda.cajas.map((c) => <option key={c.boxId} value={c.boxId}>{c.boxId}</option>)}
                </select>
                {/* I82: productos del despacho/pedido para elegir cuáles se devuelven */}
                {busqueda.productos.length > 0 && (
                  <div className="rounded bg-slate-50 p-2 sm:col-span-3">
                    <p className="mb-1 font-medium">Productos encontrados — marque los que se devuelven</p>
                    <ul className="space-y-1">
                      {busqueda.productos.map((p) => {
                        const sel = selDespacho[p.productId] ?? 0;
                        return (
                          <li key={p.productId} className="flex flex-wrap items-center gap-2">
                            <input
                              type="checkbox"
                              checked={sel > 0}
                              onChange={(e) =>
                                setSelDespacho((prev) => ({
                                  ...prev,
                                  [p.productId]: e.target.checked ? p.cantidad : 0,
                                }))
                              }
                            />
                            <span className="flex-1">
                              <span className="font-medium">{p.codigo}</span>
                              <span className="text-slate-500"> — {p.descripcion} (despachadas: {p.cantidad})</span>
                            </span>
                            {sel > 0 && (
                              <input
                                type="number"
                                min={1}
                                max={p.cantidad}
                                value={sel}
                                onChange={(e) =>
                                  setSelDespacho((prev) => ({
                                    ...prev,
                                    [p.productId]: Math.min(
                                      p.cantidad,
                                      Math.max(1, parseInt(e.target.value, 10) || 1),
                                    ),
                                  }))
                                }
                                className="w-20 rounded border px-2 py-0.5"
                                title="Cantidad a devolver"
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    <button
                      onClick={agregarSeleccionados}
                      className="mt-2 rounded bg-sofia-600 px-3 py-1 text-white"
                    >
                      Agregar seleccionados al caso
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* HU-045 / CU-007: factura manual u observación */}
          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <input value={factura} onChange={(e) => setFactura(e.target.value)} placeholder="Factura (manual si no hay coincidencia)…" className="rounded border px-2 py-1" />
            <input value={facturaObservacion} onChange={(e) => setFacturaObservacion(e.target.value)} placeholder="Observación de factura (obligatoria sin factura)…" className="rounded border px-2 py-1" />
          </div>
          <input value={notas} onChange={(e) => setNotas(e.target.value)} placeholder="Notas…" className="mt-2 w-full rounded border px-2 py-1" />
          <button onClick={crear} className="mt-3 rounded bg-sofia-600 px-4 py-2 font-medium text-white">Crear caso</button>
        </section>
      )}

      <div className="mb-3 flex gap-2 text-sm">
        <select value={filtroEstado} onChange={(e) => { setFiltroEstado(e.target.value); cargarLista(e.target.value); }} className="rounded border px-2 py-1">
          <option value="">Todos los estados</option>
          {Object.entries(ESTADOS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>

      <section className="rounded-lg bg-white p-4 shadow">
        {lista.length > 0 && (
          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-slate-500">
                <th className="py-1">Producto</th>
                <th>Cliente</th>
                <th>Empresa</th>
                <th>Motivo</th>
                <th>Cant.</th>
                <th>Factura</th>
                <th>Estado</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {listaPagina.map((c) => (
                <tr key={c.id} className="border-b last:border-0">
                  <td className="py-2 font-medium">
                    {c.codigo}
                    {/* I82: el caso puede tener varios productos */}
                    {(c.itemsCount ?? 1) > 1 && (
                      <span
                        className="ml-1 rounded-full bg-sofia-100 px-2 py-0.5 text-xs font-medium text-sofia-700"
                        title={`El caso incluye ${c.itemsCount} productos`}
                      >
                        +{(c.itemsCount ?? 1) - 1}
                      </span>
                    )}
                  </td>
                  <td>{c.clienteNombre}</td>
                  <td>{c.empresaNombre ?? '—'}</td>
                  <td>{c.motivoCodigo}</td>
                  <td>{c.cantidad}</td>
                  <td className="text-slate-500">{c.factura ?? '—'}</td>
                  <td>
                    {ESTADOS[c.estado]}
                    {/* I41: marca los casos con mercancía pendiente de aceptar al inventario */}
                    {c.estado !== 'CANCELADA' && c.cantidad - c.cantidadReingresada > 0 && (
                      <span className="ml-2 rounded-full bg-menta-100 px-2 py-0.5 text-xs font-medium text-menta-700">
                        Pendiente aceptar {c.cantidad - c.cantidadReingresada} und
                      </span>
                    )}
                  </td>
                  <td><button onClick={() => cargarDetalle(c.id)} className="text-sofia-700 hover:underline">Abrir</button></td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
        {lista.length === 0 && (
          <p className="text-sm text-slate-500">No hay casos registrados.</p>
        )}
        {/* I43: cuántos casos muestra la lista */}
        <div className="mt-2 flex justify-end">
          <SelectorLimiteLista limite={limite} onChange={setLimite} total={lista.length} />
            <PaginadorLista pagina={pagina} totalPaginas={totalPaginas} onChange={irA} />
        </div>
      </section>
        </AppShell>
  );
}
