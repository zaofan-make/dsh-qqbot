import { describe, expect, it } from 'vitest';
import { isReservedAddr, validateRemoteMediaUrl } from './ssrf-guard.js';

describe('ssrf-guard', () => {
  it('准确识别 IPv4 / IPv6 / IPv4-mapped IPv6 内网与保留地址', () => {
    expect(isReservedAddr('127.0.0.1')).toBe(true);
    expect(isReservedAddr('10.0.0.5')).toBe(true);
    expect(isReservedAddr('172.16.0.1')).toBe(true);
    expect(isReservedAddr('172.31.255.254')).toBe(true);
    expect(isReservedAddr('192.168.1.10')).toBe(true);
    expect(isReservedAddr('169.254.169.254')).toBe(true);
    expect(isReservedAddr('100.64.0.1')).toBe(true);
    expect(isReservedAddr('::1')).toBe(true);
    expect(isReservedAddr('0:0:0:0:0:0:0:1')).toBe(true);
    expect(isReservedAddr('fe80::1')).toBe(true);
    expect(isReservedAddr('fe80::1%eth0')).toBe(true);
    expect(isReservedAddr('fe81::1')).toBe(true);
    expect(isReservedAddr('fe8f::1')).toBe(true);
    expect(isReservedAddr('febf::1')).toBe(true);
    expect(isReservedAddr('fec0::1')).toBe(false);
    expect(isReservedAddr('fd12:3456::1')).toBe(true);
    expect(isReservedAddr('::ffff:127.0.0.1')).toBe(true);
    expect(isReservedAddr('::ffff:7f00:1')).toBe(true);
    expect(isReservedAddr('::7f00:1')).toBe(true);
    expect(isReservedAddr('64:ff9b::127.0.0.1')).toBe(true);
    expect(isReservedAddr('2002:7f00:1::')).toBe(true);
    expect(isReservedAddr('198.18.0.1')).toBe(true);

    expect(isReservedAddr('8.8.8.8')).toBe(false);
    expect(isReservedAddr('172.32.0.1')).toBe(false);
    expect(isReservedAddr('2606:4700:4700::1111')).toBe(false);
  });

  it('拦截内网 IP、localhost、末尾点号 localhost.、fe81::1、非 http(s) 协议以及解析到私网的域名', async () => {
    await expect(validateRemoteMediaUrl('http://127.0.0.1:8080/secret.png')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('http://localhost:3000/a.png')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('http://localhost./a.png')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('http://[fe81::1]/a.png')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('http://[::7f00:1]/a.png')).rejects.toThrow(/SSRF/);
    await expect(validateRemoteMediaUrl('file:///etc/passwd')).rejects.toThrow(/仅允许 http\/https/);
    await expect(
      validateRemoteMediaUrl('https://evil.example.test/a.png', {
        lookupAll: async () => [{ address: '192.168.0.2' }],
      }),
    ).rejects.toThrow(/SSRF/);
  });

  it('放行公网解析域名与 QQ 官方媒体白名单域名（免 DNS 查询）', async () => {
    let lookedUp = false;
    await expect(
      validateRemoteMediaUrl('https://multimedia.nt.qq.com.cn/download?a=1', {
        lookupAll: async () => {
          lookedUp = true;
          return [{ address: '127.0.0.1' }];
        },
      }),
    ).resolves.toBeUndefined();
    expect(lookedUp).toBe(false);

    await expect(
      validateRemoteMediaUrl('https://cdn.example.org/pic.jpg', {
        lookupAll: async () => [{ address: '93.184.216.34' }],
      }),
    ).resolves.toBeUndefined();
  });
});
