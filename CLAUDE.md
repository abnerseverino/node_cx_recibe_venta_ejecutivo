# node_cx_recibe_venta_ejecutivo

> Verificado el 2026-09-25 contra el código local y el servidor de producción (solo lectura).
> Lo que no pude comprobar está marcado como "por confirmar".

## 1. Qué es y cómo se ejecuta

Conjunto de scripts Node.js (CommonJS, sin framework) que **concilian las ventas de los clientes** (Alemana, Davila,
AndesSalud, Colmena, RedSalud, etc.) contra la tabla `genesys_backend.cx_venta_ejecutivo` de Postgres. Cada script
obtiene la "respuesta" del cliente (portal web, reporte Looker Studio, Google Sheets o archivo en S3) y actualiza
el estado de la venta (EXITOSO / RETRACTO / RECHAZADA… / PENDIENTE), certificado, beneficiarios, sucursal, etc.

- Se ejecutan **por cron** en `server-cx` (ver sección 2). No hay API, CLI unificado ni tests
  (`package.json` no tiene scripts útiles; `npm test` es el placeholder).
- Scraping con `puppeteer`; conexión a BD en `src/config/conexion.js` (lee `.env` con `dotenv` + `find-config`).
- El `README.md` es antiguo (2024) y solo describe la carga manual de RedSalud (`app.paso1/paso2`, que ya no existen).

## 2. Scripts y crons (producción)

Zona horaria del servidor: `America/Santiago` (-03/-04). Los horarios son hora local del servidor.

| Script (`src/services/…`) | Qué hace | Parámetros | Cron en producción |
|---|---|---|---|
| `davila/app.actualiza.ventas.js` | Looker (`/page/sAMLE`), tabla única. Campañas 29, 37, 45 (Exámenes y Urgencias / CAR / C2C). Lógica de negocio solo sobre las 3 primeras páginas; lee más páginas (máx. 15) hasta cubrir el mes pedido y el anterior para guardar snapshot crudo en `cx_venta_looker` (`ven_loo_cliente='davila'`, mes por Fecha Contratación; lo usa `node_cx_facturacion` para la pre factura, desde 2026-10-01). `Inactivo` → RETRACTO forzado. Con varios certificados de un rut, asigna cada uno a una sola venta (`helpers/asignaCertificados.js`, ver sección 3) | `--ano=YYYY --mes=M` (por defecto mes actual) | `*/30 9-21 * * 1-6` vía `run_lock.sh` (clave `chrome_profile_andessalud`) |
| `andesSalud/app.actualiza.ventas.js` | Looker (`/page/p_a1crcxg36d`), tablas **Ventas** (→ EXITOSO, agrupa por Certificado) y **Bajas** (→ RETRACTO forzado). Campaña 78. Guarda snapshot crudo en `cx_venta_looker`. Además inserta cada baja en `cx_venta_ejecutivo_baja` (organización `Andes Salud`, código `QPS314` deducido del plan, canal `CONNECTX`, informador `QUEPLAN`; sin duplicar por certificado+rut+fecha baja+organización; desde 2026-10-26) | `--ano --mes` | `*/30 9-21 * * 1-6` vía `run_lock.sh` (misma clave de lock que davila) |
| `alemana/app.actualiza.ventas.js` | Portal Alemana (login con `ALEMANA_RUT/PASS`), lee hasta `MAX_PAGINAS = 100`. Campañas 34, 35, 44, 65, 50 (Vida, Renta, MACC, EGRA, ACC) | `--ano --mes` | `*/30 9-21 * * 1-6` (node directo, sin lock) |
| `colmena/app.actualiza.ventas.js` | Lee xlsx de S3 (`bucket-cx-sftp`, prefijo `colmena/in/reportes/`), solo archivos modificados hoy/ayer. Campaña 43. Cruza por Rut; N° Póliza y Fecha Emisión → EXITOSO | `--ano --mes` (no afecta el filtro hoy/ayer) | `0 10 * * *` |
| `app.captura.bajas.qp.js` | Captura bajas desde Looker (informador `QUEPLAN`) hacia `cx_venta_ejecutivo_baja` (Dávila, Alpes, Everest, Vidaintegra, Bice, Sanasalud, Dentalcoop…). Reporte `745213f7-…/page/p_vsizma8fud` (el mismo de davila/andesSalud; una sola tabla ordenada por Fecha Baja de la más nueva a la más antigua: N°, Certificado, Rut Titular, Fecha Contratación, Fecha Baja, Plan, Código Producto, Canal, Organización, Cantidad Benef.; ~33 páginas de 100 filas). **Por defecto lee solo las 3 primeras páginas** (~300 filas, ~1 min) y solo inserta lo que no existe (clave certificado+rut+fecha baja+código producto+organización); avisa si las fechas de una página suben (cambio de orden). Usa perfil autenticado `andessalud` + Chrome real, alerta de sesión de Google, `exitCode=1` ante error. Estuvo roto del ~2026-08-26 al 2026-10-27 porque apuntaba al reporte `3a97ace1-…`, sin acceso para la cuenta del perfil; el 2026-10-27 se repuso el historial completo (1278 bajas insertadas) | `--startPage=N --endPage=M\|all` (`all` = todo el reporte), `--dry-run` (lee y muestra, sin escribir en la BD) | `07 00 * * 1-5` vía `run_lock.sh` (clave `chrome_profile_andessalud`, desde 2026-10-27; log `log_node_cx_bajas.log`) |
| `redSalud/app.actualiza.ventas.v2.js` | Google Sheets de RedSalud Dental (cliente 5, campaña 22) | — | **Comentado** (`00 10,12,14 * * 1-6`). El mes está hardcodeado a propósito en producción |
| `sanaSalud/*`, `bice-vida/*`, `vida-integra/*`, `alpes/*`, `everest/*`, `bollek-dentalcoop/*`, `metlife/*` | Looker (reporte `3a97ace1-…`) por cliente | — | **Comentados o sin cron** (por confirmar cuáles siguen vigentes) |
| `davila/app.identifica.ventas.usuario.js`, `redSalud/app.actualiza.fecha_ingreso.js` | Utilitarios manuales | — | Sin cron |

