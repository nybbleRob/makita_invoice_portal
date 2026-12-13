const net = require('net');

// Addresses refused outright, from BLOCKED_IPS in backend/.env: comma-separated
// IPs or CIDR ranges, e.g. "178.20.210.137, 203.0.113.0/24". Read at startup,
// so restart the backend after changing it. Relies on trust proxy for req.ip.
const parse = (list) => {
  const blocked = new net.BlockList();
  for (const entry of (list || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [addr, prefix] = entry.split('/');
    const type = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
    if (!net.isIP(addr)) {
      console.error(`BLOCKED_IPS: ignoring "${entry}", not an IP address`);
    } else if (prefix) {
      blocked.addSubnet(addr, Number(prefix), type);
    } else {
      blocked.addAddress(addr, type);
    }
  }
  return blocked;
};

const isBlocked = (blocked, ip) => {
  const addr = (ip || '').replace(/^::ffff:/, '');
  return net.isIP(addr) > 0 && blocked.check(addr, net.isIPv6(addr) ? 'ipv6' : 'ipv4');
};

const ipBlock = (list = process.env.BLOCKED_IPS) => {
  const blocked = parse(list);
  return (req, res, next) => (isBlocked(blocked, req.ip) ? res.status(403).end() : next());
};

module.exports = ipBlock;

// Self-check: node middleware/ipBlock.js
if (require.main === module) {
  const assert = require('assert');
  const b = parse('178.20.210.137, 203.0.113.0/24, not-an-ip');
  assert(isBlocked(b, '178.20.210.137'));
  assert(isBlocked(b, '::ffff:178.20.210.137'));
  assert(isBlocked(b, '203.0.113.99'));
  assert(!isBlocked(b, '178.20.210.138'));
  assert(!isBlocked(b, '81.104.9.171'));
  assert(!isBlocked(b, undefined));
  assert(!isBlocked(parse(''), '178.20.210.137'));
  console.log('ipBlock ok');
}
