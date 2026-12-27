import { readFileSync } from 'node:fs';
import path from 'node:path';

export function loadBootstrap(root, data) {
  const defaults = JSON.parse(readFileSync(path.join(root, 'shared/bootstrap.json'), 'utf8'));
  try {
    const extra = JSON.parse(readFileSync(path.join(data, 'bootstrap-extra.json'), 'utf8'));
    return [...validateBootstrap(extra), ...defaults];
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('无法加载自定义 Tox 节点，继续使用内置列表：'+error.message);
    return defaults;
  }
}

export function validateBootstrap(nodes) {
  const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;
  if (!Array.isArray(nodes) || nodes.length > 8 || nodes.some(node => !node ||
    typeof node.host !== 'string' || !/^[A-Za-z0-9.:-]{1,253}$/.test(node.host) ||
    typeof node.key !== 'string' || !/^[0-9a-f]{64}$/i.test(node.key) ||
    !validPort(node.port) || !Array.isArray(node.tcpPorts) ||
    node.tcpPorts.length > 4 || node.tcpPorts.some(port => !validPort(port)))) {
    throw new Error('节点列表需包含有效的 host、key、port 和 tcpPorts，最多 8 个节点');
  }
  return nodes;
}