Crons de mantenimiento relacionados:
- **Catch-up de mes cerrado**: días 1-3 de cada mes a las 06:01 (davila), 06:11 (andesSalud), 06:21 (alemana), con `--ano/--mes` del mes anterior. A las 06:00 se vacían sus logs `*_catchup_*`.
- `0 9 * * 1-6` trunca los logs `log_node_cx_recibe_venta_ejecutivo*.log`.
- `*/45 9-21 * * 1-5` mata procesos Chrome de puppeteer con más de 2400 s de antigüedad (no todos, para no matar corridas vivas).
- `00 9-23 * * *` hace `rm -rf /tmp/*` (**cuidado**: borra archivos temporales/logs de pruebas cada hora; los locks de `run_lock.sh` están en `/tmp`).

### `src/services/run_lock.sh`
Wrapper con `flock`: `run_lock.sh SCRIPT LOGFILE [CLAVE_LOCK] [args extra para node…]`. Lock en `/tmp/venta_ejecutivo_<clave>.lock`,
espera hasta 20 min. davila y andesSalud comparten la clave `chrome_profile_andessalud` porque usan el mismo perfil de Chrome.

## 3. Flujo y reglas de negocio

- **Mes**: `querys.obtieneMesID(ano, mes)` → `cx_mes_venta.mes_ven_id` (ej. 28=Jul, 29=Ago, 30=Sep 2026). Sin `--mes` usan el mes en curso,
  por lo que un PENDIENTE de un mes anterior solo se corrige con `--mes` (por eso existe el catch-up).
