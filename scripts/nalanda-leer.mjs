// ============================================================================
//  NALANDA · Leer «Estado trabajadores», guardarlo y poner los colores
//  ----------------------------------------------------------------------------
//  Qué hace:
//    1. Entra en Nalanda (Once For All) con NALANDA_EMAIL / NALANDA_PASSWORD.
//    2. Abre Mis proyectos → Estado trabajadores (todas las obras juntas).
//    3. Lee la tabla entera, página a página: DNI, apellidos, nombre, CIF,
//       empresa, proyecto, Acreditación (apto/no apto) y Acceso
//       (permitido/denegado).
//    4. La guarda en Supabase con guardar_lectura_nalanda (tabla privada
//       nalanda_lectura, solo la ve el admin).
//
//    5. (Hito 2, 21/12/2026) Llama a aplicar_colores_nalanda: crea las fichas que
//       falten y pone los colores (Acceso: Permitido → verde, Denegado → rojo) con
//       el motor único de e-Coordina, fuente «Nalanda».
//
//  ⚠️ El repositorio es PÚBLICO: los logs de Actions los ve cualquiera.
//  Aquí solo se imprimen recuentos, nombres de columnas y páginas. Nunca
//  DNIs, nombres ni capturas de la tabla. Si falla, el motivo se apunta en
//  nalanda_sync (registrar_fallo_nalanda) y en debug/motivo.txt.
//
//  Secrets: NALANDA_EMAIL, NALANDA_PASSWORD, SUPABASE_EMAIL, SUPABASE_PASSWORD.
// ============================================================================

import { chromium } from 'playwright';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import path from 'path';

const N_EMAIL = process.env.NALANDA_EMAIL;
const N_PASS = process.env.NALANDA_PASSWORD;
const SB_EMAIL = process.env.SUPABASE_EMAIL;
const SB_PASS = process.env.SUPABASE_PASSWORD;
const RUN_URL = process.env.RUN_URL || null;

const SUPABASE_URL = 'https://istrnsicleopzbsrapsw.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImlzdHJuc2ljbGVvcHpic3JhcHN3Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzU4MTIxMTYsImV4cCI6MjA5MTM4ODExNn0.5UXV2LWPXmbfLI7rKpZSG9YBzZsesjckHnhQabA0mTY';

const APP = 'https://app.nalandaglobal.com';
const URL_ESTADO = APP + '/estadoTrabajadores.action';
const MAX_PAGINAS = 200;

const DBG_DIR = path.resolve('debug');
fs.mkdirSync(DBG_DIR, { recursive: true });

function log(...a) { console.log(new Date().toISOString(), ...a); }
function sinQuery(u) { try { const x = new URL(u); return x.origin + x.pathname; } catch { return '(url)'; } }

// Las cabeceras de Nalanda → nuestro campo. Se buscan por texto, no por
// posición, por si Nalanda añade o mueve columnas.
const CAMPOS = [
  ['dni', /^dni$/i],
  ['apellidos', /^apellidos?$/i],
  ['nombre', /^nombre$/i],
  ['cif', /^cif/i],
  ['empresa', /^nombre\s+empresa$/i],
  ['proyecto', /^proyecto$/i],
  ['acreditacion', /^acreditaci[oó]n$/i],
  ['acceso', /^acceso$/i],
];
const OBLIGATORIOS = ['dni', 'cif', 'proyecto', 'acceso'];

