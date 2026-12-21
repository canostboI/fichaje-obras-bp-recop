// ============================================================================
//  HITO 2  ·  Parsear el CSV y volcar estados a Supabase
//  ----------------------------------------------------------------------------
//  Lee output/ecoordina.csv (que dejó el Hito 1) y, autenticado como admin,
//  recorre TODAS las obras activas aplicando exactamente la misma lógica que
//  tu importador web (jefe/documentos-ecoordina.html):
//    - filtra filas por el "Centro" de e-Coordina de cada obra
//    - ranking multi-empresa por DNI
//    - subsunción Formación 60h -> 20h
//    - reglas de reglas_documentales (con comodín '*')
//    - no hereda docs de Recurso Preventivo a subcontratas
//    - subcontrata sin contrato o sin libro -> rojo SOLO cuando se le acaba
//      el plazo (1/10/2026: misma receta que el cron cerrar_empresas_sin_papeles,
//      leída con la RPC papeles_subcontratas_obra)
//    - escribe vía las RPCs crear_o_actualizar_trabajador_para_import
//      y aplicar_resultado_ecoordina
//
//  POLÍTICA DECIDIDA: nunca bloquea a los ausentes (p_dnis_a_bloquear = []).
//  Solo actualiza estados.
//
//  23/9/2026 (pedido por Dani): además guarda los DOCUMENTOS DE EMPRESA (filas
//  del CSV sin trabajador: seguro RC, RLC, Hacienda, SS, acta de adhesión,
//  REA...) con la RPC guardar_documentos_empresa_ecoordina, para verlos en la
//  ficha de Subcontratas. Solo para mirar: no cambia colores. Si falla, se
//  apunta pero NO es fallo grave.
//
//  Secrets necesarios:  SUPABASE_EMAIL  /  SUPABASE_PASSWORD  (usuario admin)
// ============================================================================

import { createClient } from '@supabase/supabase-js';
import * as XLSX from 'xlsx';
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';

// H-11 (15/10/2026): en el log (público en GitHub) nunca un DNI ni un nombre.
// Para poder casar un aviso con una persona se escribe una huella corta del DNI
// (los 6 primeros caracteres de su md5): no se puede leer el DNI a partir de ella.
function huella(dni) { return 'huella ' + createHash('md5').update(String(dni || '').toUpperCase()).digest('hex').slice(0, 6); }

// ── Config (la URL y la anon key son públicas, igual que en la web) ───────────
const SUPABASE_URL = 'https://istrnsicleopzbsrapsw.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlzdHJuc2ljbGVvcHpic3JhcHN3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU4MTIxMTYsImV4cCI6MjA5MTM4ODExNn0.5UXV2LWPXmbfLI7rKpZSG9YBzZsesjckHnhQabA0mTY';

const CSV_PATH = path.resolve('output', 'ecoordina.csv');

const EMAIL = process.env.SUPABASE_EMAIL;
const PASSWORD = process.env.SUPABASE_PASSWORD;

const DOCS_SOLO_RP = [
  'Nombramiento del Recurso Preventivo',
  'Formación 60 horas (Nivel básico) del Recurso preventivo'
];

// Documentos de PRL que solo aplican a empresas con plantilla. A un autónomo
// sin asalariados (marcado en la app) se le perdonan. Anclas cortas.
const DOCS_SOLO_PLANTILLA = [
  'Modalidad Preventiva adoptada',
  'Evaluación de riesgos'
];

// Documentos que solo exige un OFICIO concreto (categoría de la app). Si el
// trabajador NO es de una de esas categorías, el documento no le aplica y se
// salta. e-Coordina siempre manda "peon", por eso miramos la categoría real de
// la app. Tan fiable como esas categorías. Anclas cortas (casan con coletillas).
const DOCS_POR_OFICIO = [
  { doc: 'Autorización de uso de maquinaria', categorias: ['gruista'] },
  { doc: 'Formación en riesgo eléctrico',     categorias: ['electricista'] }
];

// Documentos con MARGEN de cortesía tras caducar. GEMELO de la constante del
// mismo nombre en js/ecoordina-import.js: si cambia una, cambia la otra.
//
// Nace de un hecho real: el recibo mensual del autónomo se paga a tiempo, pero
// coordinación tarda unos días en actualizarlo en e-Coordina. Sin margen, a
// principios de mes cae en rojo gente que ya ha pagado.
//
// Mientras no se agote el margen, un documento 'Caducado' cuenta como NARANJA
// en vez de rojo: entra, pero avisando. Nunca en silencio: deja su línea en
// los motivos.
//
// CONDICIONES, todas obligatorias:
//  · el estado es exactamente 'Caducado' (NO 'Sin presentar' ni 'No válido':
//    ahí no hay nada pagado pendiente de actualizar, y de hecho e-Coordina ni
//    siquiera manda F.caducidad en esos casos);
//  · la fila trae 'F.caducidad' legible;
//  · desde esa fecha no han pasado más de `dias` días LABORABLES.
//
// Ancla corta: casa aunque el nombre real lleve coletillas.
const DOCS_CON_MARGEN = [
  { doc: 'Certificado de PAGO DE RECIBOS', dias: 2 }
];

function log(...a) { console.log(new Date().toISOString(), ...a); }

// H-09 (Tanda 5): el robot ya no escribe a mano en ecoordina_sync ni en obras.
// Pasa por dos funciones de la base que solo aceptan al robot o al admin, para
// que el día que el robot tenga su propia cuenta no necesite más permisos.
// H-09 (Tanda 5): el robot cierra su sesión al terminar, salga bien o mal.
// scope 'local' = solo la sesión de esta ejecución; mientras el robot siga
// entrando con la cuenta del admin, no echa a Dani de su navegador.
let sbSesion = null;
async function salir(codigo) {
  if (sbSesion) {
    try {
      const { error } = await sbSesion.auth.signOut({ scope: 'local' });
      if (error) log('⚠ no se pudo cerrar la sesión de Supabase:', error.message);
    } catch (e) { log('⚠ no se pudo cerrar la sesión de Supabase:', e.message); }
    sbSesion = null;
  }
  process.exit(codigo);
}

async function registrarSync(sb, estado, obrasOk, obrasError, detalle) {
  const { data, error } = await sb.rpc('registrar_sync_ecoordina', {
    p_estado: estado, p_obras_ok: obrasOk, p_obras_error: obrasError, p_detalle: detalle
  });
  if (error) return error.message;
  if (!data || data.ok !== true) return (data && data.error) || 'sin respuesta';
  return null;
}

// ── Helpers portados literalmente del importador web ──────────────────────────
function normalizar(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();
}
// 24/9/2026 · NOMBRE Y CIF (A12 de la auditoría; Dani: «haz todo lo que puedas»).
// «Dos CIF distintos son dos empresas» (23/9, ya así en la BD). Antes las cinco
// comprobaciones de empresa (propia, autónomo sin asalariados, exención,
// contrato y libro) casaban POR EL NOMBRE aunque el CIF fuera otro: una
// «RÈCOP» con otro CIF habría salido como personal propio, en verde y fuera de
// las cinco capas. Ahora el nombre solo cuenta si a una de las dos le falta el
// CIF: a la del Excel (se busca `NOMBRE:`) o a la de la app (se carga, además,
// `NOMBRESINCIF:`). Medido el 24/9: 0 casos; es preventivo.
// El CIF se compara con la receta de la BD: mayúsculas y sin guiones, puntos
// ni espacios («B-43467968» = «B43467968»), para no crear rojos falsos.
function normalizarCif(s) {
  return normalizar(s).replace(/[^A-Z0-9]/g, '');
}
function extraerEmpresa(texto) {
  if (!texto) return { nombre: '', cif: '' };
  const partes = texto.split(' - ');
  if (partes.length >= 2) return { nombre: partes.slice(0, partes.length - 1).join(' - ').trim(), cif: partes[partes.length - 1].trim() };
  return { nombre: texto.trim(), cif: '' };
}
// Palabras de un nombre, normalizadas y ordenadas, para comparar sin importar
// el orden ni las comas (apellidos, nombre / nombre apellidos).
function tokensNombre(s) {
  return normalizar(String(s || '').replace(/,/g, ' '))
    .split(' ')
    .filter(Boolean)
    .sort();
}
// ¿El nombre de la empresa coincide con el del trabajador? Firma típica de AUTÓNOMO.
function mismosNombres(a, b) {
  const ta = tokensNombre(a), tb = tokensNombre(b);
  if (ta.length === 0 || tb.length === 0 || ta.length !== tb.length) return false;
  return ta.every((t, i) => t === tb[i]);
}
// ── Margen tras caducar (gemelo de js/ecoordina-import.js) ───────────────────
// ¿Este documento tiene margen configurado? Devuelve los días o null.
function diasDeMargen(nombreDoc) {
  const norm = normalizar(nombreDoc);
  for (const m of DOCS_CON_MARGEN) {
    const refNorm = normalizar(m.doc);
    if (norm === refNorm || norm.includes(refNorm)) return m.dias;
  }
  return null;
}