- **Match** del UPDATE a `cx_venta_ejecutivo`: rut + campaña + mes (`ven_eje_mes_venta_id`); en Dávila, además por venta cuando el rut tiene varios certificados. Alemana compara solo el rut base (sin dígito verificador).
- **Protección de estados**: la Query1 no pisa estados terminales (`DUPLICADO, RECHAZA VENTA, CORTA, RECHAZADA POR COMPRA EN CYBER, EXITOSO, TIMEOUT, RECHAZADA POR CALIDAD`;
  Alemana usa una lista más corta). La Query2 (beneficiarios, certificado, sucursal) **no** tiene protección. RETRACTO por bajas/Inactivo se **fuerza** ignorando el estado actual (en AndesSalud, y en Dávila con varios certificados, solo sobre la venta de ese certificado; ver abajo).
- **Baja = RETRACTO en cualquier mes** (Dávila y AndesSalud; regla del dueño, desplegada el 2026-11-30): al final de cada corrida, `helpers/aplicaBajas.js` cruza `cx_venta_ejecutivo_baja` (organización `Dávila` → campañas 29, 37, 45; `Andes Salud` → 78) con las ventas **sin filtrar por mes**. Cruce por rut + certificado; solo si la venta no tiene certificado (anteriores a ago-2026) por rut + mes de contratación. Solo cambia `EXITOSO` y `PENDIENTE` (no DUPLICADO, RECHAZADA POR CALIDAD, etc.). Aplica a bajas con fecha >= `BAJAS_DESDE` = **2026-11-01** (decisión del usuario; las anteriores no se tocan). Las bajas de Dávila las carga `app.captura.bajas.qp.js` (lun-vie 00:07); las de AndesSalud, su propio script. Se puede simular sin escribir con `aplicaRetractoPorBajas({organizacion, campanas, simular: true})`.
- **Varios certificados de un mismo rut, AndesSalud** (desplegado el 2026-11-30): la venta del mes se actualiza con los certificados de ese mes y, si hay alguno vigente (sin baja en el Looker ni en `cx_venta_ejecutivo_baja`), solo con los vigentes. La baja del Looker solo pasa a RETRACTO la venta que tiene ese certificado (o una sin certificado contratada en el mes). Un certificado de otro mes con baja no toca la venta. Caso de origen: venta 136065, duplicado 455952 dado de baja y 455947 vigente.
- **Varios certificados de un mismo rut, Dávila** (desplegado y ejecutado para nov-2026 el 2026-11-30; regla aprobada por el usuario): si el rut tiene 2 o más certificados entre **todas las páginas leídas**, cada certificado se asigna a una sola venta (se consideran las ventas del rut de cualquier mes) y solo actualiza esa venta, si es del mes procesado: estado, beneficiarios, certificado y **fecha de contratación** (esta incluso en ventas EXITOSO). `Inactivo` afecta solo a esa venta. Regla: pareja solo con 7 días o menos entre venta y contratación (máximo observado sept-nov: 4); más ventas que certificados → las descartadas (DUPLICADO, rechazadas, CORTA, TIMEOUT) reciben solo si sobra, luego la fecha más cercana y en empate la venta más antigua; la venta sin certificado no se toca; más certificados que ventas → primero vigentes (no Inactivo y sin baja en `cx_venta_ejecutivo_baja`), luego fecha; en empate de fecha, venta más temprana ↔ certificado menor. Con **un solo** certificado no cambió nada: se copia a todas las ventas del rut en el mes (decisión del usuario, también si está Inactivo).
- **Un rut con varias propuestas** (Alemana): EXITOSO (EMITIDA) gana siempre; entre no-EXITOSO gana la más reciente (primera vista, el portal lista de nueva a antigua).
- **Looker (AndesSalud/davila)**: se lee TODO el DOM primero, se cierra el navegador y recién después se escribe en BD (evita "detached Frame"). En davila (desde 2026-11-30) el snapshot `cx_venta_looker` se guarda durante la lectura y las ventas se actualizan al final: si la lectura falla a medias, esa corrida no actualiza ventas.
  Varias tablas por página: se identifican por un encabezado distintivo, no por posición. `ven_eje_venta_adicional` se recalcula al final.