async function entrarEnNalanda(page) {
  log('Abriendo Nalanda');
  await page.goto(URL_ESTADO, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});

  // Puede salir directamente el formulario o la página «solo para usuarios
  // registrados» con un botón «Iniciar sesión».
  let pass = page.locator('input[type="password"]').first();
  if (!(await pass.isVisible().catch(() => false))) {
    const boton = page.getByRole('button', { name: /iniciar sesi[oó]n/i })
      .or(page.getByRole('link', { name: /iniciar sesi[oó]n|acceder/i })).first();
    if (await boton.count()) {
      log('Pulsando «Iniciar sesión»');
      await boton.click();
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
  pass = page.locator('input[type="password"]').first();
  await pass.waitFor({ state: 'visible', timeout: 30000 });
  log('Formulario de acceso en', sinQuery(page.url()));

  const usuario = page.locator('input[name="username"], input[type="email"], input[placeholder*="mail" i]').first();
  await usuario.fill(N_EMAIL);
  await pass.fill(N_PASS);
  await Promise.all([
    page.waitForURL(u => u.hostname === 'app.nalandaglobal.com', { timeout: 60000 }),
    page.locator('button[type="submit"], input[type="submit"]').first().click(),
  ]).catch(async (e) => {
    // Si seguimos en el formulario, el acceso no ha entrado.
    const err = await page.locator('#input-error, .kc-feedback-text, [class*="alert-error"]').first().innerText().catch(() => '');
    throw new Error('No se pudo entrar en Nalanda' + (err ? ': ' + err.trim().slice(0, 120) : ' (sigue el formulario o tardó demasiado)'));
  });
  await page.waitForLoadState('networkidle').catch(() => {});
  log('Dentro de Nalanda:', sinQuery(page.url()));
}

async function abrirEstadoTrabajadores(page) {
  await page.goto(URL_ESTADO, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  const texto = await page.locator('body').innerText();
  if (/solo para usuarios registrados/i.test(texto)) {
    throw new Error('Nalanda no reconoce la sesión al abrir Estado trabajadores');
  }
  await page.locator('table').first().waitFor({ state: 'visible', timeout: 30000 });
  log('Página abierta:', await page.title());
}

// Lee la página actual de la tabla. Devuelve cabeceras, filas y «página X de Y».
async function leerPagina(page) {
  return await page.evaluate((camposSrc) => {
    const campos = camposSrc.map(([k, src, fl]) => [k, new RegExp(src, fl)]);
    const limpio = (s) => (s || '').replace(/\s+/g, ' ').trim();
    // El texto de una celda con icono + etiqueta: nos quedamos con la etiqueta.
    const etiqueta = (td) => {
      const lineas = (td.innerText || '').split('\n').map(limpio).filter(Boolean);
      return lineas.length ? lineas[lineas.length - 1] : '';
    };

    let tabla = null, cab = [];
    for (const t of document.querySelectorAll('table')) {
      let ths = [...t.querySelectorAll('thead th')];
      if (!ths.length) { const r = t.querySelector('tr'); ths = r ? [...r.children] : []; }
      const textos = ths.map(th => limpio(th.innerText));
      if (textos.some(x => /^dni$/i.test(x)) && textos.some(x => /^acceso$/i.test(x))) { tabla = t; cab = textos; break; }
    }
    if (!tabla) return { error: 'No se encuentra la tabla con columnas DNI y Acceso' };

    const indice = {};
    for (const [k, re] of campos) {
      const i = cab.findIndex(x => re.test(x));
      if (i >= 0) indice[k] = i;
    }

    const filas = [];
    let raras = 0;
    const trs = tabla.tBodies.length ? [...tabla.tBodies].flatMap(b => [...b.rows]) : [...tabla.rows].slice(1);
    for (const tr of trs) {
      const tds = [...tr.children];
      // 21/12/2026: Nalanda no usa <thead>; la fila de títulos cae dentro del
      // <tbody> y se leía como una persona más («DNI», «Proyecto», «Acceso»).
      if (tds.length && tds.every(c => c.tagName === 'TH')) continue;
      if (tds.length !== cab.length) { raras++; continue; } // filas de detalle desplegable
      const f = {};
      for (const [k, i] of Object.entries(indice)) {
        f[k] = (k === 'acreditacion' || k === 'acceso') ? etiqueta(tds[i]) : limpio(tds[i].innerText);
      }
      // Segunda red: si la fila repite los títulos (celdas <td>), tampoco es una persona.
      if (f.dni && !/^dni$/i.test(f.dni)) filas.push(f);
    }
    const m = (document.body.innerText.match(/p[aá]gina\s+(\d+)\s+de\s+(\d+)/i) || []);
    return { cabeceras: cab, indice, filas, raras, pagina: m[1] ? +m[1] : null, de: m[2] ? +m[2] : null };
  }, CAMPOS.map(([k, re]) => [k, re.source, re.flags]));
}

// Intenta poner el máximo de filas por página (menos páginas que recorrer).
async function maximoFilasPorPagina(page) {
  try {
    const sel = page.locator('select').filter({ has: page.locator('option') });
    const n = await sel.count();
    for (let i = 0; i < n; i++) {
      const s = sel.nth(i);
      const valores = await s.locator('option').evaluateAll(os => os.map(o => o.value));
      const numeros = valores.map(v => parseInt(v, 10)).filter(v => !isNaN(v));
      if (numeros.length >= 2 && valores.every(v => /^\d+$/.test(v))) {
        const max = String(Math.max(...numeros));
        await s.selectOption(max);
        await page.waitForLoadState('networkidle').catch(() => {});
        await page.waitForTimeout(1500);
        log('Filas por página →', max);
        return;
      }
    }
  } catch (e) { log('(no se pudo cambiar filas por página:', e.message + ')'); }
}

async function irASiguiente(page, actual) {
  const candidatos = page.locator(
    'a[aria-label*="siguiente" i], button[aria-label*="siguiente" i], a[aria-label*="next" i], button[aria-label*="next" i], ' +
    'a[title*="siguiente" i], a[title*="next" i], li.next a, .pagination-next, [class*="next"]:is(a,button)'
  );
  if (await candidatos.count()) {
    await candidatos.first().click();
  } else {
    // Último recurso: los 4 enlaces de flechas que hay junto a «página X de Y»
    // (primera, anterior, siguiente, última): el tercero.
    const flechas = page.locator('xpath=//*[contains(normalize-space(.),"de ") and contains(translate(normalize-space(.),"PÁ","pá"),"página")]/following::a[position()<=4]');
    if ((await flechas.count()) < 3) throw new Error('No se encuentra el botón de página siguiente');
    await flechas.nth(2).click();
  }
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForFunction((n) => {
    const m = document.body.innerText.match(/p[aá]gina\s+(\d+)\s+de\s+(\d+)/i);
    return m && +m[1] === n + 1;
  }, actual, { timeout: 30000 });
}

async function leerTodo(page) {
  await maximoFilasPorPagina(page);
  const todas = new Map();
  let cabeceras = null, paginas = 0, total = null, raras = 0;
  for (;;) {
    const r = await leerPagina(page);
    if (r.error) throw new Error(r.error);
    if (!cabeceras) {
      cabeceras = r.cabeceras;
      log('Columnas:', cabeceras.join(' | '));
      const faltan = OBLIGATORIOS.filter(k => !(k in r.indice));
      if (faltan.length) throw new Error('Faltan columnas en la tabla de Nalanda: ' + faltan.join(', '));
    }
    paginas++;
    raras += r.raras;
    total = r.de;
    for (const f of r.filas) todas.set(f.dni.toUpperCase() + '¦' + (f.proyecto || '').toUpperCase(), f);
    log(`Página ${r.pagina ?? '?'} de ${r.de ?? '?'}: ${r.filas.length} filas`);
    if (!r.de || !r.pagina || r.pagina >= r.de) break;
    if (paginas >= MAX_PAGINAS) throw new Error('Demasiadas páginas: se para por seguridad');
    await irASiguiente(page, r.pagina);
  }
  if (total && paginas !== total) throw new Error(`Se leyeron ${paginas} páginas de ${total}`);
  return { filas: [...todas.values()], cabeceras, paginas, total, raras };
}

async function conectarSupabase() {
  const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { persistSession: false } });
  const { error } = await sb.auth.signInWithPassword({ email: SB_EMAIL, password: SB_PASS });
  if (error) throw new Error('No se pudo entrar en Supabase: ' + error.message);
  return sb;
}

