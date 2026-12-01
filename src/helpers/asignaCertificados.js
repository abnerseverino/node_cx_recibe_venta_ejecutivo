// Cuando un rut tiene varios certificados, cada certificado corresponde a una
// sola venta. Se asignan uno a uno según la cercanía entre la fecha de la venta
// y la fecha de contratación.

// Distancia máxima (días) entre venta y contratación para poder emparejarlas.
// En las ventas de sept-nov 2026 la mayor diferencia observada fue de 4 días.
const MAX_DIAS = 7;

// Ventas que no representan una contratación válida: solo reciben un
// certificado si sobra.
const ESTADOS_DESCARTADOS = [
  "DUPLICADO",
  "RECHAZA VENTA",
  "CORTA",
  "RECHAZADA POR COMPRA EN CYBER",
  "TIMEOUT",
  "RECHAZADA POR CALIDAD",
];

const numeroDeDia = (fecha) => Date.parse(`${String(fecha).slice(0, 10)}T00:00:00Z`) / 86400000;

function esMejor(a, b) {
  const i = a.findIndex((valor, k) => valor !== b[k]);
  return i >= 0 && a[i] > b[i];
}

/**
 * @param ventas       [{ id, fecha: "YYYY-MM-DD HH:MM:SS", estado }]
 * @param certificados [{ certificado, fecha: "YYYY-MM-DD", vigente }]
 * @returns Map certificado -> id de venta. Lo que queda sin pareja no aparece.
 */
function asignaCertificados(ventas, certificados, maxDias = MAX_DIAS) {
  const ventasOrdenadas = [...ventas].sort(
    (a, b) => String(a.fecha).localeCompare(String(b.fecha)) || a.id - b.id
  );
  const certsOrdenados = [...certificados].sort((a, b) =>
    String(a.certificado).localeCompare(String(b.certificado), undefined, { numeric: true })
  );

  // Puntaje, en orden de prioridad: 1) ventas válidas con certificado,
  // 2) total de parejas, 3) certificados vigentes en ventas válidas,
  // 4) menor distancia en días. En empate queda la primera combinación
  // probada: la venta más antigua con el certificado de número menor.
  let mejor = [];
  let mejorPuntaje = null;
  const usados = new Set();
  const parejas = [];

  const recorre = (i, puntaje) => {
    if (i === ventasOrdenadas.length) {
      if (!mejorPuntaje || esMejor(puntaje, mejorPuntaje)) {
        mejorPuntaje = puntaje;
        mejor = [...parejas];
      }
      return;
    }
    const venta = ventasOrdenadas[i];
    const valida = ESTADOS_DESCARTADOS.includes(venta.estado) ? 0 : 1;
    for (const cert of certsOrdenados) {
      if (usados.has(cert)) continue;
      const dias = Math.abs(numeroDeDia(cert.fecha) - numeroDeDia(venta.fecha));
      if (!(dias <= maxDias)) continue;
      usados.add(cert);
      parejas.push([cert.certificado, venta.id]);
      recorre(i + 1, [
        puntaje[0] + valida,
        puntaje[1] + 1,
        puntaje[2] + (valida && cert.vigente ? 1 : 0),
        puntaje[3] - dias,
      ]);
      usados.delete(cert);
      parejas.pop();
    }
    recorre(i + 1, puntaje);
  };

  recorre(0, [0, 0, 0, 0]);
  return new Map(mejor);
}

module.exports = { asignaCertificados, MAX_DIAS };