- **Fechas**: `helpers/dates.js` `convertirFecha` (acepta `sep/sept/set`).
- **`cx_venta_looker`** (snapshot crudo AndesSalud): unique `(cliente, tabla_origen, campana_id, mes_venta_id, n_certificado)`; el mes se deriva de la fecha de cada fila
  (Ventas: Fecha compra; Bajas: Fecha baja), no del `--mes` de la corrida. Sin FK hacia `cx_venta_ejecutivo` (decisión del dueño). Creada directo en BD, sin migración en el repo.
- **Alerta de sesión de Google** (`helpers/alertaSesionGoogle.js`, usada por davila, andesSalud y captura de bajas): si tras `page.goto` la URL es `accounts.google.com`,
  envía correo a `ALERTA_MAIL_TO` (máx. 1 cada 24 h; estado en `/home/ubuntu/node_procesos/logs/alerta_sesion_google.json`) y falla con error claro.

## 4. Integraciones externas

- **Postgres** (schema `genesys_backend`): `cx_venta_ejecutivo` (principal), `cx_venta_ejecutivo_baja`, `cx_venta_looker`, `cx_mes_venta`, `cam_campana`, `usu_usuario`.
  Campañas relevantes: 29 Exámenes y Urgencias, 37 …CAR, 45 …C2C, 43 Colmena Urgencias, 78 AS Exámenes, 34 Vida, 35 Renta, 44 MACC, 65 EGRA, 50 ACC, 22 Soy RedSalud Dental.
- **Looker Studio / Data Studio**: reporte `745213f7-…` (davila `/page/sAMLE`, AndesSalud `/page/p_a1crcxg36d`; el slug viejo `p_pvr8ol3t5d` redirige en silencio a davila) y reporte `3a97ace1-…` (resto de clientes). Requiere login de Google.
- **Portal Alemana** (`ventadigital.alemanaseguros.cl`), **Google Sheets** (RedSalud), **AWS S3** (`bucket-cx-sftp`, IAM `userBucket` con ListBucket/GetObject), **SMTP** (alertas, nodemailer).
- **Variables del `.env`** (solo nombres): `DB_HOST DB_PORT DB_NAME DB_USER DB_PASS`, `ALEMANA_RUT ALEMANA_PASS`, `AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_REGION AWS_S3_BUCKET`,
  `GOOGLE_EMAIL GOOGLE_PASSWORD` (solo scripts RedSalud viejos), y **solo en producción**: `SMTP_HOST SMTP_PORT SMTP_SECURE SMTP_USER SMTP_PASS ALERTA_MAIL_TO` (opcional `ALERTA_MAIL_FROM`, `ALERTA_ESTADO_DIR`).
  El `.env` local **no** tiene las `SMTP_*`/`ALERTA_*`.

## 5. Producción

- Host `server-cx`, usuario `ubuntu`, llave `~/Documents/Work/B2it/b2itEC2.pem` (solo la ruta).
  **El alias solo no autentica**: usar `ssh -i ~/Documents/Work/B2it/b2itEC2.pem ubuntu@server-cx`. IP del servidor informada por el usuario el 2026-10-26: `54.205.99.6` (no verificada por mí).
