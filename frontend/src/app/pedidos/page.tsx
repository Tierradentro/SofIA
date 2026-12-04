'use client';

import { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { api, obtenerSesion, Sesion, mensajeError } from '@/lib/api';
import { tiempoRelativo } from '@/lib/tiempo';
import { useAvisoEstadosPedidos } from '@/lib/sonido';
import { AppShell } from '@/components/app-shell';
import { SelectorEmpresa } from '@/components/selector-empresa';
import { COLORES_PESTANA, EncabezadoPagina, LimiteLista, PaginadorLista, SelectorLimiteLista, totalPaginasLista } from '@/components/ui';
import {
  ConteoItems,
  docCampo,
  docInputDisabled,
  EncabezadoTablaDoc,
  MarcoDocumento,
  TarjetaEmisor,
  TotalDocumento,
} from '@/components/orden-pedido';


interface Empresa { id: string; nombre: string; siglas: string; identificacion?: string | null }

interface OrderItem {
  id: string;
  productId: string;
  codigo: string;
  marca: string | null;
  descripcion: string;
  cantidad: number;
  cantidadAlistada: number;
  pendiente: number;
  valorUnidad: string;
  valorTotal: string;
}

/** I19: usuario que ejecutó cada hito (nombre visible, no UUID). */
interface UsuarioTraz {
  id: string;
  nombre: string;
  username: string;
}

interface Pedido {
  id: string;
  empresaId?: string;
  numero: string;
  ordenPedido: string | null;
  ciudad: string | null;
  direccionDespacho?: string | null;
  clienteId: string;
  comercialId: string | null;
  notas: string | null;
  numeroFactura: string | null;
  /** I84: documento OCR de la factura amarrada al pedido (HU-032/I69). */
  facturaOcrDocumentId?: string | null;
  motivoCancelacion?: string | null;
  estado: 'ABIERTO' | 'ALISTADO' | 'APROBADO' | 'PENDIENTE_CORRECCION' | 'CANCELADO' | 'DESPACHADO';
  createdAt: string;
  createdBy: string;
  items: OrderItem[];
  valorTotal: number;
  cliente: { id: string; nombre: string; identificacion: string; ciudad: string; direccion?: string | null; telefonos?: string | null } | null;
  alistadoAt?: string | null;
  aprobadoAt?: string | null;
  // I51: trazabilidad de la exportación a World Office
  exportadoWo?: boolean;
  woDocumentoNumero?: number | null;
  exportadoWoAt?: string | null;
  trazabilidad?: {
    creadoPor: UsuarioTraz | null;
    alistadoPor: UsuarioTraz | null;
    aprobadoPor: UsuarioTraz | null;
  };
}

const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3001/api/v1';

const ESTADOS: Record<Pedido['estado'], string> = {
  ABIERTO: 'Abierto',
  ALISTADO: 'Alistado',
  APROBADO: 'Aprobado',
  PENDIENTE_CORRECCION: 'Pendiente corrección',
  CANCELADO: 'Cancelado',
  DESPACHADO: 'Despachado',
};

/**
 * M08/EP-07: pedidos y alistamiento.
 * Creación (Generador/Operador/Comercial): manual, OCR o Excel.
 * Alistamiento (Operador): escaneo modo INICIAL/COMPLETO (HU-030/031).
 * Corrección: creador en Pendiente_Corrección. Factura y cancelación: Generador.
 */
function PedidosContenido() {
  const router = useRouter();
  const [sesion, setSesion] = useState<Sesion | null>(null);
  const [empresas, setEmpresas] = useState<Empresa[]>([]);
  const [empresaId, setEmpresaId] = useState('');
  // I39: nombre del vendedor en la cabecera del documento del pedido
  const [comerciales, setComerciales] = useState<{ id: string; nombre: string }[]>([]);
  const [lista, setLista] = useState<Pedido[]>([]);
  // I43: cuántos registros pide la lista al backend (100, 500 o todos)
  const [limite, setLimite] = useState<LimiteLista>(100);
  // I56: página actual y total real (header X-Total-Count del backend)
  const [pagina, setPagina] = useState(1);
  const [totalPedidos, setTotalPedidos] = useState(0);
  // QA Func. 3.1: pestañas principales (ciclo activo) + "Otros estados" secundario
  const [pestana, setPestana] = useState<'ABIERTO' | 'ALISTADO' | 'APROBADO' | 'DESPACHADO' | 'OTROS'>('ABIERTO');
  const [filtroEstado, setFiltroEstado] = useState('');
  const [pedido, setPedido] = useState<Pedido | null>(null);
  // I21/I22: sondeo de TODOS los estados de la empresa — alimenta el aviso
  // sonoro y los contadores de cada pestaña
  const [avisoPedidos, setAvisoPedidos] = useState<{ id: string; estado: string }[]>([]);

  const [itemsNuevos, setItemsNuevos] = useState<{ referencia: string; cantidad: string; valorUnidad: string }[]>([
    { referencia: '', cantidad: '1', valorUnidad: '' },
  ]);
  // I26: la corrección escoge productos de la lista de códigos (con existencias)
  const [productosEdit, setProductosEdit] = useState<
    { id: string; codigo: string; descripcion: string; marca: string | null; precio: string | number; cantidad: number }[]
  >([]);
  // I68: en corrección, Generador/Administrador también cambian cliente y vendedor
  const [clientesEdit, setClientesEdit] = useState<{ id: string; nombre: string; identificacion?: string | null }[]>([]);
  const [editClienteId, setEditClienteId] = useState('');
  const [editComercialId, setEditComercialId] = useState('');

  // Alistamiento
  const [modo, setModo] = useState<'COMPLETO' | 'INICIAL'>('COMPLETO');
  const [productoSel, setProductoSel] = useState('');
  const [codigoScan, setCodigoScan] = useState('');

  // Factura / corrección
  const [archivoFactura, setArchivoFactura] = useState<File | null>(null);
  // I84: continuidad del ciclo OCR — factura ya procesada amarrada al pedido
  // (se corrige en el módulo OCR y se reintenta la aprobación con ella)
  const [facturaPendienteId, setFacturaPendienteId] = useState('');
  const [facturasOcr, setFacturasOcr] = useState<
    { id: string; nombreOriginal: string | null; numeroFactura: string | null; cliente: string | null; total: number | null; esLaDelPedido: boolean }[]
  >([]);
  const [editando, setEditando] = useState(false);

  // I61: ajuste de precios por el Administrador (en cualquier estado)
  const [preciosEdit, setPreciosEdit] = useState<Record<string, string>>({});
  const [editandoPrecios, setEditandoPrecios] = useState(false);

  // I69: confirmación antes de reportar novedad (no directo)
  const [confirmandoReporte, setConfirmandoReporte] = useState(false);

  // I69: ajuste de pedido Aprobado/Despachado contra la factura corregida
  const [archivoAjuste, setArchivoAjuste] = useState<File | null>(null);
  const [ajustePreview, setAjustePreview] = useState<{
    numeroFactura: string | null;
    ocrDocumentId: string;
    items: {
      itemId: string;
      codigo: string;
      descripcion: string;
      cantidadPedida: number;
      cantidadAlistada: number;
      cantidadDespachada: number;
      cantidadFacturada: number;
      retornar: number;
      agregar: number;
      stockDisponible: number;
      valorUnidad: number;
    }[];
    sinCruce: { referencia: string; descripcion: string | null; cantidad: number }[];
    nuevosEnFactura?: {
      productId: string;
      codigo: string;
      descripcion: string;
      cantidad: number;
      valorUnitario: number | null;
      stockDisponible: number;
    }[];
  } | null>(null);

  const [mensaje, setMensaje] = useState('');
  const [error, setError] = useState('');
  const [cargando, setCargando] = useState(false);

  // I51: exportación a World Office — selección en la lista y preflight
  const [seleccionWo, setSeleccionWo] = useState<Set<string>>(new Set());
  const [preflightWo, setPreflightWo] = useState<{
    orderIds: string[];
    ok: boolean;
    errores: { pedidoId: string | null; numero: string | null; mensaje: string }[];
    advertencias: { pedidoId: string | null; numero: string | null; mensaje: string }[];
    resumen: { pedidos: number; lineas: number; documentoDesde: number | null; documentoHasta: number | null };
  } | null>(null);
  const [exportandoWo, setExportandoWo] = useState(false);

  const rol = sesion?.usuario.rol;
  const esGenerador = rol === 'GENERADOR' || rol === 'ADMINISTRADOR';
  const esOperador = rol === 'OPERADOR' || rol === 'ADMINISTRADOR';
  const esOperadorPuro = rol === 'OPERADOR';
  const esAdmin = rol === 'ADMINISTRADOR';
  // I51: la exportación a WO la hace quien alista (Operador) o el Generador/Admin
  const puedeCrear = esGenerador || esOperador || rol === 'COMERCIAL';

  const searchParams = useSearchParams();

  useEffect(() => {
    const s = obtenerSesion();
    if (!s) return router.replace('/login');
    if (s.usuario.rol === 'API') return router.replace('/dashboard');
    setSesion(s);
    const abrirId = searchParams.get('abrir');
    if (abrirId) abrir(abrirId);
    api<Empresa[]>('/companies').then(({ status, body }) => {
      if (status === 200 && body.length) {
        setEmpresas(body);
        setEmpresaId(body[0].id);
      }
    });
    api<{ id: string; nombre: string }[]>('/comerciales').then(({ status, body }) => {
      if (status === 200) setComerciales(body);
    });
  }, [router]);

  useEffect(() => {
    if (empresaId) {
      cargarLista();
      const sondear = () =>
        api<{ id: string; estado: string }[]>(`/orders?empresaId=${empresaId}`).then(
          ({ status, body }) => {
            if (status === 200) setAvisoPedidos(body);
          },
        );
      sondear();
      const sondeo = setInterval(sondear, 20000);
      return () => clearInterval(sondeo);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [empresaId, pestana, filtroEstado, limite, pagina]);

  // I56: volver a la primera página al cambiar de empresa, pestaña, filtro o límite
  useEffect(() => {
    setPagina(1);
  }, [empresaId, pestana, filtroEstado, limite]);

  // I21: aviso sonoro al cambiar el estado de un pedido (excepto CANCELADO)
  useAvisoEstadosPedidos(avisoPedidos);

  async function cargarLista() {
    let estado = '';
    if (pestana !== 'OTROS') estado = pestana;
    else if (filtroEstado) estado = filtroEstado;
    const q = estado ? `&estado=${estado}` : '';
    // I43: el límite lo aplica el backend (100, 500 o todos con limite=0).
    // I56: pagina navega el resultado; el total llega en X-Total-Count.
    const { status, body, total } = await api<Pedido[]>(
      `/orders?empresaId=${empresaId}${q}&limite=${limite}&pagina=${pagina}`,
    );
    if (status === 200) {
      setLista(body);
      if (total !== undefined) setTotalPedidos(total);
    }
  }

  async function abrir(id: string) {
    const { status, body } = await api<Pedido>(`/orders/${id}`);
    if (status === 200) {
      setPedido(body);
      setEditando(false);
      setEditandoPrecios(false);
      setPreciosEdit({});
      setConfirmandoReporte(false);
      setAjustePreview(null);
      // I84: factura OCR amarrada al pedido (quedó con diferencias y se
      // corrigió/se corregirá en el módulo OCR)
      setFacturaPendienteId(body.facturaOcrDocumentId ?? '');
      if (body.facturaOcrDocumentId || body.estado === 'ALISTADO') {
        cargarFacturasOcr(id);
      } else {
        setFacturasOcr([]);
      }
      setArchivoAjuste(null);
      setMensaje('');
      setError('');
      if (body.estado === 'PENDIENTE_CORRECCION') prepararEdicion(body);
    }
  }

  /** I61: el Administrador ajusta precios del pedido en cualquier estado. */
  function iniciarEdicionPrecios(p: Pedido) {
    setPreciosEdit(
      Object.fromEntries(p.items.map((i) => [i.id, String(Number(i.valorUnidad))])),
    );
    setEditandoPrecios(true);
  }

  async function guardarPrecios() {
    if (!pedido) return;
    const items = pedido.items
      .filter((i) => Number(preciosEdit[i.id]) !== Number(i.valorUnidad))
      .map((i) => ({ itemId: i.id, valorUnidad: Number(preciosEdit[i.id]) || 0 }));
    if (!items.length) {
      setEditandoPrecios(false);
      return;
    }
    const invalido = items.find((i) => !Number.isFinite(i.valorUnidad) || i.valorUnidad < 0);
    if (invalido) {
      setError('Los precios deben ser números mayores o iguales a cero');
      return;
    }
    const exito = await accion(
      () => api(`/orders/${pedido.id}/precios`, { method: 'PATCH', body: JSON.stringify({ items }) }),
      'Precios del pedido actualizados.',
    );
    if (exito) setEditandoPrecios(false);
  }

  function prepararEdicion(p: Pedido) {
    setItemsNuevos(
      p.items.map((i) => ({
        referencia: i.codigo,
        cantidad: String(i.cantidad),
        valorUnidad: String(Number(i.valorUnidad)),
      })),
    );
    setEditando(true);
    // I68: prellenar cliente/vendedor; Generador/Admin los pueden cambiar
    setEditClienteId(p.clienteId);
    setEditComercialId(p.comercialId ?? '');
    api<{ id: string; nombre: string; identificacion?: string | null }[]>('/clients').then(
      ({ status, body }) => {
        if (status === 200) setClientesEdit(body);
      },
    );
    // I26: lista de códigos con existencias para escoger (como al crear).
    // Se usa la empresa del propio pedido: al abrir por ?abrir= el estado
    // empresaId del selector aún puede estar vacío.
    const emp = p.empresaId ?? empresaId;
    if (emp) {
      api<any[]>(`/products?empresaId=${emp}&conStock=true`).then(({ status, body }) => {
        if (status === 200) setProductosEdit(body);
      });
    }
  }

  // ---- I51: exportación a World Office ----

  function alternarSeleccionWo(id: string) {
    setSeleccionWo((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** Pre-validación en el backend; el resultado se muestra en el modal. */
  async function validarWo(orderIds: string[]) {
    if (!orderIds.length) return;
    setError('');
    setExportandoWo(true);
    const { status, body } = await api<any>('/exports/world-office/preflight', {
      method: 'POST',
      body: JSON.stringify({ orderIds }),
    });
    setExportandoWo(false);
    if (status === 200 || status === 201) setPreflightWo({ orderIds, ...body });
    else setError(mensajeError(body, 'No se pudo validar la exportación a World Office'));
  }

  /** Descarga del CSV (blob autenticado) tras un preflight sin errores. */
  async function descargarWo() {
    if (!preflightWo) return;
    setExportandoWo(true);
    const s = obtenerSesion();
    const res = await fetch(`${API_BASE}/exports/world-office/pedidos.xlsx`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s?.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ orderIds: preflightWo.orderIds }),
    });
    setExportandoWo(false);
    if (res.status !== 200 && res.status !== 201) {
      // Los datos pudieron cambiar entre el preflight y la descarga
      const body = await res.json().catch(() => null);
      if (body?.errores) setPreflightWo({ orderIds: preflightWo.orderIds, ...body });
      else {
        setPreflightWo(null);
        setError(mensajeError(body, 'No se pudo generar el archivo de World Office'));
      }
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const m = (res.headers.get('Content-Disposition') ?? '').match(/filename="([^"]+)"/);
    a.href = url;
    a.download = m?.[1] ?? 'WO-Pedidos.xlsx';
    a.click();
    URL.revokeObjectURL(url);
    const { documentoDesde, documentoHasta } = preflightWo.resumen;
    setMensaje(
      documentoDesde !== null
        ? `Archivo Excel de World Office generado (documentos ${documentoDesde}${documentoHasta && documentoHasta !== documentoDesde ? `–${documentoHasta}` : ''}). ` +
          'Cárguelo en WO: Asistente de Importación → Documentos con Movimiento de Inventario → plantilla "Encabezado Movimiento Inventario Documentos Ventas WO".'
        : 'Archivo Excel de World Office generado conservando los números de documento ya asignados. ' +
          'Cárguelo en WO: Asistente de Importación → Documentos con Movimiento de Inventario → plantilla "Encabezado Movimiento Inventario Documentos Ventas WO".',
    );
    setPreflightWo(null);
    setSeleccionWo(new Set());
    cargarLista();
    if (pedido && preflightWo.orderIds.includes(pedido.id)) abrir(pedido.id);
  }

  async function uploadOcr(tipo: string, file: File): Promise<string> {
    const fd = new FormData();
    fd.append('tipoDocumento', tipo);
    fd.append('empresaId', empresaId);
    fd.append('file', file);
    const s = obtenerSesion();
    const res = await fetch(`${API_BASE}/ocr/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${s?.token}` },
      body: fd,
    });
    const body = await res.json();
    if (res.status !== 201) throw new Error(mensajeError(body, 'Falló el OCR'));
    return body.id;
  }

  async function accion(fn: () => Promise<{ status: number; body: any }>, ok: string) {
    setCargando(true);
    setError('');
    const { status, body } = await fn();
    setCargando(false);
    if (status === 200 || status === 201) {
      setMensaje(ok);
      if (pedido) abrir(pedido.id);
      cargarLista();
      return true;
    }
    setError(mensajeError(body, 'La acción falló'));
    return false;
  }

  /** HU-030/031: escaneo de alistamiento. */
  async function escanear() {
    if (!pedido || !codigoScan.trim()) return;
    const payload: Record<string, unknown> = { modo, codigo: codigoScan.trim() };
    if (modo === 'INICIAL') payload.productId = productoSel;
    const exito = await accion(
      () => api(`/orders/${pedido.id}/scan`, { method: 'POST', body: JSON.stringify(payload) }),
      'Lectura registrada.',
    );
    if (exito) setCodigoScan('');
  }

  /** HU-032: cargar factura de venta por OCR y aprobar. */
  async function cargarFactura() {
    if (!pedido || !archivoFactura) return;
    setCargando(true);
    setError('');
    try {
      const ocrId = await uploadOcr('FACTURA_VENTA', archivoFactura);
      await aprobarConFactura(ocrId);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setCargando(false);
    }
  }

  /**
   * I84: valida la factura contra el pedido y aprueba. Si hay diferencias, el
   * pedido queda amarrado a ese documento OCR: se corrige en el módulo OCR
   * (Procesamiento de documentos) y se reintenta con el MISMO documento — el
   * cambio ya se toma y el proceso continúa donde quedó el error.
   */
  async function aprobarConFactura(ocrDocumentId: string) {
    if (!pedido) return;
    setCargando(true);
    setError('');
    try {
      const { status, body } = await api(`/orders/${pedido.id}/invoice`, {
        method: 'POST',
        body: JSON.stringify({ ocrDocumentId }),
      });
      if (status === 201) {
        setMensaje('Factura validada: pedido Aprobado, listo para despacho.');
        setArchivoFactura(null);
        setFacturaPendienteId('');
        abrir(pedido.id);
        cargarLista();
      } else if (body.code === 'FACTURA_CON_DIFERENCIAS') {
        const detalle = body.diferencias
          .map((d: any) => `${d.codigo}: pedida ${d.cantidadPedida}, facturada ${d.cantidadFacturada} (${d.tipo})`)
          .join(' · ');
        setError(`La factura tiene diferencias y no se puede aprobar: ${detalle}`);
        // El pedido ya quedó amarrado a este documento: refrescar para
        // mostrar la tarjeta «factura pendiente de corrección»
        abrir(pedido.id);
      } else {
        setError(mensajeError(body, 'Error al cargar la factura'));
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setCargando(false);
    }
  }

  /** I84: facturas OCR ya procesadas de la empresa (para reintentar). */
  async function cargarFacturasOcr(pedidoId: string) {
    const { status, body } = await api<any[]>(`/orders/${pedidoId}/facturas-ocr`);
    if (status === 200) setFacturasOcr(body);
  }

  /** I69: sube la factura corregida y muestra la revisión del ajuste. */
  async function revisarAjuste() {
    if (!pedido || !archivoAjuste) return;
    setCargando(true);
    setError('');
    try {
      const ocrId = await uploadOcr('FACTURA_VENTA', archivoAjuste);
      const { status, body } = await api(`/orders/${pedido.id}/ajuste-factura/preview`, {
        method: 'POST',
        body: JSON.stringify({ ocrDocumentId: ocrId }),
      });
      if (status === 201 || status === 200) {
        setAjustePreview(body);
      } else {
        setError(mensajeError(body, 'No se pudo revisar la nueva factura'));
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setCargando(false);
    }
  }

  /** I69/I70: aplica el ajuste revisado (entradas y salidas de inventario). */
  async function aplicarAjuste() {
    if (!pedido || !ajustePreview) return;
    const ajustes = [
      ...ajustePreview.items
        .filter((i) => i.retornar > 0 || i.agregar > 0)
        .map((i) => ({ itemId: i.itemId, cantidadFacturada: i.cantidadFacturada })),
      ...(ajustePreview.nuevosEnFactura ?? []).map((n) => ({
        productId: n.productId,
        cantidadFacturada: n.cantidad,
      })),
    ];
    if (!ajustes.length) {
      setError('La nueva factura no tiene diferencias contra el pedido: no hay nada que ajustar.');
      return;
    }
    setCargando(true);
    setError('');
    const { status, body } = await api(`/orders/${pedido.id}/ajuste-factura`, {
      method: 'POST',
      body: JSON.stringify({ ocrDocumentId: ajustePreview.ocrDocumentId, ajustes }),
    });
    setCargando(false);
    if (status === 201 || status === 200) {
      setMensaje('Ajuste aplicado: las entradas y salidas se reflejaron en el inventario y en las cajas del despacho.');
      setAjustePreview(null);
      setArchivoAjuste(null);
      abrir(pedido.id);
      cargarLista();
    } else {
      setError(mensajeError(body, 'No se pudo aplicar el ajuste'));
    }
  }

  async function guardarCorreccion() {
    if (!pedido) return;
    const items = itemsNuevos
      .filter((i) => i.referencia.trim())
      .map((i) => ({
        referencia: i.referencia.trim(),
        cantidad: Number(i.cantidad) || 0,
        valorUnidad: i.valorUnidad ? Number(i.valorUnidad) : undefined,
      }));
    if (!items.length) {
      setError('El pedido debe tener al menos un producto');
      return;
    }
    // I26: las referencias se escogen de la lista de códigos con existencias
    // (se toleran los códigos que ya tenía el pedido aunque hoy no tengan stock)
    const codigosOriginales = new Set(pedido.items.map((i) => i.codigo.toUpperCase()));
    const codigosValidos = new Set(productosEdit.map((p) => p.codigo.toUpperCase()));
    const invalida = items.find(
      (i) =>
        !codigosValidos.has(i.referencia.toUpperCase()) &&
        !codigosOriginales.has(i.referencia.toUpperCase()),
    );
    if (invalida) {
      setError(
        `La referencia ${invalida.referencia} no está en la lista de productos con existencias; escógala de la lista`,
      );
      return;
    }
    // I68: Generador/Administrador también envían cliente y vendedor (el
    // backend los valida y recalcula la dirección de despacho si el cliente
    // cambia); el operador solo envía los productos.
    const payload: Record<string, unknown> = { items };
    if (esGenerador) {
      payload.clienteId = editClienteId || undefined;
      payload.comercialId = editComercialId || null;
    }
    const exito = await accion(
      () => api(`/orders/${pedido.id}`, { method: 'PATCH', body: JSON.stringify(payload) }),
      'Pedido corregido: vuelve a estado Abierto.',
    );
    if (exito) setEditando(false);
  }

  const productosConPendiente = useMemo(
    () => pedido?.items.filter((i) => i.pendiente > 0) ?? [],
    [pedido],
  );
  // I26: total de unidades pendientes, visible en grande durante el alistamiento
  const totalPendientes = useMemo(
    () => pedido?.items.reduce((acc, i) => acc + i.pendiente, 0) ?? 0,
    [pedido],
  );

  if (!sesion) return null;

  return (
    <AppShell sesion={sesion}>
      <EncabezadoPagina titulo="Pedidos y alistamiento" />
      <div className="mx-auto max-w-6xl">

        {mensaje && <p className="mb-3 rounded bg-green-100 px-3 py-2 text-sm text-green-800">{mensaje}</p>}
        {error && <p className="mb-3 rounded bg-red-100 px-3 py-2 text-sm text-red-800">{error}</p>}

        {/* I21: empresa como tarjetas-botón (mismo patrón de Productos) */}
        <SelectorEmpresa empresas={empresas} empresaId={empresaId} onCambiar={setEmpresaId} />

        <section className="mb-4 rounded-lg bg-white p-5 shadow">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="font-semibold">Pedidos</h2>
              {/* QA Func. 3.1: secciones por estado (ciclo activo) + "Otros".
                  I21/I22: color y contador por estado, como la cola del dashboard */}
              <div className="flex flex-wrap rounded border text-sm">
                {(['ABIERTO', 'ALISTADO', 'APROBADO', 'DESPACHADO'] as const).map((v) => {
                  const activa = pestana === v;
                  const color = COLORES_PESTANA[v];
                  const n = avisoPedidos.filter((p) => p.estado === v).length;
                  return (
                    <button
                      key={v}
                      onClick={() => setPestana(v)}
                      className={`flex items-center gap-1.5 border-l-2 px-3 py-1 ${
                        activa ? `${color.activa} font-semibold` : 'border-transparent bg-white hover:bg-slate-50'
                      }`}
                    >
                      <span className={`h-2 w-2 rounded-full ${color.punto}`} />
                      {ESTADOS[v]}s <span className="text-xs text-slate-400">({n})</span>
                    </button>
                  );
                })}
                {(() => {
                  const color = COLORES_PESTANA[filtroEstado || 'PENDIENTE_CORRECCION'] ?? COLORES_PESTANA.OTROS;
                  const activa = pestana === 'OTROS';
                  const nOtros = avisoPedidos.filter((p) =>
                    ['PENDIENTE_CORRECCION', 'CANCELADO'].includes(p.estado),
                  ).length;
                  return (
                    <button
                      onClick={() => {
                        setPestana('OTROS');
                        // Al entrar a "Otros" siempre hay un estado concreto
                        // preseleccionado: nunca muestra todos los pedidos
                        if (!filtroEstado) setFiltroEstado('PENDIENTE_CORRECCION');
                      }}
                      className={`flex items-center gap-1.5 border-l-2 px-3 py-1 ${
                        activa ? `${color.activa} font-semibold` : 'border-transparent bg-white hover:bg-slate-50'
                      }`}
                    >
                      <span className={`h-2 w-2 rounded-full ${(activa ? color : COLORES_PESTANA.OTROS).punto}`} />
                      Otros estados <span className="text-xs text-slate-400">({nOtros})</span>
                    </button>
                  );
                })()}
              </div>
              {pestana === 'OTROS' && (
                <select value={filtroEstado || 'PENDIENTE_CORRECCION'} onChange={(e) => setFiltroEstado(e.target.value)} className="rounded border px-2 py-1 text-sm">
                  <option value="PENDIENTE_CORRECCION">Pendiente corrección</option>
                  <option value="CANCELADO">Cancelado</option>
                </select>
              )}
            </div>
            {(esGenerador || esOperadorPuro) && (
              <button
                onClick={() => validarWo(Array.from(seleccionWo))}
                disabled={seleccionWo.size === 0 || exportandoWo}
                title="Genera el archivo de importación de World Office con los pedidos seleccionados (estado Alistado)"
                className="rounded bg-emerald-700 px-3 py-1.5 text-sm text-white hover:bg-emerald-800 disabled:opacity-50"
              >
                {exportandoWo ? 'Validando…' : `Exportar a World Office${seleccionWo.size ? ` (${seleccionWo.size})` : ''}`}
              </button>
            )}
            {puedeCrear && (
              <button onClick={() => router.push('/pedidos/nuevo')} className="rounded bg-sofia-600 px-3 py-1.5 text-sm text-white hover:bg-sofia-700">
                + Nuevo pedido
              </button>
            )}
          </div>


          <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left">
                {(esGenerador || esOperadorPuro) && (
                  <th className="py-1 pr-2" title="Seleccionar para exportar a World Office">
                    <input
                      type="checkbox"
                      className="h-4 w-4 align-middle"
                      checked={lista.length > 0 && lista.every((p) => seleccionWo.has(p.id))}
                      onChange={(e) =>
                        setSeleccionWo(e.target.checked ? new Set(lista.map((p) => p.id)) : new Set())
                      }
                    />
                  </th>
                )}
                <th className="py-1">Número</th>
                <th>Cliente</th>
                <th>Fecha</th>
                <th>Factura</th>
                <th>Estado</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {lista.map((p) => (
                <tr key={p.id} className="border-b">
                  {(esGenerador || esOperadorPuro) && (
                    <td className="py-1 pr-2">
                      <input
                        type="checkbox"
                        className="h-4 w-4 align-middle"
                        checked={seleccionWo.has(p.id)}
                        onChange={() => alternarSeleccionWo(p.id)}
                      />
                    </td>
                  )}
                  <td className="py-1 font-medium">
                    {p.numero}
                    {p.exportadoWo && (
                      <span className="ml-1.5 rounded bg-emerald-50 px-1.5 py-0.5 text-xs text-emerald-700" title="Exportado a World Office">
                        WO {p.woDocumentoNumero}
                      </span>
                    )}
                  </td>
                  <td>{p.cliente?.nombre ?? '—'}</td>
                  <td>{new Date(p.createdAt).toLocaleDateString()}</td>
                  <td>{p.numeroFactura ?? '—'}</td>
                  <td>
                    <span className={
                      p.estado === 'APROBADO' ? 'text-green-700'
                      : p.estado === 'CANCELADO' ? 'text-slate-500'
                      : p.estado === 'PENDIENTE_CORRECCION' ? 'font-semibold text-red-700'
                      : 'text-amber-700'
                    }>
                      {ESTADOS[p.estado]}
                    </span>
                  </td>
                  <td className="text-right">
                    <button onClick={() => abrir(p.id)} className="text-sofia-700 hover:underline">Abrir</button>
                  </td>
                </tr>
              ))}
              {lista.length === 0 && (
                <tr><td colSpan={(esGenerador || esOperadorPuro) ? 7 : 6} className="py-2 text-slate-500">Sin pedidos.</td></tr>
              )}
            </tbody>
          </table>
          </div>
          {/* I43: cuántos pedidos lista el backend */}
          <div className="mt-2 flex justify-end">
            <SelectorLimiteLista limite={limite} onChange={setLimite} total={totalPedidos} />
            <PaginadorLista pagina={pagina} totalPaginas={totalPaginasLista(totalPedidos, limite)} onChange={setPagina} />
          </div>
        </section>

        {/* I39: el detalle (Pedidos y Alistamiento → Abrir) usa el mismo
            visual del documento de creación; la cabecera adiciona el estado,
            la factura relacionada y la trazabilidad desde la creación hasta
            la última novedad */}
        {pedido && (
          <MarcoDocumento
            titulo="Orden de Pedido"
            acciones={
              <span className="flex items-center gap-2">
                {(esGenerador || esOperadorPuro) && pedido.estado !== 'CANCELADO' && (
                  <button
                    type="button"
                    onClick={() => validarWo([pedido.id])}
                    disabled={exportandoWo}
                    title="Genera el archivo de importación de World Office para este pedido"
                    className="rounded bg-emerald-700 px-3 py-1 text-white hover:bg-emerald-800 disabled:opacity-50"
                  >
                    Exportar a World Office
                  </button>
                )}
                <button type="button" onClick={() => setPedido(null)}
                  className="rounded bg-white px-3 py-1 text-sofia-900 hover:bg-slate-100">
                  ✕ Cerrar
                </button>
              </span>
            }
          >
            <TarjetaEmisor
              numero={pedido.numero}
              estado={pedido.estado}
              factura={pedido.numeroFactura}
              empresa={
                <input
                  disabled
                  className={docInputDisabled}
                  value={(() => {
                    const emp = empresas.find((e) => e.id === (pedido.empresaId ?? empresaId));
                    return emp ? `${emp.nombre}${emp.identificacion ? ` (NIT: ${emp.identificacion})` : ''}` : '';
                  })()}
                />
              }
              trazabilidad={
                pedido.trazabilidad && (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                    <span className="font-semibold uppercase tracking-wide text-slate-400">Trazabilidad:</span>
                    {/* I19: quién realizó cada hito; I36: tiempo relativo */}
                    <span className="rounded bg-slate-100 px-2 py-0.5">
                      Creado por {pedido.trazabilidad.creadoPor ? `${pedido.trazabilidad.creadoPor.nombre} (${pedido.trazabilidad.creadoPor.username})` : '—'}
                      {' · '}{new Date(pedido.createdAt).toLocaleString('es-CO')} ({tiempoRelativo(pedido.createdAt)})
                    </span>
                    {pedido.trazabilidad.alistadoPor && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-slate-100 px-2 py-0.5">
                          Alistado por {pedido.trazabilidad.alistadoPor.nombre} ({pedido.trazabilidad.alistadoPor.username})
                          {pedido.alistadoAt ? ` · ${new Date(pedido.alistadoAt).toLocaleString('es-CO')} (${tiempoRelativo(pedido.alistadoAt)})` : ''}
                        </span>
                      </>
                    )}
                    {pedido.trazabilidad.aprobadoPor && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-slate-100 px-2 py-0.5">
                          Aprobado por {pedido.trazabilidad.aprobadoPor.nombre} ({pedido.trazabilidad.aprobadoPor.username})
                          {pedido.aprobadoAt ? ` · ${new Date(pedido.aprobadoAt).toLocaleString('es-CO')} (${tiempoRelativo(pedido.aprobadoAt)})` : ''}
                        </span>
                      </>
                    )}
                    {pedido.estado === 'DESPACHADO' && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-slate-100 px-2 py-0.5">Despachado</span>
                      </>
                    )}
                    {pedido.estado === 'CANCELADO' && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-red-50 px-2 py-0.5 text-red-700">
                          Cancelado{pedido.motivoCancelacion ? `: ${pedido.motivoCancelacion}` : ''}
                        </span>
                      </>
                    )}
                    {pedido.estado === 'PENDIENTE_CORRECCION' && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-red-50 px-2 py-0.5 text-red-700">
                          Última novedad: pendiente de corrección
                        </span>
                      </>
                    )}
                    {pedido.exportadoWo && (
                      <>
                        <span className="text-slate-400">→</span>
                        <span className="rounded bg-emerald-50 px-2 py-0.5 text-emerald-700">
                          Exportado a World Office · Documento {pedido.woDocumentoNumero}
                          {pedido.exportadoWoAt ? ` · ${new Date(pedido.exportadoWoAt).toLocaleString('es-CO')}` : ''}
                        </span>
                      </>
                    )}
                  </div>
                )
              }
            />

            {/* Datos del documento (solo lectura) */}
            <div className="mb-4 grid grid-cols-2 gap-3 rounded-lg border p-4 sm:grid-cols-6">
              <label className={docCampo}>
                Fecha:
                <input disabled className={docInputDisabled}
                  value={new Date(pedido.createdAt).toLocaleDateString('es-CO')} />
              </label>
              <label className={`${docCampo} sm:col-span-2`}>
                Ciudad:
                <input disabled className={docInputDisabled}
                  value={pedido.ciudad ?? pedido.cliente?.ciudad ?? ''} />
              </label>
              <label className={`${docCampo} sm:col-span-3`}>
                Vendedor:
                <input disabled className={docInputDisabled}
                  value={comerciales.find((c) => c.id === pedido.comercialId)?.nombre ?? '—'} />
              </label>
              <label className={`${docCampo} col-span-2 sm:col-span-4`}>
                Cliente:
                <input disabled className={docInputDisabled} value={pedido.cliente?.nombre ?? ''} />
              </label>
              <label className={`${docCampo} sm:col-span-2`}>
                Nit:
                <input disabled className={docInputDisabled} value={pedido.cliente?.identificacion ?? ''} />
              </label>
              <label className={`${docCampo} col-span-2 sm:col-span-4`}>
                Dirección:
                <input disabled className={docInputDisabled}
                  value={pedido.direccionDespacho ?? pedido.cliente?.direccion ?? ''} />
              </label>
              <label className={`${docCampo} sm:col-span-2`}>
                Teléfono:
                <input disabled className={docInputDisabled} value={pedido.cliente?.telefonos ?? ''} />
              </label>
            </div>

            {pedido.estado === 'PENDIENTE_CORRECCION' && (
              <p className="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-800">
                El Operador reportó productos no encontrados o cantidades inferiores. El creador
                del pedido debe corregirlo (agregar/eliminar productos); volverá a estado Abierto.
                {' '}Las unidades ya alistadas se conservan: el alistamiento no vuelve a empezar de cero.
              </p>
            )}

            {/* HU-029/030: panel del Operador */}
            {esOperador && pedido.estado === 'ABIERTO' && !editando && (
              <div className="mb-4 rounded bg-slate-50 p-3">
                {/* I26: pendientes en tamaño grande para lectura rápida en piso */}
                <div className="mb-3 flex items-center gap-4 rounded-lg border-2 border-sofia-200 bg-white px-5 py-3">
                  <span className="text-5xl font-extrabold leading-none text-sofia-900">
                    {totalPendientes}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-sofia-800">
                      unidades pendientes de alistamiento
                    </p>
                    <p className="text-xs text-slate-500">
                      {productosConPendiente.length} referencia(s) por completar
                    </p>
                  </div>
                </div>
                <div className="mb-2 flex flex-wrap items-center gap-3">
                  <span className="text-sm font-medium">Alistamiento (escaneo):</span>
                  <label className="text-sm">
                    <input type="radio" checked={modo === 'COMPLETO'} onChange={() => setModo('COMPLETO')} className="mr-1" />
                    Modo Completo (escanear directo)
                  </label>
                  <label className="text-sm">
                    <input type="radio" checked={modo === 'INICIAL'} onChange={() => setModo('INICIAL')} className="mr-1" />
                    Modo Inicial (seleccionar producto)
                  </label>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {modo === 'INICIAL' && (
                    <select value={productoSel} onChange={(e) => setProductoSel(e.target.value)} className="rounded border px-2 py-1.5 text-sm">
                      <option value="">— Seleccione producto —</option>
                      {productosConPendiente.map((i) => (
                        <option key={i.productId} value={i.productId}>
                          {i.codigo} · {i.descripcion} (pendiente {i.pendiente})
                        </option>
                      ))}
                    </select>
                  )}
                  <input
                    type="text"
                    value={codigoScan}
                    onChange={(e) => setCodigoScan(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && escanear()}
                    placeholder="Escanee o digite el código"
                    autoFocus
                    className="w-64 rounded border px-2 py-1.5 text-sm"
                  />
                  <button onClick={escanear} disabled={cargando || !codigoScan.trim() || (modo === 'INICIAL' && !productoSel)} className="rounded bg-sofia-600 px-3 py-1.5 text-sm text-white hover:bg-sofia-700 disabled:opacity-50">
                    Registrar lectura
                  </button>
                  <button onClick={() => accion(() => api(`/orders/${pedido.id}/finalizar-picking`, { method: 'POST' }), 'Pedido alistado.')} disabled={cargando} className="rounded bg-green-600 px-3 py-1.5 text-sm text-white hover:bg-green-700 disabled:opacity-50">
                    Finalizar alistamiento
                  </button>
                  {/* I69: la novedad no se reporta de forma directa — pide confirmación */}
                  <button onClick={() => setConfirmandoReporte(true)} disabled={cargando} className="rounded bg-amber-600 px-3 py-1.5 text-sm text-white hover:bg-amber-700 disabled:opacity-50">
                    Reportar novedad
                  </button>
                </div>
              </div>
            )}

            {/* I39: tabla de ítems con el formato del documento */}
            <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <EncabezadoTablaDoc
                columnas={['#', 'Referencia', 'Marca', 'Descripción', 'Cant.', 'Alistada', 'Pend.', 'Vr. Unit', 'Vr. Total']}
              />
              <tbody>
                {pedido.items.map((i, idx) => (
                  <tr key={i.id} className="border-b">
                    <td className="px-2 py-1.5 text-center text-slate-400">{idx + 1}</td>
                    <td className="px-2 py-1.5 font-medium">{i.codigo}</td>
                    <td className="px-2 py-1.5">{i.marca ?? '—'}</td>
                    <td className="px-2 py-1.5">{i.descripcion}</td>
                    <td className="w-16 px-2 py-1.5">{i.cantidad}</td>
                    <td className={`w-16 px-2 py-1.5 ${i.cantidadAlistada === i.cantidad ? 'text-green-700' : ''}`}>{i.cantidadAlistada}</td>
                    <td className={`w-16 px-2 py-1.5 ${i.pendiente > 0 ? 'text-lg font-bold text-amber-700' : ''}`}>{i.pendiente}</td>
                    <td className="w-24 px-2 py-1.5">
                      {editandoPrecios ? (
                        <input
                          type="number"
                          min={0}
                          step="0.01"
                          value={preciosEdit[i.id] ?? ''}
                          onChange={(e) => setPreciosEdit({ ...preciosEdit, [i.id]: e.target.value })}
                          className="w-24 rounded border px-1.5 py-0.5 text-sm"
                          title="Valor unitario"
                        />
                      ) : (
                        <>$ {Number(i.valorUnidad).toLocaleString('es-CO')}</>
                      )}
                    </td>
                    <td className="w-24 px-2 py-1.5">
                      $ {(i.cantidad * Number(editandoPrecios ? (preciosEdit[i.id] ?? i.valorUnidad) : i.valorUnidad)).toLocaleString('es-CO')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <div className="mt-2 flex justify-end">
              <ConteoItems
                productos={pedido.items.length}
                unidades={pedido.items.reduce((acc, i) => acc + i.cantidad, 0)}
              />
            </div>

            {/* I61: ajuste de precios — solo Administrador, en cualquier estado */}
            {esAdmin && (
              <div className="mt-3 rounded bg-slate-50 p-3">
                {!editandoPrecios ? (
                  <button
                    onClick={() => iniciarEdicionPrecios(pedido)}
                    className="rounded bg-sofia-600 px-4 py-2 text-sm text-white hover:bg-sofia-700"
                  >
                    Ajustar precios
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="w-full text-sm text-slate-600">
                      Edite el valor unitario de las líneas en la tabla y confirme. El ajuste queda en auditoría.
                    </p>
                    <button
                      onClick={guardarPrecios}
                      disabled={cargando}
                      className="rounded bg-green-600 px-4 py-2 text-sm text-white hover:bg-green-700 disabled:opacity-50"
                    >
                      Guardar precios
                    </button>
                    <button
                      onClick={() => { setEditandoPrecios(false); setPreciosEdit({}); }}
                      className="rounded border px-4 py-2 text-sm text-slate-600 hover:bg-slate-100"
                    >
                      Descartar
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Corrección del creador */}
            {pedido.estado === 'PENDIENTE_CORRECCION' && (pedido.createdBy === sesion.usuario.id || esGenerador) && (
              <div className="mt-4 rounded bg-slate-50 p-3">
                {!editando ? (
                  <button onClick={() => prepararEdicion(pedido)} className="rounded bg-sofia-600 px-4 py-2 text-white hover:bg-sofia-700">
                    Corregir pedido
                  </button>
                ) : (
                  <>
                    {/* I68: cliente y vendedor solo los cambian Generador/Administrador;
                        el operador (creador) solo edita los productos */}
                    {esGenerador && (
                      <div className="mb-3 flex flex-wrap items-center gap-3 rounded border bg-white p-3">
                        <label className="text-sm">
                          <span className="mr-1 font-medium">Cliente:</span>
                          <select
                            value={editClienteId}
                            onChange={(e) => setEditClienteId(e.target.value)}
                            className="rounded border px-2 py-1.5 text-sm"
                          >
                            {clientesEdit.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.nombre}{c.identificacion ? ` — ${c.identificacion}` : ''}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="text-sm">
                          <span className="mr-1 font-medium">Vendedor:</span>
                          <select
                            value={editComercialId}
                            onChange={(e) => setEditComercialId(e.target.value)}
                            className="rounded border px-2 py-1.5 text-sm"
                          >
                            <option value="">— Sin vendedor —</option>
                            {comerciales.map((c) => (
                              <option key={c.id} value={c.id}>{c.nombre}</option>
                            ))}
                          </select>
                        </label>
                        {editClienteId !== pedido.clienteId && (
                          <span className="text-xs text-amber-700">
                            Al guardar, la dirección de despacho se recalcula con la principal del nuevo cliente.
                          </span>
                        )}
                      </div>
                    )}
                    <p className="mb-2 text-sm font-medium">
                      Edite las líneas: escoja el producto de la lista de códigos (solo con existencias), ajuste cantidades o elimine:
                    </p>
                    {itemsNuevos.map((it, idx) => {
                      const encontrado = productosEdit.find(
                        (p) => p.codigo.toLowerCase() === it.referencia.trim().toLowerCase(),
                      );
                      return (
                        <div key={idx} className="mb-1 flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={it.referencia}
                            list="productos-ref-edit"
                            placeholder="Código / ref."
                            onChange={(e) => {
                              const valor = e.target.value;
                              setItemsNuevos(itemsNuevos.map((x, i) => {
                                if (i !== idx) return x;
                                const prod = productosEdit.find(
                                  (p) => p.codigo.toLowerCase() === valor.trim().toLowerCase(),
                                );
                                return {
                                  ...x,
                                  referencia: valor,
                                  valorUnidad: prod && !x.valorUnidad ? String(Number(prod.precio) || '') : x.valorUnidad,
                                };
                              }));
                            }}
                            className="w-48 rounded border px-2 py-1 text-sm"
                          />
                          {encontrado && (
                            <span className="max-w-64 truncate text-xs text-slate-500" title={encontrado.descripcion}>
                              {encontrado.descripcion} · disp. {encontrado.cantidad}
                            </span>
                          )}
                          <input type="number" min={1} value={it.cantidad} onChange={(e) => setItemsNuevos(itemsNuevos.map((x, i) => (i === idx ? { ...x, cantidad: e.target.value } : x)))} className="w-24 rounded border px-2 py-1 text-sm" title="Cantidad" />
                          <input type="number" min={0} step="0.01" value={it.valorUnidad} onChange={(e) => setItemsNuevos(itemsNuevos.map((x, i) => (i === idx ? { ...x, valorUnidad: e.target.value } : x)))} className="w-32 rounded border px-2 py-1 text-sm" title="Valor unitario" />
                          <button onClick={() => setItemsNuevos(itemsNuevos.filter((_, i) => i !== idx))} className="text-red-700 hover:underline">✕</button>
                        </div>
                      );
                    })}
                    {/* I26: misma lista de códigos de la creación, solo con existencias */}
                    <datalist id="productos-ref-edit">
                      {productosEdit.map((p) => (
                        <option key={p.id} value={p.codigo}>
                          {p.descripcion} — disp. {p.cantidad}
                        </option>
                      ))}
                    </datalist>
                    <button onClick={() => setItemsNuevos([...itemsNuevos, { referencia: '', cantidad: '1', valorUnidad: '' }])} className="mb-2 text-sm text-sofia-700 hover:underline">
                      + Agregar producto
                    </button>
                    <div className="flex gap-3">
                      <button onClick={guardarCorreccion} disabled={cargando} className="rounded bg-green-600 px-4 py-2 text-white hover:bg-green-700 disabled:opacity-50">
                        Guardar corrección
                      </button>
                      <button onClick={() => setEditando(false)} className="rounded bg-white px-4 py-2 shadow hover:bg-slate-50">
                        Cancelar
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {/* I39: pie del documento — observaciones y total */}
            <div className="mt-4 flex flex-wrap items-stretch justify-between gap-3">
              <label className={`${docCampo} min-w-72 flex-1`}>
                Observaciones / Notas
                <textarea disabled rows={3} value={pedido.notas ?? ''} className={`${docInputDisabled} mt-1`} />
              </label>
              <TotalDocumento valor={pedido.valorTotal} />
            </div>

            {/* HU-032: factura de venta (Generador) */}
            {esGenerador && pedido.estado === 'ALISTADO' && (
              <div className="mt-4 rounded bg-slate-50 p-3">
                <p className="mb-2 text-sm font-medium">Cargar factura de venta para aprobar</p>
                {/* I84: factura ya procesada que quedó con diferencias — se
                    corrige en el módulo OCR y se reintenta con ELLA (el cambio
                    se toma; no hay que volver a subir el archivo) */}
                {facturaPendienteId && (
                  <div className="mb-3 rounded border border-amber-300 bg-amber-50 p-3">
                    <p className="text-sm">
                      Hay una factura procesada con diferencias. Puede{' '}
                      <a
                        href={`/ocr?doc=${facturaPendienteId}`}
                        className="font-medium text-sofia-700 hover:underline"
                      >
                        corregirla en el módulo OCR
                      </a>{' '}
                      y reintentar aquí mismo:
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        onClick={() => aprobarConFactura(facturaPendienteId)}
                        disabled={cargando}
                        className="rounded bg-green-600 px-3 py-1.5 text-sm text-white hover:bg-green-700 disabled:opacity-50"
                      >
                        Reintentar con la factura corregida
                      </button>
                      <span className="text-xs text-slate-500">o cargue otra factura abajo</span>
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-3">
                  <input type="file" accept=".pdf,.png,.jpg,.jpeg,.tiff" onChange={(e) => setArchivoFactura(e.target.files?.[0] ?? null)} className="text-sm" />
                  <button onClick={cargarFactura} disabled={cargando || !archivoFactura} className="rounded bg-green-600 px-4 py-2 text-white hover:bg-green-700 disabled:opacity-50">
                    Validar factura y aprobar
                  </button>
                </div>
                {/* I84: facturas OCR ya procesadas de la empresa, por si la
                    correcta ya está subida (no hace falta repetir el OCR) */}
                {facturasOcr.length > 0 && (
                  <div className="mt-3">
                    <p className="mb-1 text-xs font-medium text-slate-500">
                      Facturas ya procesadas (puede corregirlas en el módulo OCR y usarlas aquí):
                    </p>
                    <ul className="space-y-1">
                      {facturasOcr.map((f) => (
                        <li key={f.id} className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-medium">{f.nombreOriginal ?? 'Documento'}</span>
                          {f.numeroFactura && <span className="text-slate-500">· {f.numeroFactura}</span>}
                          {f.cliente && <span className="text-slate-500">· {f.cliente}</span>}
                          {f.esLaDelPedido && (
                            <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-700">
                              La del pedido (con diferencias)
                            </span>
                          )}
                          <a href={`/ocr?doc=${f.id}`} className="text-sofia-700 hover:underline">
                            Corregir
                          </a>
                          <button
                            onClick={() => aprobarConFactura(f.id)}
                            disabled={cargando}
                            className="text-green-700 hover:underline disabled:opacity-50"
                          >
                            Usar esta factura
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* I69/I70: ajuste contra la factura corregida (Aprobado/Despachado).
                El pedido y el despacho ya se corrigieron «en directo» y la
                factura en WO (mismo número); aquí se refleja en Sofía:
                salidas retornan al inventario y entradas (unidades de más o
                productos nuevos) salen del inventario; en Despachado afectan
                la última caja creada del despacho. */}
            {esGenerador && ['APROBADO', 'DESPACHADO'].includes(pedido.estado) && (
              <div className="mt-4 rounded bg-slate-50 p-3">
                <p className="mb-2 text-sm font-medium">Ajuste por nueva factura (World Office corregida)</p>
                {!ajustePreview ? (
                  <div className="flex flex-wrap items-center gap-3">
                    <input
                      type="file"
                      accept=".pdf,.png,.jpg,.jpeg,.tiff"
                      onChange={(e) => setArchivoAjuste(e.target.files?.[0] ?? null)}
                      className="text-sm"
                    />
                    <button
                      onClick={revisarAjuste}
                      disabled={cargando || !archivoAjuste}
                      className="rounded bg-sofia-600 px-4 py-2 text-sm text-white hover:bg-sofia-700 disabled:opacity-50"
                    >
                      Revisar nueva factura
                    </button>
                  </div>
                ) : (
                  <div>
                    <p className="mb-2 text-sm text-slate-600">
                      Factura {ajustePreview.numeroFactura ?? '—'}: revise los cambios y apruebe el ajuste.
                      Las entradas y salidas afectan el inventario; si el pedido está despachado,
                      los productos se agregan o retiran de la última caja del despacho.
                    </p>
                    <div className="mb-3 overflow-x-auto rounded border bg-white">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="border-b text-left text-xs text-slate-500">
                            <th className="px-2 py-1.5">Referencia</th>
                            <th className="px-2 py-1.5">Descripción</th>
                            <th className="px-2 py-1.5 text-center">Alistada</th>
                            <th className="px-2 py-1.5 text-center">Despachada</th>
                            <th className="px-2 py-1.5 text-center">Facturada</th>
                            <th className="px-2 py-1.5 text-center">Ajuste</th>
                          </tr>
                        </thead>
                        <tbody>
                          {ajustePreview.items.map((i) => (
                            <tr
                              key={i.itemId}
                              className={`border-b ${i.retornar > 0 ? 'bg-amber-50' : i.agregar > 0 ? 'bg-green-50' : ''}`}
                            >
                              <td className="px-2 py-1.5 font-medium">{i.codigo}</td>
                              <td className="px-2 py-1.5">{i.descripcion}</td>
                              <td className="px-2 py-1.5 text-center">{i.cantidadAlistada}</td>
                              <td className="px-2 py-1.5 text-center">{i.cantidadDespachada}</td>
                              <td className="px-2 py-1.5 text-center">{i.cantidadFacturada}</td>
                              <td className="px-2 py-1.5 text-center font-semibold">
                                {i.retornar > 0 ? (
                                  <span className="text-amber-800">
                                    −{i.retornar} retorna{i.cantidadFacturada === 0 ? ' (se elimina)' : ''}
                                  </span>
                                ) : i.agregar > 0 ? (
                                  <span className="text-green-800">
                                    +{i.agregar} agrega
                                    {i.agregar > i.stockDisponible && (
                                      <span className="block text-xs font-semibold text-red-700">
                                        solo {i.stockDisponible} disponibles
                                      </span>
                                    )}
                                  </span>
                                ) : (
                                  '—'
                                )}
                              </td>
                            </tr>
                          ))}
                          {(ajustePreview.nuevosEnFactura ?? []).map((n) => (
                            <tr key={n.productId} className="border-b bg-green-50">
                              <td className="px-2 py-1.5 font-medium">
                                {n.codigo}
                                <span className="ml-1 rounded bg-green-200 px-1 text-[10px] font-bold text-green-900">
                                  NUEVO
                                </span>
                              </td>
                              <td className="px-2 py-1.5">{n.descripcion}</td>
                              <td className="px-2 py-1.5 text-center">0</td>
                              <td className="px-2 py-1.5 text-center">0</td>
                              <td className="px-2 py-1.5 text-center">{n.cantidad}</td>
                              <td className="px-2 py-1.5 text-center font-semibold">
                                <span className="text-green-800">
                                  +{n.cantidad} ingresa
                                  {n.cantidad > n.stockDisponible && (
                                    <span className="block text-xs font-semibold text-red-700">
                                      solo {n.stockDisponible} disponibles
                                    </span>
                                  )}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    {(ajustePreview.items.some((i) => i.agregar > i.stockDisponible) ||
                      (ajustePreview.nuevosEnFactura ?? []).some((n) => n.cantidad > n.stockDisponible)) && (
                      <p className="mb-3 rounded bg-red-50 px-3 py-2 text-xs font-semibold text-red-900">
                        No hay existencias suficientes para las entradas marcadas: ingrese el
                        producto al inventario antes de aprobar el ajuste.
                      </p>
                    )}
                    {(ajustePreview.nuevosEnFactura?.length ?? 0) > 0 && (
                      <p className="mb-3 rounded bg-green-100 px-3 py-2 text-xs text-green-900">
                        La factura trae productos que no están en el pedido (marcados NUEVO): al
                        aprobar, se agregan al pedido, salen del inventario y, si el pedido está
                        despachado, se empacan en la última caja del despacho.
                      </p>
                    )}
                    {ajustePreview.sinCruce.length > 0 && (
                      <p className="mb-3 rounded bg-amber-100 px-3 py-2 text-xs text-amber-900">
                        Referencias de la factura sin cruce en el catálogo: no se pueden ingresar
                        porque el producto no existe en Sofía; gestiónelas aparte en World Office:{' '}
                        {ajustePreview.sinCruce.map((s) => `${s.referencia} (${s.cantidad})`).join(', ')}
                      </p>
                    )}
                    <div className="flex gap-3">
                      <button
                        onClick={aplicarAjuste}
                        disabled={
                          cargando ||
                          (!ajustePreview.items.some((i) => i.retornar > 0 || i.agregar > 0) &&
                            (ajustePreview.nuevosEnFactura?.length ?? 0) === 0) ||
                          ajustePreview.items.some((i) => i.agregar > i.stockDisponible) ||
                          (ajustePreview.nuevosEnFactura ?? []).some((n) => n.cantidad > n.stockDisponible)
                        }
                        className="rounded bg-green-600 px-4 py-2 text-sm text-white hover:bg-green-700 disabled:opacity-50"
                      >
                        Aprobar ajuste
                      </button>
                      <button
                        onClick={() => { setAjustePreview(null); setArchivoAjuste(null); }}
                        className="rounded border bg-white px-4 py-2 text-sm text-slate-600 hover:bg-slate-100"
                      >
                        Descartar revisión
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* I65b: devolver Alistado → Abierto para correcciones (todos los perfiles) */}
            {pedido.estado === 'ALISTADO' && (
              <button
                onClick={() => {
                  if (!window.confirm('¿Devolver el pedido a Abierto? Los productos alistados saldrán de la bahía de empaque y regresarán a su ubicación para poder corregir el pedido.')) return;
                  accion(() => api(`/orders/${pedido.id}/revertir-alistamiento`, { method: 'POST' }), 'Pedido devuelto a Abierto: puede corregirlo y alistar de nuevo.');
                }}
                disabled={cargando}
                className="mt-4 mr-3 rounded bg-amber-500 px-4 py-2 text-white hover:bg-amber-600 disabled:opacity-50"
              >
                Devolver a Abierto
              </button>
            )}

            {esGenerador && !['CANCELADO', 'APROBADO'].includes(pedido.estado) && (
              <button
                onClick={() => {
                  const motivo = window.prompt('Motivo de la cancelación (opcional):') ?? undefined;
                  accion(() => api(`/orders/${pedido.id}/cancel`, { method: 'POST', body: JSON.stringify({ motivo }) }), 'Pedido cancelado: bloqueos liberados.');
                }}
                disabled={cargando}
                className="mt-4 rounded bg-red-600 px-4 py-2 text-white hover:bg-red-700 disabled:opacity-50"
              >
                Cancelar pedido
              </button>
            )}
          </MarcoDocumento>
        )}

        {/* I69: confirmación antes de reportar la novedad — aceptar o cancelar */}
        {confirmandoReporte && pedido && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
            <div className="w-full max-w-md rounded-lg bg-white p-6 shadow-xl">
              <h3 className="mb-2 text-lg font-semibold text-slate-800">
                Reportar novedad del pedido {pedido.numero}
              </h3>
              <p className="mb-2 text-sm text-slate-600">
                El pedido pasará a <strong>Pendiente de corrección</strong> para que el creador
                ajuste los productos; después volverá a Abierto.
              </p>
              <p className="mb-4 text-sm text-slate-600">
                Las unidades ya alistadas se conservan: al corregirse, el alistamiento
                continúa desde donde quedó.
              </p>
              <div className="flex justify-end gap-3">
                <button
                  onClick={() => setConfirmandoReporte(false)}
                  className="rounded border px-4 py-2 text-sm text-slate-600 hover:bg-slate-100"
                >
                  Cancelar
                </button>
                <button
                  onClick={() => {
                    setConfirmandoReporte(false);
                    accion(
                      () => api(`/orders/${pedido.id}/reportar`, { method: 'POST' }),
                      'Pedido reportado: Pendiente de corrección.',
                    );
                  }}
                  disabled={cargando}
                  className="rounded bg-amber-600 px-4 py-2 text-sm text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  Aceptar
                </button>
              </div>
            </div>
          </div>
        )}

        {/* I51: modal de pre-validación de la exportación a World Office */}
        {preflightWo && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
            <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg bg-white p-6 shadow-xl">
              <h3 className="mb-1 text-lg font-semibold text-slate-800">
                Exportación a World Office — validación previa
              </h3>
              <p className="mb-4 text-sm text-slate-500">
                {preflightWo.resumen.pedidos} pedido(s), {preflightWo.resumen.lineas} línea(s)
                {preflightWo.resumen.documentoDesde !== null
                  ? <>
                      {' '}· documentos WO nuevos: {preflightWo.resumen.documentoDesde}
                      {preflightWo.resumen.documentoHasta !== preflightWo.resumen.documentoDesde
                        ? ` a ${preflightWo.resumen.documentoHasta}`
                        : ''}
                    </>
                  : <> · conserva los números de documento WO ya asignados</>}
              </p>

              {preflightWo.errores.length > 0 && (
                <div className="mb-4 rounded border border-red-200 bg-red-50 p-3">
                  <p className="mb-1 text-sm font-semibold text-red-800">
                    Errores que bloquean la exportación:
                  </p>
                  <ul className="list-inside list-disc space-y-0.5 text-sm text-red-700">
                    {preflightWo.errores.map((e, i) => (
                      <li key={i}>
                        {e.numero ? <span className="font-medium">{e.numero}: </span> : null}
                        {e.mensaje}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preflightWo.advertencias.length > 0 && (
                <div className="mb-4 rounded border border-amber-200 bg-amber-50 p-3">
                  <p className="mb-1 text-sm font-semibold text-amber-800">Advertencias:</p>
                  <ul className="list-inside list-disc space-y-0.5 text-sm text-amber-700">
                    {preflightWo.advertencias.map((a, i) => (
                      <li key={i}>
                        {a.numero ? <span className="font-medium">{a.numero}: </span> : null}
                        {a.mensaje}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preflightWo.ok && (
                <p className="mb-4 rounded bg-green-50 px-3 py-2 text-sm text-green-800">
                  Sin errores. Al descargar, los pedidos quedan marcados con su número de
                  documento WO para trazabilidad.
                </p>
              )}

              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setPreflightWo(null)}
                  className="rounded bg-slate-100 px-4 py-2 text-sm text-slate-700 hover:bg-slate-200"
                >
                  Cancelar
                </button>
                <button
                  onClick={descargarWo}
                  disabled={!preflightWo.ok || exportandoWo}
                  className="rounded bg-emerald-700 px-4 py-2 text-sm text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  {exportandoWo ? 'Generando…' : 'Descargar archivo Excel (.xlsx)'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
        </AppShell>
  );
}

/**
 * Next.js 14: useSearchParams() exige un boundary de Suspense para el
 * prerendering estático; sin él `next build` falla.
 */
export default function PedidosPage() {
  return (
    <Suspense>
      <PedidosContenido />
    </Suspense>
  );
}
