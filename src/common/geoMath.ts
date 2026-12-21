const EARTH_RADIUS_KM = 6371;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

function toRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function encodeGeohash(lat: number, lng: number, precision = 5): string {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isEven = true;
  let bit = 0;
  let ch = 0;
  let hash = '';

  while (hash.length < precision) {
    if (isEven) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngMin = mid;
      } else {
        ch = ch << 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch = ch << 1;
        latMax = mid;
      }
    }
    isEven = !isEven;
    bit++;
    if (bit === 5) {
      hash += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }

  return hash;
}

function decodeGeohashBounds(hash: string): {
  latCenter: number;
  lngCenter: number;
  latSpan: number;
  lngSpan: number;
} {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let isEven = true;

  for (const ch of hash) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) break;
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isEven) {
        const mid = (lngMin + lngMax) / 2;
        if ((idx & mask) !== 0) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if ((idx & mask) !== 0) latMin = mid;
        else latMax = mid;
      }
      isEven = !isEven;
    }
  }

  return {
    latCenter: (latMin + latMax) / 2,
    lngCenter: (lngMin + lngMax) / 2,
    latSpan: latMax - latMin,
    lngSpan: lngMax - lngMin,
  };
}

/**
 * Returns the 8 adjacent geohash cells at the same precision.
 */
export function geohashNeighbors(hash: string): string[] {
  const { latCenter, lngCenter, latSpan, lngSpan } = decodeGeohashBounds(hash);
  const precision = hash.length;
  const neighbors = new Set<string>();

  for (const dLat of [-latSpan, 0, latSpan]) {
    for (const dLng of [-lngSpan, 0, lngSpan]) {
      if (dLat === 0 && dLng === 0) continue;
      const nLat = Math.max(-89.9999, Math.min(89.9999, latCenter + dLat));
      let nLng = lngCenter + dLng;
      if (nLng > 180) nLng -= 360;
      if (nLng < -180) nLng += 360;
      const cell = encodeGeohash(nLat, nLng, precision);
      if (cell !== hash) neighbors.add(cell);
    }
  }

  return Array.from(neighbors);
}