- **Node en el servidor (desde 2026-10-26):** el crontab y los `.sh` de `~/node_procesos` usan **Node 22** en `/home/ubuntu/.nvm/versions/node/v22.23.4/bin/node`; `/usr/bin/node` (v18.19.1, sin soporte) ya no se usa (verificado: 0 líneas del crontab lo usan, 39 usan v22). **Toda línea nueva de cron o script debe usar esa ruta.** Para `npm` en el servidor, antes: `export PATH=/home/ubuntu/.nvm/versions/node/v22.23.4/bin:$PATH` (si no, `npm` usa Node 18). `src/services/run_lock.sh` ya lo usa (repo alineado con producción el 2026-10-26).
- Proyecto: `/home/ubuntu/node_procesos/node_cx_recibe_venta_ejecutivo`. Logs: `/home/ubuntu/node_procesos/logs/` (`log_node_cx_recibe_venta_ejecutivo_<cliente>.log`, `_catchup_*`, `log_node_cx_bajas.log`). No usar `/tmp` para nada persistente.
- Chrome real: `/usr/bin/google-chrome` (v141+), perfil dedicado `/home/ubuntu/.config/chrome-profiles/andessalud` (cuenta Google logueada a mano por VNC). Hay que pasar `executablePath` (el Chromium de puppeteer v131 crashea con ese perfil).
- **Sesión de Google**: expira periódicamente ("Verifica que eres tú"). Síntoma: `Waiting for selector .centerColsContainer failed` en el 100% de las corridas. Solución: VNC → abrir Chrome con ese perfil, iniciar sesión, abrir el reporte y **cerrar Chrome por completo**. Ahora hay alerta por correo.
- Disco raíz de 29G (45% usado, verificado el 2026-11-30; antes era de 15G y se llenaba. Revisar `df -h /` antes de asumir bug de código cuando Chrome falle raro).
- El servidor **no se actualiza con git**: se despliega copiando archivos (scp) y `npm install` puntual. Ver convenciones.

## 6. Proyectos relacionados en el servidor

En `/home/ubuntu/node_procesos/`: `node_cx_ingreso_ventas` (probablemente carga las ventas que este proyecto concilia, por confirmar; su `run_ingreso_ventas_lock.sh` fue el patrón de `run_lock.sh`),
`node_cx_colmena` (versión anterior del proceso Colmena, cron comentado), `node_cx_api_kiubo` (fuente de las `SMTP_*` copiadas), `node_cx_reporte_gestion`, `node_cx_altas`, `node_carga_base_cliente`.
No encontré proyectos que importen código de este. Dependencias reales entre ellos: por confirmar.

## 7. Estado del repo y pendientes

- **RIESGO: `.env` está trackeado en git** (y no está en `.gitignore`; el historial lo contiene desde el commit `81307b9`). También hay tracked: `cookies.json` de varios clientes, capturas `.png` y ~217 archivos de perfiles de Chrome (`redSalud/.puppeteer_profile`, `redSalud/chrome-profile`). Recomendado: sacar del índice, agregar a `.gitignore` y rotar credenciales (BD, Alemana, AWS, Google).
- **RIESGO: `src/services/alemana/b2itEC2.pem`** (llave SSH) está sin trackear pero tampoco ignorada: fácil de commitear por error. Moverla fuera del repo y agregar `*.pem` a `.gitignore`.
- **RIESGO: `alemana/app.actualiza.ventas.js` líneas 19-20** tienen credenciales de respaldo hardcodeadas (`|| "…"`) para `ALEMANA_RUT/PASS`. Quitarlas.
- `.gitignore` solo ignora `node_modules` y `ENTRADA`. Existen `.git 2/` (carpeta duplicada), `davila/app.actualiza.ventas copy.js`, `*.bk`, `alemana/...bkp.js`, `datos_looker.json`, `looker_data.json`: ruido/deuda.
- `package.json` con ~243 dependencias listadas (muchas transitivas) y sin scripts; no hay tests.
- **Local vs producción**: el git del servidor está atrasado (HEAD `1c8863c`) y con cambios sin commit (`.env`, `package.json`, `dates.js`, `redSalud/…v2`, `sanaSalud/…`, además de `.bak_*`). Producción manda: **comparar (diff) antes de sobreescribir cualquier archivo**.
- Cambios locales sin commitear al 2026-09-25: `.env`, `app.captura.bajas.qp.js`, `vida-integra/…dental.js`, borrado de scripts viejos de redSalud, y carpetas nuevas `alpes/`, `everest/` (por confirmar si se desea versionarlas).
- RedSalud (`v2`): en producción el mes está hardcodeado ("2026/07") a propósito; **no** cambiarlo a dinámico sin preguntar.

