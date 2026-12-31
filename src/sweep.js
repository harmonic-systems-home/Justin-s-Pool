// Speed sweep, 2026-12-29 09:31, run from a laptop on the pump's RS-485 port
// during the 2600 RPM turnover, normal valve setup: each speed held ~30 s, then
// the pad flow meter's GPM and the pump's own Watts averaged.
// Source: pool-pad-controller docs/data/pump-sweep-table-20261229-093123.csv.
export const SWEEP = {
  date: "2026-12-29T09:31",
  points: [
    { rpm: 450, w: 126, gpm: 5.2 }, { rpm: 650, w: 102, gpm: 8.4 }, { rpm: 850, w: 109, gpm: 11.4 },
    { rpm: 1050, w: 139, gpm: 14.4 }, { rpm: 1250, w: 166, gpm: 17.5 }, { rpm: 1450, w: 232, gpm: 20.6 },
    { rpm: 1650, w: 324, gpm: 23.9 }, { rpm: 1850, w: 429, gpm: 27.0 }, { rpm: 2050, w: 562, gpm: 30.4 },
    { rpm: 2250, w: 724, gpm: 33.4 }, { rpm: 2450, w: 917, gpm: 36.7 }, { rpm: 2650, w: 1132, gpm: 39.9 },
    { rpm: 2850, w: 1386, gpm: 43.2 }, { rpm: 3050, w: 1681, gpm: 46.4 }, { rpm: 3250, w: 2015, gpm: 50.0 },
    { rpm: 3450, w: 2419, gpm: 53.2 },
  ],
};
