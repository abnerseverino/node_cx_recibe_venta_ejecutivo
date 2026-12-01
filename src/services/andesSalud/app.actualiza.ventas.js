const fs = require("fs");
const path = require("path");
const { pool } = require("../../config/conexion");
const puppeteer = require("puppeteer");
const { convertirFecha } = require("../../helpers/dates");
const querys = require("../../data/querys");
const { aplicaRetractoPorBajas } = require("../../helpers/aplicaBajas");
const { esPantallaLoginGoogle, notificaSesionVencida, marcaSesionOk } = require("../../helpers/alertaSesionGoogle");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Perfil dedicado (no el default del sistema: Chrome bloquea el debugging
// remoto de Puppeteer sobre el perfil de escritorio por defecto) donde
// quedó logueada la cuenta de Google con acceso al reporte de AndesSalud.
// La sesión se inicia manualmente una vez por VNC; este script solo la
// reutiliza. Mismo patrón que redSalud/alemana (docs2).
const CHROME_PROFILE_DIR = "/home/ubuntu/.config/chrome-profiles/andessalud";
// El perfil lo crea/mantiene el Chrome real de escritorio (v141+), muy por
// delante del Chromium que trae empaquetado el paquete "puppeteer" (v131):
// abrir ese perfil con una versión tan distinta hace crashear Chrome al
// instante ("Target closed"). Hay que usar el mismo binario real.
const CHROME_BIN = "/usr/bin/google-chrome";

const campanaID = 78;

// Encabezados reales de cada tabla del reporte (mismo orden que las
// columnas capturadas), usados solo para armar el snapshot crudo que se
// guarda en cx_venta_looker — no afectan el mapeo de negocio.
const VENTAS_HEADERS = [
  "Certificado", "Rut titular", "Nombre titular", "Correo titular",
  "Edad titular", "Rut Asegurado", "Rut Vendedor", "Ejecutivo",
  "Fecha compra", "Inicio vigencia", "Tipo pago", "Sucursal", "Plan",
];
const BAJAS_HEADERS = [
  "N°Certificado", "Rut titular", "Nombre titular", "Plan", "Sucursal",
  "Rut Vendedor", "Fecha suscripción", "Fecha baja", "Motivo baja",
  "Días de suscripción", "Cuotas pagadas", "Cantidad dada baja",
];

function filaAObjeto(headers, row) {
  const obj = {};
  headers.forEach((h, i) => (obj[h] = row[i] ?? null));
  return obj;
}

/**
 * Guarda (upsert) el snapshot crudo de un certificado tal como vino del
 * Looker, sin importar si matcheó o no con cx_venta_ejecutivo — para no
 * seguir perdiendo la data de los "rut no encontrado" ni las columnas que
 * hoy no se usan (Nombre, Correo, Motivo baja, etc.).
 */
async function guardaRawLooker({ tablaOrigen, certificado, rut, filasRaw, MesVentaID }) {
  try {
    await pool.query(
      `INSERT INTO genesys_backend.cx_venta_looker
         (ven_loo_cliente, ven_loo_tabla_origen, ven_loo_campana_id,
          ven_loo_mes_venta_id, ven_loo_n_certificado, ven_loo_rut_cliente,
          ven_loo_datos, ven_loo_fecha_captura)
       VALUES ('andesSalud', $1, $2, $3, $4, $5, $6::jsonb, now())
       ON CONFLICT (ven_loo_cliente, ven_loo_tabla_origen, ven_loo_campana_id,
                    ven_loo_mes_venta_id, ven_loo_n_certificado)
       DO UPDATE SET
         ven_loo_rut_cliente = EXCLUDED.ven_loo_rut_cliente,
         ven_loo_datos = EXCLUDED.ven_loo_datos,
         ven_loo_fecha_captura = now();`,
      [tablaOrigen, campanaID, MesVentaID, certificado, rut, JSON.stringify(filasRaw)]
    );
  } catch (error) {
    console.error(`❌ Error guardando raw Looker (${tablaOrigen} cert ${certificado}):`, error.message);
  }
}

/**
 * El snapshot crudo (cx_venta_looker) debe quedar etiquetado con el mes al
 * que realmente pertenece esa fila (según su propia fecha), NO con el mes
 * que se le pasó por --mes al script: si no, correr el mismo script con
 * --mes=8 y --mes=9 guarda la misma data del reporte duplicada bajo dos
 * mes_venta_id distintos en vez de actualizar un único snapshot.
 */
async function mesVentaIdDeFecha(fechaISO) {
  const [ano, mes] = fechaISO.split("-").map(Number);
  const res = await pool.query(querys.obtieneMesID(ano, mes));
  return res.rows?.[0]?.mes_venta_id || null;
}

// Limpia locks stale que impiden lanzar Chrome si una corrida anterior
// (o una sesión de escritorio) murió sin cerrar limpiamente.
function limpiarLockPerfilChrome(profileDir) {
  for (const f of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const p = path.join(profileDir, f);
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

// Permite forzar un mes puntual con --ano=YYYY --mes=M (ej. para correr un
// mes ya cerrado a mano); sin esos argumentos usa el mes actual.
function obtenerAnoMes() {
  const argAno = process.argv.find((a) => a.startsWith("--ano="));
  const argMes = process.argv.find((a) => a.startsWith("--mes="));
  const hoy = new Date();
  const ano = argAno ? parseInt(argAno.split("=")[1], 10) : hoy.getFullYear();
  const mes = argMes ? parseInt(argMes.split("=")[1], 10) : hoy.getMonth() + 1;
  return { ano, mes };
}

/**
 * El reporte ahora trae varias tablas ".centerColsContainer" en la misma
 * página (Ventas, Bajas, y una tabla vieja que ya no se usa), cada una con
 * su propio wrapper "div.table" que contiene sus propios encabezados y su
 * propia paginación (pageForward/pageBack/pageLabel). Se identifica la
 * tabla buscando un encabezado distintivo (que solo esa tabla tiene), no
 * por posición/orden, para no depender de que el layout no cambie.
 */
async function encontrarTabla(page, headerDistintivo) {
  const handle = await page.evaluateHandle((headerDistintivo) => {
    const containers = Array.from(document.querySelectorAll(".centerColsContainer"));
    for (const c of containers) {
      const wrapper = c.parentElement && c.parentElement.parentElement;
      if (!wrapper) continue;
      const headers = Array.from(wrapper.querySelectorAll(".headerCell")).map((h) =>
        h.innerText.trim()
      );
      if (headers.some((h) => h.includes(headerDistintivo))) return wrapper;
    }
    return null;
  }, headerDistintivo);

  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  return element;
}

/** Lee todas las filas de una tabla específica (su wrapper), paginando dentro de ese wrapper. */
async function leerTablaCompleta(page, wrapperHandle, maxPaginas) {
  const allRows = [];
  let pageCount = 1;

  while (pageCount <= maxPaginas) {
    const capturadas = new Set();
    let intentos = 0;

    await page.evaluate((wrapper) => {
      const cc = wrapper.querySelector(".centerColsContainer");
      if (cc) cc.scrollTop = 0;
    }, wrapperHandle);
    await sleep(1500);

    while (capturadas.size < 100 && intentos < 20) {
      await page.evaluate((wrapper) => {
        const cc = wrapper.querySelector(".centerColsContainer");
        if (cc) cc.scrollTop += 400;
      }, wrapperHandle);
      await sleep(1200);

      const rows = await page.evaluate((wrapper) => {
        return Array.from(wrapper.querySelectorAll(".centerColsContainer .row")).map((row) =>
          Array.from(row.querySelectorAll(".cell-value")).map((cell) => cell.innerText.trim())
        );
      }, wrapperHandle);

      rows.forEach((r) => capturadas.add(JSON.stringify(r)));
      intentos++;
    }

    const registrosPagina = Array.from(capturadas).map(JSON.parse);
    allRows.push(...registrosPagina);
    console.log(`   📄 Página ${pageCount}: ${registrosPagina.length} filas`);

    const hasNext = await page.evaluate((wrapper) => {
      const btn = wrapper.querySelector(".pageForward");
      return !!btn && !btn.classList.contains("disabled");
    }, wrapperHandle);

    if (!hasNext) break;

    const firstCellBefore = registrosPagina?.[0]?.[0] || "";

    await page.evaluate((wrapper) => {
      const btn = wrapper.querySelector(".pageForward");
      if (btn) btn.click();
    }, wrapperHandle);

    let changed = false;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      const firstCellNow = await page.evaluate((wrapper) => {
        const td = wrapper.querySelector(".centerColsContainer .row .cell-value");
        return td ? td.innerText.trim() : "";
      }, wrapperHandle);
      if (firstCellNow && firstCellNow !== firstCellBefore) {
        changed = true;
        break;
      }
    }
    if (!changed) break;

    pageCount++;
  }

  return allRows;
}

/**
 * Aplica el UPDATE de estado/fecha (Query1), el refresco incondicional de
 * beneficiarios (Query2) y el chequeo de "rut no encontrado", igual que
 * davila. Si `forzar` es true (caso Bajas => RETRACTO), el UPDATE de estado
 * no respeta la protección de "no pisar estados finales" — a pedido
 * explícito, para que RETRACTO se aplique aunque la venta ya esté EXITOSO.
 *
 * Una baja (`forzar`) solo toca la venta que tiene ese certificado. A una venta
 * que todavía no tiene certificado solo la toca si `aceptaSinCertificado`.
 */
async function actualizaRegistro({ certificado, rut, fecha_contrato, beneficiarios, estado, MesVentaID, forzar, sucursal, aceptaSinCertificado = false }) {
  const filtroCertificado = forzar
    ? `AND (TRIM(ven_eje_n_certificado::text) = $6
         OR (COALESCE(TRIM(ven_eje_n_certificado::text), '') = '' AND $7::boolean))`
    : "";
  const paramsCertificado = forzar ? [String(certificado).trim(), aceptaSinCertificado] : [];

  const query1 = forzar
    ? `
      UPDATE genesys_backend.cx_venta_ejecutivo
      SET
        ven_eje_respuesta_fecha_contratacion = $1,
        ven_eje_respuesta_beneficiarios = $2,
        ven_eje_respuesta_estado = $3
      WHERE
        ven_eje_campana_id = ${campanaID} AND
        ven_eje_mes_venta_id = $4 AND
        UPPER(ven_eje_rut_cliente) = UPPER($5)
        ${filtroCertificado};
    `
    : `
      UPDATE genesys_backend.cx_venta_ejecutivo
      SET
        ven_eje_respuesta_fecha_contratacion = $1,
        ven_eje_respuesta_beneficiarios = $2,
        ven_eje_respuesta_estado = $3
      WHERE
        ven_eje_campana_id = ${campanaID} AND
        ven_eje_mes_venta_id = $4 AND
        UPPER(ven_eje_rut_cliente) = UPPER($5) AND
        ven_eje_respuesta_estado NOT IN
        ('DUPLICADO','RECHAZA VENTA','CORTA',
         'RECHAZADA POR COMPRA EN CYBER','EXITOSO',
         'TIMEOUT','RECHAZADA POR CALIDAD');
    `;

  try {
    const result1 = await pool.query(query1, [fecha_contrato, beneficiarios, estado, MesVentaID, rut, ...paramsCertificado]);
    console.log(
      `✅ Certificado ${certificado} Rut ${rut} → ${estado} (fecha=${fecha_contrato}, benef=${beneficiarios}): actualizados ${result1.rowCount}`
    );
  } catch (error) {
    console.error(`❌ Error actualizando certificado ${certificado} rut ${rut}:`, error.message);
    return;
  }

  try {
    // Sin la protección de estados finales: certificado, sucursal y
    // beneficiarios no son un estado de negocio, así que se refrescan
    // siempre, incluso en filas ya EXITOSO donde Query1 no llega a tocarlas.
    const query2 = `
      UPDATE genesys_backend.cx_venta_ejecutivo
      SET
        ven_eje_respuesta_beneficiarios = $1,
        ven_eje_n_certificado = $4,
        ven_eje_sucursal = $5
      WHERE
        ven_eje_campana_id = ${campanaID} AND
        ven_eje_mes_venta_id = $2 AND
        UPPER(ven_eje_rut_cliente) = UPPER($3)
        ${filtroCertificado};
    `;
    await pool.query(query2, [beneficiarios, MesVentaID, rut, certificado, sucursal || null, ...paramsCertificado]);
  } catch (error) {
    console.error(`❌ Error Query2 (beneficiarios/certificado) rut ${rut}:`, error.message);
  }

  try {
    const existeResult = await pool.query(
      `SELECT 1 FROM genesys_backend.cx_venta_ejecutivo
       WHERE ven_eje_campana_id = ${campanaID}
         AND SPLIT_PART(ven_eje_rut_cliente, '-', 1) = SPLIT_PART($1, '-', 1)
       LIMIT 1;`,
      [rut]
    );
    if (existeResult.rowCount === 0) {
      console.warn(`❗ Rut no encontrado: ${rut}`);
    }
  } catch {}
}

// Las bajas de AndesSalud también se registran en cx_venta_ejecutivo_baja (la
// misma tabla que llena app.captura.bajas.qp.js con las demás organizaciones).
// La tabla Bajas del reporte no trae código de producto ni canal: el código se
// deduce del plan (plan único de la campaña 78) y el canal es siempre CONNECTX.
const ORGANIZACION_BAJAS = "Andes Salud";
const INFORMADOR_BAJAS = "QUEPLAN";
const CANAL_BAJAS = "CONNECTX";
const CODIGO_PRODUCTO_POR_PLAN = {
  "plan exámenes 50% andes salud": "QPS314",
};

/**
 * Inserta la baja si no existe ya (mismo certificado + rut + fecha de baja +
 * organización). Nunca actualiza ni borra. Devuelve true si insertó.
 */
async function guardaBajaQueplan({ certificado, rut, fecha_contrato, fecha_baja, plan, beneficiarios }) {
  try {
    const codigo = CODIGO_PRODUCTO_POR_PLAN[String(plan || "").trim().toLowerCase()] || null;
    const res = await pool.query(
      `INSERT INTO genesys_backend.cx_venta_ejecutivo_baja
         (ven_eje_baj_certificado, ven_eje_baj_rut, ven_eje_baj_fecha_contratacion,
          ven_eje_baj_fecha_baja, ven_eje_baj_plan, ven_eje_baj_codigo_producto,
          ven_eje_baj_canal, ven_eje_baj_organizacion, ven_eje_baj_beneficiarios,
          ven_eje_baj_informador)
       SELECT $1::varchar, $2::varchar, $3::date, $4::date, $5::varchar, $6::varchar,
              $7::varchar, $8::varchar, $9::int, $10::varchar
       WHERE NOT EXISTS (
         SELECT 1 FROM genesys_backend.cx_venta_ejecutivo_baja b
         WHERE b.ven_eje_baj_certificado = $1 AND b.ven_eje_baj_rut = $2
           AND b.ven_eje_baj_fecha_baja = $4 AND b.ven_eje_baj_organizacion = $8)`,
      [
        String(certificado).trim(), String(rut).trim().toUpperCase(), fecha_contrato, fecha_baja,
        String(plan || "").trim(), codigo, CANAL_BAJAS, ORGANIZACION_BAJAS, beneficiarios, INFORMADOR_BAJAS,
      ]
    );
    if (res.rowCount > 0) console.log(`🧾 Baja registrada en cx_venta_ejecutivo_baja: Cert ${certificado} Rut ${rut} (${fecha_baja})`);
    return res.rowCount > 0;
  } catch (error) {
    console.error(`❌ Error guardando baja (cert ${certificado}):`, error.message);
    return false;
  }
}

// Certificados con baja informada: los de la tabla Bajas de esta lectura más
// los ya registrados en cx_venta_ejecutivo_baja.
async function obtieneCertificadosConBaja(filasBajas) {
  const certificados = new Set(
    filasBajas.filter((row) => row.length >= 12).map((row) => String(row[0]).trim())
  );
  const res = await pool.query(
    `SELECT DISTINCT TRIM(ven_eje_baj_certificado::text) AS certificado
     FROM genesys_backend.cx_venta_ejecutivo_baja
     WHERE ven_eje_baj_organizacion = $1`,
    [ORGANIZACION_BAJAS]
  );
  for (const r of res.rows) certificados.add(r.certificado);
  return certificados;
}

const claveRut = (rut) => String(rut || "").trim().toUpperCase();

const capturaLooker = async () => {
  let browser;
  try {
    const { ano, mes } = obtenerAnoMes();

    const res_fec_mes = await pool.query(querys.obtieneMesID(ano, mes));
    const MesVentaID = res_fec_mes.rows[0].mes_venta_id;

    limpiarLockPerfilChrome(CHROME_PROFILE_DIR);

    browser = await puppeteer.launch({
      headless: "new",
      defaultViewport: null,
      executablePath: CHROME_BIN,
      userDataDir: CHROME_PROFILE_DIR,
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });

    const page = await browser.newPage();
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36"
    );

    // URL de página actualizada: el slug viejo (p_pvr8ol3t5d) quedó
    // invalidado cuando se reestructuró el reporte en dos tablas.
    const lookerURL =
      "https://datastudio.google.com/reporting/745213f7-e6f9-498c-b6fa-f053a047f18a/page/p_a1crcxg36d";
    await page.goto(lookerURL, { waitUntil: "networkidle2", timeout: 120000 });
    if (esPantallaLoginGoogle(page.url())) {
      await notificaSesionVencida({ script: "andesSalud", urlFinal: page.url() });
      throw new Error("Sesión de Google vencida: la página redirigió a " + page.url());
    }
    await page.waitForSelector(".centerColsContainer");
    marcaSesionOk();
    await sleep(2000);

    // Se lee TODO el contenido de ambas tablas primero (solo interacción con
    // la página, rápido) y recién después se hacen los UPDATEs a la BD
    // (lento: 3 queries secuenciales por certificado). Si se entrelazan
    // lectura del DOM y escritura a la BD en el mismo tramo largo, Looker
    // Studio puede refrescarse solo de fondo y dejar el frame de Puppeteer
    // "detached" a mitad de camino.
    console.log("🔍 Buscando tabla de Ventas...");
    const wrapperVentas = await encontrarTabla(page, "Correo titular");
    const filasVentas = wrapperVentas ? await leerTablaCompleta(page, wrapperVentas, 20) : [];
    if (!wrapperVentas) {
      console.warn("⚠️ No se encontró la tabla de Ventas (encabezado 'Correo titular').");
    } else {
      console.log(`✅ Ventas: ${filasVentas.length} filas capturadas en total`);
    }

    console.log("🔍 Buscando tabla de Bajas...");
    const wrapperBajas = await encontrarTabla(page, "Motivo baja");
    const filasBajas = wrapperBajas ? await leerTablaCompleta(page, wrapperBajas, 20) : [];
    if (!wrapperBajas) {
      console.warn("⚠️ No se encontró la tabla de Bajas (encabezado 'Motivo baja').");
    } else {
      console.log(`✅ Bajas: ${filasBajas.length} filas capturadas en total`);
    }

    // Ya no se necesita la página/el navegador: se cierra antes de la parte
    // lenta (los UPDATEs) para no dejarlo esperando innecesariamente.
    try {
      await browser.close();
    } catch {}
    browser = null;

    // === VENTAS => EXITOSO ===
    // La tabla Ventas trae una fila por cada "Rut Asegurado" (persona
    // cubierta), no una fila por certificado: un mismo Certificado puede
    // repetirse con distinto Rut Asegurado. Beneficiarios = cantidad de
    // filas que comparten el mismo Certificado. Ventas es un histórico
    // acumulado (no "solo lo activo") — un certificado que después aparece
    // en Bajas también sigue apareciendo acá.
    const porCertificado = new Map();
    for (const row of filasVentas) {
      if (row.length < 13) continue;
      const certificado = row[0];
      const rut = row[1];
      const fechaCompraRaw = row[8];
      const sucursal = row[11];
      if (!porCertificado.has(certificado)) {
        porCertificado.set(certificado, { rut, fechaCompraRaw, sucursal, count: 0, filasRaw: [] });
      }
      const info = porCertificado.get(certificado);
      info.count++;
      info.filasRaw.push(filaAObjeto(VENTAS_HEADERS, row));
    }

    const ventas = [];
    for (const [certificado, info] of porCertificado) {
      let fecha_contrato;
      try {
        fecha_contrato = await convertirFecha(info.fechaCompraRaw);
      } catch (error) {
        console.warn(`⚠️ Certificado ${certificado}: fecha inválida "${info.fechaCompraRaw}" (${error.message})`);
        continue;
      }

      const mesVentaIdFila = await mesVentaIdDeFecha(fecha_contrato);
      if (mesVentaIdFila) {
        await guardaRawLooker({
          tablaOrigen: "Ventas",
          certificado,
          rut: info.rut,
          filasRaw: info.filasRaw,
          MesVentaID: mesVentaIdFila,
        });
      } else {
        console.warn(`⚠️ Certificado ${certificado}: no hay mes_venta para ${fecha_contrato}, no se guarda snapshot crudo.`);
      }

      ventas.push({
        certificado,
        info,
        fecha_contrato,
        delMes: String(mesVentaIdFila) === String(MesVentaID),
        conBaja: false,
      });
    }

    // Un rut puede tener varios certificados (p. ej. una venta duplicada que se
    // da de baja). La venta del mes se actualiza con los certificados de ese
    // mes y, si hay alguno vigente (sin baja), solo con los vigentes. Un
    // certificado de otro mes solo la toca si está vigente y el rut no tiene
    // ninguno propio en el mes.
    const certificadosConBaja = await obtieneCertificadosConBaja(filasBajas);
    const rutsConCertificadoDelMes = new Set();
    const rutsConVigente = new Set();
    for (const venta of ventas) {
      venta.conBaja = certificadosConBaja.has(String(venta.certificado).trim());
      if (!venta.delMes) continue;
      rutsConCertificadoDelMes.add(claveRut(venta.info.rut));
      if (!venta.conBaja) rutsConVigente.add(claveRut(venta.info.rut));
    }

    for (const { certificado, info, fecha_contrato, delMes, conBaja } of ventas) {
      const clave = claveRut(info.rut);
      if (!delMes && (conBaja || rutsConCertificadoDelMes.has(clave))) continue;
      if (conBaja && rutsConVigente.has(clave)) {
        console.log(`⏭️ Certificado ${certificado} Rut ${info.rut}: con baja, no actualiza la venta porque el rut tiene otro certificado vigente en el mes`);
        continue;
      }

      await actualizaRegistro({
        certificado,
        rut: info.rut,
        fecha_contrato,
        beneficiarios: info.count,
        estado: "EXITOSO",
        MesVentaID,
        forzar: false,
        sucursal: info.sucursal,
      });
    }

    // === BAJAS => RETRACTO (forzado, sin importar el estado actual) ===
    // Se procesa DESPUÉS de Ventas a propósito: si un certificado aparece en
    // ambas listas (vendido y luego dado de baja), Bajas debe ganar.
    for (const row of filasBajas) {
      if (row.length < 12) continue;

      const certificado = row[0];
      const rut = row[1];
      const sucursal = row[4];
      const fechaSuscripcionRaw = row[6];
      const fechaBajaRaw = row[7];
      const beneficiarios = parseInt(row[11]) || 0;

      let fecha_contrato;
      try {
        fecha_contrato = await convertirFecha(fechaSuscripcionRaw);
      } catch (error) {
        console.warn(`⚠️ Certificado ${certificado}: fecha inválida "${fechaSuscripcionRaw}" (${error.message})`);
        continue;
      }

      // El snapshot crudo de Bajas se etiqueta por "Fecha baja" (cuándo se
      // dio de baja), no por "Fecha suscripción" (que sigue siendo la que
      // se usa para ven_eje_respuesta_fecha_contratacion en actualizaRegistro).
      let mesVentaIdFila = null;
      let fecha_baja = null;
      try {
        fecha_baja = await convertirFecha(fechaBajaRaw);
        mesVentaIdFila = await mesVentaIdDeFecha(fecha_baja);
      } catch (error) {
        console.warn(`⚠️ Certificado ${certificado}: Fecha baja inválida "${fechaBajaRaw}" (${error.message})`);
      }

      if (fecha_baja) {
        await guardaBajaQueplan({
          certificado,
          rut,
          fecha_contrato,
          fecha_baja,
          plan: row[3],
          beneficiarios,
        });
      }
      if (mesVentaIdFila) {
        await guardaRawLooker({
          tablaOrigen: "Bajas",
          certificado,
          rut,
          filasRaw: [filaAObjeto(BAJAS_HEADERS, row)],
          MesVentaID: mesVentaIdFila,
        });
      } else if (fechaBajaRaw) {
        console.warn(`⚠️ Certificado ${certificado}: no hay mes_venta para Fecha baja "${fechaBajaRaw}", no se guarda snapshot crudo.`);
      }

      await actualizaRegistro({
        certificado,
        rut,
        fecha_contrato,
        beneficiarios,
        estado: "RETRACTO",
        MesVentaID,
        forzar: true,
        sucursal,
        aceptaSinCertificado:
          !rutsConVigente.has(claveRut(rut)) &&
          String(await mesVentaIdDeFecha(fecha_contrato)) === String(MesVentaID),
      });
    }

    const ajusteQuery = `
      UPDATE genesys_backend.cx_venta_ejecutivo
      SET ven_eje_venta_adicional = GREATEST(
        ven_eje_respuesta_beneficiarios - ven_eje_venta_titular, 0
      )
      WHERE ven_eje_campana_id = ${campanaID} AND
            ven_eje_mes_venta_id = $1 AND
            ven_eje_respuesta_beneficiarios > 0;
    `;
    await pool.query(ajusteQuery, [MesVentaID]);
    console.log("✅ Ajuste final aplicado a ven_eje_venta_adicional");

    // Bajas de cualquier mes (la corrida solo cubre el mes pedido).
    await aplicaRetractoPorBajas({ organizacion: ORGANIZACION_BAJAS, campanas: [campanaID] });
  } catch (error) {
    console.error("❌ Error en la ejecución del script:", error.message);
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }
    try {
      await pool.end();
    } catch {}
  }
};

capturaLooker();