## 8. Hallazgos ya investigados (no repetir)

- "Requesting main frame too early" en davila: era solapamiento de corridas + `pkill` de todo Chrome → resuelto con `run_lock.sh` y pkill por antigüedad.
- Disco al 100% (ago-2026) rompía Chrome; se limpió caché de npm y backups viejos. Backup diario de BD (~2.3G) en `node_cx_backup_database` sin rotación.
- Looker Studio reestructuró AndesSalud (03-sep-2026): desapareció "Estado Contratación"; hoy Ventas = Activo, Bajas = Inactivo.
- La página de AndesSalud tiene una **tercera tabla** (`Certificado | Rut Contratante | Fecha Contratación | Código Producto | Plan…`, vista 2026-10-23): es un detalle de **ventas históricas** y se ignora a propósito (por decisión del usuario, "por el momento no la utilizaremos"). El script no la toca porque ubica Ventas y Bajas por sus encabezados ("Fecha compra" / "Motivo baja").
- Un rut con varias propuestas provocaba que una antigua pisara a la nueva (Alemana): regla EXITOSO-gana implementada (16-sep-2026).
- RUTs "sin match" a veces difieren solo en el dígito verificador (ej. `16521420-9` vs `-K`): es error de digitación, no bug.
- `20267014-8` (AndesSalud) sale "Rut no encontrado": es venta de oct-2025, fuera del mes en curso; esperado.
- Ruts con `K`: el Looker los trae en mayúscula y el backend podía tenerlos con `k` minúscula; el UPDATE comparaba exacto y dejaba `actualizados 0` en silencio (la venta seguía PENDIENTE y "Rut no encontrado" no salía porque compara solo el cuerpo del rut). Corregido el 2026-11-23 con `UPPER(ven_eje_rut_cliente) = UPPER($n)` en `andesSalud` y `davila` (3 consultas, desplegado, respaldo `.bak_20261123_115316`) y en `colmena` (desplegado, respaldo `.bak_20261123_125828`); también en el repo, **sin desplegar**, en `redSalud` (`v2` y `fecha_ingreso`), `alpes`, `everest`, `bice-vida`, `metlife` y `vida-integra`. `alemana`, `sanaSalud` y `bollek-dentalcoop` comparan solo el cuerpo del rut y no lo necesitan. Causa de raíz corregida el 2026-11-23: `normalizeRutWithDv` de `node_cx_ingreso_ventas` (22 scripts) ahora pasa el rut/DV a mayúscula (desplegado en producción, respaldos `.bak_20261123_184042`; sin commitear en ese repo). Además se pasaron a mayúscula los 31 ruts con `k` de `cx_venta_ejecutivo` con mes >= 30 (sept y oct 2026); quedan ruts con `k` en meses anteriores, sin tocar a propósito (algunos tienen un gemelo en mayúscula en la misma campaña y mes). Si una venta con `K` sigue PENDIENTE y el Looker la tiene EXITOSO, mirar mayúsculas y el dígito verificador.
- En davila, `.cell-value` row[0] es el número de fila de Looker (desplaza los índices de columnas). Layout verificado 2026-10-01 (10 columnas): N°, Certificado, Rut Titular, Fecha Contratación, Plan, Prima Cerrada CLP, Estado Contratación, Código Producto, Canal, Cantidad Benef. Beneficiarios = row[9]; hasta el 2026-10-01 se leía row[7] ("Código Producto") y `ven_eje_respuesta_beneficiarios` quedaba en 0 (corregido y desplegado ese día; agosto quedó sin corregir a propósito).
- Hay un caso abierto sin cerrar: rut `12896548-3` (Excel BAJAS DAVILA 08.2026, fila 28) no está en campaña 29; falta revisar campañas 37 y 45.
- Dávila, ventas del mismo rut con el certificado repetido (error corregido el 2026-11-30, solo se reprocesó noviembre): quedan sin corregir 133057/133088 (sept, ambas con 408149; falta 409405) y 134954/134980 (oct, ambas con 440463; falta 440797). No correr esos meses sin preguntar.
- AndesSalud, ventas con baja que siguen EXITOSO (revisado 2026-11-30, no es una caída del proceso): el RETRACTO se aplica solo a ventas del mes procesado (`--ano/--mes`, por defecto el actual; el UPDATE filtra por `ven_eje_mes_venta_id`). Una baja de un mes posterior al de la venta no cambia el estado (la corrida normal registra `RETRACTO … actualizados 0`; el catch-up solo cubre el mes anterior en los días 1-3). Una corrida manual con el mes de la venta sí marca RETRACTO, sin importar los días transcurridos (ocurrió con `--mes=9` el 2026-11-23). Según el `CLAUDE.md` de `node_cx_facturacion`, el cobro de bajas no usa ese estado: lee `cx_venta_looker` y descuenta por días (1-30: 100%, 31-60: 75%, más de 60: nada). Decisión del usuario (2026-11-30): las ventas con baja de un mes posterior que seguían en EXITOSO **se dejan en EXITOSO**. No marcarlas, ni correr el script con `--mes` de un mes de venta anterior (las pasaría a RETRACTO) sin preguntar. La regla general para el estado no está definida.
- AndesSalud, descuentos 202611 (cambio en producción, 2026-11-30, pedido por el usuario): se insertaron en `cx_descuento_venta` las bajas de noviembre con hasta 60 días desde la suscripción (mes 32, campaña 78, cliente 19, motivo `AS 202611`, una fila por ejecutivo, `des_ven_ventas` = beneficiarios; ids 178-181), antes de cerrar el mes. El cierre de `node_cx_facturacion` (`andesSalud/app.cierre.mensual.js`) borra y vuelve a insertar las filas de ese motivo, así que no duplica y recoge bajas posteriores. No usar otro motivo para este periodo (descontaría dos veces). El 2026-11-30, a pedido del usuario, la fila 181 (Dayana Flores) se rebajó de 2 a 1: el cert 455952 es un duplicado y el 455947 sigue vigente (venta 136065). Para que el cierre no la vuelva a descontar (busca por RUT si no hay venta con el certificado), en `node_cx_facturacion` quedó en `entrada/ANDES_SALUD/202611/AJUSTES_MANUALES_AS_202611.json` (`bajasSinDescuentoVenta`). Un duplicado similar en otro periodo hay que agregarlo a ese ajuste.