// Días LABORABLES (lunes a viernes) entre dos fechas locales. El propio día de
// caducidad cuenta como 0.
//
// Laborables y no naturales porque el margen existe para dar tiempo a
// COORDINACIÓN, que es una oficina y no trabaja el fin de semana. Con días
// naturales, un documento que caduca un viernes estaría en rojo el lunes por
// la mañana sin que nadie hubiera tenido ocasión de actualizarlo.
//
// NO se contemplan los festivos: no hay calendario laboral en la app y los de
// cada provincia son distintos. Si un puente deja a alguien en rojo, la vía es
// la excepción del jefe de obra, que además deja rastro.
function laborablesEntre(desde, hasta) {
  if (!(desde instanceof Date) || !(hasta instanceof Date)) return null;
  const a = new Date(desde.getFullYear(), desde.getMonth(), desde.getDate());
  const b = new Date(hasta.getFullYear(), hasta.getMonth(), hasta.getDate());
  if (b <= a) return 0;
  let n = 0;
  const cur = new Date(a.getTime());
  while (cur < b) {
    cur.setDate(cur.getDate() + 1);
    const d = cur.getDay(); // 0 domingo, 6 sábado
    if (d !== 0 && d !== 6) n++;
  }
  return n;
}

// Decide si un documento caducado sigue dentro de su margen.
// Devuelve null si no aplica margen, o { dias, agotado, fechaTexto }.
//
// ⚠️ El runner de GitHub Actions va en UTC. `hoyTexto` tiene que venir de
// hoyEspana(), nunca de new Date() a secas, o de madrugada contaría un día de
// más y el margen se acortaría solo.
function evaluarMargen(nombreDoc, estado, fechaCaducidadTexto, hoyTexto) {
  if (String(estado || '').trim() !== 'Caducado') return null;
  const dias = diasDeMargen(nombreDoc);
  if (dias === null) return null;
  const tCad = parsearFechaEcoordina(fechaCaducidadTexto);
  if (tCad === null) return null;
  const m = String(hoyTexto || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const hoy = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  // 24/9/2026 · Un papel «Caducado» con caducidad POSTERIOR a hoy es un dato
  // absurdo (o una fecha leída al revés): sin margen, se queda en su regla.
  if (tCad > hoy.getTime()) return null;
  const transcurridos = laborablesEntre(new Date(tCad), hoy);
  if (transcurridos === null) return null;
  // 24/9/2026 · La fecha del motivo, escrita entera (el lector la deja «3/9/26»).
  const dCad = new Date(tCad);
  const fechaLeida = String(dCad.getDate()).padStart(2, '0') + '/' + String(dCad.getMonth() + 1).padStart(2, '0') + '/' + dCad.getFullYear();
  return { dias, agotado: transcurridos > dias, fechaTexto: fechaLeida };
}

function esDocSoloRP(nombreDoc) {
  const norm = normalizar(nombreDoc);
  for (const ref of DOCS_SOLO_RP) {
    const refNorm = normalizar(ref);
    if (norm === refNorm) return true;
    if (norm.includes(refNorm)) return true;
  }
  return false;
}
function esDocSoloPlantilla(nombreDoc) {
  const norm = normalizar(nombreDoc);
  for (const ref of DOCS_SOLO_PLANTILLA) {
    const refNorm = normalizar(ref);
    if (norm === refNorm) return true;
    if (norm.includes(refNorm)) return true;
  }
  return false;
}
// ¿Documento "de oficio" que la categoría del trabajador NO exige? → saltar.
// Sin categoría conocida → se trata como 'peon'.
function docNoAplicaPorOficio(nombreDoc, categoria) {
  const norm = normalizar(nombreDoc);
  const cat = normalizar(categoria || 'peon');
  for (const m of DOCS_POR_OFICIO) {
    const refNorm = normalizar(m.doc);
    if (norm === refNorm || norm.includes(refNorm)) {
      const loExige = m.categorias.some(c => normalizar(c) === cat);
      return !loExige;
    }
  }
  return false;
}
// DAT-025 · Un NIE se escribe a veces con guiones (X-1234567-L) y un pasaporte
// puede traer espacios o puntos. Antes el filtro los rechazaba, la fila se
// tomaba por documento DE EMPRESA y el problema de una persona se convertía en
// un problema de TODA su empresa. Ahora se limpian los separadores antes de
// decidir. Para un DNI corriente (sin separadores) esto no cambia nada.
function extraerDniDeTrabajador(texto) {
  if (!texto) return null;
  const partes = String(texto).split(' - ');
  if (partes.length < 2) return null;
  const dni = partes[partes.length - 1].trim().replace(/[\s.\-\/]/g, '').toUpperCase();
  if (/^[A-Z0-9]{6,10}$/.test(dni)) return dni;
  return null;
}
function extraerNombreTrabajador(texto) {
  if (!texto) return '';
  return texto.split(' - ')[0].replace(/^[,\s]+/, '').trim();
}
function extraerNombreEmpresa(texto) {
  if (!texto) return '';
  return texto.split(' - ')[0].trim();
}
// 24/9/2026 · FECHAS DE DOS CIFRAS (hallazgo del 23/9; Dani: «a tu criterio»).
// El lector (xlsx con raw:false) toma «03/09/2026» por fecha americana y la
// reescribe «3/9/26» CON EL MISMO ORDEN DE CIFRAS; solo las de día > 12 llegan
// intactas. Antes aquí solo se leía el año de 4 cifras: los días 1-12 la fecha
// se ignoraba y el margen del recibo no se daba (rojo directo). Ahora se lee
// también D/M/AA (año 20AA) y se COMPRUEBA que la fecha existe: «31/02» o
// «13/13» no se corrigen, se ignoran (sin fecha → sin margen → su regla).
// ⚠️ NO poner dateNF en XLSX.read para el CSV: arregla esto pero convierte
// fechas basura en buenas («31/02/2026» → «03/03/2026»). Probado el 24/9.
function parsearFechaEcoordina(texto) {
  if (!texto) return null;
  const t = String(texto).trim();
  const m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
  if (!m) return null;
  const dia = parseInt(m[1], 10), mes = parseInt(m[2], 10);
  const anio = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  const d = new Date(anio, mes - 1, dia);
  if (isNaN(d.getTime())) return null;
  if (d.getFullYear() !== anio || d.getMonth() !== mes - 1 || d.getDate() !== dia) return null;
  return d.getTime();
}
// H-12 (15/10/2026) · «VALIDADO» CON LA CADUCIDAD PASADA. Antes un «Validado» se
// saltaba sin mirar su fecha: si e-Coordina se congela (paso a Twind) un
// reconocimiento médico validado que caducó ayer seguiría dando verde para
// siempre. Ahora, si la fila trae F.caducidad legible y es ANTERIOR a hoy, el
// documento cuenta como «Caducado» (con su regla y, si lo tiene, su margen).
// Medido el 15/10: e-Coordina ya marca «Caducado» a tiempo (0 de 204 «Validado»
// de empresa con fecha pasada), así que hoy no cambia ningún color: es una red.
// GEMELO de la función del mismo nombre en js/ecoordina-import.js.
function estadoEfectivo(estado, fechaCaducidadTexto, hoyTexto) {
  const e = String(estado || '').trim();
  if (e !== 'Validado') return estado;
  const tCad = parsearFechaEcoordina(fechaCaducidadTexto);
  const m = String(hoyTexto || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (tCad === null || !m) return estado;
  const hoy = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)).getTime();
  return tCad < hoy ? 'Caducado' : estado;
}
function fechaMasRecienteDeFila(fila) {
  const candidatos = [fila['F.emisión'], fila['F.emision'], fila['F.verificado'], fila['F.cumplimentado'], fila['F.solicitado']];
  let max = -Infinity;
  for (const c of candidatos) { const t = parsearFechaEcoordina(c); if (t !== null && t > max) max = t; }
  return max === -Infinity ? null : max;
}
// DAT-006 · Un estado que no reconocemos NO puede valer menos que 'verde'.
// Antes `orden[desconocido]` daba 0, por debajo de verde: un valor raro en la
// base o en `reglas_documentales.resultado` ganaba a todo y la persona salía
// EN VERDE sin que nadie la hubiera validado. El fallo caía siempre del lado
// de dejar pasar. Ahora lo desconocido se convierte en 'rojo': el fallo cae
// del lado de parar, y además lo que se guarda es siempre un color válido.
function peorEstado(a, b) {
  const orden = { verde: 1, naranja: 2, rojo: 3 };
  const na = orden[a] ? a : 'rojo';
  const nb = orden[b] ? b : 'rojo';
  return orden[na] >= orden[nb] ? na : nb;
}

