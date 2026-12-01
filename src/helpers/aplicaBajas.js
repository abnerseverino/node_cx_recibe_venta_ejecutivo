const { pool } = require("../config/conexion");

// Regla de negocio (2026-11-30): si una venta tiene una baja informada, pasa a
// RETRACTO sea del mes que sea. La regla se aplica a las bajas con fecha de
// baja igual o posterior a esta fecha.
const BAJAS_DESDE = "2026-11-01";

// Solo se pasan a RETRACTO las ventas vigentes. DUPLICADO, RECHAZADA POR
// CALIDAD, etc. no se tocan: suelen compartir certificado con la venta buena y
// contarían el retracto dos veces.
const ESTADOS_AFECTADOS = ["EXITOSO", "PENDIENTE"];

/**
 * Cruza cx_venta_ejecutivo_baja con las ventas de las campañas indicadas, sin
 * filtrar por mes. El cruce es por rut + certificado; solo si la venta no tiene
 * certificado (ventas antiguas) se usa rut + mes de contratación.
 *
 * Con simular=true no escribe: devuelve las ventas que cambiarían.
 */
async function aplicaRetractoPorBajas({ organizacion, campanas, desde = BAJAS_DESDE, simular = false }) {
  const objetivo = `
    SELECT DISTINCT ON (v.ven_eje_id)
      v.ven_eje_id AS id,
      v.ven_eje_rut_cliente AS rut,
      v.ven_eje_mes_venta_id AS mes_venta_id,
      v.ven_eje_respuesta_estado AS estado_anterior,
      b.ven_eje_baj_certificado AS certificado,
      TO_CHAR(b.ven_eje_baj_fecha_baja, 'YYYY-MM-DD') AS fecha_baja
    FROM genesys_backend.cx_venta_ejecutivo v
    JOIN genesys_backend.cx_venta_ejecutivo_baja b
      ON UPPER(b.ven_eje_baj_rut) = UPPER(v.ven_eje_rut_cliente)
     AND (
       TRIM(v.ven_eje_n_certificado::text) = TRIM(b.ven_eje_baj_certificado::text)
       OR (
         COALESCE(TRIM(v.ven_eje_n_certificado::text), '') = ''
         AND DATE_TRUNC('month', v.ven_eje_respuesta_fecha_contratacion)
           = DATE_TRUNC('month', b.ven_eje_baj_fecha_contratacion)
       )
     )
    WHERE b.ven_eje_baj_organizacion = $1
      AND v.ven_eje_campana_id = ANY($2::int[])
      AND b.ven_eje_baj_fecha_baja >= $3
      AND v.ven_eje_respuesta_estado = ANY($4::text[])
    ORDER BY v.ven_eje_id, b.ven_eje_baj_fecha_baja DESC`;

  const sql = simular
    ? objetivo
    : `
      WITH objetivo AS (${objetivo})
      UPDATE genesys_backend.cx_venta_ejecutivo v
      SET ven_eje_respuesta_estado = 'RETRACTO'
      FROM objetivo o
      WHERE v.ven_eje_id = o.id
      RETURNING o.*`;

  const { rows } = await pool.query(sql, [organizacion, campanas, desde, ESTADOS_AFECTADOS]);

  if (!simular) {
    for (const r of rows) {
      console.log(
        `↩️ Baja aplicada: venta ${r.id} (mes ${r.mes_venta_id}) Rut ${r.rut} Cert ${r.certificado} ` +
          `baja ${r.fecha_baja}: ${r.estado_anterior} → RETRACTO`
      );
    }
    console.log(`✅ Bajas ${organizacion} desde ${desde}: ${rows.length} venta(s) pasan a RETRACTO`);
  }
  return rows;
}

module.exports = { aplicaRetractoPorBajas, BAJAS_DESDE };
