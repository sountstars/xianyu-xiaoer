// MessagePack 编解码（按规范实现）。闲鱼推送的消息体是 base64 + MessagePack。
// 编码只在测试的模拟服务器里用到。

export function decode(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let p = 0;
  const need = n => { if (p + n > b.length) throw new Error('MessagePack 数据不完整'); };
  const str = n => { need(n); const s = b.toString('utf8', p, p + n); p += n; return s; };
  const bin = n => { need(n); const s = b.subarray(p, p + n); p += n; return Buffer.from(s); };
  const arr = n => { const a = []; for (let i = 0; i < n; i++) a.push(val()); return a; };
  const map = n => { const o = {}; for (let i = 0; i < n; i++) { const k = val(); o[String(k)] = val(); } return o; };
  const u = (n, f) => { need(n); const v = b[f](p); p += n; return v; };
  const big = v => (v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString());
  function val() {
    need(1);
    const t = b[p++];
    if (t <= 0x7f) return t;
    if (t >= 0xe0) return t - 0x100;
    if ((t & 0xf0) === 0x80) return map(t & 0x0f);
    if ((t & 0xf0) === 0x90) return arr(t & 0x0f);
    if ((t & 0xe0) === 0xa0) return str(t & 0x1f);
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: return bin(u(1, 'readUInt8'));
      case 0xc5: return bin(u(2, 'readUInt16BE'));
      case 0xc6: return bin(u(4, 'readUInt32BE'));
      case 0xc7: { const n = u(1, 'readUInt8'); p++; return bin(n); } // ext 8：跳过类型字节，按二进制返回
      case 0xc8: { const n = u(2, 'readUInt16BE'); p++; return bin(n); }
      case 0xc9: { const n = u(4, 'readUInt32BE'); p++; return bin(n); }
      case 0xca: return u(4, 'readFloatBE');
      case 0xcb: return u(8, 'readDoubleBE');
      case 0xcc: return u(1, 'readUInt8');
      case 0xcd: return u(2, 'readUInt16BE');
      case 0xce: return u(4, 'readUInt32BE');
      case 0xcf: return big(u(8, 'readBigUInt64BE'));
      case 0xd0: return u(1, 'readInt8');
      case 0xd1: return u(2, 'readInt16BE');
      case 0xd2: return u(4, 'readInt32BE');
      case 0xd3: return big(u(8, 'readBigInt64BE'));
      case 0xd4: p += 2; return null; // fixext：闲鱼不用，跳过
      case 0xd5: p += 3; return null;
      case 0xd6: p += 5; return null;
      case 0xd7: p += 9; return null;
      case 0xd8: p += 17; return null;
      case 0xd9: return str(u(1, 'readUInt8'));
      case 0xda: return str(u(2, 'readUInt16BE'));
      case 0xdb: return str(u(4, 'readUInt32BE'));
      case 0xdc: return arr(u(2, 'readUInt16BE'));
      case 0xdd: return arr(u(4, 'readUInt32BE'));
      case 0xde: return map(u(2, 'readUInt16BE'));
      case 0xdf: return map(u(4, 'readUInt32BE'));
      default: throw new Error(`不认识的 MessagePack 类型 0x${t.toString(16)}`);
    }
  }
  return val();
}

export function encode(v) {
  const parts = [];
  const push = (...bytes) => parts.push(Buffer.from(bytes));
  const head = (n, small, base, b8, b16, b32) => {
    if (small !== null && n < small) return push(base | n);
    if (b8 !== null && n < 0x100) return push(b8, n);
    if (n < 0x10000) { const h = Buffer.alloc(3); h[0] = b16; h.writeUInt16BE(n, 1); return parts.push(h); }
    const h = Buffer.alloc(5); h[0] = b32; h.writeUInt32BE(n, 1); parts.push(h);
  };
  (function w(x) {
    if (x === null || x === undefined) return push(0xc0);
    if (x === true) return push(0xc3);
    if (x === false) return push(0xc2);
    if (typeof x === 'number') {
      if (Number.isInteger(x) && x >= 0 && x <= 0x7f) return push(x);
      if (Number.isInteger(x) && x < 0 && x >= -32) return push(x + 0x100);
      if (Number.isInteger(x) && Math.abs(x) <= 0x7fffffff) { const h = Buffer.alloc(5); h[0] = 0xd2; h.writeInt32BE(x, 1); return parts.push(h); }
      if (Number.isInteger(x)) { const h = Buffer.alloc(9); h[0] = 0xd3; h.writeBigInt64BE(BigInt(x), 1); return parts.push(h); }
      const h = Buffer.alloc(9); h[0] = 0xcb; h.writeDoubleBE(x, 1); return parts.push(h);
    }
    if (typeof x === 'string') { const s = Buffer.from(x); head(s.length, 32, 0xa0, 0xd9, 0xda, 0xdb); return parts.push(s); }
    if (Buffer.isBuffer(x)) { head(x.length, null, 0, 0xc4, 0xc5, 0xc6); return parts.push(x); }
    if (Array.isArray(x)) { head(x.length, 16, 0x90, null, 0xdc, 0xdd); return x.forEach(w); }
    const keys = Object.keys(x);
    head(keys.length, 16, 0x80, null, 0xde, 0xdf);
    for (const k of keys) { w(/^\d+$/.test(k) && String(Number(k)) === k ? Number(k) : k); w(x[k]); }
  })(v);
  return Buffer.concat(parts);
}