## 9. Convenciones de trabajo

- Responder y comentar en **español**; commits en español, terminados con la línea `Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>`.
- **No hacer commit ni push sin que se pida.** El push por HTTPS falla: usar `git push git@github.com:abnerseverino/node_cx_recibe_venta_ejecutivo.git main`.
- **Escrituras en producción solo con petición explícita** (deploy, editar crontab, tocar `.env`). Antes: respaldo con timestamp (`.bak_YYYYMMDD_HHMMSS`) y diff contra lo que hay en el servidor. Nunca `git pull` en el servidor.
- Nunca truncar la salida de un proceso real corriendo por SSH (`| head -N` mata el script con SIGPIPE): redirigir a archivo y luego leer.
- Nunca mostrar valores del `.env` ni credenciales; consultar la BD con un script temporal dentro del proyecto (usa `src/config/conexion.js`) y borrarlo. Solo lectura salvo pedido.
- Para pruebas en el servidor, logs en `/home/ubuntu/node_procesos/logs/`, no en `/tmp`.

## 10. Mantenimiento de este archivo

- Actualizarlo **en la misma sesión** en que haya un cambio relevante (script nuevo, cambio de cron, pendiente resuelto, hallazgo importante, cambio en producción) y avisar al usuario qué se modificó.
- Fechar lo que caduca ("verificado el AAAA-MM-DD"); mantener solo lo estable, sin conteos puntuales.
- Quitar de la sección 7 lo que ya se resolvió.
- Nunca incluir secretos (contraseñas, tokens, llaves, valores del `.env`).
