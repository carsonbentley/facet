// Latitude and longitude to the map's own meters (UTM zone 12 north on the
// GRS80 ellipsoid, EPSG:26912), for tests. The app has no such conversion
// yet; this one exists so a test can check the places and the turn of the
// grid the app holds as plain numbers. The series is Krüger's, as in
// Karney, "Transverse Mercator with an accuracy of a few nanometers" (2011),
// cut to three terms, which is good to well under a millimeter in a zone.

const DEGREES = Math.PI / 180;
const A = 6_378_137;
const F = 1 / 298.257222101;
const SCALE = 0.9996;
const MERIDIAN = -111;
const FALSE_EASTING = 500_000;

/** Easting and northing in meters for a latitude and longitude in degrees. */
export function toUtm12({ latitude, longitude }) {
  const n = F / (2 - F);
  const radius = (A / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64);
  const alpha = [
    n / 2 - (2 * n ** 2) / 3 + (5 * n ** 3) / 16,
    (13 * n ** 2) / 48 - (3 * n ** 3) / 5,
    (61 * n ** 3) / 240,
  ];
  const phi = latitude * DEGREES;
  const lambda = (longitude - MERIDIAN) * DEGREES;
  const e = (2 * Math.sqrt(n)) / (1 + n);
  const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
  const xi = Math.atan2(t, Math.cos(lambda));
  const eta = Math.atanh(Math.sin(lambda) / Math.sqrt(1 + t * t));
  let east = eta;
  let north = xi;
  alpha.forEach((a, index) => {
    const j = 2 * (index + 1);
    east += a * Math.cos(j * xi) * Math.sinh(j * eta);
    north += a * Math.sin(j * xi) * Math.cosh(j * eta);
  });
  return {
    easting: FALSE_EASTING + SCALE * radius * east,
    northing: SCALE * radius * north,
  };
}
