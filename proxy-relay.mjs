// Tiny local SOCKS5 relay: accepts no-auth SOCKS5 from Chrome and forwards through an authenticated upstream SOCKS5.
// Config via env: UPSTREAM_HOST, UPSTREAM_PORT, UPSTREAM_USER, UPSTREAM_PASS, LOCAL_PORT (default 1081)
import net from 'node:net';

const HOST = process.env.UPSTREAM_HOST || 'gate1.elusive.sh';
const PORT = Number(process.env.UPSTREAM_PORT || 1080);
const USER = process.env.UPSTREAM_USER || 'ujwp3dhv';
const PASS = process.env.UPSTREAM_PASS || 'arzfb58t';
const LOCAL_PORT = Number(process.env.LOCAL_PORT || 1081);

function upstreamConnect(cb) {
  const s = net.connect(PORT, HOST, () => {
    s.write(Buffer.from([0x05, 0x02, 0x00, 0x02]));
  });
  let stage = 'method';
  let buf = Buffer.alloc(0);
  const onData = (d) => {
    buf = Buffer.concat([buf, d]);
    if (stage === 'method') {
      if (buf.length < 2) return;
      if (buf[0] !== 0x05 || buf[1] !== 0x02) return fail(new Error('upstream wants different auth'));
      buf = buf.subarray(2);
      stage = 'auth';
      const u = Buffer.from(USER);
      const p = Buffer.from(PASS);
      s.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
    }
    if (stage === 'auth') {
      if (buf.length < 2) return;
      if (buf[0] !== 0x01 || buf[1] !== 0x00) return fail(new Error('upstream auth failed'));
      buf = buf.subarray(2);
      s.removeListener('data', onData);
      cb(null, s);
    }
  };
  const fail = (e) => {
    s.removeListener('data', onData);
    s.destroy();
    cb(e);
  };
  s.on('data', onData);
  s.on('error', fail);
}

function encodeAddr(host, port) {
  const h = Buffer.from(host);
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([port >> 8, port & 0xff])]);
}

const server = net.createServer((client) => {
  client.once('error', () => {});
  let buf = Buffer.alloc(0);
  let stage = 'greet';
  let upstream = null;

  const onClientData = (d) => {
    buf = Buffer.concat([buf, d]);
    if (stage === 'greet') {
      if (buf.length < 2 + buf[1]) return;
      const n = buf[1];
      buf = buf.subarray(2 + n);
      client.write(Buffer.from([0x05, 0x00]));
      stage = 'req';
    }
    if (stage === 'req') {
      if (buf.length < 5) return;
      const atyp = buf[3];
      let len = 4;
      let host;
      if (atyp === 1) {
        if (buf.length < 4 + 4 + 2) return;
        host = [...buf.subarray(4, 8)].join('.');
        len = 4 + 4;
      } else if (atyp === 3) {
        const dlen = buf[4];
        if (buf.length < 5 + dlen + 2) return;
        host = buf.subarray(5, 5 + dlen).toString();
        len = 5 + dlen;
      } else if (atyp === 4) {
        if (buf.length < 4 + 16 + 2) return;
        const p = [];
        for (let i = 0; i < 16; i += 2) p.push(buf.readUInt16BE(4 + i).toString(16));
        host = p.join(':');
        len = 4 + 16;
      } else return client.destroy();
      const port = buf.readUInt16BE(len);
      buf = buf.subarray(len + 2);
      stage = 'pipe';
      client.removeListener('data', onClientData);

      upstreamConnect((err, up) => {
        if (err) {
          client.end(Buffer.from([0x05, 0x01, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        upstream = up;
        let rbuf = Buffer.alloc(0);
        const onUp = (ud) => {
          rbuf = Buffer.concat([rbuf, ud]);
          if (rbuf.length < 2) return;
          const rep = rbuf[1];
          if (rep !== 0x00) {
            client.end(Buffer.from([0x05, 0x04, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            up.destroy();
            return;
          }
          // reply length depends on atyp
          let rlen = 5;
          if (rbuf[3] === 1) rlen = 4 + 4 + 2;
          else if (rbuf[3] === 3) rlen = 5 + rbuf[4] + 2;
          else if (rbuf[3] === 4) rlen = 4 + 16 + 2;
          if (rbuf.length < rlen) return;
          const extra = rbuf.subarray(rlen);
          up.removeListener('data', onUp);
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          if (extra.length) client.write(extra);
          if (buf.length) up.write(buf);
          up.on('error', () => client.destroy());
          client.on('error', () => up.destroy());
          up.on('end', () => client.end());
          client.on('end', () => up.end());
          up.pipe(client);
          client.pipe(up);
        };
        up.removeAllListeners('data');
        up.on('data', onUp);
        up.on('end', () => client.end());
        up.write(encodeAddr(host, port));
      });
    }
  };
  client.on('data', onClientData);
});

server.listen(LOCAL_PORT, '127.0.0.1', () => {
  console.log(`SOCKS relay 127.0.0.1:${LOCAL_PORT} -> ${USER}@${HOST}:${PORT}`);
});
