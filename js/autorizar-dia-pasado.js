// =====================================================================
// js/autorizar-dia-pasado.js — Fichaje manual con autorización de día pasado
//
// 26/11/2026 · Dani (obra nueva de Sant Quintí): dos operarios trabajaron
// martes y miércoles antes de que la obra tuviera QR. Estaban en rojo
// (documentación aún no en e-Coordina) y la excepción solo se podía dar
// de HOY en adelante, así que no había forma de ficharles esos días.
//
// Uso (en vez de llamar directamente a registrar_fichaje_manual):
//   <script src="../js/autorizar-dia-pasado.js?v=20261126"></script>
//   const { data, error } = await FichajeManual.registrar(sb, {
//     p_trabajador_id, p_obra_id, p_tipo, p_hora, p_motivo
//   }, 'Nombre del trabajador');
//
// Devuelve lo mismo que sb.rpc('registrar_fichaje_manual', …).
//
// Qué hace:
//   1. Intenta el fichaje normal.
//   2. Si el servidor lo rechaza porque la persona está EN ROJO sin
//      excepción, y el día es PASADO y de la última semana, pregunta:
//      «¿Lo autorizas para ese día y guardas el fichaje?».
//   3. Si se acepta: autorizar_excepcion_dia_pasado (mismo motivo que el
//      fichaje, queda en el Informe de incidencias) y vuelve a intentar.
//
// Las reglas (solo jefe/admin, 7 días, solo en rojo) viven en el
// servidor; aquí solo se decide cuándo merece la pena preguntar.
// =====================================================================

window.FichajeManual = (function () {

  const DIAS_ATRAS_MAX = 7;   // igual que autorizar_excepcion_dia_pasado

  // Día en Europe/Madrid, como 'AAAA-MM-DD' (el servidor cuenta así)
  function diaMadrid(fecha) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(fecha);
  }

  // Diferencia en días entre dos 'AAAA-MM-DD' (b - a)
  function diasEntre(a, b) {
    const da = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10));
    const db = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10));
    return Math.round((db - da) / 86400000);
  }

  function legible(iso) {
    return iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4);
  }

  function fallo(texto) {
    return { data: { success: false, error: texto }, error: null };
  }

  async function registrar(sb, params, nombreTrabajador) {
    const primero = await sb.rpc('registrar_fichaje_manual', params);

    const d = primero.data;
    const esRojoSinExcepcion = !primero.error && d && d.success !== true && d.estado === 'rojo';
    if (!esRojoSinExcepcion) return primero;

    const fecha = diaMadrid(new Date(params.p_hora));
    const hoy   = diaMadrid(new Date());
    const atras = diasEntre(fecha, hoy);

    // Hoy (o futuro): se autoriza como siempre, desde la ficha del trabajador
    if (atras <= 0) return primero;

    if (atras > DIAS_ATRAS_MAX) {
      return fallo(d.error + ' Ese día es de hace más de una semana: '
        + 'solo se pueden autorizar días de los últimos ' + DIAS_ATRAS_MAX + ' días.');
    }

    const quien = nombreTrabajador || 'Este trabajador';
    const ok = window.confirm(
      quien + ' está en ROJO y no tenía autorización para el ' + legible(fecha) + '.\n\n'
      + '¿Lo autorizas para ese día y guardas el fichaje?\n\n'
      + 'Motivo: ' + params.p_motivo + '\n'
      + '(Quedará anotado en el Informe de incidencias.)'
    );
    if (!ok) return primero;

    const aut = await sb.rpc('autorizar_excepcion_dia_pasado', {
      p_trabajador_id: params.p_trabajador_id,
      p_obra_id: params.p_obra_id,
      p_fecha: fecha,
      p_motivo_autorizacion: params.p_motivo
    });

    if (aut.error) return fallo('No se ha podido autorizar el día: ' + aut.error.message);
    if (!aut.data || aut.data.ok !== true) {
      return fallo('No se ha podido autorizar el día: '
        + ((aut.data && aut.data.error) || 'error desconocido'));
    }

    // Autorizado: ahora el fichaje sí debe entrar
    return await sb.rpc('registrar_fichaje_manual', params);
  }

  return { registrar };
})();