async function apuntarFallo(motivo) {
  try { fs.writeFileSync(path.join(DBG_DIR, 'motivo.txt'), motivo); } catch {}
  if (!SB_EMAIL || !SB_PASS) return;
  try {
    const sb = await conectarSupabase();
    const { data, error } = await sb.rpc('registrar_fallo_nalanda', { p_motivo: motivo, p_run: RUN_URL });
    if (error || !data || data.ok !== true) log('⚠ No se pudo apuntar el fallo en nalanda_sync:', (error && error.message) || (data && data.error) || 'sin respuesta');
    else log('Fallo apuntado en nalanda_sync');
    try { await sb.auth.signOut({ scope: 'local' }); } catch {}
  } catch (e) { log('⚠ No se pudo apuntar el fallo:', e.message); }
}

async function main() {
  if (!N_EMAIL || !N_PASS) throw new Error('Faltan los secrets NALANDA_EMAIL / NALANDA_PASSWORD');
  if (!SB_EMAIL || !SB_PASS) throw new Error('Faltan los secrets SUPABASE_EMAIL / SUPABASE_PASSWORD');

  const browser = await chromium.launch({ headless: true });
  let lectura;
  try {
    const context = await browser.newContext({ locale: 'es-ES' });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    await entrarEnNalanda(page);
    await abrirEstadoTrabajadores(page);
    lectura = await leerTodo(page);
  } finally {
    await browser.close();
  }

  const proyectos = new Set(lectura.filas.map(f => f.proyecto));
  log(`Leídas ${lectura.filas.length} personas en ${lectura.paginas} página(s), ${proyectos.size} proyecto(s)` +
      (lectura.raras ? ` (${lectura.raras} filas de detalle ignoradas)` : ''));

  const sb = await conectarSupabase();
  try {
    const { data, error } = await sb.rpc('guardar_lectura_nalanda', {
      p_filas: lectura.filas,
      p_detalle: { paginas: lectura.paginas, cabeceras: lectura.cabeceras, proyectos: proyectos.size, run: RUN_URL },
    });
    if (error) throw new Error('guardar_lectura_nalanda: ' + error.message);
    if (!data || data.ok !== true) throw new Error('guardar_lectura_nalanda: ' + ((data && data.error) || 'sin respuesta'));
    log(`Guardadas ${data.guardadas} (descartadas ${data.descartadas}, antes había ${data.previas}); ` +
        `obras enlazadas: ${data.obras_enlazadas}; filas de proyectos sin obra en Portium: ${data.filas_sin_obra}`);

    // HITO 2 (21/12/2026): de la lectura a los colores. Todo lo hace la base de datos
    // (aplicar_colores_nalanda → motor único aplicar_resultado_ecoordina con fuente
    // «Nalanda»). Aquí solo se imprimen recuentos por obra: nunca DNIs ni nombres.
    const { data: col, error: colErr } = await sb.rpc('aplicar_colores_nalanda');
    if (colErr) throw new Error('aplicar_colores_nalanda: ' + colErr.message);
    for (const o of ((col && col.obras) || [])) {
      if (o.ok) {
        log(`▶ ${o.obra}: ${o.leidos} en Nalanda → 🟢${o.verde} 🔴${o.rojo}` +
            (o.propios_fuera ? ` · ${o.propios_fuera} personal propio (fuera)` : '') +
            ` · mejoras ${o.mejoras ?? 0} · ausentes ${o.ausentes ?? 0}` +
            (o.degradados_a_naranja ? ` (${o.degradados_a_naranja} a naranja)` : '') +
            (o.forzados_vivos || o.forzados_apagados ? ` · forzados ${o.forzados_vivos ?? 0} vivos / ${o.forzados_apagados ?? 0} retirados` : '') +
            (o.acceso_desconocido ? ` · ⚠ ${o.acceso_desconocido} con «Acceso» desconocido (en rojo)` : '') +
            (o.fallos_ficha ? ` · ⚠ ${o.fallos_ficha} sin poder crear ficha` : '') +
            (o.ausencia_masiva ? ' · ⚠ AUSENCIA MASIVA: no se ha degradado a nadie' : ''));
      } else {
        log(`▶ ${o.obra}: ❌ ${o.error}`);
      }
    }
    if (!col || col.ok !== true) throw new Error('Colores de Nalanda: ' + ((col && col.error) || 'sin respuesta'));
  } finally {
    try { await sb.auth.signOut({ scope: 'local' }); } catch {}
  }
  log('NALANDA COMPLETADO ✅ (lectura y colores)');
}

main().catch(async (err) => {
  const motivo = String((err && err.message) || err).split('\n')[0].slice(0, 300);
  log('ERROR:', motivo);
  await apuntarFallo(motivo);
  process.exitCode = 1;
});