// ── Estado global cargado de Supabase ─────────────────────────────────────────
let reglas = [];
let empresasPropias = new Set();
let autonomosSolos = new Set();
// Exenciones documentales por empresa: Map(clave empresa -> Map(doc -> motivo)).
let exenciones = new Map();
let contratosVigentes = new Set();
// DAT-025 · Filas de la ultima obra procesada cuyo Trabajador no se ha podido
// identificar. Se rellena en calcularResultadoObra y se lee al hacer el resumen.
let filasSinIdentificar = [];
let librosVigentes = new Set();
// 1/10/2026 · PLAZO DE LOS PAPELES DE EMPRESA (pedido por Dani, «arréglalo»).
// Empresas de la obra en curso a las que YA se les ha acabado el plazo de 5
// días laborables para el contrato entre empresas o el libro de
// subcontratación. Lo dice la BD (`papeles_subcontratas_obra`, que usa la
// MISMA receta `_subcontratas_sin_papeles` que el cron de las 06:10).
// Antes el robot ponía rojo el primer día que faltaba el papel, mientras el
// banner del jefe prometía «su gente pasa con normalidad hasta el viernes»:
// pasó con BAMSA el 1/10, 24 personas en la puerta con el plazo sin vencer.
let plazoAgotadoContrato = new Set();
let plazoAgotadoLibro = new Set();

// M-05: día de "hoy" en España (DST correcto). El runner de GitHub Actions
// va en UTC, así que toISOString() daría el día UTC, no el español.
function hoyEspana() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

