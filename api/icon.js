// 程式產生 PNG 圖示（免二進位檔進版控）：深色底＋紅綠橘 K 棒＋白色趨勢線。
// 用法：/api/icon?size=180|192|512（其他尺寸會夾在 64–512 之間）
const zlib = require("zlib");

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function renderPng(size) {
  const px = new Uint8Array(size * size * 4);
  const set = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255;
  };
  const rect = (x0, y0, x1, y1, c) => {
    for (let y = Math.round(y0); y < Math.round(y1); y++)
      for (let x = Math.round(x0); x < Math.round(x1); x++) set(x, y, c[0], c[1], c[2]);
  };
  const line = (x0, y0, x1, y1, w, c) => {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;
    for (let i = 0; i <= steps; i++) {
      const x = x0 + ((x1 - x0) * i) / steps, y = y0 + ((y1 - y0) * i) / steps;
      rect(x - w / 2, y - w / 2, x + w / 2, y + w / 2, c);
    }
  };
  const u = size / 512;
  rect(0, 0, size, size, [13, 20, 32]);
  const candles = [
    { x: 128, top: 150, bot: 360, bodyTop: 200, bodyBot: 310, c: [255, 82, 82] },
    { x: 256, top: 110, bot: 320, bodyTop: 160, bodyBot: 270, c: [46, 230, 107] },
    { x: 384, top: 70, bot: 270, bodyTop: 110, bodyBot: 220, c: [255, 179, 0] },
  ];
  for (const k of candles) {
    line(k.x * u, k.top * u, k.x * u, k.bot * u, 16 * u, k.c);
    rect((k.x - 36) * u, k.bodyTop * u, (k.x + 36) * u, k.bodyBot * u, k.c);
  }
  const pts = [[80, 380], [200, 300], [310, 330], [440, 180]];
  for (let i = 0; i < pts.length - 1; i++)
    line(pts[i][0] * u, pts[i][1] * u, pts[i + 1][0] * u, pts[i + 1][1] * u, 20 * u, [255, 255, 255]);

  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    Buffer.from(px.buffer, y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

module.exports = (req, res) => {
  let size = parseInt((req.query && req.query.size) || "192", 10);
  if (!isFinite(size)) size = 192;
  size = Math.min(512, Math.max(64, size));
  const png = renderPng(size);
  res.statusCode = 200;
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "public, max-age=86400, immutable");
  res.end(png);
};