// M-10: matching normalizado (sin tildes, sin mayúsculas/minúsculas). Antes
// era comparación exacta y una tilde distinta hacía caer al naranja por defecto.
function aplicarRegla(nombreDoc, estadoEcoordina, tipoAplica) {
  const nDoc = normalizar(nombreDoc);
  const nEstado = normalizar(estadoEcoordina);
  let regla = reglas.find(r => r.aplica_a === tipoAplica && normalizar(r.nombre_documento) === nDoc && normalizar(r.estado_ecoordina) === nEstado);
  if (!regla) regla = reglas.find(r => r.aplica_a === tipoAplica && r.nombre_documento === '*' && normalizar(r.estado_ecoordina) === nEstado);
  return regla || null;
}
function esEmpresaPropia(empresaRaw) {
  if (!empresaRaw) return false;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  if (nNombre && nCif && empresasPropias.has(`${nNombre}|${nCif}`)) return true;
  if (nNombre && empresasPropias.has(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`)) return true;
  if (nCif && empresasPropias.has(`CIF:${nCif}`)) return true;
  return false;
}
function esAutonomoSinAsalariados(empresaRaw) {
  if (!empresaRaw) return false;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  if (nNombre && nCif && autonomosSolos.has(`${nNombre}|${nCif}`)) return true;
  if (nNombre && autonomosSolos.has(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`)) return true;
  if (nCif && autonomosSolos.has(`CIF:${nCif}`)) return true;
  return false;
}
// EXENCIONES DOCUMENTALES POR EMPRESA: "a esta empresa este documento no le
// aplica", decidido y firmado por un admin. Solo documentos de EMPRESA.
// El nombre casa EXACTO (normalizado), no por fragmentos: lo teclea una
// persona y un trozo suelto ("REA") casaría con documentos que no toca.
// Devuelve el MOTIVO si está exento, o null. Se devuelve el motivo porque la
// exención deja rastro escrito: nada desaparece en silencio.
function esDocExento(empresaRaw, nombreDoc) {
  if (!exenciones.size || !empresaRaw || !nombreDoc) return null;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  const nDoc = normalizar(nombreDoc);
  const claves = [];
  if (nNombre && nCif) claves.push(`${nNombre}|${nCif}`);
  if (nNombre) claves.push(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`);
  if (nCif) claves.push(`CIF:${nCif}`);
  for (const clave of claves) {
    const docs = exenciones.get(clave);
    if (docs && docs.has(nDoc)) return docs.get(nDoc);
  }
  return null;
}
function tieneContratoVigente(empresaRaw) {
  if (!empresaRaw) return false;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  if (nNombre && nCif && contratosVigentes.has(`${nNombre}|${nCif}`)) return true;
  if (nNombre && contratosVigentes.has(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`)) return true;
  if (nCif && contratosVigentes.has(`CIF:${nCif}`)) return true;
  return false;
}
function tieneLibroVigente(empresaRaw) {
  if (!empresaRaw) return false;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  if (nNombre && nCif && librosVigentes.has(`${nNombre}|${nCif}`)) return true;
  if (nNombre && librosVigentes.has(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`)) return true;
  if (nCif && librosVigentes.has(`CIF:${nCif}`)) return true;
  return false;
}
// 1/10/2026 · Claves de una empresa de la app, con la misma receta que se usa
// al cargar contratos y libros (nombre|CIF, NOMBRE:, NOMBRESINCIF:, CIF:).
function clavesEmpresaApp(nombre, cif) {
  const nNombre = normalizar(nombre), nCif = normalizarCif(cif);
  const claves = [];
  if (nNombre && nCif) claves.push(`${nNombre}|${nCif}`);
  if (nNombre) claves.push(`NOMBRE:${nNombre}`);
  if (nNombre && !nCif) claves.push(`NOMBRESINCIF:${nNombre}`);
  if (nCif) claves.push(`CIF:${nCif}`);
  return claves;
}
// 1/10/2026 · ¿La empresa del Excel está en el conjunto? Mismo casado que
// tieneContratoVigente / tieneLibroVigente.
function empresaEnConjunto(conjunto, empresaRaw) {
  if (!empresaRaw || !conjunto.size) return false;
  const { nombre, cif } = extraerEmpresa(empresaRaw);
  const nNombre = normalizar(nombre);
  const nCif = normalizarCif(cif);
  if (nNombre && nCif && conjunto.has(`${nNombre}|${nCif}`)) return true;
  if (nNombre && conjunto.has(nCif ? `NOMBRESINCIF:${nNombre}` : `NOMBRE:${nNombre}`)) return true;
  if (nCif && conjunto.has(`CIF:${nCif}`)) return true;
  return false;
}

// ── Parseo del CSV (mismo enfoque que la web: SheetJS, FS=';', ISO-8859-1) ─────
function leerCsvComoFilas(csvPath) {
  const raw = fs.readFileSync(csvPath, 'latin1'); // ISO-8859-1
  const wb = XLSX.read(raw, { type: 'string', raw: false, FS: ';' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('El CSV no contiene ninguna hoja legible.');
  const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false });
  const headerIndex = rawRows.findIndex(row => {
    const cols = row.map(c => String(c).trim());
    return cols.includes('Documento') && cols.includes('Estado') &&
           cols.includes('Empresa') && cols.includes('Trabajador');
  });
  if (headerIndex === -1) throw new Error('No se han encontrado las cabeceras esperadas de e-Coordina.');
  const headers = rawRows[headerIndex].map(h => String(h).trim());
  return rawRows.slice(headerIndex + 1)
    .map(row => { const obj = {}; headers.forEach((h, i) => { if (h) obj[h] = row[i] ?? ''; }); return obj; })
    .filter(obj => Object.values(obj).some(v => String(v).trim() !== ''));
}

// ── Cálculo de semáforos para una obra (port de procesarExcel, sin UI) ─────────
function calcularResultadoObra(filasObra, trabajadoresApp) {
  // Día de hoy en España (M-05). Lo usa el margen de cortesía de
  // DOCS_CON_MARGEN. Se calcula UNA vez por obra para que todo el cálculo mire
  // el mismo día aunque el proceso cruce la medianoche.
  const hoyStr = hoyEspana();
  let validadosCaducados = 0;  // H-12: «Validado» con la caducidad pasada

  // Separar filas empresa / trabajador
  const filasEmpresa = [];
  const filasTrabajador = [];
  // DAT-025 · Tres cestas, no dos. Una fila SIN columna Trabajador es un
  // documento de empresa de verdad. Una fila CON trabajador cuyo documento no
  // se sabe leer NO es un documento de empresa: es una persona que no hemos
  // sabido identificar. Meterla en la cesta de la empresa hacía que su papel
  // caducado tiñera a todos sus compañeros.
  filasSinIdentificar = [];
  for (const fila of filasObra) {
    const trabajadorRaw = String(fila['Trabajador'] || '').trim();
    const dni = trabajadorRaw ? extraerDniDeTrabajador(trabajadorRaw) : null;
    if (dni) {
      filasTrabajador.push({ ...fila, _dni: dni, _nombreTrabajador: extraerNombreTrabajador(trabajadorRaw), _empresaRaw: String(fila['Empresa'] || '').trim(), _fechaRef: fechaMasRecienteDeFila(fila) });
    } else if (trabajadorRaw) {
      filasSinIdentificar.push({ trabajador: trabajadorRaw, empresa: String(fila['Empresa'] || '').trim(), doc: fila['Documento'] || '' });
    } else {
      filasEmpresa.push(fila);
    }
  }

  // Fix cambio de empresa (ranking multi-empresa por DNI)
  const descartadosMultiEmpresa = [];
  // B-13: el valor real de e-Coordina es 'Validación pendiente'; se mantiene
  // 'Pendiente' por compatibilidad con exports antiguos.
  const ESTADOS_PROBLEMATICOS = new Set(['No válido', 'Sin presentar', 'Caducado', 'Validación pendiente', 'Pendiente']);
  const statsPorDniEmpresa = {};
  for (const fila of filasTrabajador) {
    const dni = fila._dni; const emp = fila._empresaRaw || '(sin empresa)';
    if (!statsPorDniEmpresa[dni]) statsPorDniEmpresa[dni] = {};
    if (!statsPorDniEmpresa[dni][emp]) statsPorDniEmpresa[dni][emp] = { validados: 0, problematicos: 0, fechaMax: null };
    const s = statsPorDniEmpresa[dni][emp];
    const estado = String(fila['Estado'] || '').trim();
    if (estado === 'Validado') s.validados++;
    else if (ESTADOS_PROBLEMATICOS.has(estado)) s.problematicos++;
    if (fila._fechaRef !== null && (s.fechaMax === null || fila._fechaRef > s.fechaMax)) s.fechaMax = fila._fechaRef;
  }
  const empresaGanadoraPorDni = {};
  for (const [dni, empresas] of Object.entries(statsPorDniEmpresa)) {
    const claves = Object.keys(empresas);
    if (claves.length <= 1) { empresaGanadoraPorDni[dni] = claves[0] || ''; continue; }
    claves.sort((a, b) => {
      const sa = empresas[a], sb2 = empresas[b];
      if (sa.validados !== sb2.validados) return sb2.validados - sa.validados;
      if (sa.problematicos !== sb2.problematicos) return sa.problematicos - sb2.problematicos;
      const fa = sa.fechaMax, fb = sb2.fechaMax;
      if (fa == null && fb == null) return 0;
      if (fa == null) return 1; if (fb == null) return -1;
      return fb - fa;
    });
    empresaGanadoraPorDni[dni] = claves[0];
    descartadosMultiEmpresa.push({ dni, ganadora: claves[0], descartadas: claves.slice(1) });
  }
  const filasTrabajadorFiltradas = filasTrabajador.filter(fila => {
    const ganadora = empresaGanadoraPorDni[fila._dni];
    return !ganadora || fila._empresaRaw === ganadora;
  });

  // Problemas por empresa
  const problemasPorEmpresa = {};
  // Empresas con Formación de 60h validada a nivel de empresa (para autónomos).
  const empresasCon60hValidada = new Set();
  for (const fila of filasEmpresa) {
    const empresaRaw = String(fila['Empresa'] || '').trim();
    if (!empresaRaw) continue;
    const nombreDoc = fila['Documento'] || '';
    const estado = estadoEfectivo(fila['Estado'] || '', fila['F.caducidad'] || '', hoyStr);  // H-12
    if (estado === 'Caducado' && String(fila['Estado'] || '').trim() === 'Validado') validadosCaducados++;
    if (estado === 'Validado' && String(nombreDoc).startsWith('Formación 60 horas')) {
      empresasCon60hValidada.add(empresaRaw);
    }
    if (estado === 'Validado') continue;
    const regla = aplicarRegla(nombreDoc, estado, 'empresa');
    if (regla) {
      if (!problemasPorEmpresa[empresaRaw]) problemasPorEmpresa[empresaRaw] = [];
      problemasPorEmpresa[empresaRaw].push({ doc: nombreDoc, estado, resultado: regla.resultado });
    } else {
      if (!problemasPorEmpresa[empresaRaw]) problemasPorEmpresa[empresaRaw] = [];
      problemasPorEmpresa[empresaRaw].push({ doc: nombreDoc, estado, resultado: 'naranja' });
    }
  }

  // Agrupar por trabajador
  const porTrabajador = {};
  for (const fila of filasTrabajadorFiltradas) {
    const dni = fila._dni;
    if (!porTrabajador[dni]) {
      porTrabajador[dni] = { dni, nombre: fila._nombreTrabajador, empresa: extraerNombreEmpresa(fila['Empresa'] || ''), empresaRaw: fila._empresaRaw, docs: [] };
    }
    const estadoFila = estadoEfectivo(fila['Estado'] || '', fila['F.caducidad'] || '', hoyStr);  // H-12
    if (estadoFila === 'Caducado' && String(fila['Estado'] || '').trim() === 'Validado') validadosCaducados++;
    porTrabajador[dni].docs.push({
      doc: fila['Documento'] || '',
      estado: estadoFila,
      // Fecha declarada por e-Coordina. Solo la usa el margen de cortesía.
      fechaCaducidad: fila['F.caducidad'] || ''
    });
  }

  // Calcular semáforo
  const resultadoFinal = [];
  for (const [dni, info] of Object.entries(porTrabajador)) {
    let estadoFinal = 'verde';
    const motivos = [];

    const empresaEsPropia = esEmpresaPropia(info.empresaRaw);
    const empresaEsAutonomoSolo = esAutonomoSinAsalariados(info.empresaRaw);

    // 1/10/2026 · Contrato entre empresas: el rojo llega cuando se ACABA EL
    // PLAZO (lo dice la BD, la misma receta que el cron), no el primer día que
    // falta el papel. Mientras dura el plazo su gente pasa con normalidad y el
    // aviso lo da el banner de Presencia del jefe (js/papeles-subcontratas.js).
    if (!empresaEsPropia && !tieneContratoVigente(info.empresaRaw)
        && empresaEnConjunto(plazoAgotadoContrato, info.empresaRaw)) {
      estadoFinal = 'rojo';
      motivos.push('Sin contrato entre empresas → rojo');
    }

    // Subcontratas que no han firmado el libro de subcontratación → rojo.
    // Reactivado el 16/6/2026 tras cargar las firmas reales en la app
    // (firma registrada = fila vigente en libros_subcontratacion). Empresas
    // propias exentas. Ver ESTADO.md.
    // 1/10/2026 · Igual que el contrato: solo con el plazo agotado.
    if (!empresaEsPropia && !tieneLibroVigente(info.empresaRaw)
        && empresaEnConjunto(plazoAgotadoLibro, info.empresaRaw)) {
      estadoFinal = 'rojo';
      motivos.push('No ha firmado el libro de subcontratación → rojo');
    }

    // Subsunción: Formación 60h validada cubre el requisito de Formación 20h.
    // Cuenta también si, siendo AUTÓNOMO, su 60h validado cuelga de la empresa.
    const esAutonomo = mismosNombres(info.nombre, extraerEmpresa(info.empresaRaw).nombre);
    const tiene60hValidada =
      info.docs.some(d => d.doc.startsWith('Formación 60 horas') && d.estado === 'Validado') ||
      (esAutonomo && empresasCon60hValidada.has(info.empresaRaw));

    // Categoría real del trabajador en la app (e-Coordina siempre dice "peon").
    // Si aún no está en la app → 'peon' por defecto.
    const categoriaApp = (trabajadoresApp[dni] && trabajadoresApp[dni].categoria) || 'peon';

    for (const { doc, estado, fechaCaducidad } of info.docs) {
      if (estado === 'Validado') continue;
      if (tiene60hValidada && doc.startsWith('Formación 20 horas')) continue;
      // Documento de oficio que esta categoría no necesita → no le aplica.
      if (docNoAplicaPorOficio(doc, categoriaApp)) continue;
      const regla = aplicarRegla(doc, estado, 'trabajador');
      if (regla) {
        // Margen de cortesía: un documento recién caducado que lo tenga
        // configurado no llega a rojo todavía. Solo rebaja rojo→naranja;
        // nunca sube nada ni convierte nada en verde.
        const margen = evaluarMargen(doc, estado, fechaCaducidad, hoyStr);
        if (margen && !margen.agotado && regla.resultado === 'rojo') {
          estadoFinal = peorEstado(estadoFinal, 'naranja');
          motivos.push(`${doc} (Caducado ${margen.fechaTexto}) → naranja [margen de ${margen.dias} días laborables]`);
          continue;
        }
        estadoFinal = peorEstado(estadoFinal, regla.resultado);
        if (margen && margen.agotado) {
          motivos.push(`${doc} (${estado} ${margen.fechaTexto}) → ${regla.resultado} [margen de ${margen.dias} días laborables agotado]`);
          continue;
        }
        motivos.push(`${doc} (${estado}) → ${regla.resultado}`);
      } else {
        estadoFinal = peorEstado(estadoFinal, 'naranja');
        motivos.push(`${doc} (${estado}) → naranja [sin regla definida, revisar Admin → Reglas]`);
      }
    }

    const empProblemas = problemasPorEmpresa[info.empresaRaw] || [];
    for (const p of empProblemas) {
      if (!empresaEsPropia && esDocSoloRP(p.doc)) continue;
      if (empresaEsAutonomoSolo && esDocSoloPlantilla(p.doc)) continue;
      // Exención firmada por un admin. NO se salta callando: deja su línea.
      const motivoExencion = esDocExento(info.empresaRaw, p.doc);
      if (motivoExencion !== null) {
        motivos.push(`[Exención] ${p.doc} — no aplica: ${motivoExencion}`);
        continue;
      }
      estadoFinal = peorEstado(estadoFinal, p.resultado);
      motivos.push(`[Empresa] ${p.doc} (${p.estado}) → ${p.resultado}`);
    }

    const descInfo = descartadosMultiEmpresa.find(d => d.dni === dni);
    if (descInfo) {
      const nombresDesc = descInfo.descartadas.map(e => extraerNombreEmpresa(e)).join(', ');
      motivos.push(`[Cambio de empresa] Se han ignorado los documentos de: ${nombresDesc}`);
    }

    const enApp = !!trabajadoresApp[dni];
    resultadoFinal.push({
      dni,
      nombre: info.nombre,
      empresa: info.empresa,
      empresaRaw: info.empresaRaw,
      estadoCalculado: estadoFinal,
      motivos,
      enApp
    });
  }

  if (validadosCaducados > 0) log(`   ⚠ ${validadosCaducados} documento(s) «Validado» con la caducidad pasada cuentan como «Caducado» (H-12)`);
  return resultadoFinal;
}

// ── Escritura en Supabase (port de confirmarImportacion, sin bloqueos) ─────────
async function volcarObra(sb, obraId, resultadoFinal) {
  const resultadosConId = [];
  let fallosCrear = 0;

  for (const r of resultadoFinal) {
    try {
      const { nombre: empNombre, cif: empCif } = extraerEmpresa(r.empresaRaw || '');
      const { data: rpcData, error: rpcErr } = await sb.rpc('crear_o_actualizar_trabajador_para_import', {
        p_nombre: r.nombre || '',
        p_apellidos: '',
        p_dni: r.dni,
        p_categoria: 'peon',
        p_empresa_nombre: empNombre || '',
        p_empresa_cif: empCif || ''
      });
      if (rpcErr || !rpcData || rpcData.ok === false || !rpcData.id) {
        fallosCrear++;
        log('   ⚠ fallo crear/actualizar', huella(r.dni), (rpcErr && rpcErr.message) || (rpcData && rpcData.error) || '');
        continue;
      }
      resultadosConId.push({ ...r, trabajadorId: rpcData.id });
    } catch (err) {
      fallosCrear++;
      log('   ⚠ excepción crear/actualizar', huella(r.dni), err.message || String(err));
    }
  }

  const p_resultados = resultadosConId.map(r => ({
    trabajador_id: r.trabajadorId,
    estado: r.estadoCalculado,
    motivos: r.motivos.length ? r.motivos : null
  }));

  // POLÍTICA: nunca bloquear ausentes.
  const p_dnis_a_bloquear = [];

  let mainOk = true;
  // 75ª: la RPC ya no se salta a los forzados. Devuelve cuántos siguen vivos
  // y cuántos se han retirado solos esta noche. Se guardan en el detalle de
  // `ecoordina_sync` porque el apagado automático ocurre AQUÍ, de madrugada,
  // sin nadie mirando: si no se escribe, no ha pasado.
  let forzadosVivos = 0;
  let forzadosApagados = 0;
  if (p_resultados.length) {
    const { data: rpcResult, error: rpcErr } = await sb.rpc('aplicar_resultado_ecoordina', {
      p_obra_id: obraId,
      p_resultados,
      p_dnis_a_bloquear
    });
    if (rpcErr || (rpcResult && rpcResult.ok === false)) {
      mainOk = false;
      log('   ❌ aplicar_resultado_ecoordina', (rpcErr && rpcErr.message) || (rpcResult && rpcResult.error) || '');
    } else if (rpcResult) {
      forzadosVivos = rpcResult.forzados_vivos || 0;
      forzadosApagados = rpcResult.forzados_apagados || 0;
    }
  }

  return { aplicados: p_resultados.length, fallosCrear, mainOk, forzadosVivos, forzadosApagados };
}

// ── MAIN ──────────────────────────────────────────────────────────────────────
async function main() {
  if (!EMAIL || !PASSWORD) { console.error('ERROR: faltan los secrets SUPABASE_EMAIL / SUPABASE_PASSWORD'); process.exit(1); }
  if (!fs.existsSync(CSV_PATH)) { console.error('ERROR: no existe ' + CSV_PATH + ' (¿corrió antes la descarga?)'); process.exit(1); }

  const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } });

  log('Autenticando en Supabase');
  const { error: authErr } = await sb.auth.signInWithPassword({ email: EMAIL, password: PASSWORD });
  if (authErr) { console.error('ERROR de login en Supabase:', authErr.message); process.exit(1); }
  sbSesion = sb;

  // H-12 (15/10/2026) · FRENO POR FECHA. Si el admin ha puesto el día desde el
  // que e-Coordina deja de dictar (paso a Twind), desde ese día NO se aplica
  // ningún color: el Excel puede estar congelado y cada noche sería una sync
  // «ok» que renueva verdes muertos. La sync termina en error, así que el
  // vigilante de las 21:00 avisa con [sync_parada] y, a los 7 días, la regla de
  // la valla cierra a la subcontrata. Vacío = sin freno (no cambia nada).
  // Si no se puede leer el ajuste, se sigue como siempre y queda en el log.
  {
    const { data: freno, error: frenoErr } = await sb.rpc('freno_ecoordina');
    if (frenoErr || !freno || freno.ok === false) {
      log('⚠ No se ha podido leer el freno por fecha (freno_ecoordina):', (frenoErr && frenoErr.message) || (freno && freno.error) || 'sin respuesta', '— se sigue sin freno.');
    } else if (freno.activo) {
      console.error('FRENO POR FECHA: desde ' + (freno.desde || '(fecha ilegible)') + ' e-Coordina ya no dicta colores. No se aplica nada. ' + (freno.aviso || ''));
      const logErr = await registrarSync(sb, 'error', 0, 0,
        [{ fase: 'freno', freno_desde: freno.desde || null, motivo: 'Freno por fecha activo (ajustes_sistema.freno_ecoordina_desde): no se aplica ningún color.' }]);
      if (logErr) log('⚠ no se pudo guardar el registro en ecoordina_sync:', logErr);
      await salir(1);
    }
  }


  // Cargar reglas y empresas propias (global)
  {
    const { data, error } = await sb.from('reglas_documentales').select('*');
    if (error) { console.error('ERROR cargando reglas_documentales:', error.message); await salir(1); }
    reglas = data || [];
  }
  {
    const { data, error } = await sb.from('empresas').select('nombre, cif, es_empresa_propia').eq('es_empresa_propia', true);
    if (error) { console.error('ERROR cargando empresas:', error.message); await salir(1); }
    empresasPropias = new Set();
    for (const e of (data || [])) {
      const nNombre = normalizar(e.nombre), nCif = normalizarCif(e.cif);
      if (nNombre && nCif) empresasPropias.add(`${nNombre}|${nCif}`);
      if (nNombre) empresasPropias.add(`NOMBRE:${nNombre}`);
      if (nNombre && !nCif) empresasPropias.add(`NOMBRESINCIF:${nNombre}`);
      if (nCif) empresasPropias.add(`CIF:${nCif}`);
    }
  }
  {
    const { data, error } = await sb.from('empresas').select('nombre, cif, es_autonomo_sin_asalariados').eq('es_autonomo_sin_asalariados', true);
    if (error) { console.error('ERROR cargando autónomos sin asalariados:', error.message); await salir(1); }
    autonomosSolos = new Set();
    for (const e of (data || [])) {
      const nNombre = normalizar(e.nombre), nCif = normalizarCif(e.cif);
      if (nNombre && nCif) autonomosSolos.add(`${nNombre}|${nCif}`);
      if (nNombre) autonomosSolos.add(`NOMBRE:${nNombre}`);
      if (nNombre && !nCif) autonomosSolos.add(`NOMBRESINCIF:${nNombre}`);
      if (nCif) autonomosSolos.add(`CIF:${nCif}`);
    }
  }
  {
    // Si esto falla NO se sigue: sin exenciones el semáforo volvería a exigir
    // documentos que un admin decidió que no aplican, y bloquearía gente de
    // madrugada sin que nadie lo viera. Mejor no sincronizar y abrir issue.
    const { data, error } = await sb
      .from('exenciones_documento_empresa')
      .select('nombre_documento, motivo, empresa:empresa_id(nombre, cif)')
      .eq('activo', true);
    if (error) { console.error('ERROR cargando exenciones documentales:', error.message); await salir(1); }
    exenciones = new Map();
    for (const ex of (data || [])) {
      const emp = ex.empresa || {};
      const nNombre = normalizar(emp.nombre), nCif = normalizarCif(emp.cif);
      const nDoc = normalizar(ex.nombre_documento);
      if (!nDoc) continue;
      const claves = [];
      if (nNombre && nCif) claves.push(`${nNombre}|${nCif}`);
      if (nNombre) claves.push(`NOMBRE:${nNombre}`);
      if (nNombre && !nCif) claves.push(`NOMBRESINCIF:${nNombre}`);
      if (nCif) claves.push(`CIF:${nCif}`);
      for (const clave of claves) {
        if (!exenciones.has(clave)) exenciones.set(clave, new Map());
        exenciones.get(clave).set(nDoc, ex.motivo || '');
      }
    }
  }
  log(`Reglas: ${reglas.length} · Empresas propias: ${empresasPropias.size} · Autónomos solos: ${autonomosSolos.size} · Exenciones: ${exenciones.size}`);

  // Trabajadores de la app (para marca enApp; no se crean los desconocidos aquí)
  const trabajadoresApp = {};
  {
    const { data, error } = await sb.from('trabajadores').select('id, nombre, dni, categoria');
    if (error) { console.error('ERROR cargando trabajadores:', error.message); await salir(1); }
    (data || []).forEach(t => { if (t.dni) trabajadoresApp[String(t.dni).toUpperCase()] = { id: t.id, nombre: t.nombre, categoria: t.categoria }; });
  }

  // Obras activas
  const { data: obras, error: obrasErr } = await sb.from('obras')
    .select('id, nombre, ecoordina_centro, nalanda_proyecto').eq('activa', true).order('nombre');
  if (obrasErr) { console.error('ERROR cargando obras:', obrasErr.message); await salir(1); }
  log(`Obras activas: ${(obras || []).length}`);

  // Leer y parsear el CSV una sola vez
  const filas = leerCsvComoFilas(CSV_PATH);
  log(`CSV: ${filas.length} filas de datos`);
  const centrosEnArchivo = new Set(filas.map(f => normalizar(f['Centro'])).filter(Boolean));

  let huboFalloGrave = false;

  // OPS-004 (2.3-A): un CSV vacío nunca es un día bueno — el padrón nunca
  // está legítimamente vacío. Fallo grave aunque no haya obras que recorrer.
  if (filas.length === 0) {
    console.error('ERROR: el CSV de e-Coordina está vacío (0 filas). Revisa la descarga en el workflow.');
    huboFalloGrave = true;
  }
  const resumen = [];

  for (const obra of (obras || [])) {
    const centroObra = (obra.ecoordina_centro || '').trim();

    let filasObra;
    if (centrosEnArchivo.size === 0) {
      // OPS-022 (2.2): el CSV no trae columna Centro (o vino vacío). NO aplicar
      // todo a todas las obras: en multi-obra eso cruza papeles entre obras.
      // Saltar y marcar fallo grave para que el run salga en ROJO.
      const causa = filas.length === 0 ? 'CSV vacío' : 'CSV sin columna Centro';
      log(`— ${obra.nombre}: SALTADA (${causa})`);
      resumen.push({ obra: obra.nombre, estado: `saltada (${causa})` });
      huboFalloGrave = true;
      continue;
    } else if (!centroObra && (obra.nalanda_proyecto || '').trim()) {
      // 21/12/2026: una obra se lleva en UNA sola plataforma. Esta la lleva el robot de
      // Nalanda (nalanda.yml); aquí no hay nada que hacer y no es ningún fallo.
      log(`— ${obra.nombre}: SALTADA (se lleva en Nalanda)`);
      resumen.push({ obra: obra.nombre, estado: 'saltada (se lleva en Nalanda)' });
      continue;
    } else if (!centroObra) {
      log(`— ${obra.nombre}: SALTADA (no tiene ecoordina_centro configurado)`);
      resumen.push({ obra: obra.nombre, estado: 'saltada (sin centro)' });
      continue;
    } else {
      const centroNorm = normalizar(centroObra);
      filasObra = filas.filter(f => normalizar(f['Centro']) === centroNorm);
      if (!filasObra.length) {
        // 23/9/2026 · A8 de la auditoría del falso verde (pedido por Dani).
        // Antes, una obra ACTIVA con 0 filas se saltaba en silencio y el run
        // salía en verde. Si e-Coordina renombra el centro o lo quita del
        // listado, nadie recibe dictado y la app se quedaba con los colores
        // de ayer sin avisar. Una obra activa nunca tiene legítimamente 0
        // filas: es fallo grave (run en ROJO, issue en GitHub, fila 'error'
        // en ecoordina_sync). Los semáforos de ayer se conservan; la valla
        // los cierra sola a los 7 días (A8 en validar_acceso).
        log(`— ${obra.nombre}: 0 filas para el centro "${centroObra}" ⚠ FALLO: una obra activa sin filas no es un día bueno`);
        resumen.push({ obra: obra.nombre, estado: '0 filas (fallo)', rpc: 'ERROR' });
        huboFalloGrave = true;
        continue;
      }
    }

    // Contratos vigentes de esta obra
    contratosVigentes = new Set();
    const hoy = hoyEspana(); // M-05: día de hoy en España, no en UTC
    const { data: contratos, error: cErr } = await sb.from('contratos_empresa')
      .select('empresa:empresa_id(nombre, cif)')
      .eq('obra_id', obra.id)
      .lte('valido_desde', hoy)
      .or(`valido_hasta.is.null,valido_hasta.gte.${hoy}`);
    // OPS-024 · Antes esto solo se apuntaba en el log y se seguia adelante con
    // el conjunto VACIO. Consecuencia: toda subcontrata "sin contrato vigente"
    // → ROJO. Un fallo de red a las 00:43 dejaba la obra entera bloqueada a las
    // 06:39, con treinta personas en la puerta. No saber si hay contrato no es
    // lo mismo que saber que no lo hay: si no se puede leer, la obra se SALTA
    // y se conservan los semaforos de ayer.
    if (cErr) {
      log(`— ${obra.nombre}: SALTADA (no se han podido leer los contratos: ${cErr.message})`);
      resumen.push({ obra: obra.nombre, estado: 'saltada (error leyendo contratos)', rpc: 'ERROR' });
      huboFalloGrave = true;
      continue;
    }
    for (const c of (contratos || [])) {
      const nNombre = normalizar(c.empresa?.nombre), nCif = normalizarCif(c.empresa?.cif);
      if (nNombre && nCif) contratosVigentes.add(`${nNombre}|${nCif}`);
      if (nNombre) contratosVigentes.add(`NOMBRE:${nNombre}`);
      if (nNombre && !nCif) contratosVigentes.add(`NOMBRESINCIF:${nNombre}`);
      if (nCif) contratosVigentes.add(`CIF:${nCif}`);
    }

    // Libros de subcontratación vigentes de esta obra (P-14)
    librosVigentes = new Set();
    const { data: libros, error: lErr } = await sb.from('libros_subcontratacion')
      .select('empresa:empresa_id(nombre, cif)')
      .eq('obra_id', obra.id)
      .lte('valido_desde', hoy)
      .or(`valido_hasta.is.null,valido_hasta.gte.${hoy}`);
    // OPS-024 · Mismo razonamiento que los contratos: sin libro vigente el
    // motor manda a rojo, asi que no poder leerlos pinta la obra entera de
    // rojo. Se salta la obra en vez de fabricar un bloqueo masivo.
    if (lErr) {
      log(`— ${obra.nombre}: SALTADA (no se han podido leer los libros de subcontratación: ${lErr.message})`);
      resumen.push({ obra: obra.nombre, estado: 'saltada (error leyendo libros)', rpc: 'ERROR' });
      huboFalloGrave = true;
      continue;
    }
    for (const l of (libros || [])) {
      const nNombre = normalizar(l.empresa?.nombre), nCif = normalizarCif(l.empresa?.cif);
      if (nNombre && nCif) librosVigentes.add(`${nNombre}|${nCif}`);
      if (nNombre) librosVigentes.add(`NOMBRE:${nNombre}`);
      if (nNombre && !nCif) librosVigentes.add(`NOMBRESINCIF:${nNombre}`);
      if (nCif) librosVigentes.add(`CIF:${nCif}`);
    }

    // 1/10/2026 · Empresas de esta obra con el PLAZO de papeles agotado, según
    // la BD (papeles_subcontratas_obra → _subcontratas_sin_papeles, la misma
    // receta que el cron de las 06:10). OPS-024 otra vez: si no se puede leer,
    // la obra se SALTA y se conservan los semáforos de ayer. No saber si el
    // plazo se ha acabado no autoriza ni a bloquear ni a abrir.
    // ⚠️ El robot necesita ser admin o jefe de esta obra (es_mi_obra): es el
    // mismo permiso que ya exige aplicar_resultado_ecoordina.
    plazoAgotadoContrato = new Set();
    plazoAgotadoLibro = new Set();
    {
      let pData = null, pErr = null;
      try {
        ({ data: pData, error: pErr } = await sb.rpc('papeles_subcontratas_obra', { p_obra_id: obra.id }));
      } catch (e) {
        pErr = { message: 'excepción: ' + (e && e.message ? e.message : String(e)) };
      }
      if (pErr || !pData || !pData.ok) {
        const msg = (pErr && pErr.message) || 'respuesta vacía';
        log(`— ${obra.nombre}: SALTADA (no se ha podido leer el plazo de papeles de las subcontratas: ${msg})`);
        resumen.push({ obra: obra.nombre, estado: 'saltada (error leyendo plazo de papeles)', rpc: 'ERROR' });
        huboFalloGrave = true;
        continue;
      }
      const cerradas = (pData.empresas || []).filter(e => e && e.cerrada && e.empresa_id);
      if (cerradas.length) {
        const { data: emps, error: eErr } = await sb.from('empresas')
          .select('id, nombre, cif')
          .in('id', cerradas.map(e => e.empresa_id));
        if (eErr) {
          log(`— ${obra.nombre}: SALTADA (no se han podido leer las empresas con el plazo agotado: ${eErr.message})`);
          resumen.push({ obra: obra.nombre, estado: 'saltada (error leyendo plazo de papeles)', rpc: 'ERROR' });
          huboFalloGrave = true;
          continue;
        }
        const porId = new Map((emps || []).map(e => [e.id, e]));
        for (const c of cerradas) {
          const emp = porId.get(c.empresa_id);
          if (!emp) continue;
          for (const clave of clavesEmpresaApp(emp.nombre, emp.cif)) {
            if (c.falta_contrato) plazoAgotadoContrato.add(clave);
            if (c.falta_libro) plazoAgotadoLibro.add(clave);
          }
        }
        log(`   plazo de papeles agotado: ${cerradas.map(c => c.empresa).join(', ')}`);
      }
    }

    const resultado = calcularResultadoObra(filasObra, trabajadoresApp);
    const cuenta = { verde: 0, naranja: 0, rojo: 0 };
    resultado.forEach(r => { cuenta[r.estadoCalculado] = (cuenta[r.estadoCalculado] || 0) + 1; });

    log(`▶ ${obra.nombre}: ${filasObra.length} filas → ${resultado.length} trabajadores (🟢${cuenta.verde} 🟠${cuenta.naranja} 🔴${cuenta.rojo})`);

    const res = await volcarObra(sb, obra.id, resultado);
    if (!res.mainOk) huboFalloGrave = true;
    log(`   guardado: ${res.aplicados} aplicados · ${res.fallosCrear} fallos al crear · RPC principal ${res.mainOk ? 'OK' : 'ERROR'}`);
    if (res.forzadosVivos || res.forzadosApagados) {
      log(`   forzados: ${res.forzadosVivos} vivos · ${res.forzadosApagados} retirados automáticamente`);
    }

    // Marcar la obra como sincronizada hoy (solo si se aplicó bien)
    if (res.mainOk && res.aplicados > 0) {
      const { data: marca, error: updErr } = await sb.rpc('marcar_sync_obra', { p_obra_id: obra.id });
      if (updErr || !marca || marca.ok !== true) {
        log(`   ⚠ no se pudo marcar ultima_sync_ecoordina en ${obra.nombre}:`, (updErr && updErr.message) || (marca && marca.error) || 'sin respuesta');
      }
    }

    // 23/9/2026 · Documentos de EMPRESA (pedido por Dani: verlos en la ficha de
    // Subcontratas). Las filas sin trabajador se guardan tal cual, una línea
    // por papel, en documentos_empresa_ecoordina. La función reescribe la obra
    // entera cada noche (la tabla no crece). NO cambia colores: estos papeles
    // ya tiñen a los trabajadores en calcularResultadoObra. Si falla, va al log
    // y al resumen, pero NO es fallo grave: los colores de la noche ya están
    // bien, y la pantalla enseña la fecha de la última lectura buena.
    let docsEmpresa = 'sin filas';
    {
      const filasDocsEmpresa = [];
      for (const f of filasObra) {
        if (String(f['Trabajador'] || '').trim()) continue;
        const empresaRaw = String(f['Empresa'] || '').trim();
        if (!empresaRaw) continue;
        const { nombre, cif } = extraerEmpresa(empresaRaw);
        filasDocsEmpresa.push({
          cif,
          empresa: nombre,
          documento: String(f['Documento'] || '').trim(),
          estado: String(f['Estado'] || '').trim(),
          caducidad: String(f['F.caducidad'] || '').trim()
        });
      }
      if (filasDocsEmpresa.length) {
        // try/catch: una excepción aquí (p. ej. un corte de red) NO puede
        // saltarse el registro en ecoordina_sync, o a las 21:00 saldría un
        // falso [sync_parada] con SMS al admin.
        let dData = null, dErr = null;
        try {
          ({ data: dData, error: dErr } = await sb.rpc('guardar_documentos_empresa_ecoordina', {
            p_obra_id: obra.id,
            p_filas: filasDocsEmpresa
          }));
        } catch (e) {
          dErr = { message: 'excepción: ' + (e && e.message ? e.message : String(e)) };
        }
        if (dErr || !dData || !dData.ok) {
          docsEmpresa = 'ERROR: ' + ((dErr && dErr.message) || (dData && dData.error) || 'respuesta vacía');
          log(`   ⚠ documentos de empresa NO guardados: ${docsEmpresa}`);
        } else if (dData.aviso) {
          docsEmpresa = `conservados (${dData.conservadas}): ${dData.aviso}`;
          log(`   ⚠ documentos de empresa: ${docsEmpresa}`);
        } else {
          docsEmpresa = `${dData.guardadas} (${dData.empresas} empresas, ${dData.con_problemas} con problema)`;
          log(`   documentos de empresa: ${docsEmpresa}`);
        }
      } else {
        log('   documentos de empresa: el CSV no trae ninguno para esta obra (se conservan los anteriores)');
      }
    }

    // DAT-025 · Las filas con un trabajador que no hemos sabido identificar se
    // REGISTRAN. No tumban la sincronizacion (un pasaporte permanente dejaria
    // el banner clavado en rojo y un aviso que sale siempre no lo lee nadie),
    // pero dejan de ser invisibles: van al log, al resumen y a ecoordina_sync.
    if (filasSinIdentificar.length) {
      log(`   ⚠ ${filasSinIdentificar.length} fila(s) con trabajador no identificado (no se han aplicado a la empresa):`);
      // H-11: sin la columna Trabajador (nombre y DNI); solo empresa y documento.
      for (const f of filasSinIdentificar.slice(0, 10)) {
        log(`      · ${String(f.empresa || '(sin empresa)').split(' - ')[0]} · ${f.doc}`);
      }
    }
    resumen.push({ obra: obra.nombre, trabajadores: resultado.length, ...cuenta, aplicados: res.aplicados, fallosCrear: res.fallosCrear, rpc: res.mainOk ? 'OK' : 'ERROR', sin_identificar: filasSinIdentificar.length, forzados_vivos: res.forzadosVivos, forzados_apagados: res.forzadosApagados, docs_empresa: docsEmpresa });
  }

  log('================ RESUMEN ================');
  for (const r of resumen) log(JSON.stringify(r));

  // Registro global para el panel admin
  const obrasOk = resumen.filter(r => r.rpc === 'OK' && r.aplicados > 0).length;
  const obrasError = resumen.filter(r => r.rpc === 'ERROR').length;
  // OPS-023 (2.3-B): verde SOLO si algo se sincronizó de verdad. obras_ok===0
  // o un fallo grave (CSV vacío / sin Centro) ya no pasan por verdes.
  // 21/12/2026: con 0 obras activas de e-Coordina (todas pausadas o llevadas en Nalanda)
  // no hay nada que sincronizar: el robot ha entrado y leído bien, eso es un día bueno.
  // Con alguna obra activa de e-Coordina, la regla de OPS-023 sigue igual.
  const activasEcoordina = (obras || []).filter(o => (o.ecoordina_centro || '').trim()).length;
  const estadoGlobal = (obrasError > 0 || huboFalloGrave || (obrasOk === 0 && activasEcoordina > 0)) ? 'error' : 'ok';
  {
    const logErr = await registrarSync(sb, estadoGlobal, obrasOk, obrasError, resumen);
    if (logErr) log('⚠ no se pudo guardar el registro en ecoordina_sync:', logErr);
    else log(`Registro global guardado (${estadoGlobal}, ${obrasOk} obras OK, ${obrasError} con error)`);
  }

  log('HITO 2 COMPLETADO' + (huboFalloGrave ? ' CON ERRORES ⚠' : ' ✅'));

  await salir(huboFalloGrave ? 1 : 0);
}

main().catch(async err => { console.error('ERROR no controlado:', err); await salir(1); });
